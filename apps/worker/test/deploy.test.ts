import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { ApplicationSpec } from "@logistack/contracts";
import {
	adoptedVolume,
	deployment,
	mount,
	project,
	registry,
} from "@logistack/db";
import { eq } from "drizzle-orm";
import { cancelRunning } from "../src/deploy.ts";
import { startWorker } from "../src/index.ts";
import {
	addPostgres,
	BUSYBOX,
	docker,
	hasSwarm,
	id,
	psql,
	type TestWorker,
	testWorker,
	until,
	webApp,
} from "./harness.ts";

const SECRET = "s3cr3t-build-token";
const git = (dir: string, ...args: string[]) => {
	const p = Bun.spawnSync([
		...[
			"git",
			"-C",
			dir,
			"-c",
			"user.email=t@example.com",
			"-c",
			"user.name=t",
		],
		...args,
	]);
	if (p.exitCode) throw new Error(p.stderr.toString());
	return p.stdout.toString().trim();
};

describe.skipIf(!hasSwarm)("deployments on a real Swarm", () => {
	let t: TestWorker;
	let web: string;
	let port: number;
	let page: (body: string, offset?: number) => ApplicationSpec;
	const get = async (offset = 0) =>
		(
			await fetch(`http://127.0.0.1:${port + offset}/`, {
				headers: { connection: "close" },
				signal: AbortSignal.timeout(2_000),
			})
		).text();
	const liveDeployment = async (serviceId: string) =>
		(await t.live(serviceId)).Spec.Labels?.["logistack.deployment"];

	beforeAll(async () => {
		t = await testWorker("dep", { start: true, swarm: true });
		port = 20_000 + Math.floor(Math.random() * 20_000);
		page = (body, offset = 0) =>
			webApp({
				ports: [
					{
						...{ target: 8080, published: port + offset },
						...{ protocol: "tcp", mode: "ingress" },
					},
				],
				command: [
					"sh",
					"-c",
					`echo "${body} $GREETING" > /tmp/index.html; exec httpd -f -p 8080 -h /tmp`,
				],
			});
		web = await t.addService(page("v1"), { name: "web" });
		await t.setEnv(web, "GREETING", "hello");
	}, 60_000);
	afterAll(() => t?.stop(), 60_000);

	let v2: string;

	test("an image deploys healthy, labelled, and a new version loses no request", async () => {
		const first = await t.deploy(web);
		expect(first).toMatchObject({ status: "healthy", error: null });
		expect(await get()).toBe("v1 hello\n");
		expect((await t.live(web)).Spec.Labels).toMatchObject({
			"logistack.managed": "true",
			"logistack.resource": web,
			"logistack.kind": "service",
			"logistack.org": t.orgId,
		});

		await t.setSpec(web, page("v2"));
		const seen = new Map<string, number>();
		let rolling = true;
		const load = (async () => {
			while (rolling) {
				const body = await get().catch(() => "FAILED");
				seen.set(body, (seen.get(body) ?? 0) + 1);
				await Bun.sleep(20);
			}
		})();
		const second = await t.deploy(web);
		rolling = false;
		await load;
		expect(second.status).toBe("healthy");
		v2 = second.id;
		expect([...seen.keys()].sort()).toEqual(["v1 hello\n", "v2 hello\n"]);
	}, 60_000);

	test("a failing pre-deploy command stops the rollout; its log never shows a secret", async () => {
		await t.setEnv(web, "TOKEN", SECRET, { isSecret: true });
		await t.setSpec(web, {
			...page("v4"),
			preDeploy: {
				command: ["sh", "-c", "echo migrating with $TOKEN; exit 3"],
				timeoutSeconds: 30,
			},
		});
		const d = await t.deploy(web);
		expect(d).toMatchObject({
			status: "failed",
			error: "pre-deploy exited with 3",
		});
		expect(d.log).toContain("migrating with ");
		expect(d.log).not.toContain(SECRET);
		expect(await liveDeployment(web)).toBe(v2);
		expect(await get()).toBe("v2 hello\n");
	}, 60_000);

	test("cancelling during the pre-deploy command kills it and leaves the service alone", async () => {
		await t.setSpec(web, {
			...page("v5"),
			preDeploy: { command: ["sleep", "300"], timeoutSeconds: 600 },
		});
		const jobs = () =>
			docker("service", "ls", "--format", "{{.Name}}")
				.split("\n")
				.filter((n) => n.startsWith(t.prefix) && n.endsWith("-pre"));
		const cancelled = await t.queue(web);
		await until("the job runs", () => jobs().length > 0);
		await t.db
			.update(deployment)
			.set({ status: "cancelled", finishedAt: new Date() })
			.where(eq(deployment.id, cancelled));
		await t.ctx.bus.publish("deployment.cancelled", t.orgId, {
			type: "deployment",
			id: cancelled,
		});
		await until("the job is gone", () => jobs().length === 0, 10_000);
		expect((await t.row(cancelled)).status).toBe("cancelled");
		expect(await liveDeployment(web)).toBe(v2);
	}, 60_000);

	test("of several queued deployments only the newest runs", async () => {
		await t.setSpec(web, page("v6"));
		const queued = await t.db
			.insert(deployment)
			.values(
				[3, 2].map((s) => ({
					serviceId: web,
					trigger: "api" as const,
					createdAt: new Date(Date.now() - s * 1000),
				})),
			)
			.returning();
		const newest = await t.deploy(web);
		expect(newest.status).toBe("healthy");
		for (const old of queued)
			expect(await t.row(old.id)).toMatchObject({
				status: "superseded",
				supersededBy: newest.id,
			});
		expect(await get()).toBe("v6 hello\n");
	}, 60_000);

	test("a deployment stranded mid-build fails, and a post-deploy failure only warns", async () => {
		const stranded = await t.queue(web, { status: "building" });
		expect(await t.finished(stranded)).toMatchObject({
			status: "failed",
			error: "interrupted: the worker stopped during building",
		});
		await t.setSpec(web, {
			...page("v7"),
			postDeploy: { command: ["false"], timeoutSeconds: 30 },
		});
		expect(await t.deploy(web)).toMatchObject({
			status: "healthy",
			warning: "post-deploy exited with 1",
		});

		const archive = (archivedAt: Date | null) =>
			t.db
				.update(project)
				.set({ archivedAt })
				.where(eq(project.id, t.projectId));
		await archive(new Date());
		expect(await t.deploy(web)).toMatchObject({
			status: "failed",
			error: "the project is archived; unarchive it to deploy",
		});
		await archive(null);
	}, 60_000);

	test.concurrent("a version that never gets healthy fails and the old one keeps serving", async () => {
		const app = await t.addService(page("good", 3));
		const good = await t.deploy(app);
		await t.setSpec(app, {
			...page("bad", 3),
			healthcheck: { type: "command", command: ["false"] },
		});
		const d = await t.deploy(app);
		expect(d.status).toBe("failed");
		expect(d.error).toStartWith("rolled back");
		expect(await get(3)).toBe("good \n");
		expect(await liveDeployment(app)).toBe(good.id);

		// A worker that died before writing that down comes to the same end, without trying it again.
		const version = (await t.live(app)).Version.Index;
		await t.db
			.update(deployment)
			.set({ status: "deploying", error: null, finishedAt: null })
			.where(eq(deployment.id, d.id));
		await t.ctx.bus.publish(
			"deployment.queued",
			t.orgId,
			{ type: "deployment", id: d.id },
			{ serviceId: app },
		);
		const resumed = await t.finished(d.id);
		expect(resumed.status).toBe("failed");
		expect(resumed.error).toStartWith("rolled back");
		expect((await t.live(app)).Version.Index).toBe(version);
	}, 60_000);

	test.concurrent("a service scaled to zero deploys, and so does its next version", async () => {
		const app = await t.addService(webApp({ replicas: 0 }));
		expect(await t.deploy(app)).toMatchObject({ status: "healthy" });
		const next = await t.deploy(app);
		expect(next).toMatchObject({ status: "healthy", error: null });
		expect(await liveDeployment(app)).toBe(next.id);
	}, 60_000);

	test.concurrent.each([
		["cannot start", ["/missing"]],
		["exits at once", ["sh", "-c", "exit 4"]],
		["exits after a moment", ["sh", "-c", "sleep 2; exit 4"]],
		["finishes instead of staying up", ["sh", "-c", "sleep 1"]],
	])(
		"a first deployment whose container %s fails with the reason",
		async (_, command) => {
			const app = await t.addService(webApp({ command }));
			expect(await t.deploy(app)).toMatchObject({
				status: "failed",
				error: expect.stringContaining("tasks keep failing"),
			});
		},
		60_000,
	);

	test.concurrent("a container that is meant to run once and end counts as deployed", async () => {
		const app = await t.addService(
			webApp({ command: ["sh", "-c", "sleep 1"], restart: "on-failure" }),
		);
		expect(await t.deploy(app)).toMatchObject({ status: "healthy" });
	}, 60_000);

	test.concurrent("a database keeps its data when it is deployed again", async () => {
		const db = await addPostgres(t, "18");
		await psql(t, db, "create table kept as select 42 as n");
		expect((await t.deploy(db)).status).toBe("healthy");
		await until("the new task", async () => {
			const [task] = await t.ctx.docker.tasks.list({
				service: [(await t.live(db)).Spec.Name],
				"desired-state": ["running"],
			});
			return task?.Status.State === "running";
		});
		expect(await psql(t, db, "select n from kept")).toBe("42");
	}, 60_000);

	test.concurrent("a storage service starts with its minted credentials", async () => {
		const storage = await t.addService({
			...{ kind: "storage", engine: "minio", resources: {} },
		});
		await t.setEnv(storage, "STORAGE_ACCESS_KEY_ID", "test-access");
		await t.setEnv(storage, "STORAGE_SECRET_ACCESS_KEY", SECRET);
		const d = await t.deploy(storage);
		expect(d).toMatchObject({ status: "healthy", error: null });
		expect(d.log).not.toContain(SECRET);
	}, 60_000);

	test.concurrent("a container gets the user, host folder and UDP port it was given, on this node", async () => {
		const folder = join(realpathSync(t.workDir), "host-folder");
		mkdirSync(folder);
		chmodSync(folder, 0o777);
		const udp = port + 2;
		const app = await t.addService(
			webApp({
				command: ["sh", "-c", "id -u > /data/uid; exec sleep 1000"],
				ports: [
					{ target: 9999, published: udp, protocol: "udp", mode: "host" },
				],
				mounts: [{ kind: "bind", hostPath: folder, target: "/data" }],
				...{ user: "845:845", capAdd: ["NET_BIND_SERVICE"] },
				...{ capDrop: ["MKNOD"], restart: "on-failure" },
			}),
		);
		expect((await t.deploy(app)).status).toBe("healthy");
		expect(await Bun.file(join(folder, "uid")).text()).toBe("845\n");
		const { TaskTemplate, EndpointSpec } = (await t.live(app)).Spec;
		expect(TaskTemplate).toMatchObject({
			ContainerSpec: {
				CapabilityAdd: ["CAP_NET_BIND_SERVICE"],
				CapabilityDrop: ["CAP_MKNOD"],
			},
			RestartPolicy: { Condition: "on-failure" },
			Placement: {
				Constraints: [
					`node.id==${docker("info", "--format", "{{.Swarm.NodeID}}")}`,
				],
			},
		});
		expect(EndpointSpec?.Ports).toMatchObject([
			{ Protocol: "udp", TargetPort: 9999, PublishedPort: udp },
		]);
	}, 60_000);

	test.concurrent("an adopted volume keeps its data and is never recreated empty", async () => {
		const volume = `${t.prefix}adopted`;
		docker("volume", "create", volume);
		docker(
			...["run", "--rm", "--name", `${t.prefix}seed`, "-v", `${volume}:/d`],
			...[BUSYBOX, "sh", "-c", "echo kept > /d/index.html"],
		);
		const adopt = async (volumeName: string) => {
			const serviceId = await t.addService(
				webApp({ command: ["httpd", "-f", "-p", "8080", "-h", "/data"] }),
			);
			const ownerId = id(
				await t.db
					.insert(mount)
					.values({
						serviceId,
						kind: "volume",
						target: "/data",
						volumeName: "data",
					})
					.returning(),
			);
			await t.db
				.insert(adoptedVolume)
				.values({ volumeName, ownerId, serviceId, source: "dokploy" });
			return serviceId;
		};
		const kept = await adopt(volume);
		expect((await t.deploy(kept)).status).toBe("healthy");
		expect(
			(await t.live(kept)).Spec.TaskTemplate.ContainerSpec.Mounts,
		).toMatchObject([{ Source: volume, Target: "/data" }]);

		const gone = await t.deploy(await adopt(`${t.prefix}gone`));
		expect(gone.status).toBe("failed");
		expect(gone.error).toContain("does not exist");
	}, 60_000);

	test.concurrent("git builds are immutable: a rollback serves the earlier image without a build", async () => {
		// Records buildctl's argv, then runs the real client next to the worker's BuildKit.
		const argv = join(t.workDir, "argv");
		t.ctx.cfg.LS_BUILDCTL = [
			...["sh", "-c", `printf '%s\\n' "$@" >> '${argv}'; exec docker run "$@"`],
			...["sh", "--rm", "-i", "--name", `${t.prefix}buildctl`, "-e", "TOKEN"],
			...["--network", `${t.prefix}control`, "-v", `${t.workDir}:${t.workDir}`],
			...["--entrypoint", "buildctl", "moby/buildkit:v0.34.1"],
		];
		const repo = join(t.workDir, "repo");
		mkdirSync(repo);
		docker("create", "--name", `${t.prefix}bb`, BUSYBOX);
		docker("export", "-o", join(repo, "rootfs.tar"), `${t.prefix}bb`);
		// FROM scratch: no pull. Without /bin/sh the default healthcheck cannot run.
		await Bun.write(
			join(repo, "Dockerfile"),
			`FROM scratch
ADD rootfs.tar /
COPY index.html /www/index.html
RUN --mount=type=secret,id=TOKEN test "$(cat /run/secrets/TOKEN | wc -c)" = ${SECRET.length}
RUN ["/bin/busybox", "rm", "/bin/sh"]
CMD ["httpd", "-f", "-p", "8080", "-h", "/www"]
`,
		);
		const commit = async (body: string) => {
			await Bun.write(join(repo, "index.html"), body);
			git(repo, "add", ".");
			git(repo, "commit", "-qm", body);
			return git(repo, "rev-parse", "HEAD");
		};
		git(repo, "init", "-qb", "main");
		const gitPort = port + 1;
		const app = await t.addService(
			webApp({
				source: {
					type: "git",
					repository: `file://${repo}`,
					branch: "main",
					path: "/",
				},
				build: {
					type: "dockerfile",
					dockerfilePath: "Dockerfile",
					context: ".",
				},
				command: undefined,
				ports: [
					{
						target: 8080,
						published: gitPort,
						protocol: "tcp",
						mode: "ingress",
					},
				],
			}),
		);
		await t.setEnv(app, "TOKEN", SECRET, {
			isSecret: true,
			isBuildTime: true,
		});
		const body = async () =>
			(await fetch(`http://127.0.0.1:${gitPort}/`)).text();

		const store = `${t.prefix}registry`;
		docker(
			...["run", "-d", "--rm", "--name", store, "-p", "127.0.0.1::5000"],
			"registry:3.0.0",
		);
		const host = docker("port", store, "5000");
		await t.db.insert(registry).values({
			...{ organizationId: t.orgId, kind: "generic" },
			...{ url: `http://${host}`, isDefault: true },
		});

		const sha = await commit("one");
		const one = await t.deploy(app);
		expect(one).toMatchObject({ status: "healthy", commitSha: sha });
		expect(one.log).toContain("no /bin/sh");
		expect(one.imageRef).toStartWith(`${host}/`);
		expect(one.imageRef).toEndWith(`:${one.id}`);
		// The snapshot kept for later comparisons holds every value the service runs with.
		expect(one.specSnapshotEncrypted).not.toContain(SECRET);
		expect(await body()).toBe("one");
		await commit("two");
		const two = await t.deploy(app);
		expect(two.status).toBe("healthy");
		expect(await body()).toBe("two");

		const back = await t.deploy(app, {
			trigger: "rollback",
			imageRef: one.imageRef,
			commitSha: one.commitSha,
		});
		expect(back).toMatchObject({ status: "healthy", imageRef: one.imageRef });
		expect(await body()).toBe("one");
		expect(back.log).not.toContain("==> building");
		const repository = one.imageRef?.slice(host.length + 1, -one.id.length - 1);
		const { tags } = (await (
			await fetch(`http://${host}/v2/${repository}/tags/list`)
		).json()) as { tags: string[] };
		expect(tags.sort()).toEqual([one.id, two.id].sort());

		expect(await Bun.file(argv).text()).toContain("id=TOKEN,env=TOKEN");
		for (const text of [await Bun.file(argv).text(), one.log, two.log])
			expect(text).not.toContain(SECRET);
	}, 180_000);

	test("a rollout interrupted by a worker shutdown is finished by the next worker", async () => {
		const slow = await testWorker("res", { swarm: true });
		try {
			const app = await slow.addService(
				webApp({
					command: ["sh", "-c", "sleep 3; touch /tmp/ok; exec sleep 1000"],
					healthcheck: { type: "command", command: ["test", "-f", "/tmp/ok"] },
				}),
			);
			const d = await slow.queue(app);
			const w1 = await startWorker(slow.ctx.cfg);
			await until("the service exists", () =>
				slow.live(app).catch(() => undefined),
			);
			// Swarm owns it by now: too late to cancel.
			expect(cancelRunning(d)).toBe(false);
			await w1.stop();
			expect((await slow.row(d)).status).toBe("deploying");
			const w2 = await startWorker(slow.ctx.cfg);
			try {
				expect((await slow.finished(d)).status).toBe("healthy");
			} finally {
				await w2.stop();
			}
		} finally {
			await slow.stop();
		}
	}, 90_000);
});
