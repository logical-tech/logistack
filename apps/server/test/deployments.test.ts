import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { EventEnvelope } from "@logistack/contracts";
import {
	adoptedVolume,
	auditLog,
	deployment,
	environment,
	envVar,
	mount,
	project,
	service,
	serviceStatus,
} from "@logistack/db";
import { eq, inArray } from "drizzle-orm";
import { loadConfig } from "../src/config.ts";
import { hasDocker, imageSpec, startWorld, type World } from "./harness.ts";

describe.skipIf(!hasDocker)("deployments", () => {
	let w: World;
	/** What the worker would be told. */
	const events: EventEnvelope[] = [];
	const queued = () =>
		events.filter((e) => e.type === "deployment.queued").map((e) => e.resource);

	beforeAll(async () => {
		w = await startWorld();
		w.deps.bus.onEvent((e) => events.push(e));
	}, 60_000);
	afterAll(() => w?.close());

	const settled = async (n: number) => {
		for (let i = 0; i < 200 && queued().length < n; i++) await Bun.sleep(5);
		return queued().map((r) => r.id);
	};
	/** Healthy unless said otherwise; `n` orders them in time. */
	const past = async (
		serviceId: string,
		n: number,
		values: Partial<typeof deployment.$inferInsert> = {},
	) => {
		const [d] = await w.db
			.insert(deployment)
			.values({
				serviceId,
				trigger: "manual",
				status: "healthy",
				imageRef: `registry.example.com/a/web:v${n}`,
				commitSha: `sha-${n}`,
				platforms: ["linux/amd64"],
				createdAt: new Date(Date.UTC(2026, 0, n)),
				...values,
			})
			.returning();
		return d?.id ?? "";
	};

	test("a deploy is queued once for its own service and announced to the worker", async () => {
		events.length = 0;
		const d = await w.ok("owner", "POST", `/services/${w.web}/deploy`);
		expect(d).toMatchObject({
			serviceId: w.web,
			status: "queued",
			trigger: "manual",
		});
		expect(await settled(1)).toEqual([d.id]);
		expect(events[0]?.payload.serviceId).toBe(w.web);
		const byKey = await w.ok(
			await w.key("owner"),
			"POST",
			`/services/${w.web}/deploy`,
		);
		expect(byKey.trigger).toBe("api");
		// The list shows each service its own latest.
		await w.service("owner", w.shop.env, "Fresh");
		const list = await w.ok(
			"owner",
			"GET",
			`/environments/${w.shop.env}/services`,
		);
		expect(
			Object.fromEntries(
				list.map((s: { name: string; latestDeployment?: { id: string } }) => [
					s.name,
					s.latestDeployment?.id,
				]),
			),
		).toEqual({ Web: byKey.id, Fresh: undefined });
	});

	test("restart and rollback reuse the right image without a build", async () => {
		const id = await w.service("owner", w.shop.env, "Rolled");
		expect(
			(await w.as("owner", "POST", `/services/${id}/restart`)).status,
		).toBe(409);
		const v1 = await past(id, 1);
		await past(id, 2);
		const broken = await past(id, 3, { status: "failed" });
		const unbuilt = await past(id, 4, { status: "failed", imageRef: null });
		events.length = 0;

		const restarted = await w.ok("owner", "POST", `/services/${id}/restart`);
		expect(restarted).toMatchObject({
			status: "queued",
			imageRef: "registry.example.com/a/web:v2",
			commitSha: "sha-2",
		});
		const back = await w.ok("owner", "POST", `/deployments/${v1}/rollback`);
		expect(back).toMatchObject({
			serviceId: id,
			status: "queued",
			trigger: "rollback",
			imageRef: "registry.example.com/a/web:v1",
			commitSha: "sha-1",
			platforms: ["linux/amd64"],
		});
		expect(await settled(2)).toEqual([restarted.id, back.id]);
		const [trail] = await w.db
			.select()
			.from(auditLog)
			.where(eq(auditLog.action, "deployment.rollback"));
		expect(trail?.diff).toMatchObject({ rollbackOf: v1 });
		for (const bad of [broken, unbuilt, back.id])
			expect(
				(await w.as("owner", "POST", `/deployments/${bad}/rollback`)).status,
			).toBe(409);
	});

	test("a deployment can be cancelled until Swarm has it, and by one caller only", async () => {
		const cancel = (id: string) =>
			w.as("owner", "POST", `/deployments/${id}/cancel`);
		const outcome: Record<string, number> = {};
		for (const status of [
			"queued",
			"building",
			"deploying",
			"healthy",
			"failed",
			"cancelled",
		] as const) {
			const id = await past(w.web, 1, { status });
			outcome[status] = (await cancel(id)).status;
			const [row] = await w.db
				.select()
				.from(deployment)
				.where(eq(deployment.id, id));
			expect(row?.status).toBe(outcome[status] === 200 ? "cancelled" : status);
		}
		expect(outcome).toEqual({
			queued: 200,
			building: 200,
			deploying: 409,
			healthy: 409,
			failed: 409,
			cancelled: 409,
		});
		const id = await past(w.web, 1, { status: "queued" });
		const both = await Promise.all([cancel(id), cancel(id)]);
		expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
	});

	test("archiving stops what runs, refuses deploys, and unarchiving restarts only that", async () => {
		const p = await w.project("owner", "Seasonal");
		const [on, off] = [
			await w.service("owner", p.env, "On"),
			await w.service("owner", p.env, "Off"),
		];
		const old = await past(on, 1);
		await w.ok("owner", "POST", `/services/${off}/stop`);
		const states = async () => {
			const rows = await w.db
				.select({ id: service.id, state: service.desiredState })
				.from(service)
				.where(inArray(service.id, [on, off, w.web]));
			return Object.fromEntries(rows.map((r) => [r.id, r.state]));
		};
		await w.ok("owner", "POST", `/projects/${p.id}/archive`);
		expect(await states()).toEqual({
			[on]: "stopped",
			[off]: "stopped",
			[w.web]: "running",
		});
		const [row] = await w.db.select().from(project).where(eq(project.id, p.id));
		expect(row?.archivedAt).toBeInstanceOf(Date);
		for (const [path, body] of [
			[`/services/${on}/deploy`],
			[`/services/${on}/start`],
			[`/services/${on}/restart`],
			[`/deployments/${old}/rollback`],
			[`/environments/${p.env}/services`, { name: "New", spec: imageSpec }],
		] as const)
			expect([path, (await w.as("owner", "POST", path, body)).status]).toEqual([
				path,
				409,
			]);
		// Archiving twice must not forget what to restart.
		await w.ok("owner", "POST", `/projects/${p.id}/archive`);
		await w.ok("owner", "POST", `/projects/${p.id}/unarchive`);
		expect(await states()).toEqual({
			[on]: "running",
			[off]: "stopped",
			[w.web]: "running",
		});
	});

	test("a project has one default environment, and it can be moved", async () => {
		const p = await w.project("owner", "Defaulted");
		const staging = await w.ok(
			"owner",
			"POST",
			`/projects/${p.id}/environments`,
			{ name: "Staging", kind: "staging" },
		);
		const defaults = async () =>
			(await w.ok("owner", "GET", `/projects/${p.id}/environments`))
				.filter((e: { isDefault: boolean }) => e.isDefault)
				.map((e: { id: string }) => e.id);
		expect(await defaults()).toEqual([p.env]);
		await w.ok("owner", "PATCH", `/environments/${staging.id}`, {
			isDefault: true,
		});
		expect(await defaults()).toEqual([staging.id]);
	});

	test("deleting a project takes everything in it and nothing beside it", async () => {
		const p = await w.project("owner", "Doomed");
		const id = await w.service("owner", p.env, "Gone", imageSpec, {
			mounts: [{ kind: "volume", target: "/data", name: "data" }],
		});
		await past(id, 1);
		const count = async () => ({
			env: await w.db.$count(environment, eq(environment.projectId, p.id)),
			service: await w.db.$count(service, eq(service.id, id)),
			mount: await w.db.$count(mount, eq(mount.serviceId, id)),
			deployment: await w.db.$count(deployment, eq(deployment.serviceId, id)),
			beside: await w.db.$count(service, eq(service.environmentId, w.shop.env)),
		});
		const before = await count();
		expect(
			(await w.as("developer", "DELETE", `/projects/${p.id}`)).status,
		).toBe(403);
		expect(await count()).toEqual(before);
		await w.ok("owner", "DELETE", `/projects/${p.id}`);
		expect(await count()).toEqual({
			env: 0,
			service: 0,
			mount: 0,
			deployment: 0,
			beside: before.beside,
		});
	});

	test("a service keeps the engine, major version and kind its data volume belongs to", async () => {
		const pg = {
			kind: "database",
			engine: "postgres",
			version: "17",
			credentialsRef: "env",
			resources: {},
		};
		const id = await w.service("owner", w.shop.env, "Db", pg);
		const patch = async (spec: unknown) =>
			(await w.as("owner", "PATCH", `/services/${id}`, { spec })).status;
		expect(await patch(imageSpec)).toBe(400);
		expect(await patch({ ...pg, engine: "mysql", version: "8" })).toBe(400);
		expect(await patch({ ...pg, version: "18" })).toBe(400);
		expect(await patch({ ...pg, version: "17.4" })).toBe(200);
		// Credentials are minted once, encrypted, and never repeat between services.
		const twin = await w.service("owner", w.shop.env, "Db two", pg);
		const vars = await w.db
			.select()
			.from(envVar)
			.where(inArray(envVar.scopeId, [id, twin]));
		expect(vars.length).toBeGreaterThan(1);
		const reveal = async (s: string) =>
			(await w.ok("owner", "GET", `/services/${s}/env-vars`)).find(
				(v: { key: string }) => v.key === "POSTGRES_PASSWORD",
			)?.value;
		expect((await reveal(id)).length).toBeGreaterThan(15);
		expect(await reveal(id)).not.toBe(await reveal(twin));
	});

	test("another platform's volume, and the host itself, are for an instance admin", async () => {
		const mounts = [{ kind: "volume", target: "/data", name: "data" }];
		const adopt = (who: "owner" | "admin", volume: string, name: string) =>
			w.as(who, "POST", `/environments/${w.shop.env}/services`, {
				name,
				spec: imageSpec,
				mounts,
				adoptedVolumes: [{ target: "/data", volume, source: "dokploy" }],
			});
		expect((await adopt("admin", "their_data", "One")).status).toBe(403);
		expect((await adopt("owner", "their_data", "Two")).status).toBe(201);
		expect((await adopt("owner", "their_data", "Three")).status).toBe(409);
		const database = await w.service(
			"owner",
			w.shop.env,
			"Moved db",
			{
				kind: "database",
				engine: "postgres",
				version: "17",
				credentialsRef: "env",
				resources: {},
			},
			{
				adoptedVolumes: [
					{
						target: "/var/lib/postgresql/data",
						volume: "their_pg",
						source: "dokploy",
					},
				],
			},
		);
		const [data] = await w.db
			.select()
			.from(mount)
			.innerJoin(service, eq(service.id, mount.serviceId))
			.where(eq(service.name, "Two"));
		const owned = await w.db.select().from(adoptedVolume);
		expect(owned.map((r) => [r.volumeName, r.ownerId]).sort()).toEqual([
			["their_data", data?.mount.id as string],
			["their_pg", database],
		]);
		// A volume nothing would mount.
		mounts.length = 0;
		expect((await adopt("owner", "other_data", "Three")).status).toBe(400);
		mounts.push({ kind: "volume", target: "/data", name: "data" });
		for (const ours of ["logistack_pgdata", "ls-vol-abc", "x_ls-vol"])
			expect([ours, (await adopt("owner", ours, "Four")).status]).toEqual([
				ours,
				400,
			]);
		const hostly = [
			{
				mounts: [
					{
						kind: "bind",
						hostPath: "/srv/data",
						target: "/host",
						readOnly: true,
					},
				],
			},
			{ capAdd: ["SYS_ADMIN"] },
		];
		for (const extra of hostly) {
			const res = await w.as(
				"admin",
				"POST",
				`/environments/${w.shop.env}/services`,
				{ name: "Host", spec: { ...imageSpec, ...extra } },
			);
			expect([Object.keys(extra), res.status]).toEqual([
				Object.keys(extra),
				403,
			]);
		}
	});

	test("a change that cannot be audited does not happen", async () => {
		await w.db.$client.unsafe(
			`create function refuse() returns trigger language plpgsql as $$ begin raise exception 'audit is down'; end $$;
			 create trigger refuse before insert on audit_log for each row execute function refuse()`,
		);
		try {
			for (const [method, path, body] of [
				["POST", "/projects", { name: "Unaudited" }],
				["POST", `/projects/${w.shop.id}/archive`],
				["PATCH", "/members/member-viewer", { role: "admin" }],
				[
					"POST",
					`/environments/${w.shop.env}/services`,
					{ name: "Unaudited", spec: imageSpec },
				],
				[
					"POST",
					"/secrets",
					{ scope: "organization", scopeId: w.A, key: "NOPE", value: "x" },
				],
			] as const)
				expect([
					path,
					(await w.as("owner", method, path, body)).status,
				]).toEqual([path, 500]);
		} finally {
			await w.db.$client.unsafe(
				"drop trigger refuse on audit_log; drop function refuse()",
			);
		}
		const names = (await w.ok("owner", "GET", "/projects")).map(
			(p: { name: string }) => p.name,
		);
		expect(names).toContain("Shop");
		expect(names).not.toContain("Unaudited");
		const people = await w.ok("owner", "GET", "/members");
		expect(
			people.find((m: { id: string }) => m.id === "member-viewer").role,
		).toBe("viewer");
		const secrets = await w.ok(
			"owner",
			"GET",
			`/secrets?scope=organization&scopeId=${w.A}`,
		);
		expect(secrets).toEqual([]);
	});

	test("denied and failed attempts are audited under who tried", async () => {
		await w.db.delete(auditLog);
		await w.as("viewer", "DELETE", `/services/${w.web}`);
		await w.as("owner", "POST", "/projects", {
			name: "X",
			folderId: "folder-nowhere",
		});
		const rows = await w.db.select().from(auditLog).orderBy(auditLog.at);
		expect(
			rows.map((r) => [r.actorId, r.action, r.outcome, r.organizationId]),
		).toEqual([
			["user-viewer", "service.delete", "denied", w.A],
			["user-owner", "project.create", "error", w.A],
		]);
	});

	test("a terminal ticket opens once, for the person it was given to", async () => {
		await w.db.insert(serviceStatus).values({
			serviceId: w.web,
			observed: "running",
			tasks: [
				{ id: "task1", slot: 1, nodeId: "n1", state: "running", error: null },
			],
		});
		const ask = () =>
			w.ok("owner", "POST", `/services/${w.web}/exec`, {
				shell: "sh",
				rows: 24,
				cols: 80,
			});
		// Without an upgrade the route answers 4xx after accepting; a refused ticket is a 403.
		const redeem = async (who: "owner" | "admin", ticket: string) =>
			(
				await w.call("GET", `/ws/exec?ticket=${ticket}`, {
					headers: w.headers[who],
				})
			).status;
		const { ticket } = await ask();
		expect(await redeem("owner", ticket)).not.toBe(403);
		expect(await redeem("owner", ticket)).toBe(403);
		const second = (await ask()).ticket;
		expect(await redeem("admin", second)).toBe(403);
		expect(await redeem("owner", "made-up")).toBe(403);
	});
});

test("the server refuses to start on a weak or missing key", () => {
	const good = {
		DATABASE_URL: "postgres://localhost/x",
		REDIS_URL: "redis://localhost",
		BETTER_AUTH_URL: "http://localhost:3000",
		WEB_ORIGIN: "http://localhost:5173",
		LOGISTACK_MASTER_KEY: new Uint8Array(32).fill(7).toBase64(),
		BETTER_AUTH_SECRET: "x".repeat(40),
	};
	expect(() => loadConfig(good)).not.toThrow();
	for (const bad of [
		{ LOGISTACK_MASTER_KEY: undefined },
		{ LOGISTACK_MASTER_KEY: new Uint8Array(16).toBase64() },
		{ BETTER_AUTH_SECRET: "short" },
	])
		expect(() => loadConfig({ ...good, ...bad } as never)).toThrow();
});
