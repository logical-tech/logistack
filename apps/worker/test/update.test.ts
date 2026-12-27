import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	test,
} from "bun:test";
import { chmodSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { instanceSettings, instanceUpdate } from "@logistack/db";
import { createDockerClient } from "@logistack/docker";
import { Worker } from "bullmq";
import { eq, sql } from "drizzle-orm";
import { drain, resume } from "../src/drain.ts";
import {
	checkForUpdate,
	migrate,
	notifyOutcome,
	stackTargets,
	startQueuedUpdates,
} from "../src/instance-update.ts";
import { redisConnection } from "../src/queues.ts";
import {
	runUpdate,
	type UpdateGate,
	type UpdateReport,
} from "../src/update.ts";
import {
	docker,
	hasSwarm,
	id,
	type TestWorker,
	testWorker,
	until,
} from "./harness.ts";

const STEPS = ["logistack-api", "logistack-agent", "caddy", "logistack-worker"];

describe.skipIf(!hasSwarm)("instance update", () => {
	let t: TestWorker;
	let journal: string[] = [];
	const report: UpdateReport = {
		step: async (step, state) => void journal.push(`${step} ${state}`),
		line: async () => {},
	};
	const out = () => join(t.workDir, "out");
	const ref = (tag: string) => `localhost/${t.prefix}app:${tag}`;
	const name = (step: string) => `${t.prefix}stack_${step}`;
	const targets = (tag: (step: string) => string) =>
		stackTargets(t.ctx.cfg, "9").map((x) => ({
			...x,
			image: ref(tag(x.step)),
		}));
	const live = async (step: string) => {
		const s = await t.ctx.docker.services.inspect(name(step));
		return {
			...{ version: s.Version.Index, mode: s.Spec.Mode },
			container: s.Spec.TaskTemplate.ContainerSpec,
		};
	};
	const running = async () =>
		Promise.all(
			STEPS.map(async (s) => (await live(s)).container.Image.split(/[:@]/)[1]),
		);
	const gate = (o: Partial<UpdateGate> = {}): UpdateGate => ({
		drain: async () => ({ ok: true }),
		migrate: async () => ({ ok: true }),
		resume: async () => void journal.push("resumed"),
		...o,
	});
	const update = (tag: (step: string) => string, g = gate()) => {
		journal = [];
		const o = { local: true, timeoutMs: 20_000, pollMs: 200 };
		// Not the harness's client: it cuts every monitor to 1.5 s.
		const client = createDockerClient({ socketPath: t.ctx.cfg.DOCKER_SOCKET });
		// A loaded machine: Swarm starts the update between the reads that judge it.
		const { list } = client.tasks;
		client.tasks.list = async (...args) => {
			await Bun.sleep(400);
			return list(...args);
		};
		return runUpdate(client, targets(tag), report, o, g);
	};

	beforeAll(async () => {
		t = await testWorker("ins", {
			...{ swarm: true, env: { LS_UPDATE_TIMEOUT_MS: "20000" } },
		});
		mkdirSync(out());
		// Stands in for the images' own `bun`: records what it was asked to run.
		const bun = join(t.workDir, "bun");
		await Bun.write(
			bun,
			'#!/bin/sh\necho "$* secret=$SECRET" >> /out/ran\nif [ -f /out/fail ]; then echo no such column; exit 3; fi\n',
		);
		chmodSync(bun, 0o755);
		for (const image of ["busybox:1.37", "alpine:3.22"])
			if (Bun.spawnSync(["docker", "image", "inspect", image]).exitCode)
				docker("pull", "-q", image);
		for (const [tag, image] of [
			...[
				["1", "busybox:1.37"],
				["2", "busybox:1.37"],
				["broken", "alpine:3.22"],
			],
		] as const)
			docker("tag", image as string, ref(tag as string));
		for (const step of STEPS)
			docker(
				...["service", "create", "-d", "--no-resolve-image", "--name"],
				...[name(step), "--label", `logistack.test=${t.tag}`],
				...["--no-healthcheck", "--init", "--env", "SECRET=s3cret"],
				...["--mount", `type=bind,src=${bun},dst=/usr/bin/bun`],
				...["--mount", `type=bind,src=${out()},dst=/out`],
				...["--replicas", step === "logistack-api" ? "2" : "1"],
				...["--update-parallelism", "0", "--rollback-parallelism", "0"],
				...["--stop-grace-period", "1s", "--restart-delay", "1s"],
				// The one that breaks: a slow machine may report its exit seconds after its start.
				...["--update-monitor", step === "caddy" ? "5s" : "1s"],
				...["--update-failure-action", "rollback"],
				...["--rollback-monitor", "1s"],
				...[ref("1"), "sh", "-c"],
				"[ -f /etc/alpine-release ] && exit 1; exec sleep 3600",
			);
	}, 60_000);
	afterEach(() => rmSync(join(out(), "ran"), { force: true }));
	afterAll(() => t?.stop(), 60_000);

	test("nothing changes when an image is missing, jobs do not finish or the migration fails", async () => {
		const before = await Promise.all(STEPS.map(live));
		const missing = await update((s) => (s === "caddy" ? "none" : "2"));
		expect(missing).toMatchObject({
			...{ ok: false, error: expect.stringContaining(ref("none")) },
		});
		expect(journal).toEqual(["pull running", "pull failed"]);

		const no = async () => ({ ok: false as const, error: "no" });
		expect(await update(() => "2", gate({ drain: no }))).toEqual(await no());
		expect(journal.slice(2)).toEqual([
			...["drain running", "drain failed", "resumed"],
		]);
		const boom = async () => {
			throw new Error("boom");
		};
		expect(await update(() => "2", gate({ migrate: boom }))).toEqual({
			...{ ok: false, error: "boom" },
		});
		expect(journal.slice(-3)).toEqual([
			...["migrate running", "migrate failed", "resumed"],
		]);
		expect(await Promise.all(STEPS.map(live))).toEqual(before);
	});

	test("a service that does not start puts back every one already changed and stops there", async () => {
		const r = await update((s) => (s === "caddy" ? "broken" : "2"));
		expect(r).toMatchObject({
			ok: false,
			error: expect.stringMatching(
				/^caddy did not become healthy .* Rolled back logistack-agent, logistack-api\.$/s,
			),
		});
		expect(await running()).toEqual(["1", "1", "1", "1"]);
		expect(journal.slice(-9)).toEqual([
			...["logistack-api running", "logistack-api done"],
			...["logistack-agent running", "logistack-agent done"],
			...["caddy running", "caddy failed"],
			...["logistack-agent rolled_back", "logistack-api rolled_back"],
			"resumed",
		]);
	}, 90_000);

	test("migrates before any new code serves, replaces the worker last, and a second run changes nothing", async () => {
		const seen: unknown[] = [];
		const migrating = gate({
			migrate: async (image) => {
				seen.push(image, await running());
				return { ok: true };
			},
		});
		expect(await update(() => "2", migrating)).toEqual({ ok: true });
		// The engine may know the image's digest, and then pins it.
		expect(seen).toEqual([
			...[expect.stringContaining(ref("2")), ["1", "1", "1", "1"]],
		]);
		expect(journal).toEqual([
			...["pull running", "pull done", "drain running"],
			...["drain done", "migrate running", "migrate done"],
			...STEPS.flatMap((s) => [`${s} running`, `${s} done`]),
			"resumed",
		]);
		expect(await running()).toEqual(["2", "2", "2", "2"]);
		const api = await live("logistack-api");
		expect(api.mode).toEqual({ Replicated: { Replicas: 2 } });
		// Older stacks switched the check off; the image's own applies from now on.
		expect(api.container.Healthcheck).toBeUndefined();

		const before = await Promise.all(STEPS.map(live));
		expect(await update(() => "2")).toEqual({ ok: true });
		expect(await Promise.all(STEPS.map(live))).toEqual(before);

		// A service at zero replicas has no task to wait for.
		docker("service", "scale", "-d", `${name("caddy")}=0`);
		expect(await update((s) => (s === "caddy" ? "1" : "2"))).toEqual({
			ok: true,
		});
		expect(await running()).toEqual(["2", "2", "1", "2"]);
	}, 90_000);

	test("the migration job runs the new image with the api's secrets, and its failure is reported", async () => {
		const run = () => migrate(t.ctx, t.ctx.docker, "upd_one", ref("2"), report);
		expect(await run()).toEqual({ ok: true });
		const ran = () => Bun.file(join(out(), "ran")).text();
		expect(await ran()).toBe("install/migrate.ts secret=s3cret\n");
		await Bun.write(join(out(), "fail"), "");
		expect(await run()).toMatchObject({
			ok: false,
			error: expect.stringMatching(/no such column\nNo service was changed\.$/),
		});
		rmSync(join(out(), "fail"));
	}, 30_000);

	test("drain waits for running jobs and keeps new ones queued until resume", async () => {
		const { queues } = t.ctx;
		let finish = () => {};
		const ran: string[] = [];
		const worker = new Worker(
			"deploy",
			async (job) => {
				ran.push(job.name);
				if (job.name === "one") await new Promise<void>((r) => (finish = r));
			},
			{ connection: redisConnection(t.ctx.cfg.REDIS_URL), concurrency: 5 },
		);
		try {
			await queues.deploy.add("one", {} as never);
			await until("the job starts", () => ran.length);
			const o = { timeoutMs: 100, pollMs: 50 };
			expect(await drain(queues, report, o)).toMatchObject({
				...{ ok: false, error: expect.stringContaining("1 deployment.") },
			});
			await queues.deploy.add("two", {} as never);
			const drained = drain(queues, report, { timeoutMs: 5_000, pollMs: 50 });
			finish();
			expect(await drained).toEqual({ ok: true });
			for (const q of [queues.deploy, queues.backup, queues.migration])
				expect(await q.isPaused()).toBe(true);
			await Bun.sleep(300);
			expect(ran).toEqual(["one"]);

			// With no update active, the next tick lets the jobs go on.
			await startQueuedUpdates(t.ctx);
			await until("the second job", () => ran.length === 2);
			for (const q of [queues.deploy, queues.backup, queues.migration])
				expect(await q.isPaused()).toBe(false);
		} finally {
			await worker.close();
		}
	});

	test("a queued run starts one updater, a dead one is failed, jobs stay paused while one runs", async () => {
		const add = async () =>
			id(
				await t.db
					.insert(instanceUpdate)
					.values({ fromVersion: "1", toVersion: "2" })
					.returning(),
			);
		const row = async (runId: string) =>
			(
				await t.db
					.select()
					.from(instanceUpdate)
					.where(eq(instanceUpdate.id, runId))
			)[0];
		const updaters = () =>
			docker("service", "ls", "--format", "{{.Name}}")
				.split("\n")
				.filter(
					(s) =>
						s.startsWith(`${t.prefix}ls-update-upd`) ||
						s.startsWith(`${t.prefix}ls-update-`),
				);
		const first = await add();
		await t.ctx.queues.deploy.pause();
		await Promise.all([startQueuedUpdates(t.ctx), startQueuedUpdates(t.ctx)]);
		expect(await row(first)).toMatchObject({
			state: "running",
			steps: { pull: "pending", migrate: "pending", caddy: "pending" },
		});
		expect(updaters()).toHaveLength(1);
		expect(await t.ctx.queues.deploy.isPaused()).toBe(true);
		await until("the updater ran", () => existsSync(join(out(), "ran")));
		expect(await Bun.file(join(out(), "ran")).text()).toBe(
			`apps/worker/src/update-runner.ts ${first} secret=s3cret\n`,
		);

		const quiet = (minutes: number) =>
			t.db.execute(
				sql`update instance_update set updated_at = now() - make_interval(mins => ${minutes}) where id = ${first}`,
			);
		await quiet(25);
		await startQueuedUpdates(t.ctx);
		expect((await row(first))?.state).toBe("running");
		await quiet(31);
		await startQueuedUpdates(t.ctx);
		expect(await row(first)).toMatchObject({
			...{ state: "failed", error: "the updater stopped reporting" },
		});
		await resume(t.ctx.queues);

		// The next run replaces the finished updater of the last one.
		const second = await add();
		await startQueuedUpdates(t.ctx);
		expect(updaters()).toEqual([
			`${t.prefix}ls-update-${second.slice(second.indexOf("_") + 1)}`,
		]);
	}, 30_000);

	test("a run whose updater cannot be started fails with the reason", async () => {
		await t.db.delete(instanceUpdate);
		const runId = id(
			await t.db
				.insert(instanceUpdate)
				.values({ fromVersion: "1", toVersion: "2" })
				.returning(),
		);
		const cfg = { ...t.ctx.cfg, LS_STACK_NAME: `${t.prefix}nothing` };
		await startQueuedUpdates({ ...t.ctx, cfg });
		const [row] = await t.db
			.select()
			.from(instanceUpdate)
			.where(eq(instanceUpdate.id, runId));
		expect(row).toMatchObject({
			state: "failed",
			error: expect.stringContaining("could not start the updater"),
		});
	});

	test("a newer release is announced once to every organization, only when checks are on", async () => {
		const other = await t.addOrg("Other");
		const seen: string[] = [];
		t.ctx.bus.onEvent((e) => {
			if (e.type.startsWith("instance."))
				seen.push(`${e.type} ${e.organizationId} ${e.payload.version}`);
		});
		let tags = ["v1.0.0"];
		const deps = {
			fetch: async () =>
				Response.json(
					tags.map((tag_name) => ({
						...{ tag_name, name: tag_name, body: "", draft: false },
						...{ prerelease: false, published_at: null },
						html_url: "https://example.test/release",
					})),
				),
		};
		const check = async () => {
			seen.length = 0;
			await checkForUpdate(t.ctx, deps);
			await t.ctx.bus.publish("instance.update_failed", "end", {
				...{ type: "instance", id: "end" },
			});
			await until("the last event", () => seen.at(-1)?.includes(" end "));
			return seen.slice(0, -1).sort();
		};
		t.ctx.cfg.LOGISTACK_VERSION = "1.0.0";
		await t.db.insert(instanceSettings).values({ autoCheckUpdates: false });
		tags = ["v1.0.0", "v1.1.0"];
		expect(await check()).toEqual([]);
		await t.db.update(instanceSettings).set({ autoCheckUpdates: true });
		tags = ["v1.0.0"];
		expect(await check()).toEqual([]);
		tags = ["v1.0.0", "v1.1.0"];
		const announced = [t.orgId, other.orgId]
			.map((o) => `instance.update_available ${o} 1.1.0`)
			.sort();
		expect(await check()).toEqual(announced);
		expect(await check()).toEqual([]);

		const told: unknown[] = [];
		await notifyOutcome(
			t.db,
			{
				publish: async (type, org, _resource, payload) =>
					void told.push({ type, org, ...payload }),
			},
			{ id: "upd_1", fromVersion: "1.0.0", toVersion: "1.1.0" },
			{ ok: false, error: "caddy did not start" },
			"https://panel.example.test/",
		);
		expect(told).toHaveLength(2);
		for (const org of [t.orgId, other.orgId])
			expect(told).toContainEqual(
				expect.objectContaining({
					...{ type: "instance.update_failed", org, current: "1.0.0" },
					message: "Still on 1.0.0: caddy did not start",
					url: "https://panel.example.test/settings/updates",
				}),
			);
	});
});
