import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
	auditLog,
	createDb,
	databaseAccess,
	databaseUpgrade,
	mount,
	s3Destination,
	service,
	serviceStatus,
	storageAccessKey,
} from "@logistack/db";
import { eq, inArray } from "drizzle-orm";
import { hasDocker, imageSpec, startWorld, type World } from "./harness.ts";

const pg = {
	kind: "database",
	engine: "postgres",
	version: "17",
	credentialsRef: "env",
	resources: {},
};

describe.skipIf(!hasDocker)("the data people keep in their services", () => {
	let w: World;
	beforeAll(async () => {
		w = await startWorld();
	}, 60_000);
	afterAll(() => w?.close());

	const running = (serviceId: string) =>
		w.db.insert(serviceStatus).values({
			serviceId,
			observed: "running",
			tasks: [
				{ id: "task1", slot: 1, nodeId: "n1", state: "running", error: null },
			],
		});

	describe("database explorer", () => {
		let id: string;
		let name: string;
		let shop: ReturnType<typeof createDb>["$client"];
		const query = (
			sql: string,
			extra: object = {},
			who: "owner" | "developer" = "owner",
		) => w.as(who, "POST", `/databases/${id}/query`, { sql, ...extra });

		beforeAll(async () => {
			// The suite's own Postgres stands in for the service, in a database of its own.
			const url = new URL(w.config.DATABASE_URL);
			name = `shop_${crypto.randomUUID().slice(0, 8)}`;
			await w.db.$client.unsafe(`create database ${name}`);
			id = await w.service("owner", w.shop.env, "Orders", pg);
			w.deps.databaseEndpoint = () => ({
				host: url.hostname,
				port: Number(url.port),
			});
			await w.ok("owner", "PUT", `/services/${id}/env-vars`, {
				variables: Object.entries({
					POSTGRES_USER: url.username,
					POSTGRES_PASSWORD: url.password,
					POSTGRES_DB: name,
				}).map(([key, value]) => ({
					key,
					value,
					isSecret: true,
					isBuildTime: false,
				})),
			});
			url.pathname = `/${name}`;
			shop = createDb(url.toString()).$client;
			await shop.unsafe(
				`create table "a.b" (id int primary key, n int not null, note text); insert into "a.b" values (1, 10, null), (2, 20, null)`,
			);
		});
		afterAll(() => shop?.end());

		test("a run is cancelled by whoever started it and nobody else", async () => {
			const runId = crypto.randomUUID();
			const run = query(
				`insert into "a.b" values (9, 90, null); select pg_sleep(20)`,
				{ readOnly: false, runId },
			);
			const cancel = (who: "owner" | "developer") =>
				w.as(who, "DELETE", `/databases/${id}/query/${runId}`);
			for (let i = 0; i < 200; i++) {
				const [busy] = await w.db.$client`
					select 1 from pg_stat_activity where query like '%pg_sleep(20)%' and pid <> pg_backend_pid()`;
				if (busy) break;
				await Bun.sleep(10);
			}
			expect((await cancel("developer")).status).toBe(404);
			expect((await cancel("owner")).status).toBe(204);
			expect((await run).json.error.code).toBe("57014");
			expect(await shop`select 1 from "a.b" where id = 9`).toHaveLength(0);
		}, 15_000);

		test("a port forward opens to the caller's address only, for a while, on a free port", async () => {
			const open = (body: object, ip: string) =>
				w.call("POST", `/api/databases/${id}/forwards`, {
					headers: { ...w.headers.owner, "x-forwarded-for": ip },
					body,
				});
			const one = (await open({ minutes: 5 }, "198.51.100.7")).json;
			const two = (await open({ minutes: 5 }, "198.51.100.8")).json;
			expect(one.port).not.toBe(two.port);
			// Nobody to open it to.
			expect((await open({ minutes: 5 }, "unknown")).status).toBe(400);
			const rows = await w.db.select().from(databaseAccess);
			expect(rows.map((r) => r.allowedCidrs).sort()).toEqual([
				["198.51.100.7"],
				["198.51.100.8"],
			]);
			for (const r of rows)
				expect((r.expiresAt?.getTime() ?? 0) - Date.now()).toBeLessThan(
					5 * 60_000 + 1000,
				);
			const redis = await w.service("owner", w.shop.env, "Cache", {
				...pg,
				engine: "libsql",
				version: "latest",
			});
			expect(
				(
					await w.as("owner", "PUT", `/databases/${redis}/access/public`, {
						hostname: "cache.example.com",
						port: 6390,
						allowedCidrs: ["198.51.100.0/24"],
					})
				).status,
			).toBe(400);
		});

		test("a database is added and dropped even while someone browses it, and each step is on record", async () => {
			const at = (method: string, path: string, body?: object) =>
				w.as("owner", method, `/databases/${id}${path}`, body);
			const extra = `${name}_extra`;
			expect((await at("POST", "/databases", { name: extra })).status).toBe(
				201,
			);
			expect(
				(await query("select 1", { database: extra })).json.error,
			).toBeFalsy();
			expect((await at("DELETE", `/databases/${extra}`)).status).toBe(204);
			const trail = await w.db
				.select()
				.from(auditLog)
				.where(inArray(auditLog.action, ["database.create", "database.drop"]));
			expect(new Set(trail.map((r) => r.resourceId))).toEqual(new Set([id]));
			expect(trail.map((r) => r.diff)).toContainEqual({ name: extra });
		});

		test("public access keeps its certificate until the name changes, and an expired forward is gone", async () => {
			const publish = (body: object) =>
				w.as("owner", "PUT", `/databases/${id}/access/public`, {
					hostname: "db.example.com",
					port: 6391,
					allowedCidrs: ["198.51.100.0/24"],
					...body,
				});
			const forwards = await w.db.select().from(databaseAccess);
			const taken = await publish({ port: forwards[0]?.port });
			expect(taken.status).toBe(409);
			expect(taken.json.error.message).toContain("already published");
			expect((await publish({})).status).toBe(200);
			const row = async () =>
				(
					await w.db
						.select()
						.from(databaseAccess)
						.where(eq(databaseAccess.kind, "public"))
				)[0];
			await w.db
				.update(databaseAccess)
				.set({ status: "active", certNotAfter: new Date() })
				.where(eq(databaseAccess.kind, "public"));
			await publish({ allowedCidrs: ["203.0.113.0/24"] });
			expect(await row()).toMatchObject({
				status: "active",
				allowedCidrs: ["203.0.113.0/24"],
				certNotAfter: expect.any(Date),
			});
			await publish({ hostname: "moved.example.com" });
			expect(await row()).toMatchObject({
				status: "pending",
				certNotAfter: null,
			});
			const shown = async () =>
				(await w.ok("owner", "GET", `/databases/${id}/access`)).access.length;
			expect(await shown()).toBe(3);
			await w.db
				.update(databaseAccess)
				.set({ expiresAt: new Date(Date.now() - 1000) })
				.where(eq(databaseAccess.kind, "forward"));
			expect(await shown()).toBe(1);
			await w.ok("owner", "DELETE", `/databases/${id}/access/public`);
			expect(await shown()).toBe(0);
			expect(await w.db.$count(databaseAccess)).toBe(forwards.length);
		});

		test("a major upgrade only goes forward, one at a time", async () => {
			const up = async (version: string) =>
				(await w.as("owner", "POST", `/databases/${id}/upgrades`, { version }))
					.status;
			expect(await up("16")).toBe(400);
			// The volume in use is what a rollback returns to.
			await w.db
				.update(service)
				.set({ dataVolumeId: "volume-17" })
				.where(eq(service.id, id));
			expect(await up("18")).toBe(202);
			expect(await w.db.select().from(databaseUpgrade)).toMatchObject([
				{
					previousDataVolumeId: "volume-17",
					fromVersion: "17",
					toVersion: "18",
				},
			]);
			expect(await up("18")).toBe(409);
		});
	});

	describe("object storage", () => {
		let id: string;
		const s3: string[] = [];
		const server = Bun.serve({
			port: 0,
			fetch: (req) => {
				const { pathname, search } = new URL(req.url);
				s3.push(`${req.method} ${pathname}`);
				if (search.startsWith("?versioning")) s3.push("versioning");
				return new Response(
					req.method === "HEAD" ? null : "<script>1</script>",
					{
						headers: { "content-type": "text/html" },
					},
				);
			},
		});
		beforeAll(async () => {
			w.deps.storageEndpoint = () => `http://127.0.0.1:${server.port}`;
			id = await w.service("owner", w.shop.env, "Files", {
				kind: "storage",
				engine: "minio",
				resources: {},
			});
		});
		afterAll(() => server.stop(true));

		test("a share link opens one object, without a session, until it expires or is altered", async () => {
			const link = await w.ok(
				"owner",
				"POST",
				`/storage/${id}/buckets/docs/share`,
				{ key: "reports/q1.html", expiresIn: 60 },
			);
			const path = new URL(link.url).pathname;
			s3.length = 0;
			const got = await w.call("GET", path);
			expect(got.text).toBe("<script>1</script>");
			expect(s3).toEqual(["GET /docs/reports/q1.html"]);
			// Someone else's HTML must not run on the dashboard's origin.
			expect(got.headers.get("content-disposition")).toStartWith("attachment");
			expect(got.headers.get("content-security-policy")).toContain("sandbox");
			expect(link.url).not.toContain("q1");

			const token = path.split("/").at(-1) ?? "";
			const flipped = `${token.slice(0, -6)}${token.at(-6) === "A" ? "B" : "A"}${token.slice(-5)}`;
			expect(
				(await w.call("GET", `/api/storage/shared/${flipped}`)).status,
			).toBe(404);
			const now = Date.now;
			Date.now = () => now() + 61_000;
			try {
				expect((await w.call("GET", path)).status).toBe(404);
			} finally {
				Date.now = now;
			}
		});

		test("a bucket's settings reach the storage, and an object is never copied onto itself", async () => {
			s3.length = 0;
			await w.as("owner", "PATCH", `/storage/${id}/buckets/docs`, {
				versioning: true,
			});
			expect(s3).toContain("versioning");
			s3.length = 0;
			expect(
				(
					await w.as("owner", "POST", `/storage/${id}/buckets/docs/copy`, {
						from: "a.txt",
						to: "a.txt",
						move: true,
					})
				).status,
			).toBe(400);
			expect(s3).toEqual([]);
		});

		test("an access key is revoked through its own storage only", async () => {
			const other = await w.service("owner", w.internal.env, "Other", {
				kind: "storage",
				engine: "minio",
				resources: {},
			});
			await w.db.insert(storageAccessKey).values({
				id: "key-of-other",
				serviceId: other,
				name: "app",
				accessKeyId: "AKOTHER",
				buckets: ["docs"],
				access: "read",
			});
			const revoke = async (storage: string) =>
				(await w.as("owner", "DELETE", `/storage/${storage}/keys/key-of-other`))
					.status;
			s3.length = 0;
			expect(await revoke(id)).toBe(404);
			expect(s3).toEqual([]);
			expect(await w.db.$count(storageAccessKey)).toBe(1);
		});

		test("a bucket is deleted by typing its name, and never while backups go there", async () => {
			const remove = async (name: string, confirm: string) =>
				(
					await w.as(
						"owner",
						"DELETE",
						`/storage/${id}/buckets/${name}?confirmName=${confirm}`,
					)
				).status;
			await w.db.insert(s3Destination).values({
				organizationId: w.A,
				name: "Own storage",
				endpoint: "http://storage",
				bucket: "backups",
				accessKeyId: "x",
				secretEncrypted: "x",
				region: "auto",
				storageServiceId: id,
			});
			s3.length = 0;
			expect(await remove("docs", "doc")).toBe(400);
			expect(await remove("backups", "backups")).toBe(409);
			expect(s3.filter((r) => r.startsWith("DELETE"))).toEqual([]);
		});
	});

	test("file paths stay inside the volume, and big uploads stop before the node", async () => {
		const id = await w.service("owner", w.shop.env, "Site", imageSpec, {
			mounts: [
				{ kind: "volume", target: "/data", name: "data" },
				{ kind: "config", target: "/etc/site.conf", content: "x" },
			],
		});
		await running(id);
		const mounts = await w.db
			.select()
			.from(mount)
			.where(eq(mount.serviceId, id));
		const m = mounts.find((x) => x.kind === "volume");
		const config = mounts.find((x) => x.kind === "config");
		const asked: unknown[] = [];
		const real = w.deps.nodes;
		const refuse = (_node: string, spec: unknown) => {
			asked.push(spec);
			throw new Error("no node in this test");
		};
		w.deps.nodes = {
			runJob: refuse,
			exec: refuse,
			archive: refuse,
		} as unknown as typeof real;
		try {
			const base = `/services/${id}/volumes/${m?.id}`;
			for (const path of [
				"../etc/passwd",
				"a/../../b",
				"/etc",
				"a\0b",
				".",
				"",
			])
				for (const [method, to] of [
					["DELETE", `${base}/files`],
					["PUT", `${base}/upload`],
				] as const) {
					const res = await w.as(
						"owner",
						method,
						`${to}?path=${encodeURIComponent(path)}`,
						method === "PUT" ? "x" : undefined,
					);
					expect([method, path, res.status]).toEqual([method, path, 400]);
				}
			const big = await w.call("PUT", `/api${base}/upload?path=a.bin`, {
				headers: {
					...w.headers.owner,
					"content-length": String(50 * 1024 * 1024 + 1),
				},
				body: "x",
			});
			expect(big.status).toBe(400);
			const elsewhere = await w.as(
				"owner",
				"GET",
				`/services/${id}/container-files?path=/&taskId=task-of-another-service`,
			);
			expect(elsewhere.status).toBe(409);
			expect(asked).toEqual([]);
			// A volume is reached through its own service only, and a config file is not one.
			await running(w.api);
			for (const other of [
				`/services/${w.api}/volumes/${m?.id}`,
				`/services/${id}/volumes/${config?.id}`,
			])
				expect(
					(await w.as("owner", "DELETE", `${other}/files?path=a`)).status,
				).toBe(404);
			expect(asked).toEqual([]);
			await w.as("owner", "DELETE", `${base}/files?path=old%2Fa%20b.txt`);
			expect(asked).toMatchObject([
				{
					target: { kind: "task", taskId: "task1" },
					cmd: ["rm", "-rf", "--", "/data/old/a b.txt"],
				},
			]);
			w.deps.nodes = {
				runJob: () =>
					Object.assign((async function* () {})(), {
						result: Promise.resolve({ exitCode: 1, truncated: false }),
					}),
			} as unknown as typeof real;
			expect(
				(await w.as("owner", "DELETE", `${base}/files?path=a`)).status,
			).toBe(409);
		} finally {
			w.deps.nodes = real;
		}
	});
});
