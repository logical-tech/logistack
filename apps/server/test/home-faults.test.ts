import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
	backupPolicy,
	backupRun,
	certificate,
	deployment,
	domain,
	monitor,
	organization,
	project,
	s3Destination,
	schedule,
	scheduleRun,
	service,
	serviceStatus,
} from "@logistack/db";
import { eq } from "drizzle-orm";
import type { HomeFault } from "../src/home-faults.ts";
import { CERTS_KEY, redisFor } from "../src/redis.ts";
import {
	type Harness,
	hasDocker,
	owner,
	setupBody,
	startHarness,
} from "./harness.ts";

const MINUTE = 60_000;
const DAY = 1440 * MINUTE;
const at = (ms: number) => new Date(Date.now() + ms);
describe.skipIf(!hasDocker)("what Home says is broken", () => {
	let h: Harness;
	let cookie: string;
	let organizationId: string;
	let projectId: string;
	let serviceId: string;
	let s3DestinationId: string;
	let policyId: string;

	const summary = async () => {
		const res = await h.call("GET", "/api/home/summary", {
			headers: { cookie },
		});
		expect(res.status).toBe(200);
		return res.json as { faults: HomeFault[]; unchecked: string[] };
	};
	const faults = async () =>
		(await summary()).faults.map((f) => `${f.kind} ${f.name}`).sort();
	const policy = async (values: Partial<typeof backupPolicy.$inferInsert>) => {
		const [row] = await h.deps.db
			.insert(backupPolicy)
			.values({
				serviceId,
				s3DestinationId,
				target: "volume",
				cron: "0 3 * * *",
				retention: { keepLast: 7 },
				...values,
			} as typeof backupPolicy.$inferInsert)
			.returning();
		return row?.id as string;
	};
	const run = (
		status: "running" | "succeeded" | "failed",
		ago: number,
		kind: "backup" | "verify" = "backup",
	) =>
		h.deps.db.insert(backupRun).values({
			policyId,
			kind,
			status,
			startedAt: at(-ago),
			finishedAt: status === "running" ? null : at(-ago),
			error: status === "failed" ? `disk full ${ago / DAY}` : null,
		});
	const snapshot = (value: object) =>
		redisFor(h.config.REDIS_URL).set(CERTS_KEY, JSON.stringify(value));
	const managed = (name: string, issuedDaysAgo: number, daysLeft: number) => ({
		names: [name],
		issuer: "E6",
		notBefore: at(-issuedDaysAgo * DAY).toISOString(),
		notAfter: at(daysLeft * DAY).toISOString(),
	});

	beforeAll(async () => {
		h = await startHarness({ area: "homefaults", label: "homefaults" });
		organizationId = (await h.call("POST", "/api/setup", { body: setupBody }))
			.json.organizationId;
		cookie = await h.signIn(owner.email, owner.password);
		const post = async (path: string, body: unknown) =>
			(await h.call("POST", path, { headers: { cookie }, body })).json;
		projectId = (await post("/api/projects", { name: "Shop" })).id;
		const [env] = (
			await h.call("GET", `/api/projects/${projectId}/environments`, {
				headers: { cookie },
			})
		).json;
		serviceId = (
			await post(`/api/environments/${env.id}/services`, {
				name: "Web",
				spec: {
					kind: "application",
					source: { type: "image", image: "nginx:1.27" },
					build: { type: "image" },
					ports: [{ target: 80, protocol: "tcp" }],
					replicas: 1,
					resources: {},
					placement: [],
				},
			})
		).id;
		const [dest] = await h.deps.db
			.insert(s3Destination)
			.values({
				organizationId,
				name: "S3",
				endpoint: "https://s3.example.com",
				region: "auto",
				bucket: "b",
				accessKeyId: "a",
				secretEncrypted: "x",
			})
			.returning();
		s3DestinationId = dest?.id as string;
	}, 120_000);
	afterAll(() => h?.close());

	test("certificates nobody checked are reported as unchecked, not as fine", async () => {
		expect(await summary()).toMatchObject({
			faults: [],
			unchecked: ["certificates"],
		});
		await snapshot({ at: at(-2 * 60 * MINUTE).toISOString(), certs: [] });
		expect((await summary()).unchecked).toEqual(["certificates"]);
		await snapshot({ at: at(0).toISOString(), certs: [] });
		expect((await summary()).unchecked).toEqual([]);
	});

	test("a failing backup shows since its first failure, until one succeeds", async () => {
		policyId = await policy({});
		// New policy: its first backup is not due yet.
		expect(await faults()).toEqual([]);
		await run("succeeded", 5 * DAY);
		await run("failed", 3 * DAY);
		await run("failed", 2 * DAY);
		await run("running", MINUTE);
		const [fault] = (await summary()).faults;
		expect(fault).toMatchObject({
			kind: "backup",
			id: policyId,
			project: { id: projectId, name: "Shop" },
			service: { id: serviceId, name: "Web" },
			error: "disk full 2",
		});
		expect(
			Math.round((Date.now() - Date.parse(fault?.since ?? "")) / DAY),
		).toBe(3);
		await run("succeeded", 0);
		expect(await faults()).toEqual([]);

		await run("failed", DAY, "verify");
		expect(await faults()).toEqual([]);
		await h.deps.db.update(backupPolicy).set({ verifyCron: "0 4 * * 0" });
		expect(await faults()).toEqual(["restore_test Web"]);
		await h.deps.db.update(backupPolicy).set({ enabled: false });
		expect(await faults()).toEqual([]);
	});

	test("a backup that was due and never ran shows", async () => {
		policyId = await policy({ updatedAt: at(-60 * DAY) });
		expect(await faults()).toEqual(["backup_missing Web"]);
		await run("succeeded", 30 * DAY);
		const [late] = (await summary()).faults;
		expect(late?.kind).toBe("backup_missing");
		expect(
			Math.round((Date.now() - Date.parse(late?.since ?? "")) / DAY),
		).toBeWithin(29, 31);
		await run("running", MINUTE);
		expect(await faults()).toEqual([]);
		await h.deps.db.delete(backupPolicy).where(eq(backupPolicy.id, policyId));
		expect(await faults()).toEqual([]);
	});

	test("a backup is due at the hour of the policy's own time zone", async () => {
		const twoHoursAgo = at(-120 * MINUTE).getUTCHours();
		const id = await policy({
			cron: `0 ${twoHoursAgo} * * *`,
			timezone: "Etc/UTC",
			updatedAt: at(-240 * MINUTE),
		});
		expect(await faults()).toEqual(["backup_missing Web"]);
		// Twelve hours behind UTC, the same wall clock time is still ahead.
		await h.deps.db
			.update(backupPolicy)
			.set({ timezone: "Etc/GMT+12", updatedAt: at(-240 * MINUTE) })
			.where(eq(backupPolicy.id, id));
		expect(await faults()).toEqual([]);
		await h.deps.db.delete(backupPolicy).where(eq(backupPolicy.id, id));
	});

	test("deployments, schedules, monitors and domains show until they work again", async () => {
		const { db } = h.deps;
		const [job] = await db
			.insert(schedule)
			.values({
				organizationId,
				name: "Nightly",
				cron: "0 3 * * *",
				script: "false",
				target: { type: "service", serviceId },
				timeoutS: 60,
			} as unknown as typeof schedule.$inferInsert)
			.returning();
		const scheduleId = job?.id as string;
		const deploy = (status: "failed" | "cancelled" | "healthy", ago: number) =>
			db.insert(deployment).values({
				serviceId,
				status,
				trigger: "manual",
				createdAt: at(-ago),
			});
		await deploy("failed", 3 * MINUTE);
		await deploy("cancelled", 2 * MINUTE);
		await db.insert(scheduleRun).values({
			scheduleId,
			status: "failed",
			exitCode: 3,
			startedAt: at(-MINUTE),
			finishedAt: at(-MINUTE),
		});
		await db.insert(monitor).values({
			organizationId,
			name: "Shop front",
			kind: "http",
			config: {},
			status: "down",
		} as unknown as typeof monitor.$inferInsert);
		await db.insert(domain).values({
			serviceId,
			hostname: "shop.example.com",
			port: 80,
			status: "error",
			statusMessage: "refused",
		});
		expect(await faults()).toEqual([
			"deployment Web",
			"domain shop.example.com",
			"monitor Shop front",
			"schedule Nightly",
		]);
		expect(
			(await summary()).faults.find((f) => f.kind === "schedule")?.error,
		).toBe("Exit code 3");

		// The rollout finished after its time limit: the failed version runs everywhere.
		const [late] = (await summary()).faults.filter(
			(f) => f.kind === "deployment",
		);
		const runs = (...ids: (string | undefined)[]) => {
			const tasks = ids.map((deployment) => ({
				state: "running",
				deployment,
			})) as unknown as (typeof serviceStatus.$inferInsert)["tasks"];
			return db
				.insert(serviceStatus)
				.values({ serviceId, observed: "running", tasks })
				.onConflictDoUpdate({
					target: serviceStatus.serviceId,
					set: { tasks },
				});
		};
		await runs(late?.id, "dep_before");
		expect(await faults()).toContain("deployment Web");
		await runs(late?.id, late?.id);
		expect(await faults()).not.toContain("deployment Web");
		await runs("dep_before");

		await db.update(project).set({ archivedAt: new Date() });
		expect(await faults()).toEqual(["monitor Shop front", "schedule Nightly"]);
		await db.update(project).set({ archivedAt: null });

		await deploy("healthy", 0);
		await db
			.insert(scheduleRun)
			.values({ scheduleId, status: "succeeded", finishedAt: at(0) });
		await db.update(monitor).set({ status: "up" });
		await db.update(domain).set({ status: "active" });
		expect(await faults()).toEqual([]);
	});

	test("certificates show when renewal is late, until the hostname has a newer one", async () => {
		const { db } = h.deps;
		const late = managed("shop.example.com", 80, 10);
		const stored = (certs: object[]) =>
			snapshot({ at: at(0).toISOString(), certs });
		await stored([
			late,
			managed("elsewhere.example.net", 80, 10),
			managed("*.example.com", 1, 5),
		]);
		expect(await faults()).toEqual(["certificate shop.example.com"]);
		const desired = (desiredState: "running" | "stopped") =>
			db.update(service).set({ desiredState });
		await db.update(domain).set({ status: "error" });
		await desired("stopped");
		expect(await faults()).toEqual([]);
		await desired("running");
		expect(await faults()).toEqual([
			"certificate shop.example.com",
			"domain shop.example.com",
		]);
		await db.update(domain).set({ status: "active" });
		await stored([late, managed("shop.example.com", 0, 90)]);
		expect(await faults()).toEqual([]);

		const [upload] = await db
			.insert(certificate)
			.values({
				organizationId,
				name: "Wildcard",
				certPem: "x",
				keyPemEncrypted: "x",
				notAfter: at(-DAY),
				sans: [],
			})
			.returning();
		expect(await faults()).toEqual([]);
		await db
			.update(domain)
			.set({ cert: "custom", customCertificateId: upload?.id });
		expect(await faults()).toEqual(["uploaded_certificate Wildcard"]);
		await desired("stopped");
		expect(await faults()).toEqual([]);
		await desired("running");
		await db.update(certificate).set({ notAfter: at(60 * DAY) });
		expect(await faults()).toEqual([]);
	});

	test("nobody without read on the organization sees them, nor another organization", async () => {
		const { db } = h.deps;
		await db
			.update(domain)
			.set({ status: "error", statusMessage: "private reason" });
		expect(await faults()).toEqual(["domain shop.example.com"]);

		const key = await h.call("POST", "/api/api-keys", {
			headers: { cookie },
			body: {
				name: "shop only",
				scopes: [{ role: "viewer", scope: { kind: "project", id: projectId } }],
			},
		});
		expect(key.status).toBe(201);
		const theirs = await h.call("GET", "/api/home/summary", {
			headers: { "x-api-key": key.json.key },
		});
		expect(theirs.status).toBe(403);
		expect(JSON.stringify(theirs.json)).not.toContain("private reason");

		const [other] = await db
			.insert(organization)
			.values({
				id: "org_other",
				name: "Other",
				slug: "other",
				createdAt: new Date(),
			})
			.returning();
		await db
			.update(project)
			.set({ organizationId: other?.id })
			.where(eq(project.id, projectId));
		await db.insert(monitor).values({
			organizationId: other?.id,
			name: "Their site",
			kind: "http",
			config: {},
			status: "down",
		} as unknown as typeof monitor.$inferInsert);
		expect(await faults()).toEqual([]);
	});
});
