import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
	dayStatus,
	healthSince,
	jsonPathGet,
	type NetworkMapInput,
	networkMap,
	nextDelaySec,
	overallStatus,
	projectHealth,
	type ServiceHealthInput,
	serviceHealth,
	shouldResend,
	statusMatches,
	totalUptime,
	uptimeBars,
	uptimePercent,
} from "../src/index.ts";
import {
	cleanPath,
	hllAdd,
	hllDecode,
	hllEncode,
	hllEstimate,
	hllMerge,
	hllNew,
	isBot,
	isPageview,
	latencyBucket,
	matchRoute,
	quantiles,
	referrerHost,
	routeTable,
} from "../src/traffic.ts";
import { appSpec } from "./fixtures.ts";

test("a check passes only on the status and value it asks for", () => {
	expect(statusMatches(204, ["2xx"])).toBe(true);
	expect(statusMatches(301, ["200-299"])).toBe(false);
	expect(statusMatches(301, ["200-299", "301"])).toBe(true);
	expect(statusMatches(299, ["200-299"])).toBe(true);
	expect(statusMatches(500, ["2xx", "3xx"])).toBe(false);
	const body = { data: { items: [{ ok: true }] }, status: "green" };
	expect(jsonPathGet(body, "$.status")).toBe("green");
	expect(jsonPathGet(body, "data.items[0].ok")).toBe(true);
	expect(jsonPathGet(body, "$.data.missing.x")).toBeUndefined();
});

test("a failure is checked again soon, an outage repeated only as asked", () => {
	const every = { intervalSec: 60, retryIntervalSec: 20 };
	expect(nextDelaySec({ status: "up", streak: -1 }, every)).toBe(20);
	expect(nextDelaySec({ status: "down", streak: -4 }, every)).toBe(60);
	expect(nextDelaySec({ status: "up", streak: 3 }, every)).toBe(60);
	const now = new Date("2026-11-08T12:00:00Z");
	const ago = (min: number) => new Date(now.getTime() - min * 60_000);
	expect(shouldResend("down", 30, ago(30), now)).toBe(true);
	expect(shouldResend("down", 30, ago(29), now)).toBe(false);
	expect(shouldResend("down", 0, ago(999), now)).toBe(false);
	expect(shouldResend("up", 30, ago(31), now)).toBe(false);
	expect(shouldResend("down", 30, null, now)).toBe(false);
});

test("published uptime leaves maintenance out", () => {
	const day = (checks: number, failures: number, maintenance = 0) => ({
		checks,
		failures,
		maintenance,
	});
	expect(uptimePercent(day(100, 10, 50))).toBe(80);
	expect(uptimePercent(day(60, 0, 60))).toBeNull();
	expect(totalUptime([day(100, 10, 50), day(50, 0)])).toBe(90);
	expect(
		[day(1440, 0), day(1000, 5), day(100, 5), day(60, 0, 60)].map(dayStatus),
	).toEqual(["up", "degraded", "down", "maintenance"]);
	expect(
		uptimeBars(
			[{ day: "2026-11-08", ...day(10, 10) }],
			3,
			new Date("2026-11-08T10:00:00Z"),
		).map((b) => [b.day, b.status]),
	).toEqual([
		["2026-11-06", "none"],
		["2026-11-07", "none"],
		["2026-11-08", "down"],
	]);
	expect(overallStatus(["up", "up"])).toBe("operational");
	expect(overallStatus(["up", "down"])).toBe("degraded");
	expect(overallStatus(["down", "paused", "down"])).toBe("outage");
	expect(overallStatus(["up", "maintenance"])).toBe("maintenance");
});

test("a service's health is the worst thing known about it", () => {
	const now = new Date("2026-11-09T12:00:00Z");
	const ago = (min: number) => new Date(now.getTime() - min * 60_000);
	const health = (
		over: Partial<ServiceHealthInput> = {},
		status: Partial<NonNullable<ServiceHealthInput["status"]>> = {},
	) =>
		serviceHealth({
			desiredState: "running",
			maintenance: false,
			status: {
				observed: "running",
				replicasRunning: 2,
				replicasDesired: 2,
				crashLoop: false,
				changedAt: ago(60),
				...status,
			},
			monitors: [],
			thresholdFiring: false,
			deployingSince: null,
			now,
			...over,
		});
	const monitor = (
		status: "up" | "down" | "pending",
		inMaintenance = false,
	) => ({
		monitors: [{ status, inMaintenance }],
	});
	const failed = { observed: "failed" as const };
	const one = { replicasRunning: 1 };
	const starting = { observed: "starting" as const };
	expect(health()).toBe("operational");
	expect(health(monitor("up"))).toBe("operational");
	expect(health({ desiredState: "stopped" }, failed)).toBe("paused");
	expect(health({ maintenance: true }, failed)).toBe("maintenance");
	expect(health(monitor("down", true))).toBe("maintenance");
	expect(health({}, failed)).toBe("down");
	expect(health({}, { observed: "stopped" })).toBe("down");
	expect(health({}, { replicasRunning: 0 })).toBe("down");
	expect(health(monitor("down"))).toBe("down");
	expect(health({ ...monitor("down"), status: null })).toBe("down");
	expect(health({}, { observed: "unhealthy" })).toBe("degraded");
	expect(health({}, one)).toBe("degraded");
	expect(health({}, { crashLoop: true })).toBe("degraded");
	expect(health(monitor("pending"))).toBe("degraded");
	expect(health({ thresholdFiring: true })).toBe("degraded");
	// Missing replicas are expected while a deployment rolls out, for a while.
	expect(health({ deployingSince: ago(3) }, one)).toBe("unknown");
	expect(health({ deployingSince: ago(11) }, one)).toBe("degraded");
	expect(health({}, { ...starting, changedAt: ago(2) })).toBe("unknown");
	expect(health({}, { ...starting, changedAt: ago(6) })).toBe("degraded");
	expect(health({ status: null })).toBe("unknown");

	expect(projectHealth(["operational", "down", "degraded"])).toBe("down");
	expect(projectHealth(["maintenance", "degraded"])).toBe("degraded");
	expect(projectHealth(["operational", "maintenance"])).toBe("maintenance");
	expect(projectHealth(["unknown", "operational"])).toBe("operational");
	expect(projectHealth(["paused", "operational"])).toBe("operational");
	expect(projectHealth(["paused", "paused"])).toBe("paused");
	expect(projectHealth([])).toBe("unknown");
	expect(
		healthSince([
			{ at: "2026-11-09T10:00:00Z", health: "operational" },
			{ at: "2026-11-09T11:30:00Z", health: "degraded" },
			{ at: "2026-11-09T11:00:00Z", health: "degraded" },
		]),
	).toBe("2026-11-09T11:00:00.000Z");
	expect(healthSince([])).toBeNull();
});

test("traffic is counted for the domain that served it", () => {
	const base = { serviceId: "s", organizationId: "o", script: false };
	const routes = routeTable([
		{ ...base, hostname: "a.example.com", domainId: "root" },
		{ ...base, hostname: "a.example.com", pathPrefix: "/api", domainId: "api" },
		{ ...base, hostname: "*.example.com", domainId: "wild" },
	]);
	const served = (host: string, path = "/") =>
		matchRoute(routes, host, path)?.domainId;
	expect(served("A.example.com:443", "/api/x")).toBe("api");
	expect(served("a.example.com", "/api")).toBe("api");
	expect(served("a.example.com", "/apix")).toBe("root");
	expect(served("b.example.com")).toBe("wild");
	expect(served("x.b.example.com")).toBeUndefined();
	expect(served("other.org")).toBeUndefined();

	expect(isBot("Mozilla/5.0 (compatible; Googlebot/2.1)")).toBe(true);
	expect(isBot("curl/8.4.0")).toBe(true);
	expect(isBot(undefined)).toBe(true);
	expect(isBot("Mozilla/5.0 (Macintosh) Safari/605.1.15")).toBe(false);
	expect(isPageview("GET", 200, "text/html,*/*")).toBe(true);
	expect(isPageview("GET", 404, "text/html")).toBe(false);
	expect(isPageview("GET", 200, "image/webp")).toBe(false);
	expect(referrerHost("https://www.google.com/search?q=x", "a.com")).toBe(
		"google.com",
	);
	expect(referrerHost("https://a.com/x", "a.com:443")).toBeUndefined();
	expect(referrerHost("not a url", "a.com")).toBeUndefined();
	// A path is stored without what may be a token.
	expect(cleanPath("/x/y?token=secret#h")).toBe("/x/y");
});

test("visitors and latency are estimated within five percent", () => {
	const seen = (from: number, to: number) => {
		const r = hllNew();
		for (let i = from; i < to; i++)
			hllAdd(r, new Uint8Array(createHash("sha256").update(`v${i}`).digest()));
		return r;
	};
	const near = (got: number | null | undefined, want: number) =>
		expect(Math.abs((got ?? 0) - want) / want).toBeLessThan(0.05);
	for (const n of [1, 50, 1000, 100_000]) {
		const r = seen(0, n);
		near(hllEstimate(r), n);
		expect(hllDecode(hllEncode(r))).toEqual(r);
	}
	// Two nodes, or the same report twice, never count a visitor twice.
	const b = seen(1000, 3000);
	const union = hllMerge(hllMerge(seen(0, 2000), b), b);
	near(hllEstimate(union), 3000);
	expect(() => hllDecode(new Uint8Array([1, 0xff, 0xff, 3]))).toThrow();

	const histogram: Record<string, number> = {};
	for (let ms = 1; ms <= 1000; ms++) {
		const bucket = latencyBucket(ms);
		histogram[bucket] = (histogram[bucket] ?? 0) + 1;
	}
	const [p50, p95] = quantiles(histogram, [0.5, 0.95]);
	near(p50, 500);
	near(p95, 950);
	expect(quantiles({}, [0.5])).toEqual([null]);
});

test("the network map shows the way to each service, and nothing of services the viewer cannot see", () => {
	const service = (id: string, published?: number) => ({
		id,
		name: id,
		kind: "application" as const,
		icon: null,
		spec: appSpec({ ports: [{ target: 80, published, protocol: "tcp" }] }),
		status: null,
		tasks: [
			{
				id: `t_${id}`,
				slot: 1,
				nodeId: "swarm1",
				state: "running",
				error: null,
			},
		],
		projectId: "p",
		projectName: "p",
		environmentId: "e",
		environmentName: "e",
	});
	const domain = (id: string, serviceId: string, tunnel = false) => ({
		id,
		serviceId,
		hostname: `${id}.example.com`,
		pathPrefix: null,
		tls: "http-01" as const,
		tunnel,
		dnsProviderId: tunnel ? "cf" : null,
		status: "active" as const,
	});
	const { nodes, edges } = networkMap({
		services: [service("web"), service("mqtt", 1883), service("admin")],
		domains: [
			domain("shop", "web"),
			domain("back", "admin", true),
			domain("secret", "hidden"),
		],
		providers: new Map([["cf", "Cloudflare"]]),
		nodes: [{ id: "nod_1", swarmNodeId: "swarm1", hostname: "node-1" }],
	} as unknown as NetworkMapInput);
	expect(edges.map((e) => `${e.source} ${e.via} ${e.target}`).sort()).toEqual([
		"domain:back tunnel service:admin",
		"domain:shop proxy service:web",
		"internet port mesh",
		"internet proxy proxy",
		"internet tunnel tunnel:cf",
		"mesh port service:mqtt",
		"proxy proxy domain:shop",
		"service:admin internal task:t_admin",
		"service:mqtt internal task:t_mqtt",
		"service:web internal task:t_web",
		"tunnel:cf tunnel domain:back",
	]);
	expect(JSON.stringify(nodes)).not.toContain("secret");
	expect(nodes.find((n) => n.id === "task:t_web")).toMatchObject({
		nodeId: "nod_1",
		hostname: "node-1",
	});
});
