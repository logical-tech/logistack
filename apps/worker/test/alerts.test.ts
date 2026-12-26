import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
	EventEnvelope,
	type MonitorConfig,
	PluginManifest,
} from "@logistack/contracts";
import { encrypt } from "@logistack/core";
import {
	incident,
	maintenanceWindow,
	monitor,
	notificationChannel,
	notificationRule,
	pluginInstall,
} from "@logistack/db";
import { eq, sql } from "drizzle-orm";
import {
	attempt,
	channelStatusKey,
	dispatch,
	dispatchDeps,
	type NotifyJob,
} from "../src/notify.ts";
import {
	applyUptimeRetention,
	enqueueDue,
	processCheck,
} from "../src/uptime.ts";
import { runCheck } from "../src/uptime-checks.ts";
import { recordResult } from "../src/uptime-record.ts";
import { hasDocker, id, type TestWorker, testWorker } from "./harness.ts";

let t: TestWorker;
beforeAll(async () => {
	if (hasDocker) t = await testWorker("alr");
}, 60_000);
afterAll(() => t?.stop());

describe.skipIf(!hasDocker)("notifications", () => {
	const received: string[] = [];
	let answer = 200;
	const receiver = Bun.serve({
		port: 0,
		async fetch(req) {
			received.push(req.headers.get("x-logistack-delivery") ?? "");
			return new Response("", { status: answer });
		},
	});
	afterAll(() => receiver.stop(true));

	const deps = () => dispatchDeps(t.ctx, (url, init) => fetch(url, init));
	const event = (organizationId = t.orgId): EventEnvelope => ({
		id: `evt_${crypto.randomUUID()}`,
		type: "backup.failed",
		organizationId,
		resource: { type: "backup_policy", id: "bkp_1" },
		payload: {},
		at: new Date(),
	});
	const status = async () =>
		JSON.parse(
			(await t.ctx.bus.redis.get(channelStatusKey(channelId))) ?? "null",
		);
	const waiting = async () =>
		(await t.ctx.queues.notify.getDelayed()).map((j) => ({
			delay: j.opts.delay,
			job: {
				...j.data,
				event: EventEnvelope.parse(j.data.event),
			} as NotifyJob,
		}));
	let channelId: string;

	beforeAll(async () => {
		channelId = id(
			await t.db
				.insert(notificationChannel)
				.values({
					organizationId: t.orgId,
					kind: "webhook",
					name: "ops",
					configEncrypted: await encrypt(
						t.ctx.masterKey,
						JSON.stringify({
							url: `http://127.0.0.1:${receiver.port}/`,
							secret: "0123456789abcdef",
						}),
					),
				})
				.returning(),
		);
		const rule = { organizationId: t.orgId, channelId, scope: {} };
		await t.db.insert(notificationRule).values([
			{ ...rule, events: ["backup.failed"] },
			{ ...rule, events: ["backup.failed", "node.down"] },
		]);
	});

	test("an event reaches a channel once, whatever the rules, replicas and redeliveries", async () => {
		const e = event();
		await Promise.all([dispatch(e, deps()), dispatch(e, deps())]);
		await dispatch(e, deps());
		expect(received).toEqual([e.id]);
		const other = await t.addOrg("Quiet");
		await dispatch(event(other.orgId), deps());
		await dispatch({ ...event(), type: "deployment.started" }, deps());
		expect(received).toHaveLength(1);
	});

	test("a receiver that is down gets the event again from the durable queue, then the failure is recorded", async () => {
		answer = 503;
		const e = event();
		await dispatch(e, deps());
		let [next] = await waiting();
		expect(next).toMatchObject({ delay: 1_000, job: { attempt: 2 } });
		expect(await status()).toMatchObject({ consecutiveFailures: 0 });
		for (const attemptNo of [3, 4]) {
			await attempt(next?.job as NotifyJob, deps());
			next = (await waiting()).find((w) => w.job.attempt === attemptNo);
			expect(next?.job.event.id).toBe(e.id);
		}
		await attempt(next?.job as NotifyJob, deps());
		expect(await waiting()).toHaveLength(3);
		expect(await status()).toMatchObject({ consecutiveFailures: 1 });
		expect((await status()).lastError).toContain("503");
		answer = 200;
		await attempt(next?.job as NotifyJob, deps());
		expect(await status()).toMatchObject({ consecutiveFailures: 0 });

		// Slowed down is retried; refused is final.
		answer = 429;
		expect(
			await attempt({ event: event(), channelId, attempt: 1 }, deps()),
		).toBe("retrying");
		answer = 400;
		expect(
			await attempt({ event: event(), channelId, attempt: 1 }, deps()),
		).not.toBe("retrying");
		answer = 200;
	});

	test("a plugin hears only the events it asked for, of its own organization, while enabled", async () => {
		const seal = (v: string) => encrypt(t.ctx.masterKey, v);
		const calls: { url: string; body: string }[] = [];
		const plugin = dispatchDeps(t.ctx, async (url, init) => {
			calls.push({ url: String(url), body: String(init?.body) });
			return Response.json({ ok: true });
		});
		const install = async (pluginId: string, events: string[]) =>
			id(
				await t.db
					.insert(pluginInstall)
					.values({
						...{ organizationId: t.orgId, pluginId, version: "1.0.0" },
						image: "plugin:1",
						manifest: PluginManifest.parse({
							...{ id: pluginId, version: "1.0.0", name: "P" },
							...{ description: "d", author: { name: "E" }, license: "MIT" },
							...{ port: 5000, resources: { memory: "96Mi", cpu: 0.1 } },
							contributes: { events },
						}),
						configEncrypted: await seal("{}"),
						signingSecretEncrypted: await seal("signing"),
					} as typeof pluginInstall.$inferInsert)
					.returning(),
			);
		await install("dev.example.asks", ["node.down"]);
		await install("dev.example.other", ["backup.succeeded"]);
		const down = (orgId = t.orgId): EventEnvelope => ({
			...{ ...event(orgId), type: "node.down" },
		});
		const e = down();
		await dispatch(e, plugin);
		const asked = calls.filter((c) => c.url.endsWith("/v1/events"));
		expect(asked).toHaveLength(1);
		expect(asked[0]?.body).toContain(e.id);
		await dispatch(down((await t.addOrg("Elsewhere")).orgId), plugin);
		await t.db.update(pluginInstall).set({ enabled: false });
		await dispatch(down(), plugin);
		expect(calls.filter((c) => c.url.endsWith("/v1/events"))).toHaveLength(1);
	});

	test("a refusal is final, and a channel on a private address is never called", async () => {
		await t.ctx.queues.notify.obliterate({ force: true });
		answer = 400;
		await dispatch(event(), deps());
		expect(await waiting()).toEqual([]);
		const before = received.length;
		answer = 200;
		const { retryLater: _, ...guarded } = dispatchDeps(t.ctx);
		await attempt(
			{ event: event(), channelId, attempt: 4 },
			{ ...guarded, retryLater: async () => {} },
		);
		expect(received).toHaveLength(before);
		expect(await status()).toMatchObject({ consecutiveFailures: 2 });
	});
});

describe.skipIf(!hasDocker)("uptime", () => {
	const start = Date.parse("2026-01-01T00:00:00Z");
	const minute = (n: number) => new Date(start + n * 60_000);
	const http: MonitorConfig = {
		kind: "http",
		http: {
			url: "https://app.example.test/",
			method: "GET",
			headers: [],
			statusCodes: ["2xx"],
			followRedirects: true,
		},
	};
	const add = async (more: Partial<typeof monitor.$inferInsert> = {}) =>
		id(
			await t.db
				.insert(monitor)
				.values({
					...{ organizationId: t.orgId, name: "App", kind: "http" },
					...{ config: http, downAfter: 2 },
					...more,
				} as typeof monitor.$inferInsert)
				.returning(),
		);
	/** Feeds one result per minute; returns what each one announced. */
	const feed = async (monitorId: string, results: boolean[], from = 0) => {
		const out: string[] = [];
		for (const [i, ok] of results.entries())
			await recordResult(
				t.db,
				async (type) => void out.push(`${from + i}:${type}`),
				monitorId,
				{ ok },
				minute(from + i),
			);
		return out;
	};
	const incidents = (monitorId: string) =>
		t.db
			.select()
			.from(incident)
			.where(eq(incident.openedByMonitorId, monitorId));

	test("one outage is one alert and one incident, closed on recovery; a blip is none", async () => {
		const m = await add();
		expect(await feed(m, [true, false, true])).toEqual([]);
		expect(await feed(m, [false, false, false, false], 3)).toEqual([
			"4:monitor.down",
		]);
		expect(await incidents(m)).toMatchObject([{ status: "investigating" }]);
		expect(await feed(m, [true, true], 7)).toEqual(["7:monitor.up"]);
		const [closed] = await incidents(m);
		expect(closed).toMatchObject({ status: "resolved" });
		expect(new Date(closed?.resolvedAt ?? 0)).toEqual(minute(7));
	});

	test("maintenance keeps an outage quiet, and a long one repeats as configured", async () => {
		const m = await add({ resendMinutes: 3 });
		await t.db.insert(maintenanceWindow).values({
			...{ organizationId: t.orgId, title: "Upgrade", monitorIds: [m] },
			...{ startsAt: minute(0), endsAt: minute(5) },
		} as typeof maintenanceWindow.$inferInsert);
		expect(await feed(m, [false, false, false])).toEqual([]);
		expect(await incidents(m)).toEqual([]);
		expect(await feed(m, Array(7).fill(false), 6)).toEqual([
			"6:monitor.down",
			"9:monitor.down",
			"12:monitor.down",
		]);
	});

	test("a certificate running out is announced once per limit, not during maintenance", async () => {
		const tls = {
			...{ kind: "tls" as const, downAfter: 2 },
			config: {
				kind: "tls" as const,
				tls: { host: "app.example.test", port: 443, warnDays: [14, 7] },
			},
		};
		const left = (days: number) => ({
			certExpiresAt: new Date(+minute(9) + days * 86_400_000 + 3_600_000),
		});
		const quiet = await add(tls);
		await t.db.insert(maintenanceWindow).values({
			...{ organizationId: t.orgId, title: "Quiet", monitorIds: [quiet] },
			...{ startsAt: minute(0), endsAt: minute(9) },
		} as typeof maintenanceWindow.$inferInsert);
		const loud = await add(tls);
		for (const [m, expected] of [
			[loud, [undefined, 14, undefined, 7, undefined]],
			[quiet, [undefined, undefined, undefined, undefined, undefined]],
		] as const) {
			const said: unknown[] = [];
			for (const [i, days] of [15, 14, 10, 7, 60].entries()) {
				let announced: unknown;
				await recordResult(
					t.db,
					async (type, _org, _resource, payload) => {
						if (type === "certificate.expiring") announced = payload.daysLeft;
					},
					m,
					{ ok: true, ...left(days) },
					minute(i),
				);
				said.push(announced);
			}
			expect(said).toEqual([...expected]);
		}
	});

	test("a due check runs and is stored; a paused or silent monitor is judged as such", async () => {
		const env = { policy: { allowPrivateHosts: false } };
		const [web, push, paused] = await Promise.all([
			add({ downAfter: 1 }),
			add({
				...{ kind: "push", downAfter: 1 },
				config: { kind: "push", push: { graceSec: 60 } },
			}),
			add({ enabled: false }),
		]);
		const resolve = async () => ["127.0.0.1"];
		for (const m of [web, push])
			expect(await processCheck(t.ctx, m, { ...env, resolve })).toMatchObject({
				...{ status: "down", emitted: ["monitor.down"] },
			});
		expect(await processCheck(t.ctx, paused, env)).toBeUndefined();
		expect(await processCheck(t.ctx, "mon_gone", env)).toBeUndefined();
		const row = async (m: string) =>
			(await t.db.select().from(monitor).where(eq(monitor.id, m)))[0];
		expect((await row(web))?.lastError).toContain("private");
		const silent = await row(push);
		expect(silent?.lastError).toBe("no ping received in time");
		// Its next deadline is a whole interval and its grace away.
		expect(+(silent?.nextCheckAt ?? 0) - +(silent?.lastCheckAt ?? 0)).toBe(
			((silent?.intervalSec ?? 0) + 60) * 1_000,
		);
	});

	test("old checks go, recent ones and the long history stay", async () => {
		const m = await add();
		const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000);
		for (const hours of [1, 47, 49, 24 * 29, 24 * 31, 24 * 399, 24 * 402])
			await recordResult(t.db, async () => {}, m, { ok: true }, ago(hours));
		await applyUptimeRetention(t.ctx);
		const count = async (table: string) => {
			const [r] = await t.db.execute<{ n: number }>(
				sql`select count(*)::int as n from ${sql.identifier(table)} where monitor_id = ${m}`,
			);
			return r?.n;
		};
		expect(await count("monitor_check")).toBe(2);
		expect(await count("monitor_hourly")).toBe(4);
		expect(await count("monitor_daily")).toBeGreaterThanOrEqual(5);
		expect(await count("monitor_daily")).toBeLessThan(7);
	});

	test("two workers never claim the same due monitor", async () => {
		await t.db.update(monitor).set({ enabled: false });
		const due = await Promise.all([add(), add(), add()]);
		await add({ enabled: false });
		const jobs: string[] = [];
		const queue = {
			addBulk: async (added: { data: { monitorId: string } }[]) =>
				void jobs.push(...added.map((j) => j.data.monitorId)),
		} as unknown as Parameters<typeof enqueueDue>[1];
		const now = new Date(Date.now() + 1_000);
		await Promise.all([1, 2, 3].map(() => enqueueDue(t.ctx, queue, now)));
		expect(jobs.sort()).toEqual(due.sort());
		await enqueueDue(t.ctx, t.ctx.queues.uptime, new Date(+now + 3_600_000));
		expect(await t.ctx.queues.uptime.getWaitingCount()).toBe(3);
	});

	test("a page is up only when status, content and speed are what was asked", async () => {
		const page = Bun.serve({
			port: 0,
			async fetch(req) {
				const path = new URL(req.url).pathname;
				if (path === "/slow") await Bun.sleep(60);
				if (path === "/moved") return Response.redirect("/", 302);
				return path === "/broken"
					? new Response("", { status: 503 })
					: Response.json({ db: { state: "Ready" } });
			},
		});
		const keyword = (value: string, invert = false, caseSensitive = false) => ({
			keyword: { value, invert, caseSensitive },
		});
		const state = (equals: string) => ({
			jsonPath: { path: "db.state", equals },
		});
		try {
			for (const [path, more, error] of [
				["/", {}, undefined],
				["/broken", {}, "HTTP 503"],
				["/broken", { statusCodes: ["503"] }, undefined],
				["/moved", {}, undefined],
				["/moved", { followRedirects: false }, "HTTP 302"],
				["/", keyword("ready"), undefined],
				["/", keyword("ready", false, true), "does not contain"],
				["/", keyword("ready", true), "body contains"],
				["/", keyword("absent", true), undefined],
				["/", state("Ready"), undefined],
				["/", state("Broken"), 'is "Ready"'],
				["/broken", { statusCodes: ["503"], ...state("Ready") }, "not JSON"],
				["/slow", { maxLatencyMs: 20 }, "limit 20 ms"],
			] as const) {
				const result = await runCheck(
					{
						kind: "http",
						http: {
							...http.http,
							url: `http://app.example.test:${page.port}${path}`,
							...more,
						},
					} as MonitorConfig,
					2_000,
					{
						policy: { allowPrivateHosts: true },
						resolve: async () => ["127.0.0.1"],
					},
				);
				expect([path, more, result.ok]).toEqual([path, more, !error]);
				if (error) expect(result.error).toContain(error);
			}
		} finally {
			page.stop(true);
		}
	});

	test("an untrusted certificate, a closed port and a hanging server are down", async () => {
		const pem = (name: string) =>
			Bun.file(join(import.meta.dir, "fixtures", name));
		const secure = Bun.serve({
			port: 0,
			tls: { cert: pem("custom-cert.pem"), key: pem("custom-key.pem") },
			fetch: () => new Response("ok"),
		});
		const acme = await pem("acme.json").json();
		const [expired] = acme.letsencrypt.Certificates;
		const old = Bun.serve({
			port: 0,
			tls: { cert: atob(expired.certificate), key: atob(expired.key) },
			fetch: () => new Response("ok"),
		});
		const hanging = Bun.serve({
			port: 0,
			fetch: () => new Promise<Response>(() => {}),
		});
		const port = secure.port as number;
		const run = (config: MonitorConfig) =>
			runCheck(config, 300, {
				policy: { allowPrivateHosts: true },
				resolve: async () => ["127.0.0.1"],
			});
		try {
			const untrusted = await run({
				kind: "tls",
				tls: { host: "custom.test", port, warnDays: [14] },
			});
			expect(untrusted).toMatchObject({
				...{ ok: false, certExpiresAt: expect.any(Date) },
				error: expect.stringContaining("not trusted"),
			});
			const tls = { host: "app.example.test", port: old.port as number };
			expect(
				await run({ kind: "tls", tls: { ...tls, warnDays: [] } }),
			).toMatchObject({
				ok: false,
				error: "certificate expired on 2026-11-06",
			});
			const tcp = { host: "app.example.test", port };
			expect(await run({ kind: "tcp", tcp })).toMatchObject({ ok: true });
			const url = `http://app.example.test:${hanging.port}/`;
			expect(
				await run({ kind: "http", http: { ...http.http, url } }),
			).toMatchObject({ ok: false, error: "timed out" });
		} finally {
			secure.stop(true);
			old.stop(true);
			hanging.stop(true);
		}
		expect(
			await run({ kind: "tcp", tcp: { host: "app.example.test", port } }),
		).toMatchObject({ ok: false });
		const dns = {
			...{ hostname: "app.example.test", recordType: "A" as const },
			resolver: "10.0.0.53",
		};
		expect(
			await runCheck({ kind: "dns", dns }, 300, {
				policy: { allowPrivateHosts: false },
			}),
		).toMatchObject({
			...{ ok: false, error: expect.stringContaining("private address") },
		});
	});

	test("a DNS record must exist and hold what was expected", async () => {
		const answers: Record<number, Buffer> = {
			1: Buffer.from([192, 0, 2, 7]),
			16: Buffer.from("\x0dv=spf1 a -all"),
		};
		// The question comes back with one answer to it, or with none.
		const server = await Bun.udpSocket({
			hostname: "127.0.0.1",
			socket: {
				data(socket, query, port, address) {
					const type = query.readUInt16BE(query.indexOf(0, 12) + 1);
					const question = query.subarray(12, query.indexOf(0, 12) + 5);
					const data = answers[type];
					const head = Buffer.from(query.subarray(0, 12));
					head.writeUInt16BE(0x8180, 2);
					head.writeUInt16BE(data ? 1 : 0, 6);
					head.writeUInt32BE(0, 8);
					const answer = Buffer.from([0xc0, 12, 0, type, 0, 1, 0, 0, 0, 9, 0]);
					const parts = data ? [answer, Buffer.from([data.length]), data] : [];
					socket.send(Buffer.concat([head, question, ...parts]), port, address);
				},
			},
		});
		const check = (recordType: "A" | "TXT" | "MX", expected?: string) =>
			runCheck(
				{
					kind: "dns",
					dns: {
						...{ hostname: "app.example.test", recordType, expected },
						resolver: `127.0.0.1:${server.port}`,
					},
				},
				1_000,
				{ policy: { allowPrivateHosts: true } },
			);
		try {
			expect(await check("A")).toMatchObject({ ok: true });
			expect(await check("A", "192.0.2.7")).toMatchObject({ ok: true });
			expect(await check("TXT", "v=spf1")).toMatchObject({ ok: true });
			expect(await check("A", "192.0.2.8")).toMatchObject({
				...{ ok: false, error: 'answers 192.0.2.7 lack "192.0.2.8"' },
			});
			expect(await check("MX")).toMatchObject({ ok: false });
		} finally {
			server.close();
		}
	});

	test("a check cannot be steered to a private address, by name or by redirect", async () => {
		let inside = 0;
		const target = Bun.serve({
			port: 0,
			fetch(req) {
				inside++;
				return new URL(req.url).pathname === "/jump"
					? Response.redirect("http://metadata.example.test/", 302)
					: new Response("ok");
			},
		});
		const at = (host: string, path = "/") => ({
			...http,
			http: { ...http.http, url: `http://${host}:${target.port}${path}` },
		});
		const run = (config: MonitorConfig, allowPrivateHosts: boolean) =>
			runCheck(config, 2_000, {
				policy: { allowPrivateHosts },
				resolve: async () => ["127.0.0.1"],
			});
		try {
			for (const host of ["127.0.0.1", "app.example.test"])
				expect(await run(at(host), false)).toMatchObject({ ok: false });
			expect(inside).toBe(0);
			expect(await run(at("app.example.test"), true)).toMatchObject({
				ok: true,
			});
			const control = await runCheck(at("app.example.test"), 2_000, {
				policy: { allowPrivateHosts: true },
				resolve: async () => ["10.247.0.9"],
			});
			expect(control.error).toContain("control network");
			const seen: string[] = [];
			const jump = await runCheck(at("app.example.test", "/jump"), 2_000, {
				policy: { allowPrivateHosts: true },
				resolve: async (host) => {
					seen.push(host);
					if (host.startsWith("metadata")) return ["10.247.0.9"];
					return ["127.0.0.1"];
				},
			});
			expect(jump.error).toContain("control network");
			expect(seen).toEqual(["app.example.test", "metadata.example.test"]);
		} finally {
			target.stop(true);
		}
	});
});
