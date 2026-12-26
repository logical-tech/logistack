import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { PreviewInfo, ServiceSpec } from "@logistack/contracts";
import { orgNetworkName } from "@logistack/core";
import {
	domain,
	environment,
	mount,
	node,
	service,
	serviceAutoscale,
	serviceStatus,
} from "@logistack/db";
import { managedLabels } from "@logistack/docker";
import { eq } from "drizzle-orm";
import { desiredSpec, reattachOrgNetworks } from "../src/apply.ts";
import { locateTask } from "../src/backups.ts";
import { envNetworkName, loadService } from "../src/load.ts";
import { expirePreviews } from "../src/previews.ts";
import { reconcilePass, sweepOrphans } from "../src/reconcile.ts";
import {
	BUSYBOX,
	docker,
	hasSwarm,
	id,
	type TestWorker,
	testWorker,
	until,
	webApp,
} from "./harness.ts";

const MINUTE = 60_000;

describe.skipIf(!hasSwarm)("reconciler", () => {
	let t: TestWorker;

	const live = async (serviceId: string) => {
		const s = await t.live(serviceId);
		const mode = s.Spec.Mode;
		return {
			version: s.Version.Index,
			replicas: mode && "Replicated" in mode ? mode.Replicated.Replicas : null,
			labels: s.Spec.Labels ?? {},
			networks: (s.Spec.TaskTemplate.Networks ?? []).map((n) => n.Target),
		};
	};
	const deployed = async (more: Partial<typeof service.$inferInsert> = {}) => {
		const serviceId = await t.addService(webApp(), more);
		expect(await t.deploy(serviceId)).toMatchObject({ status: "healthy" });
		return serviceId;
	};
	const addVolume = async (serviceId: string) =>
		id(
			await t.db
				.insert(mount)
				.values({
					...{ serviceId, kind: "volume", target: "/data" },
					volumeName: "data",
				})
				.returning(),
		);
	const ours = (kind: string) =>
		docker(kind, "ls", "--format", "{{.Name}}")
			.split("\n")
			.filter((n) => n.startsWith(t.prefix));

	beforeAll(async () => {
		t = await testWorker("rec", { swarm: true });
		// Stands in for the proxy: organizations' ingress networks are attached to this service.
		docker(
			...["service", "create", "-d", "--name", t.ctx.cfg.LS_CADDY_SERVICE],
			...["--network", t.ctx.cfg.LS_INGRESS_NETWORK, "--no-resolve-image"],
			...["--label", `logistack.test=${t.tag}`, "--stop-grace-period", "1s"],
			...[BUSYBOX, "sleep", "10000"],
		);
	}, 60_000);
	afterAll(() => t?.stop(), 60_000);

	test("repairs drift once, recreates a lost service and changes nothing that is right", async () => {
		const app = await deployed();
		const before = await live(app);
		const both = [reconcilePass(t.ctx), reconcilePass(t.ctx)];
		expect((await Promise.all(both)).sort()).toEqual([false, true]);
		await reconcilePass(t.ctx);
		expect((await live(app)).version).toBe(before.version);

		const name = `${t.prefix}${(await t.live(app)).Spec.Name.slice(t.prefix.length)}`;
		docker(
			...["service", "update", "-d", "--replicas", "0"],
			...["--label-rm", "logistack.org", name],
		);
		await t.ctx.bus.redis.set(`ls:backup:paused:${app}`, "run");
		await reconcilePass(t.ctx);
		expect((await live(app)).replicas).toBe(0);
		await t.ctx.bus.redis.del(`ls:backup:paused:${app}`);
		await reconcilePass(t.ctx);
		const repaired = await live(app);
		expect(repaired).toMatchObject({ replicas: 1, labels: before.labels });
		await reconcilePass(t.ctx);
		expect((await live(app)).version).toBe(repaired.version);

		// What was deployed comes back, not what was edited since.
		docker("service", "rm", name);
		await reconcilePass(t.ctx);
		expect(await live(app)).toMatchObject({
			replicas: 1,
			labels: before.labels,
		});

		// The autoscaler's count wins for as long as it is on.
		await t.db.insert(serviceAutoscale).values({
			...{ serviceId: app, enabled: true, replicas: 2 },
			...{ minReplicas: 1, maxReplicas: 3 },
			...{ behavior: "balanced", targetCpu: 60 },
		});
		await reconcilePass(t.ctx);
		expect((await live(app)).replicas).toBe(2);
		await t.db.update(serviceAutoscale).set({ enabled: false });
		await reconcilePass(t.ctx);
		expect((await live(app)).replicas).toBe(1);

		await t.db
			.update(service)
			.set({ desiredState: "stopped" })
			.where(eq(service.id, app));
		await reconcilePass(t.ctx);
		expect((await live(app)).replicas).toBe(0);
	}, 60_000);

	test("a crash loop is announced once with its reason, and ends when the service is stopped", async () => {
		const events: unknown[] = [];
		t.ctx.bus.onEvent((e) => {
			if (e.type === "service.crash_loop") events.push(e.payload);
		});
		const app = await deployed();
		await t.setSpec(app, {
			...webApp(),
			command: ["sh", "-c", "sleep 2; exit 7"],
		});
		docker("service", "rm", (await t.live(app)).Spec.Name);
		await until("the loop is seen", async () => {
			await reconcilePass(t.ctx);
			return events.length > 0;
		});
		await reconcilePass(t.ctx);
		await t.db
			.update(service)
			.set({ desiredState: "stopped" })
			.where(eq(service.id, app));
		await reconcilePass(t.ctx);
		await until("the end is seen", () => events.length > 1);
		expect(events).toMatchObject([
			{ state: "firing", exitCode: 7 },
			{ state: "resolved" },
		]);
		const [status] = await t.db
			.select()
			.from(serviceStatus)
			.where(eq(serviceStatus.serviceId, app));
		expect(status).toMatchObject({ observed: "stopped", crashLoop: null });
	}, 60_000);

	test("removes only what it manages and no row explains, after a grace period, never a volume with data", async () => {
		const app = await deployed();
		const doomed = await t.addService(webApp());
		const volume = await addVolume(doomed);
		expect((await t.deploy(doomed)).status).toBe("healthy");
		const doomedName = (await t.live(doomed)).Spec.Name;
		const [kept] = ours("volume");
		expect(kept?.toLowerCase()).toContain(volume.slice(4, 12).toLowerCase());

		// Everything a managed service carries, except the mark that says it is ours to remove.
		const foreign = `${t.prefix}foreign`;
		docker(
			...["service", "create", "-d", "--name", foreign, "--no-resolve-image"],
			...["--label", `logistack.test=${t.tag}`],
			...["--label", "logistack.kind=service"],
			...["--label", "logistack.resource=svc_gone", BUSYBOX, "sleep", "1000"],
		);
		docker(
			...["network", "create", "-d", "overlay"],
			...["--label", `logistack.test=${t.tag}`],
			...["--label", "logistack.kind=network"],
			...["--label", "logistack.resource=env_gone", `${foreign}-net`],
		);
		const secret = async (name: string, resource: string) => {
			await t.ctx.docker.secrets.create({
				Name: `${t.prefix}${name}`,
				Labels: {
					...managedLabels({ resource, kind: "secret", org: t.orgId }),
					"logistack.test": t.tag,
				},
				Data: "x",
			});
			return `${t.prefix}${name}`;
		};
		// An older version of the app's file, and the one it runs with.
		const stale = await secret("stale", app);
		const used = await secret("used", app);
		docker(
			...["service", "update", "-d", "--no-resolve-image", "--secret-add"],
			...[used, (await t.live(app)).Spec.Name],
		);
		await t.db.delete(service).where(eq(service.id, doomed));

		const now = Date.now();
		expect(await sweepOrphans(t.ctx, now)).toEqual([]);
		expect(await sweepOrphans(t.ctx, now + 9 * MINUTE)).toEqual([]);
		expect((await sweepOrphans(t.ctx, now + 11 * MINUTE)).sort()).toEqual([
			`file:${stale}`,
			`service:${doomedName}`,
		]);
		expect(ours("secret")).toEqual([used]);
		// While its container stops, Docker itself refuses to remove the volume.
		await until("the volume is unused", () =>
			docker("volume", "ls", "-q", "--filter", "dangling=true")
				.split("\n")
				.includes(kept as string),
		);
		await sweepOrphans(t.ctx, now + 60 * MINUTE);
		await sweepOrphans(t.ctx, now + 90 * MINUTE);
		expect(ours("service")).toContain(foreign);
		expect(ours("network")).toContain(`${foreign}-net`);
		expect(ours("volume")).toEqual([kept as string]);
		expect((await live(app)).replicas).toBe(1);
	}, 60_000);

	test("an expired preview goes with its volume; one still in use stays", async () => {
		const preview = async (slug: string, days: number) => {
			const environmentId = id(
				await t.db
					.insert(environment)
					.values({
						...{ projectId: t.projectId, name: slug, slug },
						kind: "preview",
						preview: {
							expiresAt: new Date(Date.now() + days * 86_400_000).toISOString(),
						} as PreviewInfo,
					})
					.returning(),
			);
			const serviceId = await t.addService(webApp(), { environmentId });
			await addVolume(serviceId);
			const before = ours("volume");
			expect(await t.deploy(serviceId)).toMatchObject({
				...{ status: "healthy", error: null },
			});
			const volume = ours("volume").find((v) => !before.includes(v));
			return { environmentId, serviceId, volume };
		};
		const old = await preview("pr-1", -1);
		const current = await preview("pr-2", 1);
		const oldName = (await t.live(old.serviceId)).Spec.Name;

		expect(await expirePreviews(t.ctx)).toEqual([old.environmentId]);
		const later = Date.now() + 11 * MINUTE;
		await sweepOrphans(t.ctx);
		await until("the preview is gone", async () => {
			await sweepOrphans(t.ctx, later);
			return !ours("volume").includes(old.volume as string);
		});
		expect(ours("service")).not.toContain(oldName);
		expect(ours("volume")).toContain(current.volume as string);
		expect((await live(current.serviceId)).replicas).toBe(1);
	}, 60_000);

	test("the proxy reaches every organization's public service; the organizations do not reach each other", async () => {
		const other = await t.addOrg("Other");
		const publish = async (environmentId: string, hostname: string) => {
			const serviceId = await t.addService(webApp(), { environmentId });
			await t.db.insert(domain).values({ serviceId, hostname, port: 8080 });
			expect((await t.deploy(serviceId)).status).toBe("healthy");
			return { serviceId, name: (await t.live(serviceId)).Spec.Name };
		};
		const mine = await publish(t.envId, "a.example.test");
		const theirs = await publish(other.envId, "b.example.test");
		const container = (taskId: string) =>
			docker(
				"ps",
				"-q",
				"--filter",
				`label=com.docker.swarm.task.id=${taskId}`,
			);
		const reach = (from: string, name: string) =>
			Bun.spawnSync([
				...["docker", "exec", from, "nc", "-z", "-w", "2", name, "8080"],
			]).exitCode === 0;

		const proxy = await until("the proxy joins both networks", async () => {
			const [task] = await t.ctx.docker.tasks.list({
				service: [t.ctx.cfg.LS_CADDY_SERVICE],
				"desired-state": ["running"],
			});
			return (
				task?.Status.State === "running" &&
				task.Spec.Networks?.length === 3 &&
				container(task.ID)
			);
		});
		expect(await until("mine", () => reach(proxy, mine.name))).toBe(true);
		expect(await until("theirs", () => reach(proxy, theirs.name))).toBe(true);
		const task = await locateTask(t.ctx, theirs.serviceId);
		const inside = container(task?.taskId ?? "");
		expect(reach(inside, theirs.name)).toBe(true);
		expect(reach(inside, mine.name)).toBe(false);

		// `docker stack deploy` puts the proxy back on the networks of the stack file.
		const caddy = t.ctx.cfg.LS_CADDY_SERVICE;
		const attached = async () =>
			(await t.ctx.docker.services.inspect(caddy)).Spec.TaskTemplate.Networks
				?.length;
		const own = (await live(mine.serviceId)).networks;
		const ingress = (
			await t.ctx.docker.services.inspect(caddy)
		).Spec.TaskTemplate.Networks?.find((n) => own.includes(n.Target))
			?.Target as string;
		docker("service", "update", "-d", "--network-rm", ingress, caddy);
		expect(await attached()).toBe(2);
		await reattachOrgNetworks(t.ctx);
		expect(await attached()).toBe(3);

		// Releases before these networks put every organization on one.
		const shared = t.ctx.cfg.LS_INGRESS_NETWORK;
		docker(
			...["service", "update", "-d", "--network-rm", ingress],
			...["--network-add", shared, mine.name],
		);
		await reconcilePass(t.ctx);
		expect((await live(mine.serviceId)).networks.sort()).toEqual(own.sort());
	}, 60_000);

	test("an image built for one architecture is only scheduled on it", async () => {
		const sc = await loadService(t.ctx, await t.addService(webApp()));
		if (!sc) throw new Error("no service");
		const { TaskTemplate } = await desiredSpec(t.ctx, sc, {
			...{ id: "dep_1", imageRef: "x", platforms: ["linux/amd64"] },
			...{ imageShell: null, commitSha: null, commitMessage: null },
			gitRef: null,
		});
		expect(TaskTemplate.Placement?.Platforms).toEqual([
			{ OS: "linux", Architecture: "amd64" },
		]);
	});

	test("a service with a volume stays on the node that holds its data", async () => {
		const serviceId = await t.addService(webApp());
		const nodeId = id(
			await t.db
				.insert(node)
				.values({
					...{ organizationId: t.orgId, swarmNodeId: "elsewhere" },
					...{ role: "worker", hostname: "n2", address: "203.0.113.8" },
				})
				.returning(),
		);
		await t.db.update(service).set({ nodeId }).where(eq(service.id, serviceId));
		await addVolume(serviceId);
		const sc = await loadService(t.ctx, serviceId);
		if (!sc) throw new Error("no service");
		const { TaskTemplate } = await desiredSpec(t.ctx, sc, {
			...{ id: "dep_1", imageRef: "x", platforms: null, gitRef: null },
			...{ imageShell: null, commitSha: null, commitMessage: null },
		});
		expect(TaskTemplate.Placement?.Constraints).toEqual(["node.id==elsewhere"]);
	});

	test("a database, a storage service and a game server join the network of their kind, never the public one", async () => {
		const { cfg, docker: engine } = t.ctx;
		const networks = async (spec: ServiceSpec) => {
			const serviceId = await t.addService(spec);
			for (const key of [
				...["POSTGRES_PASSWORD", "STORAGE_ACCESS_KEY_ID"],
				...["STORAGE_SECRET_ACCESS_KEY", "GAME_ADMIN_PASSWORD"],
			])
				await t.setEnv(serviceId, key, "test-value");
			const sc = await loadService(t.ctx, serviceId);
			if (!sc) throw new Error("no service");
			const { TaskTemplate } = await desiredSpec(t.ctx, sc, {
				...{ id: "dep_1", imageRef: null, platforms: null, imageShell: null },
				...{ commitSha: null, commitMessage: null, gitRef: null },
			});
			const targets = (TaskTemplate.Networks ?? []).map((n) => n.Target);
			return Promise.all(
				targets.map(async (n) => (await engine.networks.inspect(n)).Name),
			);
		};
		const own = envNetworkName(t.ctx, t.envId);
		const common = { credentialsRef: "test", resources: {} };
		expect(
			(
				await networks({
					...common,
					...{ kind: "database", engine: "postgres", version: "17" },
				})
			).sort(),
		).toEqual([own, orgNetworkName("db", t.orgId, t.prefix)].sort());
		expect(
			(
				await networks({
					...common,
					...{ kind: "storage", engine: "minio", version: "latest" },
				})
			).sort(),
		).toEqual([own, cfg.LS_STORAGE_NETWORK].sort());
		const game = await networks({
			...{ kind: "game", port: 25_566, resources: {} },
			settings: { game: "mumble", welcomeText: "", maxUsers: 5 },
		} as unknown as ServiceSpec);
		expect(game.sort()).toEqual([own, cfg.LS_GAME_NETWORK].sort());
	});
});
