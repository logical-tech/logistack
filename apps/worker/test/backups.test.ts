import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { backupSchedulerId, deploymentLogKey } from "@logistack/contracts";
import { encrypt } from "@logistack/core";
import {
	backupPolicy,
	backupRun,
	envVar,
	instanceSettings,
	mount,
	node,
	s3Destination,
	schedule,
	scheduleRun,
	service,
	stack,
} from "@logistack/db";
import { sha256Hex, signV4 } from "@logistack/providers";
import { generateIdentity } from "age-encryption";
import { eq, sql as sqlRaw } from "drizzle-orm";
import { readyScript, volumeRestoreScript } from "../src/backup-scripts.ts";
import { failLostRuns, processBackupJob } from "../src/backups.ts";
import { processService } from "../src/deploy.ts";
import { serverDisk } from "../src/destinations.ts";
import { openDestination } from "../src/open-destination.ts";
import { reconcilePass } from "../src/reconcile.ts";
import {
	type RunQueues,
	syncAllSchedulers,
	syncCleanupScheduler,
	syncPatchWindow,
} from "../src/schedulers.ts";
import { createScheduleRunner } from "../src/schedules.ts";
import { copyServiceEnv } from "../src/secrets.ts";
import {
	addPostgres,
	BUSYBOX,
	containerOf,
	docker,
	hasSwarm,
	id,
	pinned,
	pinnedVersion,
	psql,
	startAgent,
	type TestWorker,
	testWorker,
	until,
	webApp,
} from "./harness.ts";

const MINIO =
	"cgr.dev/chainguard/minio@sha256:3c60a2a8c4d33409a9bc7a623a7fcbfb4605adc3d89422d2f53b3f673a6e5597";
const S3 = { accessKeyId: "test-access", secretAccessKey: "test-secret-key" };
// Its tools image has zstd, so volume jobs need no package download.
const PG = pinned("postgres:17-alpine");
const COUNT = "select count(*) || '|' || sum(total) from orders";

const mongosh = (js: string) =>
	`mongosh --quiet -u root -p "$MONGO_INITDB_ROOT_PASSWORD" --authenticationDatabase admin shop --eval '${js}'`;

describe.skipIf(!hasSwarm)("backups", () => {
	let t: TestWorker;
	let agent: Awaited<ReturnType<typeof startAgent>>;
	let destinationId: string;
	const events: string[] = [];

	const sql = (serviceId: string, query: string) => psql(t, serviceId, query);
	const addPolicy = async (
		serviceId: string,
		more: Partial<typeof backupPolicy.$inferInsert> = {},
	) =>
		id(
			await t.db
				.insert(backupPolicy)
				.values({
					...{ serviceId, target: "database", cron: "0 3 * * *" },
					...{ s3DestinationId: destinationId, retention: {} },
					...more,
				} as typeof backupPolicy.$inferInsert)
				.returning(),
		);
	/** The same MinIO under another bucket or prefix. */
	const anotherDestination = async (
		where: Partial<typeof s3Destination.$inferInsert>,
	) => {
		const [minio] = await t.db
			.select()
			.from(s3Destination)
			.where(eq(s3Destination.id, destinationId));
		if (!minio) throw new Error("no destination");
		return id(
			await t.db
				.insert(s3Destination)
				.values({ ...minio, id: undefined, ...where })
				.returning(),
		);
	};
	const run = async (
		policyId: string,
		kind: "backup" | "restore" | "verify" = "backup",
		more: object = {},
	) => {
		const r = await processBackupJob(t.ctx, { policyId, kind, ...more });
		if (!r) throw new Error("no run");
		return r;
	};
	const objects = async (policyId: string) =>
		(
			await (
				await openDestination(t.ctx, destinationId)
			).list(`backups/${policyId}/`)
		).map((o) => o.key);
	const stored = async (key: string | null) =>
		new Uint8Array(
			await new Response(
				(await openDestination(t.ctx, destinationId)).download(key ?? ""),
			).arrayBuffer(),
		);
	/** A Postgres with a thousand orders in it. */
	const database = async () => {
		const serviceId = await addPostgres(t, "17-alpine");
		await sql(
			serviceId,
			"create table orders as select g id, g * 2 total from generate_series(1, 1000) g",
		);
		return serviceId;
	};
	const helpersOf = (runId: string) =>
		docker(
			...["service", "ls", "-q", "--filter"],
			`label=logistack.resource=${runId}`,
		);

	beforeAll(async () => {
		t = await testWorker("bak", {
			swarm: true,
			env: { LS_BACKUP_TOOLS_IMAGE: PG, LS_SCHEDULE_OUTPUT_LIMIT: "2000" },
		});
		const name = `${t.prefix}minio`;
		docker(
			...["run", "-d", "--rm", "--name", name, "-p", "127.0.0.1::9000"],
			...["--label", `logistack.test=${t.tag}`],
			...["-e", `MINIO_ROOT_USER=${S3.accessKeyId}`],
			...["-e", `MINIO_ROOT_PASSWORD=${S3.secretAccessKey}`],
			...[MINIO, "server", "/tmp/data"],
		);
		const endpoint = `http://${docker("port", name, "9000")}`;
		await until("minio", () =>
			fetch(`${endpoint}/minio/health/ready`).then(
				(r) => r.ok,
				() => false,
			),
		);
		const url = `${endpoint}/backups`;
		const headers = { "x-amz-content-sha256": await sha256Hex("") };
		const signed = await signV4(
			{ method: "PUT", url, headers },
			{ credentials: S3, region: "us-east-1", service: "s3" },
		);
		await until("the bucket", async () => {
			const r = await fetch(url, {
				method: "PUT",
				headers: { ...headers, ...signed },
			});
			return r.ok || r.status === 409;
		});
		await t.db.insert(instanceSettings).values({ allowPrivateHosts: true });
		destinationId = id(
			await t.db
				.insert(s3Destination)
				.values({
					...{ organizationId: t.orgId, name: "minio", endpoint },
					...{ region: "us-east-1", bucket: "backups", forcePathStyle: true },
					accessKeyId: S3.accessKeyId,
					secretEncrypted: await encrypt(t.ctx.masterKey, S3.secretAccessKey),
				})
				.returning(),
		);
		agent = await startAgent(t);
		t.ctx.bus.onEvent((e) => {
			if (e.type === "backup.failed")
				events.push(`${e.type} ${e.resource.id} ${e.organizationId}`);
		});
	}, 120_000);
	afterAll(async () => {
		await agent?.stop();
		await t?.stop();
	}, 60_000);

	test.concurrent("an encrypted dump restores the data into the database it came from", async () => {
		const orders = await database();
		const policy = await addPolicy(orders, {
			encryptionKeyEncrypted: await encrypt(
				t.ctx.masterKey,
				await generateIdentity(),
			),
		});
		const done = await run(policy);
		expect(done).toMatchObject({ status: "succeeded", error: null });
		const bytes = await stored(done.objectKey);
		expect(new TextDecoder().decode(bytes.subarray(0, 21))).toBe(
			"age-encryption.org/v1",
		);
		expect(done.checksum).toBe(
			`sha256:${new Bun.CryptoHasher("sha256").update(bytes).digest("hex")}`,
		);
		expect(done.sizeBytes).toBe(bytes.length);

		await sql(orders, "delete from orders where id > 10; create table extra()");
		const restored = await run(policy, "restore", { sourceRunId: done.id });
		expect(restored).toMatchObject({ status: "succeeded", error: null });
		expect(await sql(orders, COUNT)).toBe("1000|1001000");

		const spec = {
			...{ kind: "database" as const, engine: "postgres" as const },
			version: pinnedVersion("postgres", "17-alpine"),
			...{ credentialsRef: "test", resources: {} },
		};
		const copy = await t.addService(spec);
		await copyServiceEnv(t.ctx, orders, copy, null);
		expect(await t.deploy(copy)).toMatchObject({ status: "healthy" });
		await sql(orders, "delete from orders where id > 500");
		await run(policy, "restore", {
			...{ sourceRunId: done.id, targetServiceId: copy },
		});
		expect(await sql(copy, COUNT)).toBe("1000|1001000");
		expect(await sql(orders, "select count(*) from orders")).toBe("500");

		// A new service that cannot be deployed ends the restore, with the reason.
		const stuck = await t.addService(spec);
		await t.db
			.insert(envVar)
			.values(
				(
					await t.db.select().from(envVar).where(eq(envVar.scopeId, orders))
				).map(({ id: _, ...v }) => ({ ...v, scopeId: stuck })),
			);
		expect(await t.deploy(stuck)).toMatchObject({ status: "failed" });
		expect(
			await run(policy, "restore", {
				...{ sourceRunId: done.id, targetServiceId: stuck },
			}),
		).toMatchObject({
			status: "failed",
			error: expect.stringContaining(
				"POSTGRES_PASSWORD references a secret this service cannot use",
			),
		});

		await t.db
			.update(backupPolicy)
			.set({ encryptionKeyEncrypted: null })
			.where(eq(backupPolicy.id, policy));
		await sql(orders, "delete from orders where id > 10");
		expect(
			await run(policy, "restore", { sourceRunId: done.id }),
		).toMatchObject({
			status: "failed",
			error: "this backup is encrypted but its policy has no key",
		});
		expect(await sql(orders, "select count(*) from orders")).toBe("10");
	}, 60_000);

	test.concurrent("a backup restores and verifies after its policy moved to another destination", async () => {
		const orders = await database();
		const policy = await addPolicy(orders);
		const done = await run(policy);
		await t.db
			.update(backupPolicy)
			.set({ s3DestinationId: await anotherDestination({ prefix: "new" }) })
			.where(eq(backupPolicy.id, policy));
		await sql(orders, "delete from orders");
		expect(await run(policy, "verify")).toMatchObject({
			...{ status: "succeeded", error: null },
		});
		expect(
			await run(policy, "restore", { sourceRunId: done.id }),
		).toMatchObject({ status: "succeeded", error: null });
		expect(await sql(orders, COUNT)).toBe("1000|1001000");
	}, 60_000);

	test.concurrent("a damaged dump leaves the live data as it was", async () => {
		const orders = await database();
		const policy = await addPolicy(orders);
		const done = await run(policy);
		await sql(orders, "update orders set total = 0");
		const bytes = await stored(done.objectKey);
		const dest = await openDestination(t.ctx, destinationId);
		await dest.upload(
			done.objectKey ?? "",
			new Blob([bytes.slice(0, bytes.length - 2000)]).stream(),
			{},
		);
		const restore = () => run(policy, "restore", { sourceRunId: done.id });
		expect(await restore()).toMatchObject({
			status: "failed",
			error: expect.stringContaining("checksum does not match"),
		});
		expect(await sql(orders, COUNT)).toBe("1000|0");

		// Written damaged in the first place, so the checksum agrees.
		await t.db
			.update(backupRun)
			.set({ checksum: null })
			.where(eq(backupRun.id, done.id));
		expect(await restore()).toMatchObject({
			status: "failed",
			error: expect.stringContaining("pg_restore"),
		});
		expect(await sql(orders, COUNT)).toBe("1000|0");
	}, 60_000);

	const engines = {
		mysql: {
			version: pinnedVersion("mysql", "8.4"),
			env: { MYSQL_ROOT_PASSWORD: "root-secret" },
			add: `MYSQL_PWD="$MYSQL_ROOT_PASSWORD" mysql -uroot -e "create database if not exists shop; drop table if exists shop.orders; set cte_max_recursion_depth = 500; create table shop.orders as with recursive s(id) as (select 1 union all select id + 1 from s where id < 500) select id from s"`,
			wipe: `MYSQL_PWD="$MYSQL_ROOT_PASSWORD" mysql -uroot -e "truncate shop.orders"`,
			count: `MYSQL_PWD="$MYSQL_ROOT_PASSWORD" mysql -uroot -N -e "select count(*) from shop.orders"`,
		},
		mariadb: {
			version: pinnedVersion("mariadb", "11"),
			env: { MARIADB_ROOT_PASSWORD: "root-secret" },
			add: `mariadb -uroot -p"$MARIADB_ROOT_PASSWORD" -e "create or replace database shop; create table shop.orders as select seq id from mysql.seq_1_to_500"`,
			wipe: `mariadb -uroot -p"$MARIADB_ROOT_PASSWORD" -e "truncate shop.orders"`,
			count: `mariadb -uroot -p"$MARIADB_ROOT_PASSWORD" -N -e "select count(*) from shop.orders"`,
		},
		mongo: {
			version: pinnedVersion("mongo", "8"),
			env: {
				MONGO_INITDB_ROOT_USERNAME: "root",
				MONGO_INITDB_ROOT_PASSWORD: "root-secret",
			},
			add: mongosh(
				"db.orders.drop(); db.orders.insertMany(Array.from({ length: 500 }, (_, id) => ({ id })))",
			),
			wipe: mongosh("db.orders.deleteMany({})"),
			count: mongosh("print(db.orders.countDocuments())"),
		},
	} as const;
	test.concurrent.each(["mysql", "mariadb", "mongo"] as const)(
		"a %s dump is proved elsewhere, restored in place and in a new service",
		async (engine) => {
			const e = engines[engine];
			const spec = {
				...{ kind: "database" as const, engine, version: e.version },
				...{ credentialsRef: "test", resources: {} },
			};
			const serviceId = await t.addService(spec);
			for (const [key, value] of Object.entries(e.env))
				await t.setEnv(serviceId, key, value, { isSecret: true });
			expect(await t.deploy(serviceId)).toMatchObject({ status: "healthy" });
			const sh = async (script: string, of = serviceId) =>
				docker("exec", await containerOf(t, of), "sh", "-c", script);
			// Mongo answers its health check while its first start is still about to restart it.
			await until("the data", () =>
				sh(e.add).then(
					() => true,
					() => false,
				),
			);
			const policy = await addPolicy(serviceId);
			const done = await run(policy);
			await sh(e.wipe);
			expect(await run(policy, "verify")).toMatchObject({
				...{ status: "succeeded", error: null, sourceRunId: done.id },
			});
			expect(await sh(e.count)).toBe("0");
			expect(
				await run(policy, "restore", { sourceRunId: done.id }),
			).toMatchObject({ status: "succeeded", error: null });
			expect(await sh(e.count)).toBe("500");

			const copy = await t.addService(spec);
			await copyServiceEnv(t.ctx, serviceId, copy, null);
			expect(await t.deploy(copy)).toMatchObject({ status: "healthy" });
			expect(
				await run(policy, "restore", {
					...{ sourceRunId: done.id, targetServiceId: copy },
				}),
			).toMatchObject({ status: "succeeded", error: null });
			expect(await sh(e.count, copy)).toBe("500");
		},
		90_000,
	);

	test.concurrent("a restore waits until a new MongoDB has finished its first start", async () => {
		const name = `${t.prefix}first-start`;
		docker(
			...["run", "-d", "--name", name, "--label", `logistack.test=${t.tag}`],
			...["-e", "MONGO_INITDB_ROOT_USERNAME=root"],
			...["-e", "MONGO_INITDB_ROOT_PASSWORD=root-secret"],
			...[`mongo:${engines.mongo.version}`, "sh", "-c"],
			// Holds the temporary server of the init, which answers on TCP, long enough to be seen.
			"echo sleep 8 > /docker-entrypoint-initdb.d/slow.sh; exec docker-entrypoint.sh mongod",
		);
		const ready = Bun.spawn(
			["docker", "exec", name, "sh", "-c", readyScript("mongo")],
			{ stdout: "ignore", stderr: "pipe" },
		);
		expect(await new Response(ready.stderr).text()).toBe("");
		expect(docker("exec", name, "cat", "/proc/1/comm")).toBe("mongod");
	}, 60_000);

	test.concurrent("a verify restore proves the dump elsewhere and leaves nothing; a damaged one fails", async () => {
		const orders = await database();
		const policy = await addPolicy(orders);
		const done = await run(policy);
		await sql(orders, "update orders set total = 0 where id = 1");
		const good = await run(policy, "verify");
		expect(good).toMatchObject({
			status: "succeeded",
			sourceRunId: done.id,
			detail: expect.stringMatching(/tables? restored/),
		});
		expect(helpersOf(good.id)).toBe("");
		expect(await sql(orders, "select total from orders where id = 1")).toBe(
			"0",
		);

		const bytes = await stored(done.objectKey);
		const dest = await openDestination(t.ctx, destinationId);
		await dest.upload(
			done.objectKey ?? "",
			new Blob([bytes.slice(0, bytes.length / 2)]).stream(),
			{},
		);
		const damaged = await run(policy, "verify");
		expect(damaged).toMatchObject({ status: "failed" });
		expect(helpersOf(damaged.id)).toBe("");
	}, 60_000);

	test.concurrent("a dump that dies halfway is a failed run that leaves no object", async () => {
		const orders = await database();
		await sql(
			orders,
			"create table big as select md5(g::text) || md5((g + 1)::text) v from generate_series(1, 1500000) g",
		);
		const policy = await addPolicy(orders);
		const [cut] = await Promise.all([
			run(policy),
			sql(
				orders,
				`do $$ begin loop
					perform pg_stat_clear_snapshot();
					perform pg_terminate_backend(pid)
						from pg_stat_activity where query like 'COPY public.big%';
					exit when found; perform pg_sleep(0.01);
				end loop; end $$`,
			),
		]);
		expect(cut).toMatchObject({ status: "failed", objectKey: null });
		expect(cut.error).toContain("dump exited with 1");
		expect(await objects(policy)).toEqual([]);
		// Someone is told: a backup that quietly stops is found out on the day it is needed.
		await until("the event", () => events.some((e) => e.includes(cut.id)));
		expect(events).toContain(`backup.failed ${cut.id} ${t.orgId}`);

		await sql(orders, "drop table big, orders");
		await run(policy);
		expect(await run(policy, "verify")).toMatchObject({
			...{ status: "failed", error: "the restore produced no tables" },
		});
	}, 60_000);

	test.concurrent("retention keeps the newest backups of its policy and touches no other's", async () => {
		const orders = await database();
		const other = await addPolicy(orders);
		await run(other);
		const policy = await addPolicy(orders, { retention: { count: 2 } });
		const runs = [await run(policy), await run(policy), await run(policy)];
		expect(await objects(policy)).toEqual(
			runs.slice(1).map((r) => r.objectKey ?? ""),
		);
		expect(await objects(other)).toHaveLength(1);
		const restored = await run(policy, "restore", { sourceRunId: runs[0]?.id });
		expect(restored).toMatchObject({
			status: "failed",
			error: expect.stringContaining("retention deleted it"),
		});

		// A redelivered job finds its run finished; a switched-off policy does nothing on its own.
		await run(policy, "backup", { runId: runs[2]?.id });
		await t.db
			.update(backupPolicy)
			.set({ enabled: false, retention: sqlRaw`'null'::jsonb` })
			.where(eq(backupPolicy.id, policy));
		await processBackupJob(t.ctx, { policyId: policy, kind: "backup" });
		expect(await objects(policy)).toHaveLength(2);

		// Retention that cannot run (nonsense settings) does not make a good backup a failed one.
		await t.db
			.update(backupPolicy)
			.set({ enabled: true })
			.where(eq(backupPolicy.id, policy));
		expect(await run(policy)).toMatchObject({ status: "succeeded" });
		expect(await objects(policy)).toHaveLength(3);
	}, 60_000);

	const ownNode = async () =>
		id(
			await t.db.select().from(node).where(eq(node.swarmNodeId, agent.nodeId)),
		);

	test.concurrent("a folder on a node holds backups, whole files only", async () => {
		const orders = await database();
		const folder = join(realpathSync(t.workDir), "node-folder");
		mkdirSync(folder);
		const nodeId = await ownNode();
		const local = id(
			await t.db
				.insert(s3Destination)
				.values({
					...{ organizationId: t.orgId, name: "disk", kind: "local" as const },
					...{ nodeId, config: { path: folder } },
					...{ endpoint: "", region: "", bucket: "" },
					...{ accessKeyId: "", secretEncrypted: "" },
				})
				.returning(),
		);
		const policy = await addPolicy(orders, { s3DestinationId: local });
		try {
			const done = await run(policy);
			expect(done).toMatchObject({ status: "succeeded", error: null });
			expect(readdirSync(join(folder, "backups", policy))).toEqual([
				done.objectKey?.split("/").at(-1) as string,
			]);
			expect(helpersOf(done.id)).toBe("");
			await sql(orders, "delete from orders");
			await run(policy, "restore", { sourceRunId: done.id });
			expect(await sql(orders, COUNT)).toBe("1000|1001000");
		} finally {
			docker(
				"run",
				"--rm",
				"-v",
				`${folder}:/d`,
				BUSYBOX,
				"rm",
				"-rf",
				"/d/backups",
			);
		}
	}, 60_000);

	test.concurrent("a volume is archived with its service stopped and comes back in place or beside it", async () => {
		const app = await t.addService(webApp());
		const volumeName = id(
			await t.db
				.insert(mount)
				.values({
					...{ serviceId: app, kind: "volume", target: "/files" },
					volumeName: "files",
				})
				.returning(),
		);
		expect(await t.deploy(app)).toMatchObject({ status: "healthy" });
		const write = async (text: string) =>
			docker(
				"exec",
				await containerOf(t, app),
				"sh",
				"-c",
				`echo ${text} > /files/a`,
			);
		await write("before");
		const replicas = async () => {
			const mode = (await t.live(app)).Spec.Mode;
			return mode && "Replicated" in mode && mode.Replicated.Replicas;
		};
		const policy = await addPolicy(app, {
			...{ target: "volume", volumeName, pauseService: true },
		});

		const pause = () =>
			until("the pause", async () => (await replicas()) === 0);
		const [done] = await Promise.all([run(policy), pause()]);
		expect(done).toMatchObject({ status: "succeeded", error: null });
		expect(await replicas()).toBe(1);

		await write("after");
		const beside = await run(policy, "restore", {
			...{ sourceRunId: done.id, newVolume: true },
		});
		const volume = /volume (\S+)/.exec(beside.detail ?? "")?.[1] ?? "";
		const read = (v: string) =>
			docker(...["run", "--rm", "-v", `${v}:/d:ro`, BUSYBOX, "cat", "/d/a"]);
		expect(read(volume)).toBe("before");
		expect(docker("exec", await containerOf(t, app), "cat", "/files/a")).toBe(
			"after",
		);

		await Promise.all([
			run(policy, "restore", { sourceRunId: done.id }),
			pause(),
		]);
		expect(docker("exec", await containerOf(t, app), "cat", "/files/a")).toBe(
			"before",
		);

		// A damaged archive is found before the volume is emptied.
		await write("live");
		const bytes = await stored(done.objectKey);
		const dest = await openDestination(t.ctx, destinationId);
		await dest.upload(
			done.objectKey ?? "",
			new Blob([bytes.slice(0, bytes.length - 20)]).stream(),
			{},
		);
		expect(
			await run(policy, "restore", { sourceRunId: done.id }),
		).toMatchObject({ status: "failed" });
		expect(docker("exec", await containerOf(t, app), "cat", "/files/a")).toBe(
			"live",
		);

		// A backup that fails still hands the service back.
		const nowhere = await anotherDestination({ bucket: "missing" });
		await t.db
			.update(backupPolicy)
			.set({ s3DestinationId: nowhere })
			.where(eq(backupPolicy.id, policy));
		const [refused] = await Promise.all([run(policy), pause()]);
		expect(refused).toMatchObject({ status: "failed" });
		expect(await replicas()).toBe(1);
	}, 120_000);

	/** A service that keeps `text` in a volume, with a backup of it, for restores that go wrong. */
	const volumeService = async (more: object = {}) => {
		const app = await t.addService(webApp());
		const volumeName = id(
			await t.db
				.insert(mount)
				.values({
					...{ serviceId: app, kind: "volume", target: "/files" },
					volumeName: "files",
				})
				.returning(),
		);
		expect((await t.deploy(app)).status).toBe("healthy");
		const sh = async (command: string) =>
			docker("exec", await containerOf(t, app), "sh", "-c", command);
		await sh("echo before > /files/a");
		const policy = await addPolicy(app, {
			...{ target: "volume", volumeName, ...more },
		});
		const good = await run(policy);
		expect(good).toMatchObject({ status: "succeeded", error: null });
		await sh("echo live > /files/a");
		return {
			...{ app, policy, good, sh },
			volume: `${t.prefix}ls-vol-${volumeName.slice(4)}`,
			replicas: async () => {
				const mode = (await t.live(app)).Spec.Mode;
				return mode && "Replicated" in mode && mode.Replicated.Replicas;
			},
			held: async () =>
				(await t.db.select().from(service).where(eq(service.id, app)))[0]
					?.restoreRunId,
			/** A restore during which `meanwhile` runs, once the archive is being unpacked. */
			restore: async (
				meanwhile: (helper: string) => Promise<void>,
				after: Partial<TestWorker["ctx"]["nodes"]> = {},
			) => {
				const nodes = { ...t.ctx.nodes };
				nodes.exec = (nodeId, req, opts) => {
					const exec = t.ctx.nodes.exec(nodeId, req, opts);
					if (!req.cmd.includes(volumeRestoreScript)) return exec;
					const { write } = exec;
					exec.write = async (chunk) => {
						await write(chunk.slice(0, 40));
						const task = `label=com.docker.swarm.service.id=${"serviceId" in req.target && req.target.serviceId}`;
						await meanwhile(docker("ps", "-q", "--filter", task));
						Object.assign(nodes, after);
						exec.write = write;
						await write(chunk.slice(40));
					};
					return exec;
				};
				const r = await processBackupJob(
					{ ...t.ctx, nodes },
					{ policyId: policy, kind: "restore", sourceRunId: good.id },
				);
				if (!r) throw new Error("no run");
				return r;
			},
		};
	};

	test.concurrent("a restore cut off while it writes leaves the data as it was", async () => {
		const s = await volumeService();
		docker(
			...["service", "scale", "-d"],
			`${t.prefix}ls-svc-${s.app.slice(4)}=2`,
		);
		const cut = await s.restore(async (helper) => {
			docker("kill", helper);
		});
		expect(cut.status).toBe("failed");
		expect(cut.error).toContain("has the data from before the restore");
		expect(await s.sh("cat /files/a; ls -A /files")).toBe("live\na");
		expect(await s.held()).toBeNull();
		expect(await s.replicas()).toBe(2);
	}, 90_000);

	test.concurrent("a service whose data is uncertain stays off, keeps its backups and refuses deployments, until someone starts it", async () => {
		const s = await volumeService({ retention: { count: 1 } });
		const offline = () => {
			throw new Error("node offline");
		};
		const lost = await s.restore(
			async (helper) => {
				docker("kill", helper);
			},
			{ exec: offline, runJob: offline },
		);
		expect(lost.status).toBe("failed");
		expect(lost.error).toContain("stays off");
		expect(await s.held()).toBe(lost.id);
		expect(await s.replicas()).toBe(0);

		const refused = await run(s.policy);
		expect(refused.error).toContain("older backups are kept");
		expect(await objects(s.policy)).toEqual([s.good.objectKey ?? ""]);
		const second = id(
			await t.db
				.insert(mount)
				.values({
					...{ serviceId: s.app, kind: "volume", target: "/more" },
					volumeName: "more",
				})
				.returning(),
		);
		const other = await run(
			await addPolicy(s.app, { target: "volume", volumeName: second }),
			"restore",
			{ sourceRunId: s.good.id },
		);
		expect(other.error).toContain("another volume");
		const d = await t.deploy(s.app);
		expect(d).toMatchObject({ status: "failed" });
		expect(d.error).toContain("stays off");

		await t.db
			.update(backupRun)
			.set({ status: "running" })
			.where(eq(backupRun.id, lost.id));
		const undone = await run(s.policy, "restore", {
			...{ runId: lost.id, settleOnly: true },
		});
		expect(undone.error).toContain("has the data from before");
		expect(await s.held()).toBeNull();
		await reconcilePass(t.ctx);
		expect(await s.sh("cat /files/a; ls -A /files")).toBe("live\na");
	}, 120_000);

	test.concurrent("a backup whose job is gone fails; one that still has its job stays", async () => {
		const policyId = await addPolicy(await t.addService(webApp()));
		const rows = await t.db
			.insert(backupRun)
			.values(
				[1, 2].map(() => ({
					...{ policyId, kind: "backup" as const },
					startedAt: new Date(Date.now() - 120_000),
				})),
			)
			.returning();
		const [lost, scheduled] = rows.map((r) => r.id);
		// A scheduled job's id is not the run's.
		const job = await t.ctx.queues.backup.add("backup", {
			...{ policyId, kind: "backup" as const, runId: scheduled },
		});
		await failLostRuns(t.ctx);
		const after = await t.db
			.select()
			.from(backupRun)
			.where(eq(backupRun.policyId, policyId));
		await job.remove();
		expect(after.find((r) => r.id === lost)).toMatchObject({
			status: "failed",
			error: expect.stringContaining("The backup stopped twice"),
		});
		expect(after.find((r) => r.id === scheduled)?.status).toBe("running");
	}, 30_000);

	test.concurrent("a deployment waits for a restore of the service's data", async () => {
		const s = await volumeService();
		let queued = "";
		const done = await s.restore(async () => {
			queued = await t.queue(s.app);
			await processService(t.ctx, s.app);
			expect(await s.replicas()).toBe(0);
		});
		expect(done).toMatchObject({ status: "succeeded", error: null });
		expect((await t.row(queued)).status).toBe("queued");
		expect(
			await t.ctx.bus.redis.lrange(deploymentLogKey(queued), 0, -1),
		).toEqual([expect.stringContaining("waiting")]);
		await processService(t.ctx, s.app);
		expect((await t.finished(queued)).status).toBe("healthy");
		expect(await s.sh("cat /files/a")).toBe("before");
	}, 90_000);

	test.concurrent("a restore whose worker died runs again over what it left", async () => {
		const s = await volumeService();
		const [mine] = await t.db
			.insert(backupRun)
			.values({ policyId: s.policy, kind: "restore", sourceRunId: s.good.id })
			.returning();
		if (!mine) throw new Error("no run");
		const live = await t.live(s.app);
		await t.ctx.docker.services.update(s.app && live.ID, live.Version.Index, {
			...live.Spec,
			Mode: { Replicated: { Replicas: 0 } },
		});
		await until(
			"the stop",
			() => !docker(...["ps", "-q", "--filter"], `volume=${s.volume}`),
		);
		await t.ctx.bus.redis.set(`ls:backup:paused:${s.app}`, `${mine.id}:1`);
		await t.db
			.update(service)
			.set({ restoreRunId: mine.id })
			.where(eq(service.id, s.app));
		const helper = `${t.prefix}ls-rst-${mine.id.slice(4)}`;
		docker(
			...["service", "create", "-d", "--quiet", "--name", helper],
			...["--label", `logistack.test=${t.tag}`],
			...["--mount", `type=volume,source=${s.volume},target=/data`, BUSYBOX],
			...[
				"sh",
				"-c",
				"mkdir -p /data/.logistack-restore/new; echo half > /data/.logistack-restore/new/a; sleep 600",
			],
		);
		await until("the leftover", () =>
			docker(...["ps", "-q", "--filter"], `volume=${s.volume}`),
		);

		expect(
			await run(s.policy, "restore", {
				...{ runId: mine.id, sourceRunId: s.good.id },
			}),
		).toMatchObject({ status: "succeeded", error: null });
		expect(await s.replicas()).toBe(1);
		expect(await s.sh("cat /files/a; ls -A /files")).toBe("before\na");
	}, 120_000);

	test.concurrent("two backups of one policy at once leave no row whose file is gone", async () => {
		const s = await volumeService({ retention: { count: 1 } });
		await Promise.all([run(s.policy), run(s.policy)]);
		const rows = await t.db
			.select()
			.from(backupRun)
			.where(eq(backupRun.policyId, s.policy));
		expect(rows.map((r) => r.status)).toEqual(Array(3).fill("succeeded"));
		expect(
			rows.filter((r) => !r.prunedAt).map((r) => r.objectKey ?? ""),
		).toEqual(await objects(s.policy));
	}, 90_000);

	test.concurrent("an LSDC instance is copied whole while it writes, onto the server's disk, and comes back", async () => {
		const stackId = id(
			await t.db
				.insert(stack)
				.values({
					...{ environmentId: t.envId, name: "lsdc-acme" },
					...{ source: "template" as const, templateId: "lsdc" },
				})
				.returning(),
		);
		// Every transaction moves one unit between two rows and rewrites a few hundred others.
		const app = await t.addService(
			webApp({
				source: { type: "image", image: pinned("alpine:3.22") },
				command: [
					"sh",
					"-c",
					`apk add -q sqlite; cd /data; mkdir -p uploads; echo pdf > uploads/a.pdf; touch uploads/b uploads/c
[ -f app.db ] || sqlite3 app.db "pragma journal_mode = wal; create table bal (id integer primary key, n int); insert into bal values (1, 500), (2, 500); create table t (id integer primary key, v text); insert into t select value, hex(randomblob(400)) from generate_series(1, 20000); create table sys_files (path text, size int); insert into sys_files values ('a.pdf', 4), ('b', 0), ('c', 0); create table session (id text); insert into session values ('token'); create table verification (id text); create table sys_settings (key text primary key, value text)"
chown 1000:1000 app.db; touch /ready
while :; do echo "begin; update bal set n = n - 1 where id = 1; update t set v = hex(randomblob(400)) where id in (select abs(random() % 20000) from generate_series(1, 200)); update bal set n = n + 1 where id = 2; commit;"; done | sqlite3 -cmd '.timeout 5000' app.db`,
				],
			}),
			{ stackId },
		);
		const volumeName = id(
			await t.db
				.insert(mount)
				.values({
					...{ serviceId: app, kind: "volume", target: "/data" },
					volumeName: "lsdc-data",
				})
				.returning(),
		);
		expect((await t.deploy(app)).status).toBe("healthy");
		const inside = async (command: string) =>
			docker("exec", await containerOf(t, app), "sh", "-c", command);
		await until("the first writes", async () =>
			(await inside("ls /")).includes("ready"),
		);
		const container = await containerOf(t, app);

		const disk = id(
			await t.db
				.insert(s3Destination)
				.values({
					...{ organizationId: t.orgId, name: "This server", kind: "local" },
					...{ endpoint: "", region: "", bucket: "", accessKeyId: "" },
					...{ secretEncrypted: "", config: serverDisk },
				})
				.returning(),
		);
		const policy = await addPolicy(app, {
			...{ target: "volume", volumeName, s3DestinationId: disk },
		});
		const done = await run(policy);
		expect(done).toMatchObject({ status: "succeeded", error: null });
		expect(await containerOf(t, app)).toBe(container);

		const beside = await run(policy, "restore", {
			...{ sourceRunId: done.id, newVolume: true },
		});
		const volume = /volume (\S+)/.exec(beside.detail ?? "")?.[1] ?? "";
		const query =
			"pragma integrity_check; select sum(n) from bal; select count(*) from session; select value from sys_settings where key = '_copy'";
		expect(
			docker(
				...["run", "--rm", "-v", `${volume}:/data`, pinned("alpine:3.22")],
				...["sh", "-c"],
				`apk add -q sqlite; cd /data; ls; cat uploads/a.pdf; stat -c %u:%g app.db; sqlite3 app.db "${query}"`,
			).split("\n"),
		).toEqual(
			["app.db", "uploads", "pdf", "1000:1000"].concat(
				"ok",
				"1000",
				"0",
				"true",
			),
		);

		// One lost file is a note; when most are gone the copy is no copy.
		await inside("rm /data/uploads/a.pdf");
		expect(await run(policy)).toMatchObject({
			status: "succeeded",
			detail: expect.stringContaining("1 of the 3 files"),
		});
		await inside("rm /data/uploads/b");
		expect(await run(policy)).toMatchObject({
			status: "failed",
			error: expect.stringContaining("2 of the 3 files"),
		});
		expect(
			await run(policy, "restore", { sourceRunId: done.id }),
		).toMatchObject({ status: "succeeded", error: null });
		expect(await inside("ls /data/uploads")).toBe("a.pdf\nb\nc");
	}, 90_000);

	test.concurrent("a schedule never overlaps itself unless told how, and its output is capped", async () => {
		const add = (
			concurrency: "forbid" | "replace",
			script: string,
		): Promise<string> =>
			t.db
				.insert(schedule)
				.values({
					...{ organizationId: t.orgId, name: concurrency, cron: "0 0 1 1 *" },
					...{ script, concurrency, timeoutS: 30 },
					target: { kind: "ephemeral", image: BUSYBOX },
				})
				.returning()
				.then(id);
		const runner = await createScheduleRunner(t.ctx);
		try {
			const forbid = await add("forbid", "echo ran; sleep 2");
			const twice = await Promise.all([
				runner.process({ scheduleId: forbid }),
				runner.process({ scheduleId: forbid }),
			]);
			expect(twice.map((r) => r?.status).sort()).toEqual([
				"skipped",
				"succeeded",
			]);

			const ran = twice.find((r) => r?.status === "succeeded");
			// Delivered again after it finished: the script does not run twice.
			expect(
				await runner.process({ scheduleId: forbid, runId: ran?.id }),
			).toMatchObject({ output: ran?.output, finishedAt: ran?.finishedAt });

			const replace = await add("replace", "sleep 20");
			const first = runner.process({ scheduleId: replace });
			await until("the first run", async () =>
				t.db
					.select()
					.from(scheduleRun)
					.where(eq(scheduleRun.scheduleId, replace))
					.then((r) => r.length),
			);
			await t.db
				.update(schedule)
				.set({ script: "yes | head -c 100000; exit 3" })
				.where(eq(schedule.id, replace));
			const second = await runner.process({ scheduleId: replace });
			expect(second).toMatchObject({
				...{ status: "failed", exitCode: 3, outputBytes: 100_000 },
				output: "y\n".repeat(1000),
			});
			await first;
			const rows = await t.db
				.select()
				.from(scheduleRun)
				.where(eq(scheduleRun.scheduleId, replace));
			expect(rows.map((r) => r.status).sort()).toEqual(["cancelled", "failed"]);
		} finally {
			runner.close();
		}
	}, 60_000);

	test.concurrent("a schedule runs in its service or on its organization's host, no other's", async () => {
		const run = async (target: typeof schedule.$inferInsert.target) => {
			const runner = await createScheduleRunner(t.ctx);
			try {
				const scheduleId = id(
					await t.db
						.insert(schedule)
						.values({
							...{ organizationId: t.orgId, name: "job", cron: "0 0 1 1 *" },
							...{ script: "hostname; ls /", timeoutS: 30, target },
						})
						.returning(),
				);
				return await runner.process({ scheduleId });
			} finally {
				runner.close();
			}
		};
		const app = await t.addService(
			webApp({ command: ["sh", "-c", "touch /only-here; exec sleep 1000"] }),
		);
		const idle = await run({ kind: "service", serviceId: app });
		expect(idle).toMatchObject({
			...{ status: "failed", error: "the target service has no running task" },
		});
		expect((await t.deploy(app)).status).toBe("healthy");
		expect(await run({ kind: "service", serviceId: app })).toMatchObject({
			...{ status: "succeeded", output: expect.stringContaining("only-here") },
		});

		const other = await t.addOrg("Hosts");
		const theirs = id(
			await t.db
				.insert(node)
				.values({
					...{ organizationId: other.orgId, swarmNodeId: "their-node" },
					...{ hostname: "theirs", address: "203.0.113.9", role: "worker" },
				} as typeof node.$inferInsert)
				.returning(),
		);
		expect(await run({ kind: "host", nodeId: theirs })).toMatchObject({
			...{ status: "failed", error: "the target node is gone" },
		});
		expect(await run({ kind: "host", nodeId: await ownNode() })).toMatchObject({
			...{ status: "succeeded", output: expect.stringContaining("etc") },
		});
	}, 60_000);

	test.concurrent("the crons in Redis follow the rows: changed, added, switched off, deleted", async () => {
		const { backup, schedule, maintenance } = t.ctx.queues;
		const queues = { backup, schedule, maintenance } as unknown as RunQueues;
		const row = (name: string, more: object = {}) => ({
			...{ id: name, cron: "0 3 * * *", timezone: "Europe/Rome" },
			...{ verifyCron: null, enabled: true, ...more },
		});
		const crons = async () =>
			(await Promise.all([backup, schedule].map((q) => q.getJobSchedulers())))
				.flat()
				.map((s) => `${s.key} ${s.pattern} ${s.tz}`)
				.sort();
		await syncAllSchedulers(
			queues,
			[row("p1", { verifyCron: "0 5 * * 0" }), row("p2"), row("p3")],
			[row("s1"), row("s2"), row("s3")],
		);
		expect(await crons()).toHaveLength(7);
		await syncAllSchedulers(
			queues,
			[row("p1", { cron: "0 4 * * *" }), row("p2", { enabled: false })],
			[row("s1", { enabled: false }), row("s2", { timezone: "UTC" })],
		);
		expect(await crons()).toEqual([
			`${backupSchedulerId("p1", "backup")} 0 4 * * * Europe/Rome`,
			"s2 0 3 * * * UTC",
		]);

		const window = { enabled: true, cron: "0 2 * * 6", timezone: "UTC" };
		const upkeep = async () =>
			(await maintenance.getJobSchedulers()).map((s) => [s.name, s.pattern]);
		await syncPatchWindow(queues, "org", window);
		await syncCleanupScheduler(queues, { ...window, cron: "0 4 * * *" });
		expect((await upkeep()).sort()).toEqual([
			["cleanup", "0 4 * * *"],
			["patch-window", "0 2 * * 6"],
		]);
		await syncPatchWindow(queues, "org", { ...window, enabled: false });
		await syncCleanupScheduler(queues, { ...window, enabled: false });
		expect(await upkeep()).toEqual([]);
	});
});
