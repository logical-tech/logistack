import { expect, test } from "bun:test";
import {
	type CaddyRoute,
	coalesce,
	compileProxy,
	type ProxyRoute,
	type ProxySettings,
	statusPageRoutes,
} from "../src/index.ts";
import { dashboard, dns, settings } from "./fixtures.ts";

const auto = { https: true, cert: "auto" } as const;
const route = (hostname: string, extra: object = auto): ProxyRoute =>
	({
		domainId: hostname,
		hostname,
		upstream: { host: "ls-svc-a", port: 80 },
		...auto,
		...extra,
	}) as ProxyRoute;
const compile = (routes: ProxyRoute[], over: Partial<ProxySettings> = {}) =>
	compileProxy({ settings: { ...settings, ...over }, dashboard, routes });
const handlers = (r: ProxyRoute) =>
	compile([r]).apps.http.servers[r.https ? "https" : "http"]?.routes.find(
		(x) => x["@id"] === `ls-domain-${r.domainId}`,
	)?.handle ?? [];

test("certificates: DNS-01 per credential, own certificates as given, everything else HTTP-01", () => {
	const second = { ...dns, credentials: { api_token: "second-account" } };
	const hetzner = { provider: "hetzner", credentials: { api_token: "h" } };
	const own = { id: "c1", certPem: "CERT", keyPem: "KEY" };
	const { tls } = compile(
		[
			route("*.b.example.com", { ...auto, dnsChallenge: dns }),
			route("a.example.com", { ...auto, dnsChallenge: dns }),
			route("*.c.example.net", { ...auto, dnsChallenge: hetzner }),
			route("*.d.example.org", { ...auto, dnsChallenge: second }),
			route("shop.example.org", { cert: "custom", customCert: own }),
			route("plain.example.com"),
		],
		{ zerossl: { keyId: "k", macKey: "m" } },
	).apps;
	expect(tls.certificates?.load_pem).toEqual([
		{ certificate: "CERT", key: "KEY", tags: ["ls-cert-c1"] },
	]);
	const provider = (i: number) =>
		tls.automation.policies[i]?.issuers.map(
			(x) => x.module === "acme" && x.challenges?.dns.provider,
		);
	expect(tls.automation.policies.map((p) => p.subjects)).toEqual([
		["*.b.example.com", "a.example.com"],
		["*.d.example.org"],
		["*.c.example.net"],
		undefined,
	]);
	const cloudflare = { name: "cloudflare", api_token: "cf-token" };
	expect(provider(0)).toEqual([cloudflare, cloudflare]);
	expect(provider(1)?.[0]).toMatchObject({ api_token: "second-account" });
	expect(provider(2)?.[0]).toEqual({ name: "hetzner", api_token: "h" });
	expect(provider(3)).toEqual([undefined, undefined]);
	expect(tls.automation.policies[3]?.issuers).toMatchObject([
		{ ca: expect.stringContaining("letsencrypt"), email: "ops@example.com" },
		{ external_account: { key_id: "k", mac_key: "m" } },
	]);
	expect(() => compile([route("*.b.example.com")])).toThrow("DNS challenge");
});

test("certificates are stored in Redis, and secrets are not written to Caddy's disk", () => {
	expect(compile([]).storage).toEqual({
		module: "redis",
		address: ["ls-redis:6379"],
		password: "s#cret",
		db: 2,
		key_prefix: "logistack/caddy",
		tls_enabled: false,
	});
	const redisUrl = "rediss://u:p@redis.example.com";
	expect(
		compile([], {
			storage: { redisUrl, keyPrefix: "x", encryptionKey: "k".repeat(32) },
		}).storage,
	).toMatchObject({
		address: ["redis.example.com:6379"],
		username: "u",
		db: 0,
		tls_enabled: true,
		encryption_key: "k".repeat(32),
	});
	expect(compile([]).admin).toEqual({
		listen: "0.0.0.0:2019",
		config: { persist: false },
	});
});

test("the same domains in any order give the same config, so nothing reloads", () => {
	const routes = [
		route("b.example.com"),
		route("a.example.com"),
		route("a.example.com", { domainId: "api", pathPrefix: "/api" }),
		route("*.example.com", { ...auto, dnsChallenge: dns }),
	];
	const once = JSON.stringify(compile(routes));
	expect(JSON.stringify(compile(routes.toReversed()))).toBe(once);
});

test("a rate limit allows the burst, then the rate, per client; blocked clients never use it", () => {
	const edge = {
		block: { paths: ["/x"], userAgents: [] },
		rateLimit: { requestsPerSecond: 5, burst: 20, exemptCidrs: [] as string[] },
	};
	const full = handlers(
		route("a.example.com", {
			edge,
			maintenance: { allowCidrs: [], page: "p" },
			access: [{ type: "basic_auth", users: [] }],
			webAnalytics: true,
		}),
	);
	expect(full.map((h) => h.handler)).toEqual([
		"subroute",
		"rate_limit",
		"subroute",
		"authentication",
		"subroute",
		"reverse_proxy",
	]);
	const limit = {
		handler: "rate_limit",
		rate_limits: {
			"ls-a.example.com": {
				key: "{http.vars.client_ip}",
				window: "4000ms",
				max_events: 20,
			},
		},
	};
	expect(full[1]).toEqual(limit as never);
	edge.rateLimit.exemptCidrs = ["10.0.0.0/8"];
	expect(handlers(route("a.example.com", { edge }))[1]).toEqual({
		handler: "subroute",
		routes: [
			{
				match: [{ not: [{ client_ip: { ranges: ["10.0.0.0/8"] } }] }],
				handle: [limit],
			},
		],
	} as never);
});

test("strangers on port 80 get a 404 that does not name the dashboard", () => {
	const routes = compile([]).apps.http.servers.http?.routes as CaddyRoute[];
	const naming = routes.filter((r) => JSON.stringify(r).includes("ls.example"));
	expect(naming.map((r) => Object.keys(r.match?.[0] ?? {}))).toEqual([
		["host"],
		["remote_ip"],
	]);
	const ranges = naming[1]?.match?.[0]?.remote_ip?.ranges ?? [];
	expect(ranges).toContain("192.168.0.0/16");
	for (const open of ["0.0.0.0/0", "::/0"]) expect(ranges).not.toContain(open);
	expect(routes.at(-1)).toMatchObject({ handle: [{ status_code: 404 }] });
});

test("only a published status page with a hostname gets a route", () => {
	const page = { id: "p1", hostname: "status.example.com", published: true };
	const api = { host: "logistack-api", port: 3000 };
	expect(
		statusPageRoutes(
			[page, { ...page, published: false }, { ...page, hostname: null }],
			api,
		),
	).toMatchObject([{ hostname: page.hostname, upstream: api, https: true }]);
});

test("pushes are merged, never overlap, and a failure reaches every caller", async () => {
	const log: string[] = [];
	const push = coalesce(async (v: string) => {
		log.push(`start ${v}`);
		await Bun.sleep(v === "old" ? 60 : 1);
		log.push(`end ${v}`);
		if (v === "bad") throw new Error("refused");
		return v;
	}, 10);
	const first = [push("older"), push("old")];
	await Bun.sleep(30);
	expect(await push("new")).toBe("new");
	expect(await Promise.all(first)).toEqual(["old", "old"]);
	expect(log).toEqual(["start old", "end old", "start new", "end new"]);
	const failed = await Promise.allSettled([push("bad"), push("bad")]);
	expect(failed.map((r) => r.status)).toEqual(["rejected", "rejected"]);
});
