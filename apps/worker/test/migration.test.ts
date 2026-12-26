import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { encrypt } from "@logistack/core";
import {
	adoptedVolume,
	deployment,
	domain,
	migration,
	migrationBridge,
	migrationItem,
	mount,
	service,
} from "@logistack/db";
import { desc, eq } from "drizzle-orm";
import { unfreeze } from "../src/coolify.ts";
import { decommission } from "../src/decommission.ts";
import { cutOver, rollBack } from "../src/migration.ts";
import { switchProxy } from "../src/proxy-switch.ts";
import { guardDockerObjects, removeDockerObjects } from "./cleanup.ts";
import {
	BUSYBOX,
	docker,
	hasSwarm,
	id,
	pinned,
	type TestWorker,
	testWorker,
	until,
	webApp,
} from "./harness.ts";

/** Fakes of the source platform: busybox and a small Postgres under this run's own names. */
const PG = pinned("postgres:17-alpine");

describe.skipIf(!hasSwarm)("migration from another platform", () => {
	let t: TestWorker;
	let migrationId: string;
	let node: string;
	let port: number;
	const n = (name: string) => `${t.prefix}src-${name}`;
	const archives = () => join(t.workDir, "archives");

	const replicas = (name: string) =>
		Number(
			docker(
				...["service", "inspect", name, "--format"],
				"{{.Spec.Mode.Replicated.Replicas}}",
			),
		);
	const inspect = (container: string, field: string) =>
		docker("inspect", container, "--format", field);
	const exists = (kind: string, name: string) =>
		Bun.spawnSync(["docker", kind, "inspect", name], {
			stdout: "ignore",
			stderr: "ignore",
		}).exitCode === 0;
	const sourceService = (name: string, ...args: string[]) =>
		docker(
			...["service", "create", "-d", "--no-resolve-image", "--name", n(name)],
			"--init",
			...["--label", `logistack.test=${t.tag}`, "--stop-grace-period", "1s"],
			...args,
		);
	const sourceContainer = (name: string, ...args: string[]) =>
		docker(
			...["run", "-d", "--init", "--name", n(name), "--stop-timeout", "1"],
			...["--label", `logistack.test=${t.tag}`, ...args],
		);
	const item = async (itemId: string) => {
		const [i] = await t.db
			.select()
			.from(migrationItem)
			.where(eq(migrationItem.id, itemId));
		if (!i) throw new Error("no item");
		return i;
	};
	const addItem = async (
		target: string,
		o: { source: object; stateful?: boolean; running?: boolean; of?: string },
	) => {
		const plan = {
			type: "service",
			item: {
				...{ kind: "application", appName: "app", source: o.source },
				services: [
					{
						...{ slug: "app", running: o.running ?? true, domains: [] },
						adoptedVolumes: o.stateful ? [{}] : [],
					},
				],
			},
		};
		return id(
			await t.db
				.insert(migrationItem)
				.values({
					migrationId: o.of ?? migrationId,
					...{ kind: "application", sourceId: target, name: target },
					...{ position: 0, status: "imported", targets: { app: target } },
					planEncrypted: await encrypt(t.ctx.masterKey, JSON.stringify(plan)),
				})
				.returning(),
		);
	};
	const addMigration = async (source: "dokploy" | "coolify") =>
		id(
			await t.db
				.insert(migration)
				.values({ organizationId: t.orgId, source, status: "imported" })
				.returning(),
		);
	/** What an archive holds; only root may read it. */
	const archived = (dir: string, file: string) =>
		docker(
			...["run", "--rm", "-v", `${dir}:/a:ro`, BUSYBOX],
			...["tar", "-tzf", `/a/${file}`],
		);
	const live = async (serviceId: string) => {
		const mode = (await t.live(serviceId)).Spec.Mode;
		return mode && "Replicated" in mode ? mode.Replicated.Replicas : null;
	};

	beforeAll(async () => {
		t = await testWorker("mig", { swarm: true, start: true });
		port = 20_000 + Math.floor(Math.random() * 20_000);
		node = docker("info", "--format", "{{.Swarm.NodeID}}");
		mkdirSync(archives());
		mkdirSync(join(t.workDir, "etc"));
		await Bun.write(join(t.workDir, "etc/traefik.yml"), "entryPoints: {}\n");
		Object.assign(t.ctx.cfg, {
			LS_DOKPLOY_NETWORK: n("net"),
			LS_DOKPLOY_POSTGRES: n("pg"),
			LS_DOKPLOY_SERVICES: `${n("core")},${n("pg")}`,
			LS_DOKPLOY_TRAEFIK: n("traefik"),
			LS_DOKPLOY_ROOT: join(t.workDir, "etc"),
			LS_MIGRATION_ARCHIVE_DIR: archives(),
			LS_INGRESS_LABEL: `logistack.test-${t.tag}`,
			LS_PROXY_SWITCH_TIMEOUT_MS: 5_000,
			LS_BRIDGE_SETTLE_MS: 0,
			LS_COOLIFY_CONTROL: n("coolify"),
			LS_COOLIFY_PROXY: n("coolify-proxy"),
			LS_COOLIFY_NETWORK: n("bridge"),
			LS_COOLIFY_MANAGED_LABEL: `test.managed=${t.tag}`,
		});
		docker(
			...["network", "create", "-d", "overlay", "--attachable"],
			...["--label", `logistack.test=${t.tag}`, n("net")],
		);
		sourceService(
			...(["pg", "--network", n("net"), "-e", "POSTGRES_PASSWORD=pw"] as const),
			PG,
		);
		sourceService("core", "--network", n("net"), BUSYBOX, "sleep", "3600");
		migrationId = await addMigration("dokploy");
	}, 60_000);
	afterAll(async () => {
		if (!t) return;
		removeDockerObjects(`label:${t.ctx.cfg.LS_INGRESS_LABEL}`);
		await t.stop();
	}, 60_000);

	let shop: { target: string; item: string };

	test.concurrent("a service with data never shares its volume; a failed cutover brings the source back", async () => {
		docker("volume", "create", n("data"));
		sourceService(
			...(["shop", "--mount", `type=volume,src=${n("data")},dst=/d`] as const),
			...([BUSYBOX, "sh", "-c"] as const),
			"echo sold >> /d/orders; while :; do date +%s%N > /d/beat; sleep 0.1; done",
		);
		// Refuses to run while another process still writes the volume.
		const spec = webApp({
			command: [
				...["sh", "-c"],
				'a=$(cat /d/beat); sleep 0.6; [ "$a" = "$(cat /d/beat)" ] || exit 1; exec sleep 3600',
			],
		});
		const importAs = async (as: ReturnType<typeof webApp>) => {
			const target = await t.addService(as);
			const ownerId = id(
				await t.db
					.insert(mount)
					.values({
						...{ serviceId: target, kind: "volume", target: "/d" },
						volumeName: "d",
					})
					.returning(),
			);
			await t.db.delete(adoptedVolume);
			await t.db.insert(adoptedVolume).values({
				...{ volumeName: n("data"), ownerId, serviceId: target },
				source: "dokploy",
			});
			return {
				target,
				item: await addItem(target, {
					...{ source: { services: [n("shop")] }, stateful: true },
				}),
			};
		};
		const broken = await importAs({
			...spec,
			healthcheck: { type: "command", command: ["false"] },
		});
		await until("the source writes", () =>
			docker("service", "ps", n("shop"), "--format", "{{.CurrentState}}").match(
				/^Running/,
			),
		);

		await cutOver(t.ctx, broken.item);
		expect(await item(broken.item)).toMatchObject({
			status: "rolled_back",
			lastError: expect.stringContaining("failed"),
		});
		expect(replicas(n("shop"))).toBe(1);
		expect(await live(broken.target)).toBe(0);
		const [row] = await t.db
			.select()
			.from(service)
			.where(eq(service.id, broken.target));
		expect(row?.desiredState).toBe("stopped");
		await t.db.delete(migrationItem).where(eq(migrationItem.id, broken.item));

		shop = await importAs(spec);
		await cutOver(t.ctx, shop.item);
		expect(await item(shop.item)).toMatchObject({
			...{ status: "cut_over", lastError: null },
		});
		expect(replicas(n("shop"))).toBe(0);
		expect(await live(shop.target)).toBe(1);
	}, 90_000);

	test.concurrent("a service without data is healthy here before its source stops, stopped ones stay stopped", async () => {
		sourceService("web", "--replicas", "2", BUSYBOX, "sleep", "3600");
		// A name that starts like the source's, but is not it.
		sourceService("web-other", BUSYBOX, "sleep", "3600");
		const target = await t.addService(webApp());
		const itemId = await addItem(target, { source: { services: [n("web")] } });
		const done = cutOver(t.ctx, itemId);
		const state = await until("the source stops", async () => {
			if (replicas(n("web")) !== 0) return;
			const [d] = await t.db
				.select()
				.from(deployment)
				.where(eq(deployment.serviceId, target))
				.orderBy(desc(deployment.createdAt));
			return d?.status;
		});
		expect(state).toBe("healthy");
		await done;
		expect((await item(itemId)).sourceState).toEqual({
			...{ services: { [n("web")]: 2 }, containers: [] },
		});
		expect(replicas(n("web-other"))).toBe(1);
		// A worker that died before the last write cuts over again, and still knows what ran.
		await t.db
			.update(migrationItem)
			.set({ status: "imported" })
			.where(eq(migrationItem.id, itemId));
		await cutOver(t.ctx, itemId);
		await rollBack(t.ctx, itemId);
		expect(replicas(n("web"))).toBe(2);
		expect(await live(target)).toBe(0);
		await t.db.delete(migrationItem).where(eq(migrationItem.id, itemId));
		await cutOver(
			t.ctx,
			await addItem(await t.addService(webApp()), {
				source: { services: [n("web")] },
			}),
		);

		sourceService("off", "--replicas", "0", BUSYBOX, "sleep", "3600");
		const off = await t.addService(webApp());
		await cutOver(
			t.ctx,
			await addItem(off, { source: { services: [n("off")] }, running: false }),
		);
		await expect(t.live(off)).rejects.toThrow();
		const [row] = await t.db.select().from(service).where(eq(service.id, off));
		expect(row?.desiredState).toBe("stopped");
	}, 90_000);

	test.concurrent("an organization's resource moves at once; a webhook left behind is said", async () => {
		const of = await addMigration("dokploy");
		const move = async (kind: "registry" | "gitProvider") => {
			const itemId = id(
				await t.db
					.insert(migrationItem)
					.values({
						...{ migrationId: of, kind, sourceId: kind, name: kind },
						...{ position: 0, status: "imported", targets: {} },
						planEncrypted: await encrypt(
							t.ctx.masterKey,
							JSON.stringify({ type: "org", item: { kind } }),
						),
					})
					.returning(),
			);
			await cutOver(t.ctx, itemId);
			return item(itemId);
		};
		expect(await move("registry")).toMatchObject({
			...{ status: "cut_over", lastError: null },
		});
		expect(await move("gitProvider")).toMatchObject({
			status: "cut_over",
			lastError: expect.stringContaining("webhook still points at Dokploy"),
		});
	});

	test.concurrent("a container platform is frozen while its containers move, and thawed as it was", async () => {
		const status = (c: string) => inspect(n(c), "{{.State.Status}}");
		sourceContainer("coolify", "--restart", "always", BUSYBOX, "sleep", "3600");
		const labels = ["--label", `test.managed=${t.tag}`, "--label"];
		sourceContainer("app", ...labels, "app=one", BUSYBOX, "sleep", "3600");
		sourceContainer("other", ...labels, "app=two", BUSYBOX, "sleep", "3600");
		sourceContainer("job", ...labels, "app=one", BUSYBOX, "true");
		await until("the job ends", () => status("job") === "exited");
		const target = await t.addService(webApp());
		const of = await addMigration("coolify");
		const itemId = await addItem(target, {
			...{ of, source: { containerLabels: ["app=one"] } },
		});
		const policy = () =>
			inspect(n("coolify"), "{{.HostConfig.RestartPolicy.Name}}");

		await cutOver(t.ctx, itemId);
		expect(await item(itemId)).toMatchObject({ status: "cut_over" });
		expect(["coolify", "app", "other"].map(status)).toEqual([
			...["exited", "exited", "running"],
		]);
		expect(policy()).toBe("no");
		const ranOnce = () => inspect(n("job"), "{{.State.StartedAt}}");
		const before = ranOnce();
		await rollBack(t.ctx, itemId);
		expect(status("app")).toBe("running");
		expect(ranOnce()).toBe(before);
		await unfreeze(t.ctx, of);
		expect([status("coolify"), policy()]).toEqual(["running", "always"]);
	}, 60_000);

	test.concurrent("Coolify is archived with its database, then removed by its exact names", async () => {
		const root = join(t.workDir, "coolify");
		mkdirSync(join(root, "backups"), { recursive: true });
		await Bun.write(join(root, ".env"), "APP_KEY=kept");
		await Bun.write(join(root, "backups/huge.dump"), "x");
		await t.ctx.docker.secrets.create({
			...{ Name: n("cool-pw"), Labels: { "logistack.test": t.tag } },
			Data: "pw",
		});
		const label = ["--label", `test.other=${t.tag}`];
		const sleep = [BUSYBOX, "sleep", "3600"];
		sourceContainer("cool-app", ...label, ...sleep);
		sourceContainer("cool-moved", ...label, ...sleep);
		sourceContainer("cool-proxy", ...sleep);
		// A name that starts like Coolify's, but is somebody else's.
		sourceContainer("cool-db-mine", ...sleep);
		sourceContainer(
			...(["cool-db", "-e", "POSTGRES_PASSWORD=pw", "-e"] as const),
			"POSTGRES_USER=postgres",
			...["--tmpfs", "/var/lib/postgresql/data", PG],
		);
		const sql = "create table applications as select 'kept-app' as name";
		await until(
			"Coolify's Postgres",
			() =>
				Bun.spawnSync([
					...["docker", "exec", n("cool-db"), "psql", "-h", "127.0.0.1"],
					...["-U", "postgres", "-c", sql],
				]).exitCode === 0,
		);
		const cfg = {
			...{ ...t.ctx.cfg, LS_COOLIFY_ROOT: root },
			...{ LS_COOLIFY_DB: n("cool-db"), LS_COOLIFY_DB_SECRET: n("cool-pw") },
			LS_COOLIFY_CONTAINERS: `${n("cool-app")},${n("cool-db")}`,
			...{ LS_COOLIFY_PROXY: n("cool-proxy"), LS_COOLIFY_NETWORK: n("cool") },
			LS_COOLIFY_SOURCE_NETWORK: n("cool-source"),
		};
		const ctx = { ...t.ctx, cfg };
		const of = await addMigration("coolify");
		const itemId = await addItem("svc_cool", { of, source: {} });
		await t.db
			.update(migrationItem)
			.set({
				status: "cut_over",
				sourceState: {
					services: {},
					containers: [inspect(n("cool-moved"), "{{.Id}}")],
				},
			})
			.where(eq(migrationItem.id, itemId));
		await expect(decommission(ctx, of)).rejects.toThrow("Coolify's proxy");
		await t.db
			.update(migration)
			.set({
				proxyState: { result: { status: "switched", at: "", probes: [] } },
			})
			.where(eq(migration.id, of));

		const state = await decommission(ctx, of);
		expect(state?.result).toMatchObject({ status: "done" });
		const dir = state?.archive?.path ?? "";
		const files = archived(dir, "data-coolify.tar.gz");
		expect(files).toContain(".env");
		expect(files).not.toContain("huge.dump");
		const restored = docker(
			...["run", "--rm", "-v", `${dir}:/a:ro`, "--entrypoint", "pg_restore"],
			...["--tmpfs", "/var/lib/postgresql/data", PG],
			...["-f", "-", "/a/coolify.dump"],
		);
		expect(restored).toContain("kept-app");
		const names = ["cool-app", "cool-moved", "cool-proxy", "cool-db"];
		for (const c of names)
			expect([c, exists("container", n(c))]).toEqual([c, false]);
		expect(exists("container", n("cool-db-mine"))).toBe(true);
	}, 60_000);

	test("the proxy hands its port to ours, or takes it back when ours does not start", async () => {
		await t.db.insert(domain).values({
			...{ serviceId: shop.target, hostname: "app.example.test" },
			port: 80,
		});
		sourceContainer(
			...(["traefik", "--restart", "always", "-p", `${port}:8080`] as const),
			...([BUSYBOX, "sh", "-c"] as const),
			"mkdir -p /etc/dokploy/traefik/dynamic /w; echo traefik > /w/index.html; exec httpd -f -p 8080 -h /w",
		);
		await until(
			"traefik",
			() =>
				Bun.spawnSync(["docker", "exec", n("traefik"), "ls", "/w/index.html"])
					.exitCode === 0,
		);
		docker(
			...["cp", join(import.meta.dir, "fixtures/acme.json")],
			`${n("traefik")}:/etc/dokploy/traefik/dynamic/acme.json`,
		);
		const label = t.ctx.cfg.LS_INGRESS_LABEL;
		const nodeLabel = () =>
			docker(
				...["node", "inspect", node, "--format"],
				`{{index .Spec.Labels "${label}"}}`,
			);
		await expect(
			switchProxy(t.ctx, await addMigration("dokploy")),
		).rejects.toThrow("no node is");
		expect(inspect(n("traefik"), "{{.State.Status}}")).toBe("running");
		guardDockerObjects(`label:${label}`);
		docker("node", "update", "--label-add", `${label}=pending`, node);

		const caddy = t.ctx.cfg.LS_CADDY_SERVICE;
		docker(
			...["service", "create", "-d", "--no-resolve-image", "--name", caddy],
			...["--label", `logistack.test=${t.tag}`, "--mode", "global"],
			...["--constraint", `node.labels.${label} == true`],
			...["--publish", `mode=host,published=${port},target=8080`],
			// As in install/stack.yml: without a healthcheck Swarm calls it running before it exits.
			...["--health-cmd", "true", "--health-interval", "500ms"],
			...["--restart-delay", "1s", BUSYBOX, "false"],
		);
		const body = async () => (await fetch(`http://127.0.0.1:${port}/`)).text();
		const back = await switchProxy(t.ctx, migrationId);
		expect(back).toMatchObject({
			result: { status: "fell_back" },
			certificates: { imported: ["app.example.test"] },
		});
		expect(nodeLabel()).toBe("pending");
		expect(inspect(n("traefik"), "{{.HostConfig.RestartPolicy.Name}}")).toBe(
			"always",
		);
		expect(await until("traefik", () => body().catch(() => ""))).toBe(
			"traefik\n",
		);

		docker(
			...["service", "update", "-d", "--no-resolve-image", "--args"],
			"sh -c 'mkdir /w; echo caddy > /w/index.html; exec httpd -f -p 8080 -h /w'",
			caddy,
		);
		const state = await switchProxy(t.ctx, migrationId, async (hostname) => ({
			...{ ok: (await body()) === "caddy\n", detail: hostname },
		}));
		expect(state).toMatchObject({
			result: {
				status: "switched",
				probes: [{ hostname: "app.example.test", ok: true }],
			},
		});
		expect(nodeLabel()).toBe("true");
		expect(inspect(n("traefik"), "{{.State.Status}}")).toBe("exited");
		// A reboot must not bring it back onto the port.
		expect(inspect(n("traefik"), "{{.HostConfig.RestartPolicy.Name}}")).toBe(
			"no",
		);
	}, 90_000);

	test("the platform is removed only once archived and nothing depends on it; what stayed is untouched", async () => {
		sourceService("stays", "--network", n("net"), BUSYBOX, "sleep", "3600");
		const stays = await addItem("svc_stays", {
			source: { services: [n("stays")] },
		});
		const setStatus = (status: "skipped" | "rolled_back") =>
			t.db
				.update(migrationItem)
				.set({ status, sourceState: { services: {}, containers: [] } })
				.where(eq(migrationItem.id, stays));
		for (const why of ["imported", "rolled_back"] as const) {
			if (why === "rolled_back") await setStatus(why);
			await expect(decommission(t.ctx, migrationId)).rejects.toThrow("1 item");
		}
		await setStatus("skipped");

		// The moved service still answers on the old network until now.
		docker(
			...["service", "update", "-d", "--network-add", n("net")],
			(await t.live(shop.target)).Spec.Name,
		);
		await t.db
			.insert(migrationBridge)
			.values({ serviceId: shop.target, migrationId, aliases: ["shop"] });
		const pg = await until("the source's Postgres", () => {
			const c = docker(
				...["ps", "-q", "--filter"],
				`label=com.docker.swarm.service.name=${n("pg")}`,
			);
			const sql = "create table project as select 'kept-row' as name";
			const argv = ["docker", "exec", c, "psql", "-h", "127.0.0.1"];
			return (
				c &&
				Bun.spawnSync([...argv, "-U", "postgres", "-c", sql]).exitCode === 0 &&
				c
			);
		});
		expect(pg).toBeTruthy();

		// An archive that cannot be written stops everything before the first removal.
		t.ctx.cfg.LS_DOKPLOY_ROOT = join(t.workDir, "missing");
		expect((await decommission(t.ctx, migrationId))?.result).toMatchObject({
			status: "failed",
		});
		for (const s of ["pg", "core", "shop", "web"])
			expect(exists("service", n(s))).toBe(true);
		expect(exists("container", n("traefik"))).toBe(true);
		t.ctx.cfg.LS_DOKPLOY_ROOT = join(t.workDir, "etc");

		const state = await decommission(t.ctx, migrationId);
		expect(state?.result).toMatchObject({ status: "done" });
		const dir = state?.archive?.path ?? "";
		const restored = docker(
			...["run", "--rm", "-v", `${dir}:/a:ro`, "--entrypoint", "pg_restore"],
			...["--tmpfs", "/var/lib/postgresql/data", PG],
			...["-f", "-", "/a/dokploy.dump"],
		);
		expect(restored).toContain("kept-row");
		expect(archived(dir, "etc-dokploy.tar.gz")).toContain("traefik.yml");

		for (const s of ["pg", "core", "shop", "web", "off"])
			expect([s, exists("service", n(s))]).toEqual([s, false]);
		expect(exists("container", n("traefik"))).toBe(false);
		for (const s of ["stays", "web-other"])
			expect([s, exists("service", n(s))]).toEqual([s, true]);
		expect(exists("volume", n("data"))).toBe(true);
		expect(exists("network", n("net"))).toBe(true);
		const net = docker("network", "inspect", n("net"), "--format", "{{.Id}}");
		const spec = (await t.live(shop.target)).Spec;
		expect(spec.TaskTemplate.Networks?.map((x) => x.Target)).not.toContain(net);
		expect(state?.kept?.map((k) => k.name).sort()).toEqual(
			[n("net"), "svc_stays"].sort(),
		);
		expect(await decommission(t.ctx, migrationId)).toEqual(state ?? null);
	}, 90_000);
});
