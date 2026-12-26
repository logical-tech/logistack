import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { PluginManifest } from "@logistack/contracts";
import { encrypt, pluginServiceName } from "@logistack/core";
import {
	cloudflareTunnel,
	dnsProvider,
	instanceSettings,
	organization,
	pluginInstall,
	registry,
	service,
	tailscaleNetwork,
	tailscalePublication,
} from "@logistack/db";
import { eq } from "drizzle-orm";
import { ensureEnvNetwork } from "../src/apply.ts";
import { probeImageShell } from "../src/image-shell.ts";
import type { ServiceContext } from "../src/load.ts";
import { localRegistryName, syncLocalRegistry } from "../src/local-registry.ts";
import { reconcilePlugins } from "../src/plugins.ts";
import { syncTailscale } from "../src/tailscale.ts";
import { syncTunnels } from "../src/tunnels.ts";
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

/** Listens until stopped without arguments, as a plugin does. */
const SERVER = pinned("registry:3.0.0");

describe.skipIf(!hasSwarm)("services LogiStack runs for itself", () => {
	let t: TestWorker;
	beforeAll(async () => {
		t = await testWorker("plf", {
			swarm: true,
			env: {
				...{ LS_TAILSCALE_IMAGE: BUSYBOX, LS_CLOUDFLARED_IMAGE: BUSYBOX },
				...{ LS_ZOT_IMAGE: BUSYBOX, LS_GATEWAY_IMAGE: SERVER },
			},
		});
	}, 60_000);
	afterAll(() => t?.stop(), 60_000);

	const services = async (label: string) =>
		(
			await t.ctx.docker.services.list({
				label: [label, `logistack.test=${t.tag}`],
			})
		).map((s) => ({
			id: s.ID,
			name: s.Spec.Name,
			version: s.Version.Index,
			hash: s.Spec.Labels?.["logistack.spec-hash"],
			managed: s.Spec.Labels?.["logistack.managed"],
			mode: Object.keys(s.Spec.Mode ?? {})[0],
			container: s.Spec.TaskTemplate.ContainerSpec,
		}));
	const ours = (kind: string) =>
		docker(kind, "ls", "--format", "{{.Name}}")
			.split("\n")
			.filter((n) => n.startsWith(t.prefix));
	/** Swarm bumps a service's version by itself, so count the updates sent instead. */
	const updatesDuring = async (run: () => Promise<unknown>) => {
		const { update } = t.ctx.docker.services;
		let n = 0;
		t.ctx.docker.services.update = (...a) => {
			n++;
			return update(...a);
		};
		try {
			await run();
		} finally {
			t.ctx.docker.services.update = update;
		}
		return n;
	};

	test("tailscale follows its rows: a new port rolls the publisher, turning it off leaves nothing", async () => {
		const label = "logistack.tailscale=true";
		const configs = async () =>
			ours("config").filter((n) => n.includes("ls-tsp-"));
		const serviceId = await t.addService(webApp());
		await ensureEnvNetwork(t.ctx, t.orgId, t.envId);
		await t.db.insert(tailscaleNetwork).values({
			organizationId: t.orgId,
			authKeyEncrypted: await encrypt(t.ctx.masterKey, "tskey-auth-fake"),
		});
		await t.db.insert(tailscalePublication).values({
			...{ organizationId: t.orgId, serviceId },
			...{ hostname: "web", port: 8080 },
		});
		await syncTailscale(t.ctx);
		const first = await services(label);
		expect(first.map((s) => s.mode).sort()).toEqual(["Global", "Replicated"]);
		for (const s of first) {
			expect(s.managed).toBe("true");
			expect(s.container?.Env).toContain("TS_AUTHKEY=tskey-auth-fake");
			expect(JSON.stringify(s.container?.Args ?? [])).not.toContain("tskey");
		}
		const [network] = await t.db.select().from(tailscaleNetwork);
		expect(network).toMatchObject({ statusMessage: null });
		expect(network?.nodeServiceId).toBeTruthy();
		const [config] = await configs();
		expect(await updatesDuring(() => syncTailscale(t.ctx))).toBe(0);

		await t.db.update(tailscalePublication).set({ port: 9090 });
		await until("the old config to go", async () => {
			await syncTailscale(t.ctx);
			const left = await configs();
			return left.length === 1 && left[0] !== config;
		});

		await t.db
			.update(service)
			.set({ desiredState: "stopped" })
			.where(eq(service.id, serviceId));
		await syncTailscale(t.ctx);
		expect((await services(label)).map((s) => s.mode)).toEqual(["Global"]);
		await t.db.delete(tailscaleNetwork);
		await until("everything to go", async () => {
			await syncTailscale(t.ctx);
			return !(await services(label)).length && !(await configs()).length;
		});
	}, 60_000);

	test("a tunnel's connector keeps its token out of argv, rolls on a new one and goes with its row", async () => {
		const label = "logistack.tunnel=true";
		const dnsProviderId = id(
			await t.db
				.insert(dnsProvider)
				.values({
					...{ organizationId: t.orgId, name: "cf", kind: "cloudflare" },
					// Unreadable on purpose: the sync stops here instead of calling Cloudflare.
					credentialsEncrypted: "broken",
				} as typeof dnsProvider.$inferInsert)
				.returning(),
		);
		await t.db.insert(cloudflareTunnel).values({
			...{ organizationId: t.orgId, dnsProviderId, name: "tun" },
			...{ accountId: "acc", tunnelId: "tun" },
			tokenEncrypted: await encrypt(t.ctx.masterKey, "first-token"),
		} as typeof cloudflareTunnel.$inferInsert);
		await syncTunnels(t.ctx);
		const [connector] = await services(label);
		expect(connector?.container).toMatchObject({
			Args: ["tunnel", "--no-autoupdate", "run"],
			Env: ["TUNNEL_TOKEN=first-token"],
		});
		const [row] = await t.db.select().from(cloudflareTunnel);
		expect(row?.statusMessage).toBeTruthy();
		expect(await updatesDuring(() => syncTunnels(t.ctx))).toBe(0);

		await t.db
			.update(cloudflareTunnel)
			.set({ tokenEncrypted: await encrypt(t.ctx.masterKey, "rotated") });
		await syncTunnels(t.ctx);
		expect((await services(label))[0]?.container?.Env).toEqual([
			"TUNNEL_TOKEN=rotated",
		]);
		await t.db.delete(cloudflareTunnel);
		await syncTunnels(t.ctx);
		expect(await services(label)).toEqual([]);
	}, 60_000);

	test("a plugin runs hardened with no way out but the egress proxy; disabled it stops, deleted it goes", async () => {
		// As on an installed server, where the network is created for the stack's own services.
		docker(
			...["service", "create", "-d", "--no-resolve-image"],
			...["--label", `logistack.test=${t.tag}`],
			...["--name", `${t.ctx.cfg.LS_STACK_NAME}_logistack-api`],
			...[BUSYBOX, "sleep", "3600"],
		);
		const secret = (value: string) => encrypt(t.ctx.masterKey, value);
		const install = id(
			await t.db
				.insert(pluginInstall)
				.values({
					...{ organizationId: t.orgId, pluginId: "dev.example.notifier" },
					...{ version: "1.0.0", image: SERVER },
					manifest: PluginManifest.parse({
						...{ id: "dev.example.notifier", version: "1.0.0" },
						...{ name: "Notifier", description: "Sends messages" },
						author: { name: "Example" },
						...{ license: "MIT", port: 5000, permissions: ["read"] },
						resources: { memory: "96Mi", cpu: 0.1 },
						config: { type: "object", properties: {} },
						contributes: {},
					}),
					configEncrypted: await secret("{}"),
					tokenEncrypted: await secret("lsk_test"),
					signingSecretEncrypted: await secret("signing"),
				} as typeof pluginInstall.$inferInsert)
				.returning(),
		);
		const name = pluginServiceName(install, t.prefix);
		const status = async () => {
			await reconcilePlugins(t.ctx);
			return (await t.db.select().from(pluginInstall))[0]?.status;
		};
		await until(
			"the plugin to run",
			async () => (await status()) === "running",
		);
		const live = await t.ctx.docker.services.inspect(name);
		const task = live.Spec.TaskTemplate;
		expect(task.ContainerSpec).toMatchObject({
			ReadOnly: true,
			CapabilityDrop: ["ALL"],
		});
		expect(task.ContainerSpec.Env).toContain(`LOGISTACK_INSTALL_ID=${install}`);
		expect(task.Networks).toHaveLength(1);
		const network = await t.ctx.docker.networks.inspect(
			task.Networks?.[0]?.Target ?? "",
		);
		expect(network).toMatchObject({
			Name: `${t.prefix}ls-plugins`,
			Internal: true,
		});
		const before = await services("logistack.managed=true");
		const proxy = before.find((s) => s.name.includes("egress"));
		expect(proxy).toBeDefined();
		expect(await updatesDuring(() => reconcilePlugins(t.ctx))).toBe(0);

		await t.db.update(pluginInstall).set({ enabled: false });
		expect(await status()).toBe("disabled");
		expect((await t.ctx.docker.services.inspect(name)).Spec.Mode).toEqual({
			Replicated: { Replicas: 0 },
		});
		await t.db
			.update(pluginInstall)
			.set({ enabled: true, tokenEncrypted: null });
		expect(await status()).toBe("error");

		await t.db.delete(pluginInstall);
		await reconcilePlugins(t.ctx);
		expect(ours("service")).not.toContain(name);
		expect(ours("service")).not.toContain(proxy?.name ?? "");
	}, 60_000);

	test("the local registry keeps its images while any organization uses it, off or on", async () => {
		const name = localRegistryName(t.ctx);
		await t.db
			.insert(instanceSettings)
			.values({ setupCompleted: true, localRegistryEnabled: true });
		const other = await t.addOrg("Second");
		const add = async (organizationId: string, password: string) =>
			id(
				await t.db
					.insert(registry)
					.values({
						...{ organizationId, kind: "local", url: "localhost:5000" },
						username: organizationId,
						passwordEncrypted: await encrypt(t.ctx.masterKey, password),
					})
					.returning(),
			);
		const mine = await add(t.orgId, "first-password");
		expect(await syncLocalRegistry(t.ctx)).toBe("running");
		await until("the images volume", () =>
			ours("volume").includes(`${name}-data`),
		);
		expect(
			await updatesDuring(async () => {
				expect(await syncLocalRegistry(t.ctx)).toBe("running");
			}),
		).toBe(0);
		const { container } = (await services("logistack.managed=true")).find(
			(s) => s.name === name,
		) as Awaited<ReturnType<typeof services>>[number];
		expect(JSON.stringify(container)).not.toContain("first-password");
		await add(other.orgId, "second-password");
		expect(await updatesDuring(() => syncLocalRegistry(t.ctx))).toBe(1);

		await t.db.update(instanceSettings).set({ localRegistryEnabled: false });
		expect(await syncLocalRegistry(t.ctx)).toBe("stopped");
		expect(ours("service")).not.toContain(name);
		await t.db.delete(registry).where(eq(registry.id, mine));
		expect(await syncLocalRegistry(t.ctx)).toBe("stopped");
		expect(ours("volume")).toContain(`${name}-data`);
		await t.db.delete(organization).where(eq(organization.id, other.orgId));
		expect(await syncLocalRegistry(t.ctx)).toBe("purged");
		expect(ours("volume")).not.toContain(`${name}-data`);
		expect(await syncLocalRegistry(t.ctx)).toBe("absent");
	}, 60_000);

	test("an image is asked whether it has a shell without being run", async () => {
		const probe = (image: string) =>
			probeImageShell(
				t.ctx,
				{
					...{ service: { id: "svc_probe" }, organizationId: t.orgId },
					registry: null,
				} as unknown as ServiceContext,
				image,
			);
		expect(await probe(BUSYBOX)).toBe(true);
		expect(await probe("koalaman/shellcheck:stable")).toBe(false);
		expect(await probe("127.0.0.1:1/missing:1")).toBeNull();
		expect(
			docker(
				"ps",
				"-aq",
				"--filter",
				`name=${t.prefix}`,
				"--filter",
				"label=logistack.kind=probe",
			),
		).toBe("");
	}, 30_000);
});
