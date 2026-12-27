import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { backupSchedulerId } from "@logistack/contracts";
import { decrypt } from "@logistack/core";
import {
	backupPolicy,
	backupRun,
	deployment,
	envVar,
	mount,
	node,
	s3Destination,
	schedule,
	secret,
	service,
} from "@logistack/db";
import { and, eq } from "drizzle-orm";
import { runQueues } from "../src/run-queues.ts";
import { serviceEnvValues } from "../src/secret-refs.ts";
import { hasDocker, startWorld, type World } from "./harness.ts";

const pg = (engine = "postgres") => ({
	kind: "database",
	engine,
	version: "17",
	credentialsRef: "env",
	resources: {},
});

describe.skipIf(!hasDocker)("backups, restores and schedules", () => {
	let w: World;
	let orders: string;
	let bucket: string;
	beforeAll(async () => {
		w = await startWorld();
		orders = await w.service("owner", w.shop.env, "Orders", pg());
		await w.ok("owner", "PUT", `/services/${orders}/env-vars`, {
			variables: [
				{
					key: "POSTGRES_PASSWORD",
					value: "hunter2-hunter2",
					isSecret: true,
					isBuildTime: false,
				},
			],
		});
		bucket = await destination("Bucket");
		await w.db.insert(node).values({
			id: "node-a",
			organizationId: w.A,
			swarmNodeId: "swarm-a",
			hostname: "node-a",
			address: "10.0.0.1",
			role: "manager",
		});
	}, 60_000);
	afterAll(() => w?.close());

	const destination = async (
		name: string,
		who: "owner" | "outsider" = "owner",
	) =>
		(
			await w.ok(who, "POST", "/backup-destinations", {
				kind: "s3",
				name,
				settings: {
					endpoint: "https://s3.example.com",
					region: "auto",
					bucket: "backups",
					prefix: "",
					accessKeyId: "AKIA",
					forcePathStyle: true,
				},
				secrets: { secretAccessKey: "s3-secret-value" },
			})
		).id as string;
	const policy = async (extra: object = {}, serviceId = orders) =>
		w.ok("owner", "POST", `/services/${serviceId}/backup-policies`, {
			target: "database",
			s3DestinationId: bucket,
			cron: "0 3 * * *",
			...extra,
		});
	/** A backup the worker finished. */
	const finished = async (
		policyId: string,
		values: Partial<typeof backupRun.$inferInsert> = {},
	) => {
		const id = `bkr_${crypto.randomUUID()}`;
		await w.db.insert(backupRun).values({
			id,
			policyId,
			kind: "backup",
			status: "succeeded",
			objectKey: "orders/1.dump",
			finishedAt: new Date(),
			...values,
		});
		return id;
	};
	const job = async (runId: string) =>
		(await runQueues(w.config.REDIS_URL).backup.getJob(runId))?.data;
	const same = { target: { kind: "same" }, confirm: "Orders" };

	test("a policy only takes a target the service has and a destination of its organization", async () => {
		const path = `/services/${orders}/backup-policies`;
		const base = {
			target: "database",
			s3DestinationId: bucket,
			cron: "0 3 * * *",
		};
		const rival = await destination("Rival", "outsider");
		await w.db.insert(mount).values({
			id: "mount-web",
			serviceId: w.web,
			kind: "volume",
			target: "/data",
			volumeName: "data",
		});
		for (const body of [
			{ ...base, s3DestinationId: rival },
			{ ...base, target: "volume", volumeName: "mount-web" },
			{ ...base, cron: "every day" },
			{ ...base, timezone: "Mars/Olympus" },
		])
			expect((await w.as("owner", "POST", path, body)).status).toBe(400);
		expect(
			(await w.as("owner", "POST", `/services/${w.web}/backup-policies`, base))
				.status,
		).toBe(400);
		const files = { ...base, target: "volume", volumeName: "mount-web" };
		expect(
			(
				await w.as("owner", "POST", `/services/${w.web}/backup-policies`, {
					...files,
					verifyCron: "0 5 * * *",
				})
			).status,
		).toBe(400);
		const kept = await policy(files, w.web);
		const check = await w.as(
			"owner",
			"POST",
			`/backup-policies/${kept.id}/run`,
			{
				kind: "verify",
			},
		);
		expect([check.status, check.json.error.message]).toEqual([
			400,
			"only database backups can be verified",
		]);
		const p = await policy();
		await w.ok("owner", "POST", `/backup-policies/${p.id}/run`, {
			kind: "verify",
		});
		expect(
			(
				await w.as("owner", "PATCH", `/backup-policies/${p.id}`, {
					s3DestinationId: rival,
				})
			).status,
		).toBe(400);
	});

	test("the backup key is shown once, stored sealed, and fixed as soon as a backup needs it", async () => {
		const p = await policy({ encrypt: true });
		expect(p.encryptionKey).toStartWith("AGE-SECRET-KEY-1");
		const sealed = async () =>
			(
				await w.db
					.select({ key: backupPolicy.encryptionKeyEncrypted })
					.from(backupPolicy)
					.where(eq(backupPolicy.id, p.id))
			)[0]?.key as string;
		expect(await sealed()).not.toContain(p.encryptionKey);
		expect(await decrypt(w.deps.masterKey, await sealed())).toBe(
			p.encryptionKey,
		);
		const list = await w.as("owner", "GET", `/services/${orders}/backups`);
		expect(list.text).not.toContain("AGE-SECRET");
		expect(list.text).not.toContain(await sealed());

		const patch = (encrypt: boolean) =>
			w.as("owner", "PATCH", `/backup-policies/${p.id}`, { encrypt });
		await finished(p.id, { objectKey: "a.age", status: "failed" });
		const fresh = (await patch(true)).json.encryptionKey;
		expect(fresh).toStartWith("AGE-SECRET-KEY-1");
		expect(fresh).not.toBe(p.encryptionKey);

		await finished(p.id, { objectKey: "b.age" });
		expect((await patch(true)).json.encryptionKey).toBeNull();
		expect((await patch(false)).status).toBe(400);
		expect(await decrypt(w.deps.masterKey, await sealed())).toBe(fresh);
	});

	test("a policy that moves keeps its earlier backups where they are", async () => {
		const p = await policy();
		const run = await finished(p.id);
		const pruned = await finished(p.id, { prunedAt: new Date() });
		const failed = await finished(p.id, { status: "failed" });
		const [from] = await w.db
			.select()
			.from(s3Destination)
			.where(eq(s3Destination.id, bucket));
		const old = "s3d_old";
		await w.db
			.insert(s3Destination)
			.values({ ...(from as typeof s3Destination.$inferInsert), id: old });
		const move = (s3DestinationId: string) =>
			w.ok("owner", "PATCH", `/backup-policies/${p.id}`, { s3DestinationId });
		await w.db
			.update(backupPolicy)
			.set({ s3DestinationId: old })
			.where(eq(backupPolicy.id, p.id));
		await move(bucket);
		const [row] = await w.db
			.select()
			.from(backupRun)
			.where(eq(backupRun.id, run));
		expect(row?.s3DestinationId).toBe(old);
		const [none] = await w.db
			.select()
			.from(backupRun)
			.where(eq(backupRun.id, failed));
		expect(none?.s3DestinationId).toBeNull();
		// Where an earlier release said a failed run went counts for nothing either.
		await w.db
			.update(backupRun)
			.set({ s3DestinationId: old })
			.where(eq(backupRun.id, failed));
		for (const path of ["s3-destinations", "backup-destinations"])
			expect(await w.as("owner", "DELETE", `/${path}/${old}`)).toMatchObject({
				status: 409,
				text: expect.stringContaining("1 earlier backup is stored here"),
			});
		await w.db.delete(backupRun).where(eq(backupRun.id, run));
		await w.ok("owner", "DELETE", `/backup-destinations/${old}`);
		expect(await w.db.$count(backupRun, eq(backupRun.id, pruned))).toBe(1);
	});

	test("a policy is not deleted while its key is the only way to its backups", async () => {
		const p = await policy({ encrypt: true });
		const run = await finished(p.id, { objectKey: "orders/1.dump.age" });
		const remove = () => w.as("owner", "DELETE", `/backup-policies/${p.id}`);
		expect(await remove()).toMatchObject({
			status: 409,
			text: expect.stringContaining("turn the policy off instead"),
		});
		expect(await w.db.$count(backupPolicy, eq(backupPolicy.id, p.id))).toBe(1);
		await w.db
			.update(backupRun)
			.set({ prunedAt: new Date() })
			.where(eq(backupRun.id, run));
		expect((await remove()).status).toBe(204);
	});

	test("of two people turning encryption on at once, one is told to reload", async () => {
		const p = await policy();
		const [lock, both] = [Promise.withResolvers<void>(), [] as unknown[]];
		// Both requests read the policy, then wait for this lock to change it.
		const held = w.db.transaction(async (tx) => {
			await tx
				.select()
				.from(backupPolicy)
				.where(eq(backupPolicy.id, p.id))
				.for("update");
			for (const _ of [1, 2])
				both.push(
					w.as("owner", "PATCH", `/backup-policies/${p.id}`, { encrypt: true }),
				);
			await lock.promise;
		});
		await Bun.sleep(500);
		lock.resolve();
		await held;
		const answers = (await Promise.all(both)) as Awaited<
			ReturnType<World["as"]>
		>[];
		expect(answers.map((r) => r.status).sort()).toEqual([200, 409]);
		const [row] = await w.db
			.select()
			.from(backupPolicy)
			.where(eq(backupPolicy.id, p.id));
		expect(
			await decrypt(w.deps.masterKey, row?.encryptionKeyEncrypted as string),
		).toBe(answers.find((r) => r.status === 200)?.json.encryptionKey);
	});

	test("a run and a restore queue exactly the job the worker needs", async () => {
		const p = await policy();
		const run = await w.ok(
			"developer",
			"POST",
			`/backup-policies/${p.id}/run`,
			{
				kind: "backup",
			},
		);
		expect(await job(run.id)).toEqual({
			policyId: p.id,
			kind: "backup",
			runId: run.id,
		});
		const source = await finished(p.id);
		const r = await w.ok(
			"owner",
			"POST",
			`/backup-runs/${source}/restore`,
			same,
		);
		expect(await job(r.run.id)).toEqual({
			policyId: p.id,
			kind: "restore",
			runId: r.run.id,
			sourceRunId: source,
			targetServiceId: orders,
		});
	});

	test("a service an interrupted restore keeps off is started by finishing that restore first", async () => {
		const p = await policy();
		const source = await finished(p.id);
		const run = await finished(p.id, {
			kind: "restore",
			status: "running",
			sourceRunId: source,
			targetServiceId: orders,
		});
		const hold = (restoreRunId: string | null) =>
			w.db.update(service).set({ restoreRunId }).where(eq(service.id, orders));
		const seen = async () =>
			(await w.ok("owner", "GET", `/services/${orders}/overview`)).restore;
		const start = () => w.as("owner", "POST", `/services/${orders}/start`);
		expect(await seen()).toBeNull();
		await hold(run);
		expect((await start()).status).toBe(409);
		expect(await job(run)).toBeUndefined();

		await w.db
			.update(backupRun)
			.set({ status: "failed", error: "cut off" })
			.where(eq(backupRun.id, run));
		// The chosen backup is gone: only starting is left.
		await w.db
			.update(backupRun)
			.set({ prunedAt: new Date() })
			.where(eq(backupRun.id, source));
		expect(await seen()).toEqual({
			...{ runId: run, running: false },
			...{ error: "cut off", sourceRunId: null },
		});
		const gone = await w.as("owner", "DELETE", `/backup-policies/${p.id}`);
		expect(gone.status).toBe(409);
		expect((await start()).status).toBe(200);
		expect(await job(run)).toEqual({
			policyId: p.id,
			kind: "restore",
			runId: run,
			targetServiceId: orders,
			settleOnly: true,
		});
		expect((await start()).status).toBe(409);
		await hold(null);
	});

	test("overwriting live data needs an admin, the service's name and a backup that exists", async () => {
		const p = await policy();
		const source = await finished(p.id);
		const restore = (who: "owner" | "developer", id: string, body: object) =>
			w.as(who, "POST", `/backup-runs/${id}/restore`, body);
		expect((await restore("developer", source, same)).status).toBe(403);
		expect(
			(await restore("owner", source, { ...same, confirm: "orders" })).status,
		).toBe(400);
		for (const values of [
			{ status: "failed" },
			{ status: "running" },
			{ kind: "verify" },
			{ prunedAt: new Date() },
			{ objectKey: null },
		] as const)
			expect(
				(await restore("owner", await finished(p.id, values), same)).status,
			).toBe(400);
		const restores = await w.db
			.select()
			.from(backupRun)
			.where(and(eq(backupRun.policyId, p.id), eq(backupRun.kind, "restore")));
		expect(restores).toEqual([]);
	});

	test("restoring beside the original creates a second database with the same credentials", async () => {
		const source = await finished((await policy()).id);
		const body = {
			target: { kind: "new", name: "Orders copy" },
			confirm: "Orders copy",
		};
		const path = `/backup-runs/${source}/restore`;
		await w.ok("owner", "POST", `/projects/${w.shop.id}/archive`);
		expect((await w.as("developer", "POST", path, body)).status).toBe(409);
		await w.ok("owner", "POST", `/projects/${w.shop.id}/unarchive`);
		const { targetServiceId: copy, run } = await w.ok(
			"developer",
			"POST",
			path,
			body,
		);
		expect(copy).not.toBe(orders);
		const rows = await w.db.select().from(service);
		const of = (id: string) => rows.find((r) => r.id === id);
		expect(of(copy)).toMatchObject({
			name: "Orders copy",
			environmentId: w.shop.env,
			spec: of(orders)?.spec,
		});
		const password = (id: string) =>
			serviceEnvValues(w.deps, id, ["POSTGRES_PASSWORD"]);
		expect(await password(copy)).toEqual(await password(orders));
		// A secret of its own: the worker refuses to deploy a service with another one's.
		const [own] = await w.db
			.select({ scopeId: secret.scopeId })
			.from(envVar)
			.innerJoin(secret, eq(secret.id, envVar.secretId))
			.where(eq(envVar.scopeId, copy));
		expect(own).toEqual({ scopeId: copy });
		expect(
			await w.db
				.select()
				.from(deployment)
				.where(eq(deployment.serviceId, copy)),
		).toMatchObject([{ status: "queued" }]);
		const queued = await job(run.id);
		expect(queued?.targetServiceId).toBe(copy);
		// Only files restored beside the original need a volume of their own.
		expect(queued).not.toHaveProperty("newVolume");
	});

	test("a destination in use stays, and its secret is only ever stored sealed", async () => {
		const id = await destination("Second");
		const p = await policy({ s3DestinationId: id });
		const remove = () => w.as("owner", "DELETE", `/backup-destinations/${id}`);
		expect((await remove()).status).toBe(409);
		expect(
			(await w.as("outsider", "DELETE", `/backup-destinations/${id}`)).status,
		).toBe(404);
		const [row] = await w.db
			.select()
			.from(s3Destination)
			.where(eq(s3Destination.id, id));
		expect(JSON.stringify(row)).not.toContain("s3-secret-value");
		expect(
			(await w.as("owner", "GET", "/backup-destinations")).text,
		).not.toContain("s3-secret-value");
		await w.ok("owner", "DELETE", `/backup-policies/${p.id}`);
		expect((await remove()).status).toBe(204);
	});

	test("reaching into a host needs an instance admin, for schedules and for folder destinations", async () => {
		const host = {
			name: "Clean up",
			cron: "0 4 * * *",
			script: "true",
			target: { kind: "host", nodeId: "node-a" },
		};
		const folder = (path: string) => ({
			kind: "local",
			name: "Disk",
			nodeId: "node-a",
			settings: { path },
		});
		expect((await w.as("admin", "POST", "/schedules", host)).status).toBe(403);
		expect(
			(await w.as("admin", "POST", "/backup-destinations", folder("/srv/b")))
				.status,
		).toBe(403);
		expect(
			(
				await w.as(
					"owner",
					"POST",
					"/backup-destinations",
					folder("/srv/../etc"),
				)
			).status,
		).toBe(400);
		await w.ok("owner", "POST", "/backup-destinations", folder("/srv/b"));

		await w.db.insert(node).values({
			id: "node-b",
			organizationId: w.B,
			swarmNodeId: "swarm-b",
			hostname: "node-b",
			address: "10.0.0.2",
			role: "manager",
		});
		expect(
			(
				await w.as("owner", "POST", "/schedules", {
					...host,
					target: { kind: "host", nodeId: "node-b" },
				})
			).status,
		).toBe(400);
		const { id } = await w.ok("owner", "POST", "/schedules", host);
		const edit = { ...host, script: "id" };
		expect(
			(await w.as("admin", "PATCH", `/schedules/${id}`, edit)).status,
		).toBe(403);
		expect((await w.as("admin", "POST", `/schedules/${id}/run`)).status).toBe(
			403,
		);
		const [row] = await w.db.select().from(schedule).where(eq(schedule.id, id));
		expect(row?.script).toBe("true");
	});

	test("a schedule runs inside a service only for people who may deploy it", async () => {
		await w.ok("owner", "POST", "/roles", {
			name: "writer",
			actions: ["read", "write"],
		});
		await w.person("writer", w.A, "writer");
		const writer = { cookie: await w.signedIn("user-writer") };
		const target = { kind: "service", serviceId: w.web };
		const body = { name: "Warm", cron: "0 4 * * *", script: "true" };
		expect(
			(await w.as(writer, "POST", "/schedules", { ...body, target })).status,
		).toBe(403);
		const { id } = await w.ok(writer, "POST", "/schedules", body);
		expect(
			(await w.as(writer, "PATCH", `/schedules/${id}`, { target })).status,
		).toBe(403);
		expect(
			(
				await w.as("outsider", "POST", "/schedules", {
					...body,
					target,
				})
			).status,
		).toBe(404);
	});

	const saved = [
		[
			"/schedules",
			{
				...{ name: "Report", cron: "0 4 * * *", script: "true" },
				...{ timezone: "Europe/Rome", timeoutS: 60, concurrency: "allow" },
				...{ notifyOnFailure: false, enabled: false },
				target: { kind: "ephemeral", image: "debian:12" },
			},
		],
		["/service-accounts", { name: "Robot", role: "admin" }],
		[
			"/status-pages",
			{
				...{ title: "Status", slug: "acme-status", description: "All of it" },
				...{ historyDays: 30, published: false },
				theme: { accent: "#112233", appearance: "dark" },
			},
		],
	] as const;
	test.each(saved)(
		"editing one field of %s leaves the others",
		async (path, body) => {
			const { id } = await w.ok("owner", "POST", path, { ...body });
			const read = async () =>
				(await w.ok("owner", "GET", path)).find(
					(r: { id: string }) => r.id === id,
				);
			expect(await read()).toMatchObject(body);
			const edit = { ["name" in body ? "name" : "title"]: "Renamed" };
			await w.ok("owner", "PATCH", `${path}/${id}`, edit);
			expect(await read()).toMatchObject({ ...body, ...edit });
		},
	);

	test("changing one setting of a Work view leaves the others", async () => {
		const config = { groupBy: "assignee", showClosed: true };
		const project = await w.project("owner", "Viewed");
		const views = `/work/projects/${project.id}/views`;
		const { id } = await w.ok("owner", "POST", views, {
			...{ name: "Mine", kind: "table", config },
		});
		const edited = await w.ok("owner", "PATCH", `/work/views/${id}`, {
			config: { showSubtasks: "flat" },
		});
		expect(edited.config).toMatchObject({ ...config, showSubtasks: "flat" });
	});

	test("what is saved with a cron runs by it, in its time zone, until it is switched off or deleted", async () => {
		const { backup, schedule: schedules } = runQueues(w.config.REDIS_URL);
		const p = await policy({
			timezone: "Europe/Rome",
			verifyCron: "0 5 * * 0",
			retention: { count: 7, days: 30 },
		});
		const planned = async (kind: "backup" | "verify") => {
			const s = await backup.getJobScheduler(backupSchedulerId(p.id, kind));
			return s && [s.pattern, s.tz];
		};
		expect(await planned("backup")).toEqual(["0 3 * * *", "Europe/Rome"]);
		expect(await planned("verify")).toEqual(["0 5 * * 0", "Europe/Rome"]);
		const patched = await w.ok("owner", "PATCH", `/backup-policies/${p.id}`, {
			verifyCron: null,
			cron: "0 4 * * *",
		});
		// What the patch left out keeps its value.
		expect(patched).toMatchObject({
			timezone: "Europe/Rome",
			retention: { count: 7, days: 30 },
			encrypted: false,
		});
		expect(await planned("verify")).toBeUndefined();
		expect(await planned("backup")).toEqual(["0 4 * * *", "Europe/Rome"]);
		await w.ok("owner", "DELETE", `/backup-policies/${p.id}`);
		expect(await planned("backup")).toBeUndefined();

		const body = {
			name: "Report",
			cron: "15 2 * * *",
			timezone: "Europe/Rome",
			script: "echo hi",
		};
		const { id } = await w.ok("developer", "POST", "/schedules", body);
		expect(await schedules.getJobScheduler(id)).toMatchObject({
			pattern: "15 2 * * *",
			tz: "Europe/Rome",
		});
		const off = await w.ok("developer", "PATCH", `/schedules/${id}`, {
			...body,
			enabled: false,
		});
		expect(off.nextRunAt).toBeNull();
		expect(await schedules.getJobScheduler(id)).toBeUndefined();
		// Still runs by hand, and the run is listed.
		const run = await w.ok("developer", "POST", `/schedules/${id}/run`);
		expect(run).toMatchObject({ trigger: "manual", status: "running" });
		expect(await schedules.getJob(run.id)).toBeTruthy();
		const seen = await w.ok("viewer", "GET", `/schedules/${id}`);
		expect(seen.runs.map((r: { id: string }) => r.id)).toEqual([run.id]);
		await w.ok("developer", "PATCH", `/schedules/${id}`, {
			...body,
			enabled: true,
		});
		await w.ok("developer", "DELETE", `/schedules/${id}`);
		expect(await schedules.getJobScheduler(id)).toBeUndefined();
	});

	test("testing a destination opens no connection inside the network, nor a protected host folder", async () => {
		const s3 = {
			region: "auto",
			bucket: "backups",
			accessKeyId: "AKIA",
			forcePathStyle: true,
		};
		const probe = (path: string, body: object) =>
			w.ok("owner", "POST", path, body);
		for (const endpoint of ["http://127.0.0.1:9000", "https://10.0.0.5"])
			expect(
				await probe("/s3-destinations/test", {
					...s3,
					endpoint,
					secretAccessKey: "s3-secret-value",
				}),
			).toMatchObject({ ok: false, message: "Endpoint not allowed" });
		const sftp = {
			kind: "sftp",
			settings: { host: "127.0.0.1", port: 2222, user: "backup", path: "nas" },
			secrets: { password: "sftp-secret-pw" },
		};
		expect(await probe("/backup-destinations/test", sftp)).toMatchObject({
			ok: false,
			message: "Host not allowed",
		});
		// Its password would cross the internet in clear.
		expect(
			await probe("/backup-destinations/test", {
				kind: "webdav",
				settings: {
					url: "http://93.184.215.14/dav",
					vendor: "other",
					user: "backup",
					path: "nas",
				},
				secrets: { password: "x" },
			}),
		).toMatchObject({
			ok: false,
			detail: expect.stringContaining("only https"),
		});
		const save = (body: object) =>
			w.as("owner", "POST", "/backup-destinations", { name: "NAS", ...body });
		expect((await save({ ...sftp, secrets: {} })).status).toBe(400);
		expect((await save(sftp)).status).toBe(201);
		const list = await w.as("viewer", "GET", "/backup-destinations");
		expect(list.text).toContain("sftp://backup@127.0.0.1:2222/nas");
		expect(list.text).not.toContain("sftp-secret-pw");
		for (const path of ["/etc//", "../etc"])
			expect([
				path,
				(
					await w.as("owner", "POST", "/backup-destinations/test", {
						kind: "local",
						nodeId: "node-a",
						settings: { path },
					})
				).status,
			]).toEqual([path, 400]);
	});
});
