import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { LIVE_CHANNEL, METRICS_STREAM } from "@logistack/contracts";
import { hllDecode, hllEstimate, quantiles } from "@logistack/core/traffic";
import {
	auditLog,
	deployment,
	metricThreshold,
	node,
	service,
	serviceAutoscale,
	serviceStatus,
	serviceThreshold,
} from "@logistack/db";
import { RedisClient } from "bun";
import { eq } from "drizzle-orm";
import { TrafficAggregator } from "../../agent/src/traffic.ts";
import { autoscalePass } from "../src/autoscale.ts";
import { createMetricsConsumer } from "../src/metrics-consumer.ts";
import {
	applyRetention,
	ensurePartitions,
	rollupHour,
	rollupMinute,
	type Sql,
	toRows,
} from "../src/metrics-store.ts";
import {
	evaluateServiceThresholds,
	evaluateThresholds,
} from "../src/thresholds.ts";
import {
	rollupTraffic,
	storeTrafficEntries,
	trafficSignal,
} from "../src/traffic-store.ts";
import {
	hasDocker,
	id,
	type TestWorker,
	testWorker,
	until,
	webApp,
} from "./harness.ts";

const MB = 1024 ** 2;

describe.skipIf(!hasDocker)("metrics", () => {
	let t: TestWorker;
	let sql: Sql;
	beforeAll(async () => {
		t = await testWorker("met");
		sql = t.db.$client;
		await ensurePartitions(sql);
	}, 60_000);
	afterAll(() => t?.stop());

	/** One container sample: CPU in percent of a core, memory in percent of 100 MB. */
	const sample = (
		serviceId: string,
		cpu: number,
		memory = 10,
		agoSec = 5,
		container = "c1",
	) => sql`insert into metric_container_raw
		(node_id, container_id, ts, service_id, name, cpu, mem_used, mem_limit, net_rx, net_tx, blk_read, blk_write)
		values ('n1', ${container}, now() - make_interval(secs => ${agoSec}), ${serviceId}, 'web', ${cpu},
			${memory * MB}, ${100 * MB}, 0, 0, 0, 0)`;
	const states: string[] = [];
	const bus = {
		publish: async (
			_type: string,
			_org: string,
			resource: { id: string },
			payload: Record<string, unknown>,
		) => void states.push(`${resource.id} ${payload.metric} ${payload.state}`),
	} as unknown as Parameters<typeof evaluateThresholds>[1];

	test("a batch that failed to store is delivered again, and stored once", async () => {
		const at = Date.now();
		const entry = JSON.stringify({
			type: "metrics",
			at,
			host: null,
			containers: [
				{
					...{ containerId: "abc", name: "web", cpuPercent: 7 },
					...{ memoryBytes: 1, memoryLimitBytes: 2 },
					network: { rxBytes: 0, txBytes: 0 },
					blockIo: { readBytes: 0, writeBytes: 0 },
				},
			],
		});
		await t.ctx.bus.redis.send("XADD", [
			...[METRICS_STREAM, "*", "node", "n9", "data", entry],
		]);
		const consumer = (consumer: string, db: Sql) =>
			createMetricsConsumer({
				...{ sql: db, redisUrl: t.ctx.cfg.REDIS_URL, consumer },
				...{ blockMs: 50, claimIdleMs: 1 },
			});
		const broken = {
			begin: async () => {
				throw new Error("database down");
			},
		} as unknown as Sql;
		const dying = consumer("dead", broken);
		await expect(dying.poll()).rejects.toThrow("database down");
		await Bun.sleep(200);
		dying.close();
		const next = consumer("alive", sql);
		await next.poll();
		await t.ctx.bus.redis.send("XADD", [
			...[METRICS_STREAM, "*", "node", "n9", "data", entry],
		]);
		await next.poll();
		next.close();
		const rows =
			await sql`select cpu from metric_container_raw where node_id = 'n9'`;
		expect(rows.map((r) => Number(r.cpu))).toEqual([7]);
		const pending = (await t.ctx.bus.redis.send("XPENDING", [
			...[METRICS_STREAM, "ls-worker"],
		])) as [number];
		expect(pending[0]).toBe(0);
	});

	test("a bad entry is dropped, the good ones beside it are stored and sent live to their organization", async () => {
		const host = {
			...{ cpuPercent: 12.5, load: [0.5, 0.4, 0.3], uptimeSec: 1 },
			memory: { totalBytes: 1000, availableBytes: 400, usedBytes: 600 },
			swap: { totalBytes: 0, usedBytes: 0 },
			...{ disks: [], network: { rxBytes: 7, txBytes: 9 } },
		};
		const now = Date.now();
		const entry = (at: number, cpuPercent = 12.5) =>
			JSON.stringify({
				...{ type: "metrics", at, containers: [] },
				host: { ...host, cpuPercent },
			});
		const { redis } = t.ctx.bus;
		const live: { channel: string; sample: Record<string, unknown> }[] = [];
		const listener = new RedisClient(t.ctx.cfg.REDIS_URL);
		await listener.subscribe(LIVE_CHANNEL, (m) => live.push(JSON.parse(m)));
		for (const [name, data] of [
			["known", entry(now, 50)],
			["known", '{"type":"metrics"}'],
			["known", entry(now - 25 * 3_600_000)],
			["known", entry(now + 25 * 3_600_000)],
			["known", entry(now - 60_000)],
			["stranger", entry(now)],
		] as const)
			await redis.send("XADD", [
				...[METRICS_STREAM, "*", "node", name, "data", data],
			]);
		const consumer = createMetricsConsumer({
			...{ sql, redisUrl: t.ctx.cfg.REDIS_URL, consumer: "live", blockMs: 50 },
			resolveNode: async (swarmId) =>
				swarmId === "known"
					? { id: "nod_1", organizationId: t.orgId }
					: undefined,
		});
		expect(await consumer.poll()).toBe(6);
		consumer.close();
		const rows = await sql`
			select node_id, cpu from metric_host_raw
			where node_id in ('known', 'stranger') order by node_id, ts`;
		expect(rows.map((r) => `${r.node_id} ${Number(r.cpu)}`)).toEqual([
			...["known 12.5", "known 50", "stranger 12.5"],
		]);
		await until("the live sample", () => live.length);
		listener.close();
		expect(live).toMatchObject([
			{
				channel: `org:${t.orgId}:metrics`,
				sample: { nodeId: "nod_1", cpu: 50, memUsed: 600 },
			},
		]);
	});

	test("a host's disks count once per device, whatever is mounted from them", () => {
		const disk = (mount: string, device: string, totalBytes: number) => ({
			...{ mount, device, fsType: "ext4", totalBytes },
			...{ usedBytes: totalBytes / 2, availableBytes: totalBytes / 2 },
		});
		const entry = {
			...{ type: "metrics" as const, at: Date.now(), containers: [] },
			host: {
				...{ cpuPercent: 12.5, load: [0.5, 0.4, 0.3], uptimeSec: 1 },
				memory: { totalBytes: 1000, availableBytes: 400, usedBytes: 600 },
				swap: { totalBytes: 0, usedBytes: 0 },
				disks: [
					disk("/", "/dev/sda1", 100),
					disk("/var/lib/docker", "/dev/sda1", 100),
					disk("/data", "/dev/sdb1", 50),
				],
				network: { rxBytes: 7, txBytes: 9 },
			},
		} as Parameters<typeof toRows>[1];
		expect(toRows("n1", entry).host).toMatchObject({
			...{ disk_used: 75, disk_total: 150, cpu: 12.5, load1: 0.5 },
			...{ mem_used: 600, disk_read: null, temp: null },
		});
		expect(toRows("n1", { ...entry, host: null }).host).toBeUndefined();
	});

	test("traffic of two nodes adds up, a resent minute does not, and no address is stored", async () => {
		const now = Date.now();
		/** What one node's agent ships for `n` requests from `clients` addresses starting at `from`. */
		const shipped = (n: number, clients: number, from = 0) => {
			const a = new TrafficAggregator();
			a.configure({
				routes: [
					{
						...{ hostname: "shop.example.com", domainId: "dom_t" },
						...{ serviceId: "svc_t", organizationId: "org_t", script: false },
					},
				],
				salts: { [new Date(now).toISOString().slice(0, 10)]: "f".repeat(32) },
			});
			for (let i = 1; i <= n; i++)
				a.ingest(
					JSON.stringify({
						...{ ts: now / 1000, logger: "http.log.access.ls-access" },
						request: {
							client_ip: `198.51.100.${(i % clients) + from}`,
							...{ method: "GET", host: "shop.example.com" },
							uri: `/item/${i % 5}`,
							headers: {
								"User-Agent": ["Mozilla/5.0 Firefox/140.0"],
								Accept: ["text/html"],
							},
						},
						...{ duration: i / 1000, size: 100 },
						status: i % 20 === 0 ? 500 : 200,
					}),
					now,
				);
			return a.close(now, true);
		};
		const entry = (node: string, data: unknown): [string, string[]] => [
			"1-1",
			["node", node, "data", JSON.stringify(data)],
		];
		const a = shipped(600, 40);
		await storeTrafficEntries(sql, [
			entry("a", a),
			entry("b", shipped(400, 40, 20)),
			entry("a", a),
			entry("a", [{ nonsense: true }]),
			entry(
				"c",
				a.map((m) => ({ ...m, ts: m.ts - 2 * 86_400_000 })),
			),
		]);
		await storeTrafficEntries(sql, [entry("a", a)]);
		await rollupTraffic(sql);
		await rollupTraffic(sql);
		const [hour] =
			await sql`select * from traffic_1h where domain_id = 'dom_t'`;
		expect(hour).toMatchObject({ requests: 1000, s2: 950, s5: 50 });
		expect(hour?.paths["/item/0"]).toBe(200);
		expect(
			Math.abs(hllEstimate(hllDecode(hour?.visitors)) - 60),
		).toBeLessThanOrEqual(3);
		const [p50, p99] = quantiles(hour?.latency, [0.5, 0.99]) as number[];
		expect(Math.abs((p50 ?? 0) - 250) / 250).toBeLessThan(0.05);
		expect(Math.abs((p99 ?? 0) - 590) / 590).toBeLessThan(0.05);

		const signal = trafficSignal(sql);
		expect(await signal("svc_t", 300)).toMatchObject({
			requestsPerSec: 1000 / 300,
			errorRate: 0.05,
		});
		expect(await signal("svc_other", 300)).toBeNull();
		const stored = JSON.stringify(
			await sql`
			select row_to_json(t) from traffic_1m t union all select row_to_json(t) from traffic_1h t`,
		);
		expect(stored).not.toContain("198.51.100");
		expect(stored).not.toContain("Firefox");
	});

	test("retention drops expired days only, and rollups count a restarted counter from zero", async () => {
		await applyRetention(sql, { rawHours: 48, minuteDays: 30, hourDays: 365 });
		const days = async () =>
			(
				await sql<{ name: string }[]>`
					select c.relname as name from pg_inherits i join pg_class c on c.oid = i.inhrelid
					where i.inhparent = 'metric_container_raw'::regclass order by 1`
			).map((r) => r.name);
		const before = await days();
		const noon = new Date(`${new Date().toISOString().slice(0, 10)}T12:00:00Z`);
		await applyRetention(
			sql,
			{ rawHours: 24, minuteDays: 30, hourDays: 365 },
			new Date(+noon + 86_400_000),
		);
		expect(await days()).toEqual(before.slice(1));

		const from = new Date(Math.floor(Date.now() / 3_600_000) * 3_600_000);
		for (const [sec, rx] of [
			[0, 1_000],
			[10, 2_000],
			[20, 500],
			[30, 1_500],
		] as const)
			await sql`insert into metric_container_raw values ('n2', 'c', ${new Date(+from + sec * 1_000).toISOString()},
				null, 'x', 10, 1, 2, ${rx}, 0, 0, 0)`;
		const to = new Date(+from + 60_000);
		for (let i = 0; i < 2; i++) {
			await rollupMinute(sql, from, to);
			await rollupHour(sql, from, new Date(+from + 3_600_000));
		}
		const [hour] = await sql`
			select rx, samples from metric_container_1h where node_id = 'n2'`;
		expect(Number(hour?.samples)).toBe(4);
		expect(Number(hour?.rx)).toBeCloseTo(2_000 / 30, 1);
	});

	test("a threshold announces each crossing once and stays put without samples", async () => {
		const s = await t.addService(webApp());
		const org = { organizationId: t.orgId, forSec: 60 };
		await t.db.insert(serviceThreshold).values([
			{ ...org, serviceId: s, metric: "cpu", above: 80 },
			{ ...org, serviceId: s, metric: "memoryPercent", above: 50 },
			{ ...org, serviceId: s, metric: "memoryMb", above: 59 },
			{ ...org, serviceId: s, metric: "memoryMb", above: 60 },
			{ ...org, serviceId: s, metric: "cpu", above: 1, enabled: false },
		]);
		const pass = async () => {
			states.length = 0;
			await evaluateServiceThresholds(sql, bus);
			return [...states].sort();
		};
		await sample(s, 95, 10, 300);
		expect(await pass()).toEqual([]);
		await sample(s, 95, 60, 5, "busy");
		await sample(s, 1, 1, 5, "idle");
		expect(await pass()).toEqual([
			`${s} cpu firing`,
			`${s} memoryMb firing`,
			`${s} memoryPercent firing`,
		]);
		expect(await pass()).toEqual([]);
		await sql`delete from metric_container_raw where service_id = ${s}`;
		expect(await pass()).toEqual([]);
		await sample(s, 5, 60);
		expect(await pass()).toEqual([`${s} cpu resolved`]);

		const addNode = async (organizationId: string, name: string) =>
			id(
				await t.db
					.insert(node)
					.values({
						...{ organizationId, swarmNodeId: name, role: "manager" },
						...{ hostname: name, address: "203.0.113.7" },
					} as typeof node.$inferInsert)
					.returning(),
			);
		const nodeId = await addNode(t.orgId, "n1");
		const quiet = await addNode(t.orgId, "n-quiet");
		const other = await t.addOrg("Other");
		await addNode(other.orgId, "n-other");
		await t.db.insert(metricThreshold).values([
			{ ...org, metric: "disk", percent: 90 },
			// For a node that is fine, switched off, and exactly at the limit.
			{ ...org, metric: "disk", percent: 80, nodeId: quiet },
			{ ...org, metric: "cpu", percent: 0, enabled: false },
			{ ...org, metric: "memory", percent: 1 },
		]);
		await sql`insert into metric_host_raw (node_id, ts, cpu, load1, mem_used, mem_total, disk_used, disk_total, net_rx, net_tx)
			values ('n1', now(), 1, 1, 1, 100, 95, 100, 0, 0), ('n-quiet', now(), 1, 1, 1, 100, 5, 100, 0, 0),
				('n-other', now(), 1, 1, 1, 100, 95, 100, 0, 0)`;
		states.length = 0;
		await evaluateThresholds(sql, bus);
		await evaluateThresholds(sql, bus);
		expect(states).toEqual([`${nodeId} disk firing`]);
	});

	test("the autoscaler follows load inside its limits and leaves busy services alone", async () => {
		const s = await t.addService(webApp({ resources: { cpu: 0.5 } }));
		await t.db.insert(serviceAutoscale).values({
			...{ serviceId: s, minReplicas: 1, maxReplicas: 3 },
			...{ behavior: "balanced", targetCpu: 60 },
		});
		let now = Date.now();
		const pass = async (minutes = 0) => {
			now += minutes * 60_000;
			const [r] = await autoscalePass(t.ctx, new Date(now));
			return r && [r.from, r.to];
		};
		expect(await pass()).toBeUndefined();
		// 50% of a core is all of a 0.5 CPU limit.
		await sample(s, 50);
		const running = id(
			await t.db
				.insert(deployment)
				.values({ serviceId: s, trigger: "api", status: "deploying" })
				.returning(),
		);
		expect(await pass()).toBeUndefined();
		await t.db
			.update(deployment)
			.set({ status: "healthy" })
			.where(eq(deployment.id, running));
		expect(await pass()).toEqual([1, 2]);
		const [count] = await t.db.select().from(serviceAutoscale);
		expect(count).toMatchObject({
			...{ replicas: 2, lastScaledAt: new Date(now) },
			lastReason: expect.stringMatching(/cpu/i),
		});
		const audit = await t.db
			.select()
			.from(auditLog)
			.where(eq(auditLog.resourceId, s));
		expect(audit).toHaveLength(1);
		expect(audit[0]).toMatchObject({
			...{ organizationId: t.orgId, actorKind: "system" },
			...{ action: "service.scaled", outcome: "success" },
			diff: { replicas: { before: 1, after: 2 }, reason: count?.lastReason },
		});
		expect(await pass()).toBeUndefined();
		await t.db
			.insert(serviceStatus)
			.values({ serviceId: s, replicasDesired: 2, replicasRunning: 1 });
		expect(await pass(2)).toBeUndefined();
		await t.db.update(serviceStatus).set({ replicasRunning: 2 });
		expect(await pass()).toEqual([2, 3]);
		expect(await pass(5)).toBeUndefined();
		await sql`update metric_container_raw set cpu = 1 where service_id = ${s}`;
		expect(await pass(5)).toEqual([3, 2]);
		expect(await pass(1)).toBeUndefined();
		expect(await pass(3)).toEqual([2, 1]);
		expect(await pass(5)).toBeUndefined();

		// Off, stopped, or without a CPU limit: nothing to decide on.
		await sql`update metric_container_raw set cpu = 50, ts = now() where service_id = ${s}`;
		const auto = (set: Partial<typeof serviceAutoscale.$inferInsert>) =>
			t.db.update(serviceAutoscale).set(set);
		const svc = (set: Partial<typeof service.$inferInsert>) =>
			t.db.update(service).set(set).where(eq(service.id, s));
		await auto({ enabled: false });
		expect(await pass(5)).toBeUndefined();
		await auto({ enabled: true });
		await svc({ desiredState: "stopped" });
		expect(await pass(5)).toBeUndefined();
		await svc({ desiredState: "running", spec: webApp() });
		expect(await pass(5)).toBeUndefined();
		await svc({ spec: webApp({ resources: { cpu: 0.5 } }) });
		await t.db.update(serviceStatus).set({ replicasDesired: 1 });
		// A backup holds it stopped.
		await t.ctx.bus.redis.set(`ls:backup:paused:${s}`, "run");
		expect(await pass(5)).toBeUndefined();
		await t.ctx.bus.redis.del(`ls:backup:paused:${s}`);
		expect(await pass()).toEqual([1, 2]);
	});
});
