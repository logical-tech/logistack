import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createCipheriv, createHmac, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	adoptedVolume,
	backupPolicy,
	deployment,
	domain,
	envVar,
	migration,
	migrationItem,
	s3Destination,
	service,
} from "@logistack/db";
import { and, eq, inArray, like } from "drizzle-orm";
import { buildCoolifyInventory } from "../src/migration/coolify/inventory.ts";
import {
	readColumns as coolifyColumns,
	readCoolify,
} from "../src/migration/coolify/read.ts";
import { buildInventory } from "../src/migration/dokploy/inventory.ts";
import {
	requiredColumns as dokployColumns,
	readDokploy,
} from "../src/migration/dokploy/read.ts";
import { planMigration, runImport } from "../src/migration/import.ts";
import type { Inventory } from "../src/migration/types.ts";
import { runQueues } from "../src/run-queues.ts";
import { serviceEnvValues } from "../src/secret-refs.ts";
import { hasDocker, startWorld, type World } from "./harness.ts";

type Rows = Record<string, Record<string, unknown>[]>;
const secrets = {
	app: "fake-app-secret",
	pg: "fake-pg-secret",
	s3: "fake-s3-secret",
	redis: "fake-redis-secret",
};

const dokployKey = "dokploy-encryption-key";
/** Encrypts the way Dokploy 0.29+ does. */
const dokploySeal = (text: string, secret = dokployKey) => {
	const key = createHmac("sha256", secret)
		.update("dokploy:db-encryption:v1")
		.digest();
	const iv = randomBytes(12);
	const cipher = createCipheriv("aes-256-gcm", key, iv);
	const sealed = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
	return `enc:v1:${Buffer.concat([iv, cipher.getAuthTag(), sealed]).toString("base64")}`;
};

const appKey = randomBytes(32);
/** Encrypts the way Laravel does; environment values are PHP-serialized first. */
const laravelSeal = (text: string, key = appKey) => {
	const iv = randomBytes(16);
	const cipher = createCipheriv("aes-256-cbc", key, iv);
	const value = Buffer.concat([
		cipher.update(text, "utf8"),
		cipher.final(),
	]).toString("base64");
	const mac = createHmac("sha256", key)
		.update(iv.toString("base64") + value)
		.digest("hex");
	return Buffer.from(
		JSON.stringify({ iv: iv.toString("base64"), value, mac, tag: "" }),
	).toString("base64");
};
const php = (text: string) => `s:${Buffer.byteLength(text)}:"${text}";`;

const dokployRows: Rows = {
	project: [
		{ projectId: "p1", name: "Blog", env: dokploySeal("REGION=eu-west") },
	],
	environment: [{ environmentId: "e1", projectId: "p1", name: "production" }],
	application: [
		{
			applicationId: "web",
			name: "Web",
			appName: "web-abc123",
			environmentId: "e1",
			sourceType: "docker",
			buildType: "nixpacks",
			dockerImage: "nginx:1.27",
			replicas: 2,
			applicationStatus: "done",
			env: dokploySeal(
				`API_KEY=${secrets.app}\nREGION=$\{{project.REGION}}\nDATABASE_URL=postgres://shop@pg-def456:5432/shop`,
			),
		},
		{
			applicationId: "lost",
			name: "Lost",
			appName: "lost-abc123",
			environmentId: "e1",
			sourceType: "docker",
			buildType: "nixpacks",
			dockerImage: "nginx:1.27",
			env: dokploySeal("TOKEN=unreadable", "another key"),
		},
	],
	postgres: [
		{
			postgresId: "pg",
			name: "Orders",
			appName: "pg-def456",
			environmentId: "e1",
			dockerImage: "postgres:16",
			databaseUser: "shop",
			databasePassword: secrets.pg,
			databaseName: "shop",
		},
		{
			postgresId: "vec",
			name: "Vectors",
			appName: "vec-def456",
			environmentId: "e1",
			dockerImage: "pgvector/pgvector:pg16",
		},
	],
	mount: [
		{
			mountId: "m1",
			type: "volume",
			volumeName: "pg-def456-data",
			mountPath: "/var/lib/postgresql/data",
			postgresId: "pg",
		},
	],
	domain: [
		{
			domainId: "d1",
			host: "shop.example.com",
			https: true,
			port: 80,
			path: "/",
			domainType: "application",
			certificateType: "letsencrypt",
			applicationId: "web",
		},
	],
	compose: [
		{
			composeId: "blog",
			name: "Blog",
			appName: "blog-ghi789",
			environmentId: "e1",
			sourceType: "raw",
			composeType: "docker-compose",
			composeStatus: "done",
			composeFile:
				"services:\n  app:\n    image: ghost:5\n    depends_on: [cache]\n  cache:\n    image: redis:7\n",
		},
	],
	destination: [
		{
			destinationId: "r2",
			name: "R2",
			provider: "Cloudflare",
			accessKey: "AKIAFAKE",
			secretAccessKey: secrets.s3,
			bucket: "backups",
			region: "auto",
			endpoint: "https://acc.r2.example.com",
		},
	],
	backup: [
		{
			backupId: "b1",
			schedule: "0 3 * * *",
			enabled: true,
			database: "shop",
			prefix: "/",
			destinationId: "r2",
			keepLatestCount: 5,
			backupType: "database",
			postgresId: "pg",
		},
	],
};

const APP = "App\\Models\\Application";
const PG = "App\\Models\\StandalonePostgresql";
const REDIS = "App\\Models\\StandaloneRedis";
const placed = {
	environment_id: 1,
	destination_type: "App\\Models\\StandaloneDocker",
	status: "running:healthy",
};
const coolifyEnv = (type: string, id: number, key: string, value: string) => ({
	key,
	value,
	resourceable_type: type,
	resourceable_id: id,
	is_preview: false,
	is_buildtime: true,
	is_runtime: true,
	is_literal: false,
});
const coolifyRows: Rows = {
	servers: [
		{ id: 0, name: "localhost" },
		{ id: 5, name: "elsewhere" },
	],
	standalone_dockers: [
		{ id: 1, server_id: 0, network: "coolify" },
		{ id: 2, server_id: 5, network: "coolify" },
	],
	teams: [{ id: 0, name: "Root Team" }],
	projects: [{ id: 1, uuid: "p1", name: "Store", team_id: 0 }],
	environments: [{ id: 1, uuid: "e1", name: "production", project_id: 1 }],
	applications: [
		{
			...placed,
			id: 1,
			uuid: "webq0c8o4wk4gk8ows8sg",
			name: "store-web",
			destination_id: 1,
			fqdn: "https://store.example.com",
			build_pack: "dockerimage",
			docker_registry_image_name: "nginx",
			docker_registry_image_tag: "1.27-alpine",
			ports_exposes: "80",
		},
		{
			...placed,
			id: 2,
			uuid: "remotec8o4wk4gk8ows8s",
			name: "remote",
			destination_id: 2,
			build_pack: "dockerimage",
			docker_registry_image_name: "nginx",
			docker_registry_image_tag: "1.27-alpine",
			ports_exposes: "80",
		},
	],
	standalone_postgresqls: [
		{
			...placed,
			id: 1,
			uuid: "pgk8s0wc8gw4o0c4ws0ok",
			name: "store-db",
			destination_id: 1,
			image: "postgres:17-alpine",
			postgres_user: "shop",
			postgres_password: laravelSeal(secrets.pg),
			postgres_db: "shop",
		},
	],
	standalone_redis: [
		{
			...placed,
			id: 1,
			uuid: "rdk8s0wc8gw4o0c4ws0ok",
			name: "store-cache",
			destination_id: 1,
			image: "redis:7-alpine",
		},
	],
	environment_variables: [
		coolifyEnv(APP, 1, "API_KEY", laravelSeal(php(secrets.app))),
		coolifyEnv(APP, 1, "REGION", laravelSeal(php("{{project.REGION}}"))),
		coolifyEnv(APP, 1, "LOST", laravelSeal(php("x"), randomBytes(32))),
		coolifyEnv(REDIS, 1, "REDIS_PASSWORD", laravelSeal(php(secrets.redis))),
	],
	shared_environment_variables: [
		{
			key: "REGION",
			value: laravelSeal("eu-west"),
			type: "project",
			team_id: 0,
			project_id: 1,
		},
	],
	local_persistent_volumes: [
		{
			name: "postgres-data-pgk8s0wc8gw4o0c4ws0ok",
			mount_path: "/var/lib/postgresql/data",
			resource_type: PG,
			resource_id: 1,
		},
		{
			name: "redis-data-rdk8s0wc8gw4o0c4ws0ok",
			mount_path: "/data",
			resource_type: REDIS,
			resource_id: 1,
		},
	],
	s3_storages: [
		{
			id: 1,
			name: "minio",
			region: "us-east-1",
			key: laravelSeal("AKIAFAKE"),
			secret: laravelSeal(secrets.s3),
			bucket: "backups",
			endpoint: "https://minio.example.com",
		},
	],
	scheduled_database_backups: [
		{
			id: 1,
			enabled: true,
			save_s3: true,
			frequency: "daily",
			database_type: PG,
			database_id: 1,
			s3_storage_id: 1,
			database_backup_retention_amount_s3: 7,
			dump_all: false,
		},
	],
};

describe.skipIf(!hasDocker)("moving in from another platform", () => {
	let w: World;
	const created: string[] = [];
	beforeAll(async () => {
		w = await startWorld();
	}, 60_000);
	afterAll(async () => {
		await w?.close();
	});

	/**
	 * The other platform's database: the columns its reader asks for, typed by the rows. It refuses
	 * every write once seeded, as nothing of the source may change.
	 */
	async function sourceDatabase(
		columns: { table: string; column: string }[],
		rows: Rows,
	) {
		const name = `src_${crypto.randomUUID().slice(0, 8)}`;
		created.push(name);
		await w.db.$client.unsafe(`create database ${name}`);
		const url = new URL(w.config.DATABASE_URL);
		url.pathname = `/${name}`;
		const sql = new Bun.SQL(url.toString(), { max: 1 });
		for (const [table, cols] of Map.groupBy(columns, (c) => c.table)) {
			const type = (column: string) => {
				const sample = rows[table]?.find((r) => column in r)?.[column];
				return typeof sample === "number"
					? "int"
					: typeof sample === "boolean"
						? "boolean"
						: "text";
			};
			const names = [...new Set(cols.map((c) => c.column))];
			await sql.unsafe(
				`create table "${table}" (${names.map((c) => `"${c}" ${type(c)}`).join(", ")})`,
			);
			for (const row of rows[table] ?? [])
				await sql`insert into ${sql(table)} ${sql(row)}`;
		}
		await sql.unsafe(
			`alter database ${name} set default_transaction_read_only = on`,
		);
		await sql.close();
		return url.toString();
	}
	const plan = (source: "dokploy" | "coolify", inventory: Inventory) =>
		planMigration(w.deps, w.A, source, inventory);
	const items = async (migrationId: string) =>
		Object.fromEntries(
			(
				await w.db
					.select()
					.from(migrationItem)
					.where(eq(migrationItem.migrationId, migrationId))
			).map((r) => [r.name, r]),
		);
	/** Status by item name; a failed one says why. */
	const statuses = async (migrationId: string) =>
		Object.fromEntries(
			Object.entries(await items(migrationId)).map(([k, r]) => [
				k,
				r.lastError ?? r.status,
			]),
		);
	/** What the import made, by the name the source gave it. */
	const imported = async (source: string) => {
		const rows = await w.db
			.select()
			.from(service)
			.where(like(service.importedFrom, `${source}:%`));
		return new Map(rows.map((r) => [r.importedFrom?.split(":")[1], r]));
	};
	const counts = async () =>
		Promise.all(
			[service, domain, envVar, adoptedVolume, backupPolicy, s3Destination].map(
				(t) => w.db.$count(t),
			),
		);
	const clean = (text: string) => {
		for (const secret of [...Object.values(secrets), "unreadable"])
			expect(text).not.toContain(secret);
	};

	test("Dokploy: services keep their names, credentials, data and domains, and nothing starts", async () => {
		const url = await sourceDatabase(dokployColumns(), dokployRows);
		const id = await plan(
			"dokploy",
			buildInventory(await readDokploy(url, { secrets: [dokployKey] })),
		);
		clean(JSON.stringify(await items(id)));
		const shown = await w.as("owner", "GET", `/migrations/${id}`);
		clean(shown.text);
		const lost = shown.json.items.find(
			(i: { name: string }) => i.name === "Lost",
		);
		expect(lost.support).not.toBe("full");
		expect(await w.db.$count(service, like(service.importedFrom, "dok%"))).toBe(
			0,
		);

		await runImport(w.deps, id);
		expect(await statuses(id)).toMatchObject({
			R2: "imported",
			Web: "imported",
			Orders: "imported",
			Blog: "imported",
			Vectors: "skipped",
		});
		const made = await imported("dokploy");
		const web = made.get("web-abc123");
		expect(web).toMatchObject({
			slug: "web-abc123",
			spec: { source: { image: "nginx:1.27" }, replicas: 2 },
		});
		expect(
			await serviceEnvValues(w.deps, web?.id as string, [
				"API_KEY",
				"REGION",
				"DATABASE_URL",
			]),
		).toEqual({
			API_KEY: secrets.app,
			REGION: "eu-west",
			DATABASE_URL: "postgres://shop@pg-def456:5432/shop",
		});
		expect(
			await w.db
				.select()
				.from(domain)
				.where(eq(domain.serviceId, web?.id as string)),
		).toMatchObject([{ hostname: "shop.example.com", https: true, port: 80 }]);

		const pg = made.get("pg-def456");
		expect(pg).toMatchObject({
			slug: "pg-def456",
			spec: { engine: "postgres", version: "16" },
		});
		expect(
			await serviceEnvValues(w.deps, pg?.id as string, [
				"POSTGRES_USER",
				"POSTGRES_PASSWORD",
				"POSTGRES_DB",
			]),
		).toEqual({
			POSTGRES_USER: "shop",
			POSTGRES_PASSWORD: secrets.pg,
			POSTGRES_DB: "shop",
		});
		expect(await w.db.select().from(adoptedVolume)).toMatchObject([
			{ serviceId: pg?.id, volumeName: "pg-def456-data" },
		]);
		const [r2] = await w.db.select().from(s3Destination);
		expect(await w.db.select().from(backupPolicy)).toMatchObject([
			{
				serviceId: pg?.id,
				s3DestinationId: r2?.id,
				cron: "0 3 * * *",
				retention: { count: 5 },
			},
		]);
		expect([...made.values()].map((s) => s.slug)).toEqual(
			expect.arrayContaining(["app", "cache"]),
		);
		expect(
			await w.db.$count(
				deployment,
				inArray(
					deployment.serviceId,
					[...made.values()].map((s) => s.id),
				),
			),
		).toBe(0);
	});

	test("Coolify: Laravel's encryption opens, names and data carry over, remote servers stay behind", async () => {
		const url = await sourceDatabase(coolifyColumns(), coolifyRows);
		const inventory = buildCoolifyInventory(
			await readCoolify(url, { appKey: `base64:${appKey.toString("base64")}` }),
		);
		const web = inventory.items.find((i) => i.name === "store-web");
		expect(web?.status).toBe("partial");
		expect(web?.notes.join()).toContain("LOST");
		const id = await plan("coolify", inventory);
		clean((await w.as("owner", "GET", `/migrations/${id}`)).text);
		await runImport(w.deps, id);
		expect(await statuses(id)).toMatchObject({
			"store-web": "imported",
			"store-db": "imported",
			"store-cache": "imported",
			remote: "skipped",
		});
		const made = await imported("coolify");
		const values = (uuid: string, keys: string[]) =>
			serviceEnvValues(w.deps, made.get(uuid)?.id as string, keys);
		expect(
			await values("webq0c8o4wk4gk8ows8sg", ["API_KEY", "REGION"]),
		).toEqual({ API_KEY: secrets.app, REGION: "eu-west" });
		expect(
			await values("pgk8s0wc8gw4o0c4ws0ok", ["POSTGRES_PASSWORD"]),
		).toEqual({ POSTGRES_PASSWORD: secrets.pg });
		expect(await values("rdk8s0wc8gw4o0c4ws0ok", ["REDIS_PASSWORD"])).toEqual({
			REDIS_PASSWORD: secrets.redis,
		});
		const db = made.get("pgk8s0wc8gw4o0c4ws0ok");
		expect(db?.slug).toBe("pgk8s0wc8gw4o0c4ws0ok");
		expect(
			await w.db
				.select()
				.from(adoptedVolume)
				.where(eq(adoptedVolume.serviceId, db?.id as string)),
		).toMatchObject([
			{ volumeName: "postgres-data-pgk8s0wc8gw4o0c4ws0ok", source: "coolify" },
		]);
		expect(
			await w.db
				.select()
				.from(backupPolicy)
				.where(eq(backupPolicy.serviceId, db?.id as string)),
		).toMatchObject([{ cron: "0 0 * * *", retention: { count: 7 } }]);
	});

	test("an import that died half-way finishes without making anything twice", async () => {
		const [m] = await w.db
			.select()
			.from(migration)
			.where(eq(migration.source, "dokploy"));
		const id = m?.id as string;
		const before = await counts();
		await w.db
			.update(migrationItem)
			.set({ status: "planned" })
			.where(
				and(
					eq(migrationItem.migrationId, id),
					eq(migrationItem.status, "imported"),
				),
			);
		await runImport(w.deps, id);
		expect(await counts()).toEqual(before);
		expect(Object.values(await statuses(id))).not.toContain("planned");
	});

	test("an unknown schema or the wrong key stops the read instead of half-reading", async () => {
		const url = await sourceDatabase(
			dokployColumns().filter((c) => c.column !== "volumeName"),
			{},
		);
		await expect(readDokploy(url)).rejects.toThrow("mount.volumeName");
		const other = await sourceDatabase(
			coolifyColumns().filter((c) => c.column !== "postgres_password"),
			{},
		);
		await expect(
			readCoolify(other, { appKey: `base64:${appKey.toString("base64")}` }),
		).rejects.toThrow("standalone_postgresqls.postgres_password");
	});

	test("the wizard starts from the source the installer handed over, and a failed read tells no secret", async () => {
		const source = async () =>
			(await w.ok("owner", "GET", "/migrations/source")).source;
		expect(await source()).toBeNull();
		expect((await w.as("owner", "POST", "/migrations")).status).toBe(409);
		const config = w.deps.config as Record<string, unknown>;
		const handed = {
			COOLIFY_DB_PASSWORD: "coolify-db-password",
			COOLIFY_APP_KEY: `base64:${appKey.toString("base64")}`,
			COOLIFY_DB_HOST: "coolify-db.invalid",
		};
		Object.assign(config, handed);
		try {
			expect(await source()).toBe("coolify");
			const res = await w.as("owner", "POST", "/migrations");
			expect(res.status).toBe(422);
			expect(res.text).toContain("Coolify could not be read");
			expect(res.text).not.toContain("coolify-db-password");
		} finally {
			for (const key of Object.keys(handed)) config[key] = undefined;
		}
	});

	test("a compose file is read from its own checkout only", async () => {
		const root = mkdtempSync(join(tmpdir(), "ls-compose-"));
		try {
			const file = "services:\n  app:\n    image: ghost:5\n";
			for (const app of ["ours-1", "ours-2"]) {
				mkdirSync(join(root, app, "code"), { recursive: true });
				writeFileSync(join(root, app, "code/docker-compose.yml"), file);
			}
			writeFileSync(join(root, "private.yml"), file);
			const compose = (composeId: string, composePath: string) => ({
				composeId,
				name: composeId,
				appName: composeId,
				environmentId: "e1",
				sourceType: "git",
				composeType: "docker-compose",
				composePath,
			});
			const url = await sourceDatabase(dokployColumns(), {
				compose: [
					compose("ours-1", "./docker-compose.yml"),
					compose("ours-2", "../../private.yml"),
				],
			});
			const { composeFiles } = await readDokploy(url, { composeRoot: root });
			expect(composeFiles).toEqual({ "ours-1": file });
		} finally {
			rmSync(root, { recursive: true });
		}
	});

	test("the source goes only when every item left it, and each step fits the item's state", async () => {
		const [m] = await w.db
			.select()
			.from(migration)
			.where(eq(migration.source, "dokploy"));
		const id = m?.id as string;
		const all = await items(id);
		const act = (name: string, action: string) =>
			w.as("owner", "POST", `/migration-items/${all[name]?.id}/${action}`);
		const remove = () =>
			w.as("owner", "POST", `/migrations/${id}/decommission`);
		const queue = runQueues(w.config.REDIS_URL).migration;

		expect((await act("Vectors", "cutover")).status).toBe(409);
		expect((await act("Vectors", "rollback")).status).toBe(409);
		expect((await act("Vectors", "unskip")).status).toBe(409);
		expect((await act("Web", "cutover")).status).toBe(202);
		const job = await queue.getJob(`item-${all.Web?.id}`);
		expect(job?.data).toMatchObject({ action: "cutover" });
		expect((await remove()).status).toBe(409);
		await w.db
			.update(migrationItem)
			.set({ status: "cut_over" })
			.where(
				and(
					eq(migrationItem.migrationId, id),
					eq(migrationItem.status, "imported"),
				),
			);
		// Traffic still enters through the old proxy.
		expect((await remove()).status).toBe(409);
		await w.db
			.update(migration)
			.set({
				proxyState: {
					result: { status: "switched", at: "2026-01-01", probes: [] },
				},
			})
			.where(eq(migration.id, id));
		expect((await remove()).status).toBe(202);
		expect(await queue.getJob(`decommission-${id}`)).toBeTruthy();
		expect(
			(await w.as("owner", "POST", `/migrations/${id}/unfreeze`)).status,
		).toBe(409);
		expect((await w.as("admin", "GET", `/migrations/${id}`)).status).toBe(403);
	});
});
