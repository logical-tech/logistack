import { expect, test } from "bun:test";
import { type DatabaseEngine, databaseEngines } from "@logistack/contracts";
import {
	bridgeRouterLabels,
	compileService,
	DB_TLS_FILES,
	databaseCredentials,
	dataDirOf,
	GAME_ENV,
	gameCredentials,
	LIBSQL_ENV,
	serviceFiles,
	storageCredentials,
	storageEngineDefs,
} from "../src/index.ts";
import { appSpec, compile, database, input } from "./fixtures.ts";

const NODE = "node-1";
const volumeMount = {
	id: "mnt_data",
	kind: "volume",
	target: "/data",
	readOnly: false,
} as const;
const db = (engine: DatabaseEngine, over: Parameters<typeof input>[0] = {}) =>
	compile({
		spec: database(engine),
		env: databaseCredentials(engine),
		pinNodeId: NODE,
		...over,
	});
const networks = (task: ReturnType<typeof compile>["task"]) =>
	(task.Networks ?? []).map((n) => n.Target);

test("a stateless app: image, env, limits, labels and a rollout that keeps the old version up", () => {
	const { spec, task, box } = compile({
		spec: appSpec({ command: ["serve", "$(id)"], drainTimeout: 25 }),
	});
	expect(spec.Name).toBe("ls-svc-app1");
	expect(spec.Labels).toMatchObject({
		"logistack.managed": "true",
		"logistack.resource": "svc_app1",
		"logistack.kind": "service",
		"logistack.org": "org_acme",
	});
	expect(box.Labels).toMatchObject({ "logistack.deployment": "dep_one" });
	expect(box.Image).toBe("registry.example.com/org/web:dep_one");
	expect(box.Args).toEqual(["serve", "$(id)"]);
	expect(box.Command).toBeUndefined();
	expect(box.Env).toContain("API_KEY=s3cret");
	expect(box.StopGracePeriod).toBe(25e9);
	expect(task.Resources?.Limits).toEqual({
		NanoCPUs: 5e8,
		MemoryBytes: 256 * 1024 * 1024,
	});
	expect(spec.Mode).toEqual({ Replicated: { Replicas: 2 } });
	expect(spec.UpdateConfig).toMatchObject({
		Parallelism: 1,
		Order: "start-first",
		FailureAction: "rollback",
	});
	expect(task.Placement?.Constraints).toEqual([]);
	expect(() => compile({ image: undefined })).toThrow("no image");
});

test("a deployment always changes the task, and nothing else changes on a recompile", () => {
	expect(compile()).toEqual(compile());
	expect(compile({ deploymentId: "dep_two" }).box).not.toEqual(compile().box);
});

test("our own variables cannot be shadowed by a stored one", () => {
	const { box } = compile({
		env: { LOGISTACK_DEPLOYMENT_ID: "forged", LOGISTACK_URL: "http://evil" },
		context: {
			project: "Shop",
			environment: "production",
			service: "Web",
			domains: [
				["*.example.com", false, null],
				["old.example.com", false, "shop.example.com"],
				["gen.sslip.io", true, null],
				["shop.example.com", false, null],
			].map(([hostname, isGenerated, redirectTo]) => ({
				hostname: hostname as string,
				isGenerated: isGenerated as boolean,
				redirectTo: redirectTo as string | null,
				https: true,
				tunnel: false,
				pathPrefix: null,
			})),
		},
	});
	expect(box.Env?.filter((e) => /_ID=|_URL=/.test(e))).toEqual([
		"LOGISTACK_DEPLOYMENT_ID=dep_one",
		"LOGISTACK_URL=https://shop.example.com",
	]);
});

test("replicas follow the autoscaler, and a stopped service runs none", () => {
	const count = (service: object) => compile({ service }).spec.Mode;
	expect(count({ scaledReplicas: 5 })).toEqual({ Replicated: { Replicas: 5 } });
	expect(count({ scaledReplicas: 5, desiredState: "stopped" })).toEqual({
		Replicated: { Replicas: 0 },
	});
});

test("anything holding data or a host port stops before it starts, data on its own node", () => {
	const bind = appSpec({
		mounts: [{ kind: "bind", hostPath: "/srv", target: "/srv" }],
	});
	for (const over of [{ mounts: [volumeMount] }, { spec: bind }]) {
		const { spec, task } = compile({ ...over, pinNodeId: NODE });
		expect(spec.UpdateConfig?.Order).toBe("stop-first");
		expect(task.Placement?.Constraints).toEqual([`node.id==${NODE}`]);
		expect(() => compile(over)).toThrow("needs a node to pin");
	}
	const port = (mode?: "host" | "ingress") =>
		compile({
			spec: appSpec({
				ports: [{ target: 80, published: 8080, protocol: "tcp", mode }],
			}),
		}).spec;
	expect(port().UpdateConfig?.Order).toBe("stop-first");
	expect(port().EndpointSpec?.Ports?.[0]?.PublishMode).toBe("host");
	expect(port("ingress").UpdateConfig?.Order).toBe("start-first");
});

test("volumes are named after the row and labelled; adopted ones stay untouched", () => {
	const mounts = (over: object) =>
		compile({ mounts: [volumeMount], pinNodeId: NODE, ...over }).box.Mounts;
	expect(mounts({ disposable: true })).toMatchObject([
		{
			Source: "ls-vol-data",
			Target: "/data",
			VolumeOptions: {
				Labels: {
					"logistack.managed": "true",
					"logistack.resource": "mnt_data",
					"logistack.disposable": "true",
				},
			},
		},
	]);
	expect(JSON.stringify(mounts({}))).not.toContain("disposable");
	expect(mounts({ adoptedVolumes: { mnt_data: "their-volume" } })).toEqual([
		{
			Type: "volume",
			Source: "their-volume",
			Target: "/data",
			ReadOnly: false,
		},
	]);
});

test("a file's Swarm name follows its content, and its content never enters the spec", () => {
	const secret = (content: string) => ({
		mounts: [
			{
				id: "mnt_k",
				kind: "secret",
				target: "/run/k",
				readOnly: true,
				content,
			},
		] as const,
	});
	const over = (c: string) => ({ mounts: [...secret(c).mounts] });
	const [file] = serviceFiles(input(over("hunter2")));
	expect(file).toMatchObject({ kind: "secret", data: "hunter2" });
	expect(serviceFiles(input(over("hunter2")))[0]?.name).toBe(
		file?.name as string,
	);
	expect(serviceFiles(input(over("other")))[0]?.name).not.toBe(file?.name);
	const { spec, box } = compile(over("hunter2"));
	expect(box.Secrets).toMatchObject([
		{ SecretName: file?.name, File: { Name: "/run/k" } },
	]);
	expect(JSON.stringify(spec)).not.toContain("hunter2");
	expect(() => compileService(input(over("x")))).toThrow("has no Swarm id");
});

test("a service joins only the networks it needs", () => {
	const all = {
		environment: "env",
		ingress: "ing",
		db: "db",
		storage: "sto",
		game: "gam",
	};
	const domains = [{ port: 80 }];
	expect(networks(compile({ networks: all }).task)).toEqual(["env"]);
	expect(networks(compile({ networks: all, domains }).task)).toEqual([
		"env",
		"ing",
	]);
	expect(networks(db("postgres", { networks: all, domains }).task)).toEqual([
		"env",
		"db",
	]);
	expect(compile().task.Networks?.[0]?.Aliases).toEqual(["web"]);
	expect(() => compile({ service: { slug: "web.evil" } })).toThrow("DNS label");
});

test("health: a public app gets a port check, unless its image cannot run one", () => {
	const check = (over: Parameters<typeof input>[0]) =>
		compile(over).box.Healthcheck?.Test;
	const domains = [{ port: 80 }];
	expect(check({})).toBeUndefined();
	expect(check({ domains })?.[1]).toContain(":1F90 ");
	expect(check({ domains, imageShell: false })).toBeUndefined();
	const http = appSpec({
		healthcheck: { type: "http", port: 80, path: "/a'; reboot '" },
	});
	const line = check({ spec: http })?.[1] as string;
	const echoed = Bun.spawnSync([
		"sh",
		"-c",
		`wget() { printf '%s\\n' "$4"; }; ${line}`,
	]);
	expect(echoed.stdout.toString()).toBe("http://127.0.0.1:80/a'; reboot '\n");
	expect(() => check({ spec: http, imageShell: false })).toThrow("no /bin/sh");
	const command = appSpec({
		healthcheck: { type: "command", command: ["ok", "a b"] },
	});
	expect(check({ spec: command, imageShell: false })).toEqual([
		"CMD",
		"ok",
		"a b",
	]);
});

test("every database engine: its data volume, a health check, one copy, no password in argv", () => {
	const dirs: Record<DatabaseEngine, string> = {
		postgres: "/var/lib/postgresql/data",
		mysql: "/var/lib/mysql",
		mariadb: "/var/lib/mysql",
		mongo: "/data/db",
		redis: "/data",
		libsql: "/var/lib/sqld",
	};
	for (const engine of databaseEngines) {
		const env = databaseCredentials(engine);
		const { spec, box } = db(engine, { env, service: { scaledReplicas: 3 } });
		expect(box.Mounts).toMatchObject([
			{ Type: "volume", Source: "ls-vol-app1", Target: dirs[engine] },
		]);
		expect(box.Healthcheck?.Test?.length).toBeGreaterThan(1);
		expect(spec.Mode).toEqual({ Replicated: { Replicas: 1 } });
		expect(spec.UpdateConfig?.Order).toBe("stop-first");
		const argv = JSON.stringify([box.Command, box.Args, box.Healthcheck]);
		for (const [key, value] of Object.entries(env)) {
			if (value !== "root") expect(argv).not.toContain(value);
			if (key !== LIBSQL_ENV.authToken)
				expect(() => db(engine, { env: { ...env, [key]: "" } })).toThrow(key);
		}
	}
});

test("Postgres 18 and later keep their data one directory up", () => {
	for (const [version, dir] of [
		["17-alpine", "/var/lib/postgresql/data"],
		["18", "/var/lib/postgresql"],
		["18.1-alpine", "/var/lib/postgresql"],
		["latest", "/var/lib/postgresql"],
	] as const) {
		const spec = database("postgres", version);
		expect(dataDirOf(spec as never)).toBe(dir);
		expect(db("postgres", { spec }).box.Mounts?.[0]?.Target).toBe(dir);
	}
});

test("an upgraded or adopted database mounts the volume that holds its data", () => {
	const source = (over: object) =>
		(db("postgres", over).box.Mounts?.[0] as { Source?: string } | undefined)
			?.Source;
	expect(source({ dataVolumeOwner: "dbu_up2" })).toBe("ls-vol-up2");
	expect(source({ adoptedVolumes: { svc_app1: "pgdata" } })).toBe("pgdata");
});

test("public access turns TLS on, with a key only the engine's user reads", () => {
	const tls = { certPem: "CERT", keyPem: "KEY" };
	const key = (version: string) =>
		db("postgres", {
			tls,
			spec: database("postgres", version),
		}).box.Secrets?.find((s) => s.File?.Name === DB_TLS_FILES.key)?.File;
	expect(key("17")).toMatchObject({ UID: "999", Mode: 0o600 });
	expect(key("17-alpine")).toMatchObject({ UID: "70", Mode: 0o600 });
	for (const engine of [
		"postgres",
		"mysql",
		"mariadb",
		"mongo",
		"redis",
	] as const) {
		const { spec, box } = db(engine, { tls });
		expect(JSON.stringify([box.Command, box.Args])).toContain(
			"/run/secrets/ls-tls",
		);
		expect(JSON.stringify(spec)).not.toContain('"KEY"');
		expect(
			JSON.stringify([db(engine).box.Command, db(engine).box.Args]),
		).not.toContain("ls-tls");
	}
});

test("object storage and games refuse to start without their minted credentials", () => {
	const id = "STORAGE_ACCESS_KEY_ID";
	const secret = "STORAGE_SECRET_ACCESS_KEY";
	for (const [engine, ...names] of [
		["minio", ["MINIO_ROOT_USER", id], ["MINIO_ROOT_PASSWORD", secret]],
		["rustfs", ["RUSTFS_ACCESS_KEY", id], ["RUSTFS_SECRET_KEY", secret]],
		["seaweedfs", ["AWS_ACCESS_KEY_ID", id], ["AWS_SECRET_ACCESS_KEY", secret]],
		[
			"garage",
			["GARAGE_ADMIN_TOKEN", "STORAGE_ADMIN_TOKEN"],
			["GARAGE_RPC_SECRET", "STORAGE_RPC_SECRET"],
		],
	] as const) {
		const over = {
			spec: { kind: "storage", engine, resources: {} } as never,
			env: storageCredentials(engine),
			pinNodeId: NODE,
			networks: { environment: "env", ingress: "ing", storage: "sto" },
		};
		const { task, box } = compile(over);
		expect(networks(task)).toEqual(["env", "sto"]);
		expect(box.Image).toMatch(/@sha256:[0-9a-f]{64}$/);
		expect(box.Mounts?.[0]?.Target).toBe(storageEngineDefs[engine].dataDir);
		expect(box.Env).toEqual(
			expect.arrayContaining(
				names.map(([name, from]) => `${name}=${over.env[from]}`),
			),
		);
		expect(() => compile({ ...over, env: {} })).toThrow("needs env");
		const networksWithout = { environment: "env", ingress: "ing" };
		expect(() => compile({ ...over, networks: networksWithout })).toThrow(
			"storage network",
		);
	}
	const settings = {
		game: "mumble",
		serverName: "Voice",
		welcomeText: "Hi",
		maxUsers: 5,
		private: true,
	} as const;
	const game = {
		spec: { kind: "game", settings, port: 64738, resources: {} } as never,
		pinNodeId: NODE,
		networks: { environment: "env", ingress: "ing", game: "gam" },
	};
	const env = gameCredentials(settings);
	const { spec, task, box } = compile({ ...game, env });
	expect(networks(task)).toEqual(["env", "gam"]);
	expect(box.Env).toContain(
		`MUMBLE_CONFIG_SERVERPASSWORD=${env[GAME_ENV.join]}`,
	);
	expect(spec.EndpointSpec?.Ports).toMatchObject([
		{ PublishedPort: 64738, Protocol: "tcp" },
		{ PublishedPort: 64738, Protocol: "udp" },
	]);
	expect(() => compile({ ...game, env: { [GAME_ENV.admin]: "x" } })).toThrow(
		GAME_ENV.join,
	);
});

test("a service moved from another platform keeps its names and routes there", () => {
	const { spec, task, box } = compile({
		networks: { environment: "env", ingress: "ing", bridge: "old-net" },
		bridgeAliases: ["old-name"],
		bridgeLabels: { "traefik.enable": "true" },
		bridgeContainerLabels: { "logistack.managed": "false", x: "y" },
	});
	expect(task.Networks?.at(-1)).toEqual({
		Target: "old-net",
		Aliases: ["old-name"],
	});
	expect(spec.Labels?.["traefik.enable"]).toBe("true");
	expect(box.Labels).toMatchObject({ "logistack.managed": "true", x: "y" });
	const domain = {
		hostname: "a.example.com",
		port: 80,
		pathPrefix: "/api",
		https: true,
	};
	const labels = (flavor: "traefik-swarm" | "traefik-docker") =>
		bridgeRouterLabels("svc_a", "old-net", [domain], flavor);
	const router = "traefik.http.routers.ls-svc-a-0";
	expect(labels("traefik-swarm")).toMatchObject({
		"traefik.swarm.network": "old-net",
		[`${router}.rule`]: "Host(`a.example.com`) && PathPrefix(`/api`)",
		[`${router}.entrypoints`]: "websecure",
		[`${router}.tls.certresolver`]: "letsencrypt",
		"traefik.http.services.ls-svc-a-0.loadbalancer.server.port": "80",
	});
	expect(labels("traefik-docker")).toMatchObject({
		"traefik.docker.network": "old-net",
		[`${router}.entrypoints`]: "https",
	});
});
