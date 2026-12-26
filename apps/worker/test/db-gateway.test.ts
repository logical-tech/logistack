// A real Postgres with a certificate behind the gateway, on an organization's own network.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type CompileServiceInput,
	compileService,
	DB_TLS_FILES,
	dockerName,
	gatewayName,
	orgDbNetworkName,
	serviceFiles,
} from "@logistack/core";
import { createDb, databaseAccess, deployment } from "@logistack/db";
import { createDockerClient } from "@logistack/docker";
import { eq } from "drizzle-orm";
import { ensureOrgDbNetwork } from "../src/apply.ts";
import { sealFile } from "../src/caddy-storage.ts";
import type { Ctx } from "../src/ctx.ts";
import {
	databaseTls,
	reconcileDbAccess,
	rollRenewedCertificates,
} from "../src/db-access.ts";
import {
	allowList,
	gatewayOptions,
	isAllowed,
	startGateway,
} from "../src/db-gateway.ts";
import { svcName } from "../src/load.ts";
import { guardDockerObjects, removeDockerObjects } from "./cleanup.ts";
import {
	BUSYBOX,
	hasSwarm,
	id,
	pinned,
	pinnedVersion,
	docker as sh,
	type TestWorker,
	testWorker,
} from "./harness.ts";

const P = `ls-test-g${crypto.randomUUID().slice(0, 4)}-`;
const LABEL = { "logistack.test": "dbgw" };
const SERVICE = "svc_dbgw0000000000000000000000";
const ORG_A = "dbgwOrgAlpha";
const ORG_B = "dbgwOrgBravo";
const HOST_PORT = 20_000 + Math.floor(Math.random() * 20_000);
const PASSWORD = "gw-test-password";
const docker = createDockerClient();
const dir = mkdtempSync(join(tmpdir(), P));
const quiet = (...argv: string[]) =>
	Bun.spawnSync(argv, { stdout: "ignore", stderr: "ignore" });

// Only what ensureOrgDbNetwork reads; no stack api here, so nothing gets attached.
const ctx = {
	docker,
	cfg: {
		LS_NAME_PREFIX: P,
		LS_SCOPE_LABELS: LABEL,
		LS_STACK_NAME: `${P}nostack`,
	},
} as unknown as Ctx;

let certPem = "";
let orgB = "";

const connect = (port: number, ssl: unknown) =>
	createDb(`postgres://postgres:${PASSWORD}@127.0.0.1:${port}/postgres`, {
		ssl: ssl as never,
		connect_timeout: 5,
		max: 1,
		onnotice: () => {},
	}).$client;

/** Whether a query over `ssl` succeeds, and over TLS. */
async function probe(port: number, ssl: unknown) {
	const sql = connect(port, ssl);
	try {
		const [row] = await sql<{ ssl: boolean }[]>`
			select ssl from pg_stat_ssl where pid = pg_backend_pid()`;
		return { ok: true as const, tls: row?.ssl === true };
	} catch (e) {
		return { ok: false as const, error: String(e) };
	} finally {
		await sql.end({ timeout: 1 }).catch(() => {});
	}
}

const verified = () => ({ ca: certPem, servername: "db.test" });

/** Asks Postgres for TLS. */
const SSL_REQUEST = new Uint8Array([0, 0, 0, 8, 4, 210, 22, 47]);
/** Starts a Postgres session without asking for TLS. */
const PLAIN_STARTUP = (() => {
	const params = "user\0postgres\0database\0postgres\0\0";
	const packet = Buffer.alloc(8 + params.length);
	packet.writeInt32BE(packet.length, 0);
	packet.writeInt32BE(196608, 4); // protocol 3.0
	packet.write(params, 8, "latin1");
	return packet;
})();

/**
 * Sends a client's first packet and reports whether anything answered before the socket closed.
 * A client library would retry a dropped connection forever.
 */
async function opening(
	port: number,
	packet: Uint8Array,
): Promise<"answered" | "closed"> {
	return new Promise((resolve) => {
		let answered = false;
		Bun.connect({
			hostname: "127.0.0.1",
			port,
			socket: {
				open: (s) => void s.write(packet),
				data: (s) => {
					answered = true;
					s.end();
				},
				close: () => resolve(answered ? "answered" : "closed"),
				error: () => resolve(answered ? "answered" : "closed"),
			},
		}).catch(() => resolve("closed"));
	});
}

describe.skipIf(!hasSwarm)("database gateway and org network", () => {
	beforeAll(async () => {
		guardDockerObjects(P);
		const key = join(dir, "key.pem");
		const crt = join(dir, "cert.pem");
		Bun.spawnSync(
			[
				"openssl",
				"req",
				"-x509",
				"-newkey",
				"rsa:2048",
				"-nodes",
				"-days",
				"1",
				"-subj",
				"/CN=db.test",
				"-addext",
				"subjectAltName=DNS:db.test",
				"-keyout",
				key,
				"-out",
				crt,
			],
			{ stderr: "ignore" },
		);
		certPem = readFileSync(crt, "utf8");
		await ensureOrgDbNetwork(ctx, ORG_A);
		orgB = await ensureOrgDbNetwork(ctx, ORG_B);
		const env = sh(
			"network",
			"create",
			"--driver",
			"overlay",
			"--attachable",
			"--label",
			"logistack.test=dbgw",
			`${P}env`,
		);
		const input: CompileServiceInput = {
			service: {
				id: SERVICE,
				organizationId: ORG_B,
				environmentId: "env_dbgw00000000000000000000",
				slug: "orders-db",
				desiredState: "running",
				spec: {
					kind: "database",
					engine: "postgres",
					version: pinnedVersion("postgres", "17-alpine"),
					credentialsRef: "test",
					resources: {},
				},
			},
			deploymentId: "dep_dbgw",
			env: { POSTGRES_PASSWORD: PASSWORD },
			context: {
				project: "DBGW",
				environment: "test",
				service: "orders-db",
				domains: [],
			},
			mounts: [],
			domains: [],
			networks: { environment: env, ingress: env, db: orgB },
			pinNodeId: sh("info", "-f", "{{.Swarm.NodeID}}"),
			tls: { certPem, keyPem: readFileSync(key, "utf8") },
			fileIds: {},
			scope: { namePrefix: P, labels: LABEL },
		};
		for (const f of serviceFiles(input)) {
			const { ID } = await docker.secrets.create({
				Name: f.name,
				Labels: f.labels,
				Data: f.data,
			});
			input.fileIds[f.name] = ID;
		}
		const spec = compileService(input);
		// The test reaches the database from the host; production reaches it only on overlays.
		spec.EndpointSpec = {
			Mode: "vip",
			Ports: [
				{
					Protocol: "tcp",
					TargetPort: 5432,
					PublishedPort: HOST_PORT,
					PublishMode: "host",
				},
			],
		};
		await docker.services.create(spec);
		const deadline = Date.now() + 180_000;
		for (;;) {
			const r = await probe(HOST_PORT, false);
			if (r.ok) break;
			if (Date.now() > deadline) throw new Error(`postgres not up: ${r.error}`);
			await Bun.sleep(1000);
		}
	}, 240_000);

	afterAll(async () => {
		removeDockerObjects(P);
		rmSync(dir, { recursive: true, force: true });
	}, 120_000);

	test("the database serves TLS beside plain, so internal clients are unchanged", async () => {
		expect(await probe(HOST_PORT, false)).toEqual({ ok: true, tls: false });
		expect(await opening(HOST_PORT, PLAIN_STARTUP)).toBe("answered");
		expect(await probe(HOST_PORT, verified())).toEqual({ ok: true, tls: true });
	});

	test("through the gateway a plain connection is refused and TLS is accepted", async () => {
		const gw = await startGateway({
			port: 0,
			hostname: "127.0.0.1",
			upstream: { host: "127.0.0.1", port: HOST_PORT },
			mode: "postgres",
			allow: ["127.0.0.1/32"],
		});
		try {
			expect(await opening(gw.port, PLAIN_STARTUP)).toBe("closed");
			// The certificate verifies against its name: this is what `sslmode=verify-full` checks.
			expect(await probe(gw.port, verified())).toEqual({ ok: true, tls: true });
		} finally {
			gw.stop();
		}
	}, 30_000);

	test("a source address outside the allowlist is refused", async () => {
		const gw = await startGateway({
			port: 0,
			hostname: "127.0.0.1",
			upstream: { host: "127.0.0.1", port: HOST_PORT },
			mode: "postgres",
			allow: ["192.0.2.0/24", "2001:db8::/32"],
		});
		try {
			expect(await opening(gw.port, SSL_REQUEST)).toBe("closed");
		} finally {
			gw.stop();
		}
	}, 30_000);

	test("a port forward closes at its expiry, dropping open connections", async () => {
		const gw = await startGateway({
			port: 0,
			hostname: "127.0.0.1",
			upstream: { host: "127.0.0.1", port: HOST_PORT },
			mode: "postgres",
			allow: ["127.0.0.1"],
			expiresAt: new Date(Date.now() + 3000),
		});
		expect(await probe(gw.port, verified())).toEqual({ ok: true, tls: true });
		// A connection held open across the deadline: the SSLRequest gets Postgres's "S", then silence.
		let answer = "";
		const dropped = new Promise<void>((resolve) => {
			Bun.connect({
				hostname: "127.0.0.1",
				port: gw.port,
				socket: {
					open: (sock) => void sock.write(SSL_REQUEST),
					data: (_s, d) => {
						answer += String.fromCharCode(...d);
					},
					close: () => resolve(),
				},
			});
		});
		await gw.closed;
		await dropped;
		expect(answer).toBe("S");
		const refused = await Bun.connect({
			hostname: "127.0.0.1",
			port: gw.port,
			socket: { data: () => {} },
		}).then(
			(sock) => {
				sock.end();
				return false;
			},
			() => true,
		);
		expect(refused).toBe(true);
	}, 30_000);

	test("a database of another organization is not reachable", async () => {
		const name = `${P}${dockerName("svc", SERVICE)}`;
		const ready = (net: string, host: string) =>
			quiet(
				"docker",
				"run",
				"--rm",
				"--label",
				"logistack.test=dbgw",
				"--network",
				net,
				pinned("postgres:17-alpine"),
				"pg_isready",
				"-h",
				host,
				"-t",
				"5",
			).exitCode === 0;
		const task = (await docker.tasks.list({ service: [name] })).find(
			(t) => t.Status.State === "running",
		);
		const attachments = JSON.parse(
			sh("inspect", "-f", "{{json .NetworksAttachments}}", task?.ID ?? ""),
		) as { Network: { ID: string }; Addresses: string[] }[];
		const ip = attachments
			.find((a) => a.Network.ID === orgB)
			?.Addresses[0]?.split("/")[0];
		expect(ip).toBeTruthy();
		const netA = orgDbNetworkName(ORG_A, P);
		const netB = orgDbNetworkName(ORG_B, P);
		expect(ready(netB, name)).toBe(true);
		expect(ready(netA, name)).toBe(false);
		expect(ready(netA, ip as string)).toBe(false);
	}, 60_000);
});

describe.skipIf(!hasSwarm)("access rows", () => {
	let t: TestWorker;
	beforeAll(async () => {
		t = await testWorker("dba", {
			...{ swarm: true, env: { LS_GATEWAY_IMAGE: BUSYBOX } },
		});
	}, 60_000);
	afterAll(() => t?.stop(), 60_000);

	/** Caddy's stored files for one certificate, as its Redis module writes them. */
	const issue = async (name: string, hostname: string, days: number) => {
		const path = (ext: string) => join(t.workDir, `${name}.${ext}`);
		Bun.spawnSync(
			[
				...["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes"],
				...["-days", `${days}`, "-subj", `/CN=${hostname}`],
				...["-addext", `subjectAltName=DNS:${hostname}`],
				...["-keyout", path("key"), "-out", path("crt")],
			],
			{ stderr: "ignore" },
		);
		for (const ext of ["key", "crt"])
			await t.ctx.bus.redis.set(
				`caddy/certificates/acme/${name}/${name}.${ext}`,
				JSON.stringify(
					await sealFile(await Bun.file(path(ext)).bytes(), new Date()),
				),
			);
		return Bun.file(path("crt")).text();
	};
	const addDatabase = () =>
		t.addService({
			...{ kind: "database", engine: "postgres", version: "17" },
			...{ credentialsRef: "test", resources: {} },
		});
	/** The database as Swarm would run it: pinned, on its organization's network. */
	const run = async (serviceId: string) => {
		await ensureOrgDbNetwork(t.ctx, t.orgId);
		sh(
			...["service", "create", "-d", "--no-resolve-image"],
			...["--name", svcName(t.ctx, serviceId), "--stop-grace-period", "1s"],
			...["--label", `logistack.test=${t.tag}`],
			...["--network", orgDbNetworkName(t.orgId, t.prefix)],
			"--constraint",
			`node.id==${sh("info", "-f", "{{.Swarm.NodeID}}")}`,
			...[BUSYBOX, "sleep", "3600"],
		);
	};
	const allow = async (
		serviceId: string,
		more: Partial<typeof databaseAccess.$inferInsert>,
	) =>
		id(
			await t.db
				.insert(databaseAccess)
				.values({
					...{ organizationId: t.orgId, serviceId, kind: "forward" },
					port: 40_000 + Math.floor(Math.random() * 20_000),
					...{ allowedCidrs: ["203.0.113.7"], tlsRequired: false },
					...more,
				} as typeof databaseAccess.$inferInsert)
				.returning(),
		);
	const row = async (accessId: string) =>
		(
			await t.db
				.select()
				.from(databaseAccess)
				.where(eq(databaseAccess.id, accessId))
		)[0];
	const gateway = (accessId: string) =>
		t.ctx.docker.services
			.inspect(gatewayName(accessId, t.prefix))
			.catch(() => undefined);
	const deployments = async (serviceId: string) =>
		t.db.$count(deployment, eq(deployment.serviceId, serviceId));

	test("a forward opens once its database runs, and closes on expiry or with its row", async () => {
		const database = await addDatabase();
		const later = new Date(Date.now() + 3_600_000);
		const [first, second] = [
			await allow(database, { expiresAt: later }),
			await allow(database, {}),
		];
		await reconcileDbAccess(t.ctx);
		expect(await row(first)).toMatchObject({ status: "pending" });
		expect(await gateway(first)).toBeUndefined();

		await run(database);
		await reconcileDbAccess(t.ctx);
		expect(await row(first)).toMatchObject({
			...{ status: "active", statusMessage: null },
		});
		const opened = await gateway(first);
		expect(opened?.Spec.TaskTemplate.ContainerSpec.Env).toContain(
			"LS_GW_ALLOW=203.0.113.7",
		);
		await reconcileDbAccess(t.ctx);
		expect((await gateway(first))?.Version.Index).toBe(
			opened?.Version.Index as number,
		);
		await t.db
			.update(databaseAccess)
			.set({ allowedCidrs: ["198.51.100.0/24"] })
			.where(eq(databaseAccess.id, first));
		await reconcileDbAccess(t.ctx);
		expect(
			(await gateway(first))?.Spec.TaskTemplate.ContainerSpec.Env,
		).toContain("LS_GW_ALLOW=198.51.100.0/24");

		await reconcileDbAccess(t.ctx, later);
		expect(await row(first)).toBeUndefined();
		expect(await gateway(first)).toBeUndefined();
		expect(await gateway(second)).toBeDefined();
		await t.db.delete(databaseAccess).where(eq(databaseAccess.id, second));
		await reconcileDbAccess(t.ctx);
		expect(await gateway(second)).toBeUndefined();
	}, 30_000);

	test("public access waits for a certificate, and a renewed one is deployed once", async () => {
		const database = await addDatabase();
		await run(database);
		const access = await allow(database, {
			...{ kind: "public", hostname: "db.example.test", tlsRequired: true },
		});
		await issue("other", "other.example.test", 90);
		await reconcileDbAccess(t.ctx);
		expect(await row(access)).toMatchObject({ status: "waiting_certificate" });
		expect(await gateway(access)).toBeUndefined();
		expect(await databaseTls(t.ctx, database)).toBeUndefined();
		expect(await deployments(database)).toBe(0);

		const certPem = await issue("db", "db.example.test", 30);
		await reconcileDbAccess(t.ctx);
		expect(await deployments(database)).toBe(1);
		const pair = await databaseTls(t.ctx, database);
		expect(pair?.certPem).toBe(certPem);
		expect(pair?.keyPem).toContain("PRIVATE KEY");
		await rollRenewedCertificates(t.ctx);
		expect(await deployments(database)).toBe(1);
		// The database still serves without it: nothing opens until it does.
		await reconcileDbAccess(t.ctx);
		expect(await gateway(access)).toBeUndefined();

		const secret = `${t.prefix}crt`;
		await t.ctx.docker.secrets.create({
			...{ Name: secret, Labels: { "logistack.test": t.tag }, Data: certPem },
		});
		sh(
			...["service", "update", "-d", "--no-resolve-image", "--secret-add"],
			`source=${secret},target=${DB_TLS_FILES.crt}`,
			svcName(t.ctx, database),
		);
		await reconcileDbAccess(t.ctx);
		expect(await row(access)).toMatchObject({ status: "active" });
		expect(await gateway(access)).toBeDefined();

		const wildcard = await issue("wildcard", "*.example.test", 60);
		await rollRenewedCertificates(t.ctx);
		expect(await deployments(database)).toBe(2);
		expect((await databaseTls(t.ctx, database))?.certPem).toBe(wildcard);
	}, 30_000);
});

test("the allowlist matches addresses and ranges, IPv4-mapped clients included; empty it lets nobody in", () => {
	const list = allowList(["203.0.113.7", "198.51.100.0/24", "2001:db8::/32"]);
	for (const [address, allowed] of [
		["203.0.113.7", true],
		["::ffff:203.0.113.7", true],
		["198.51.100.200", true],
		["2001:db8::1", true],
		["203.0.113.8", false],
		["198.51.101.1", false],
		["2001:db9::1", false],
		["127.0.0.1", false],
	] as const)
		expect([address, isAllowed(list, address)]).toEqual([address, allowed]);
	expect(isAllowed(allowList([]), "127.0.0.1")).toBe(false);
});

test("the gateway reads its compiled environment and refuses to start on a bad one", () => {
	const env = {
		...{ LS_GW_LISTEN: "15000", LS_GW_UPSTREAM: "ls-svc-ab12:5432" },
		...{ LS_GW_MODE: "postgres", LS_GW_ALLOW: "203.0.113.7,198.51.100.0/24" },
		LS_GW_EXPIRES_AT: "2026-11-08T12:00:00.000Z",
	};
	expect(gatewayOptions(env)).toEqual({
		port: 15000,
		upstream: { host: "ls-svc-ab12", port: 5432 },
		mode: "postgres",
		allow: ["203.0.113.7", "198.51.100.0/24"],
		expiresAt: new Date("2026-11-08T12:00:00.000Z"),
	});
	const { LS_GW_ALLOW: _, LS_GW_EXPIRES_AT: __, ...bare } = env;
	expect(gatewayOptions(bare)).toMatchObject({ allow: [] });
	expect(gatewayOptions(bare)).not.toHaveProperty("expiresAt");
	for (const bad of [
		{ LS_GW_MODE: "telnet" },
		{ LS_GW_UPSTREAM: "no-port" },
		{ LS_GW_LISTEN: undefined },
	])
		expect(() => gatewayOptions({ ...env, ...bad })).toThrow();
});
