import { expect, test } from "bun:test";
import type { PluginManifest } from "@logistack/contracts";
import {
	compileAdvancedBlocking,
	compileDbGateway,
	compileEgressProxy,
	compilePlugin,
	compileRelease,
	connectionUri,
	dockerName,
	EVERYONE_GROUP,
	egressAllowed,
	egressClientEnv,
	egressKey,
	egressPassword,
	gatewayMode,
	judgeOpening,
	manifestDiff,
	maskConfig,
	mergeConfig,
	missingPlatforms,
	newId,
	nodeLabels,
	orgNetworkName,
	platformsOfArchs,
	pluginBaseUrl,
	pluginServiceName,
	resolveBuildPlatforms,
	SECRET_MASK,
} from "../src/index.ts";
import { appSpec, compile } from "./fixtures.ts";

test("Docker names come from ids only, and tenants never share a network", () => {
	const id = newId("svc");
	expect(id).toMatch(/^svc_[0-9a-z]{24}$/);
	expect(newId("svc")).not.toBe(id);
	expect(dockerName("svc", "svc_ab12")).toBe("ls-svc-ab12");
	for (const bad of ["web", "svc_a b", "svc_../x", "svc_A"])
		expect(() => dockerName("svc", bad)).toThrow();
	expect(orgNetworkName("db", "a")).toBe(orgNetworkName("db", "a"));
	expect(
		new Set(
			(["db", "ingress", "storage", "game"] as const).flatMap((k) => [
				orgNetworkName(k, "a"),
				orgNetworkName(k, "b"),
			]),
		).size,
	).toBe(8);
});

test("a release command runs the new image with the service's setup and takes no traffic", () => {
	const { spec } = compile({
		spec: appSpec({
			ports: [
				{ target: 80, published: 8080, protocol: "tcp", mode: "ingress" },
			],
		}),
		bridgeLabels: { "traefik.enable": "true" },
		domains: [{ port: 80 }],
	});
	const job = compileRelease(spec, "pre", ["migrate", "--now"]);
	const box = job.TaskTemplate.ContainerSpec;
	const from = spec.TaskTemplate.ContainerSpec;
	expect(job.Name).toBe(`${spec.Name}-pre`);
	expect([box.Image, box.Env, box.Args]).toEqual([
		from.Image,
		from.Env,
		["migrate", "--now"],
	]);
	expect(job.Mode).toEqual({
		ReplicatedJob: { MaxConcurrent: 1, TotalCompletions: 1 },
	});
	expect(job.TaskTemplate.RestartPolicy?.Condition).toBe("none");
	expect(job.TaskTemplate.Networks).toEqual([
		{ Target: "net-env" },
		{ Target: "net-ingress" },
	]);
	expect(job.EndpointSpec).toBeUndefined();
	expect(box.Healthcheck).toBeUndefined();
	expect(job.Labels).toMatchObject({
		"logistack.managed": "true",
		"logistack.kind": "release",
	});
	expect(job.Labels?.["traefik.enable"]).toBeUndefined();
});

const manifest = {
	id: "com.acme.uptime",
	port: 8080,
	resources: { memory: "4Gi", cpu: 8 },
} as unknown as PluginManifest;
const plugin = (enabled = true) =>
	compilePlugin({
		install: {
			id: "plg_one",
			organizationId: "org",
			image: "plugin@sha256:x",
			enabled,
			manifest,
		},
		env: {
			LOGISTACK_URL: "http://api",
			LOGISTACK_TOKEN: "tok",
			LOGISTACK_SIGNING_SECRET: "sig",
		},
		network: "ls-plugins",
		proxyEnv: { LOGISTACK_TOKEN: "forged", HTTP_PROXY: "http://proxy" },
	});

test("a plugin runs locked down: no host access, no privileges, capped size", () => {
	const spec = plugin();
	const box = spec.TaskTemplate.ContainerSpec;
	expect(box).toMatchObject({
		ReadOnly: true,
		CapabilityDrop: ["ALL"],
		Privileges: { NoNewPrivileges: true },
	});
	expect(box.Mounts?.map((m) => m.Type)).toEqual(["tmpfs", "volume"]);
	expect(spec.TaskTemplate.Networks).toEqual([{ Target: "ls-plugins" }]);
	expect(spec.EndpointSpec?.Ports).toBeUndefined();
	expect(spec.TaskTemplate.Resources?.Limits).toEqual({
		NanoCPUs: 1e9,
		MemoryBytes: 1024 * 1024 * 1024,
	});
	expect(box.Env).toContain("LOGISTACK_TOKEN=tok");
	expect(plugin(false).Mode).toEqual({ Replicated: { Replicas: 0 } });
});

test("plugin secrets are masked on read and kept when the mask comes back", () => {
	const schema = { properties: { key: { secret: true }, url: {} } };
	const stored = { key: "hunter2", url: "a" };
	expect(maskConfig(stored, schema)).toEqual({ key: SECRET_MASK, url: "a" });
	expect(mergeConfig(stored, { key: SECRET_MASK, url: "b" }, schema)).toEqual({
		key: "hunter2",
		url: "b",
	});
	expect(mergeConfig(stored, { key: "new" }, schema)).toEqual({ key: "new" });
});

test("a plugin is reached at its service, and an update shows what it may newly do", () => {
	const manifest = { port: 8080 } as never;
	expect(pluginBaseUrl({ id: "plg_a", devUrl: null, manifest })).toBe(
		`http://${pluginServiceName("plg_a")}:8080`,
	);
	expect(
		pluginBaseUrl({ id: "plg_a", devUrl: "http://localhost:3000/", manifest }),
	).toBe("http://localhost:3000");
	expect(
		manifestDiff(
			{ permissions: ["read"], egress: ["a.example"] } as never,
			{ permissions: ["read", "deploy"], egress: [] } as never,
		),
	).toEqual({
		permissions: { added: ["deploy"], removed: [] },
		egress: { added: [], removed: ["a.example"] },
	});
	const env = egressClientEnv({
		installId: "plg_a",
		password: "pw",
		noProxy: ["api"],
	});
	expect(env.HTTPS_PROXY).toBe("http://plg_a:pw@ls-plugin-egress:3128");
	expect(env.https_proxy).toBe(env.HTTPS_PROXY);
	expect(env.NO_PROXY).toBe("api,localhost,127.0.0.1");
});

test("plugin egress reaches declared hosts only, each plugin with its own password", async () => {
	const rules = ["api.example.com", "*.cdn.example.com"];
	for (const [host, ok] of [
		["API.example.com.", true],
		["a.b.cdn.example.com", true],
		["cdn.example.com", false],
		["evilcdn.example.com", false],
		["api.example.com.evil.com", false],
		["", false],
	] as const)
		expect([host, egressAllowed(rules, host)]).toEqual([host, ok]);
	const key = await egressKey("master");
	expect(await egressPassword(key, "plg_a")).not.toBe(
		await egressPassword(key, "plg_b"),
	);
	const compiled = (order: string[]) =>
		compileEgressProxy({
			image: "ls",
			key,
			rules: Object.fromEntries(order.map((k) => [k, ["b", "a"]])),
			networks: ["ls-plugins", "ls-out"],
		});
	expect(compiled(["x", "y"])).toEqual(compiled(["y", "x"]));
});

test("the database gateway publishes on the database's node with its filter and expiry", () => {
	const gateway = compileDbGateway({
		access: {
			id: "dba_one",
			organizationId: "org",
			port: 15001,
			allowedCidrs: ["203.0.113.0/24", "198.51.100.7"],
			expiresAt: new Date("2030-01-01T00:00:00Z"),
		},
		engine: "redis",
		tlsRequired: true,
		upstreamHost: "ls-svc-db",
		network: "net-db",
		nodeId: "node-1",
		image: "ls",
	});
	expect(gateway.TaskTemplate.ContainerSpec.Env).toEqual([
		"ROLE=dbgateway",
		"LS_GW_LISTEN=15001",
		"LS_GW_UPSTREAM=ls-svc-db:6380",
		"LS_GW_MODE=tls",
		"LS_GW_ALLOW=203.0.113.0/24,198.51.100.7",
		"LS_GW_EXPIRES_AT=2030-01-01T00:00:00.000Z",
	]);
	expect(gateway.TaskTemplate.Placement?.Constraints).toEqual([
		"node.id==node-1",
	]);
	expect(gateway.TaskTemplate.RestartPolicy?.Condition).toBe("on-failure");
	expect(gateway.EndpointSpec?.Ports).toMatchObject([
		{ PublishedPort: 15001, PublishMode: "host" },
	]);
});

test("the gateway lets only TLS openings through to a database that requires it", () => {
	const startup = [0, 0, 0, 8, 0, 3, 0, 0];
	const pgSsl = [0, 0, 0, 8, 4, 0xd2, 0x16, 0x2f];
	const mysql = (length: number, flags: number) => [
		length,
		0,
		0,
		1,
		0,
		flags,
		0,
		0,
	];
	for (const [engine, bytes, verdict] of [
		["postgres", pgSsl, "accept"],
		["postgres", [0x16], "accept"],
		["postgres", pgSsl.slice(0, 6), "more"],
		["postgres", startup, "refuse"],
		["mysql", mysql(32, 8), "accept"],
		["mysql", mysql(32, 0), "refuse"],
		["mysql", mysql(80, 8), "refuse"],
		["mysql", mysql(32, 8).slice(0, 5), "more"],
		["mongo", [0x16], "accept"],
		["redis", [0x2a], "refuse"],
		["redis", [], "more"],
	] as const)
		expect([
			engine,
			bytes,
			judgeOpening(gatewayMode(engine, true), Uint8Array.from(bytes)),
		]).toEqual([engine, bytes, verdict]);
	expect(gatewayMode("postgres", false)).toBe("plain");
});

test("connection strings escape credentials and ask for TLS", () => {
	const uri = (
		engine: "postgres" | "mysql" | "mongo" | "redis",
		tls: "verify" | false,
	) =>
		connectionUri({
			engine,
			host: "db.example.com",
			port: 1,
			user: "a@b",
			password: "p/w",
			database: "x",
			tls,
		});
	expect(uri("postgres", "verify")).toBe(
		"postgres://a%40b:p%2Fw@db.example.com:1/x?sslmode=verify-full",
	);
	expect(uri("mysql", "verify")).toContain("ssl-mode=VERIFY_IDENTITY");
	expect(uri("mongo", "verify")).toContain("&tls=true");
	expect(uri("redis", "verify")).toStartWith("rediss://:p%2Fw@");
	expect(uri("postgres", false)).not.toContain("ssl");
});

test("a user cannot take or drop the node labels the installer owns", () => {
	expect(
		nodeLabels(
			{ region: "eu", "logistack.ingress": "true" },
			{ "logistack.data": "true", stale: "x" },
		),
	).toEqual({ region: "eu", "logistack.data": "true" });
});

test("an image is built for every architecture that may run it", () => {
	expect(platformsOfArchs(["aarch64", "x86_64", "amd64", "riscv64"])).toEqual([
		"linux/amd64",
		"linux/arm64",
	]);
	expect(missingPlatforms(["linux/arm64/v8"])).toEqual(["linux/amd64"]);
	const native = "linux/arm64" as const;
	const both = ["linux/amd64", "linux/arm64"] as const;
	const dockerfile = {
		type: "dockerfile",
		dockerfilePath: "Dockerfile",
		context: ".",
	} as const;
	const railpack = { type: "railpack" } as const;
	const build = (
		build: Parameters<typeof resolveBuildPlatforms>[0]["build"],
		...swarm: ("linux/amd64" | "linux/arm64")[]
	) => resolveBuildPlatforms({ build, swarm, native });
	expect(build(dockerfile, ...both)).toEqual([...both]);
	expect(build(dockerfile, "linux/amd64")).toEqual(["linux/amd64"]);
	expect(build(dockerfile)).toEqual([native]);
	expect(build({ ...dockerfile, platforms: ["linux/amd64"] }, ...both)).toEqual(
		["linux/amd64"],
	);
	// Railpack cannot build for two at once.
	expect(build(railpack, ...both)).toEqual([native]);
	expect(build(railpack, "linux/amd64")).toEqual(["linux/amd64"]);
});

test("each device is blocked what its person and itself are, on top of the house", () => {
	const none = { listUrls: [], blocked: [] };
	const device = (
		id: string,
		address: string,
		personId: string | null,
		blocked: string[] = [],
	) => ({ id, address, personId, blocking: { listUrls: [], blocked } });
	const people = [
		{ id: "kid", blocking: { listUrls: ["l"], blocked: ["tiktok.com"] } },
		{ id: "adult", blocking: none },
	];
	const { needed, config } = compileAdvancedBlocking(people, [
		device("tablet", "192.168.1.20", "kid"),
		device("phone", "192.168.1.22", "kid", ["roblox.com"]),
		device("tv", "fd00::4", null, ["x.com"]),
		device("laptop", "192.168.1.30", "adult"),
		device("watch", "192.168.1.31", "adult", ["y.com"]),
	]);
	expect(needed).toBe(true);
	expect(config.enableBlocking).toBe(true);
	const group = (address: string) => {
		const name = config.networkGroupMap[address] ?? EVERYONE_GROUP;
		const g = config.groups.find((x) => x.name === name);
		return { lists: g?.blockListUrls, blocked: g?.blocked };
	};
	const nothing = { lists: [], blocked: [] };
	expect(group("192.168.1.20")).toEqual({
		lists: ["l"],
		blocked: ["tiktok.com"],
	});
	expect(group("192.168.1.22")).toEqual({
		lists: ["l"],
		blocked: ["roblox.com", "tiktok.com"],
	});
	expect(group("fd00::4")).toEqual({ lists: [], blocked: ["x.com"] });
	expect(group("192.168.1.30")).toEqual(nothing);
	expect(group("192.168.1.31")).toEqual({ lists: [], blocked: ["y.com"] });
	expect(group("0.0.0.0/0")).toEqual(nothing);
	const quiet = compileAdvancedBlocking(
		[{ id: "adult", blocking: none }],
		[device("laptop", "192.168.1.30", "adult")],
	);
	expect([quiet.needed, quiet.config.enableBlocking]).toEqual([false, false]);
});
