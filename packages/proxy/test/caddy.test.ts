import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
	type AccessRule,
	type CaddyConfig,
	compileProxy,
	maintenancePage,
	type ProxyRoute,
	ProxySync,
	type RouteTls,
	unavailablePage,
} from "../src/index.ts";
import { dashboard, dns, settings } from "./fixtures.ts";

const hasDocker =
	Bun.spawnSync(["docker", "info"], { stdout: "ignore", stderr: "ignore" })
		.exitCode === 0;
const NAME = `ls-test-proxy-${crypto.randomUUID().slice(0, 8)}`;
const http = { https: false, cert: "none" } as const;
const https = { https: true, cert: "auto" } as const;

/** What stock Caddy can run: files instead of Redis, its own CA instead of Let's Encrypt. */
function local(config: CaddyConfig) {
	return {
		...config,
		storage: { module: "file_system", root: "/tmp/caddy" },
		apps: {
			...config.apps,
			tls: {
				automation: { policies: [{ issuers: [{ module: "internal" }] }] },
			},
		},
	} as unknown as CaddyConfig;
}

describe.skipIf(!hasDocker)("the compiled config in a real Caddy", () => {
	const app = Bun.serve({
		port: 0,
		hostname: "0.0.0.0",
		fetch: (req) =>
			Response.json({
				host: req.headers.get("host"),
				path: new URL(req.url).pathname,
				user: req.headers.get("remote-user"),
				ip: req.headers.get("x-logistack-client-ip"),
			}),
	});
	const other = Bun.serve({
		port: 0,
		hostname: "0.0.0.0",
		fetch: () => new Response("other"),
	});
	const auth = Bun.serve({
		port: 0,
		hostname: "0.0.0.0",
		fetch: (req) => {
			const token = req.headers.get("x-token");
			if (!token) return new Response("login first", { status: 401 });
			if (token === "expired") return Response.redirect("/login", 302);
			return new Response("ok", {
				headers: token === "good" ? { "Remote-User": "alice" } : {},
			});
		},
	});
	const to = (server: { port?: number }) => ({
		host: "host.docker.internal",
		port: server.port as number,
	});
	const ports: Record<string, string> = {};
	let me = "";
	let sync: ProxySync;

	const get = async (url: string, headers: Record<string, string> = {}) => {
		const { protocol, hostname, pathname, search } = new URL(url);
		const port = ports[protocol === "https:" ? "443" : "80"];
		// Caddy makes a host's certificate just after the load, so the first handshakes may fail.
		for (let i = 0; ; i++) {
			try {
				const res = await fetch(
					`${protocol}//127.0.0.1:${port}${pathname}${search}`,
					{
						headers: { host: hostname, ...headers },
						redirect: "manual",
						tls: { rejectUnauthorized: false, serverName: hostname },
					},
				);
				return {
					status: res.status,
					body: await res.text(),
					location: res.headers.get("location"),
				};
			} catch (err) {
				if (i > 100) throw err;
				await Bun.sleep(50);
			}
		}
	};
	const status = async (url: string, headers?: Record<string, string>) =>
		(await get(url, headers)).status;

	async function push(routes: ProxyRoute[]) {
		const config = compileProxy({
			settings,
			dashboard: { ...dashboard, upstream: to(app) },
			routes,
		});
		const [result] = await sync.push(local(config));
		if (!result?.ok) throw result?.error;
	}

	beforeAll(async () => {
		// `cat` ends with our stdin, so a killed test run leaves no container behind.
		const caddy = Bun.spawn(
			[
				...["docker", "run", "--rm", "-i", "--name", NAME],
				...["--label", "logistack.test=proxy"],
				...["--add-host", "host.docker.internal:host-gateway"],
				...["-p", "127.0.0.1::80", "-p", "127.0.0.1::443"],
				...["-p", "127.0.0.1::2019", "-e", "CADDY_ADMIN=0.0.0.0:2019"],
				...["-e", "SECRET=from-the-environment", "--entrypoint", "sh"],
				...["caddy:2.11.7-alpine", "-c", "caddy run & cat; kill $!; wait"],
			],
			{ stdin: "pipe", stdout: "ignore", stderr: "ignore" },
		);
		caddy.unref();
		const port = (p: string) =>
			Bun.spawnSync(["docker", "port", NAME, `${p}/tcp`])
				.stdout.toString()
				.match(/:(\d+)/)?.[1];
		while (!port("2019")) {
			if (caddy.exitCode !== null) throw new Error("Caddy did not start");
			await Bun.sleep(50);
		}
		for (const p of ["80", "443", "2019"]) ports[p] = port(p) as string;
		sync = new ProxySync([`http://127.0.0.1:${ports["2019"]}`], 5000);
		while ((await sync.admins[0]?.getConfig().catch(() => "down")) === "down")
			await Bun.sleep(50);
		await push([]);
		me = JSON.parse((await get("https://ls.example.com/")).body).ip;
	}, 120_000);
	afterAll(async () => {
		Bun.spawnSync(["docker", "rm", "-f", "-v", NAME]);
		for (const s of [app, other, auth]) await s.stop(true);
	});

	const route = (
		hostname: string,
		extra: Partial<ProxyRoute> = {},
		tls: RouteTls = http,
	): ProxyRoute =>
		({
			domainId: `${hostname}${extra.pathPrefix ?? ""}`,
			hostname,
			upstream: to(app),
			...tls,
			...extra,
		}) as ProxyRoute;

	test("each address reaches its own service", async () => {
		await push([
			route(
				"*.apps.test",
				{ upstream: to(other) },
				{ ...https, dnsChallenge: dns },
			),
			route("app.apps.test", {}, https),
			route(
				"app.apps.test",
				{ pathPrefix: "/api/", upstream: to(other) },
				https,
			),
			route("www.test", { redirectTo: "https://app.apps.test/" }, https),
			route("plain.test"),
		]);
		expect((await get("https://any.apps.test/")).body).toBe("other");
		expect(
			JSON.parse((await get("https://app.apps.test/x")).body),
		).toMatchObject({ host: "app.apps.test", path: "/x" });
		expect((await get("https://app.apps.test/api")).body).toBe("other");
		expect((await get("https://app.apps.test/api/v1")).body).toBe("other");
		expect((await get("https://app.apps.test/apiary")).body).toContain(
			"/apiary",
		);
		expect(await get("https://www.test/a?b=1")).toMatchObject({
			status: 308,
			location: "https://app.apps.test/a?b=1",
		});
		for (const host of ["app.apps.test", "any.apps.test", "ls.example.com"])
			expect(await get(`http://${host}/a?b=1`)).toMatchObject({
				status: 308,
				location: `https://${host}/a?b=1`,
			});
		expect(await status("http://plain.test/")).toBe(200);
		// The client cannot choose the address the sign-in limit and the audit log see.
		const forged = { "x-logistack-client-ip": "8.8.8.8" };
		expect(
			JSON.parse((await get("https://ls.example.com/", forged)).body).ip,
		).toBe(me);
		// This test runs on the server's own network, where an unknown address says where to go.
		expect((await get("http://203.0.113.9/")).body).toContain(
			"https://ls.example.com",
		);
	});

	test("access rules hold, in the order IP, sign-in, password", async () => {
		const hash = await Bun.password.hash("s3cret", {
			algorithm: "bcrypt",
			cost: 4,
		});
		const password: AccessRule = {
			type: "basic_auth",
			users: [{ username: "ops", hash }],
		};
		const ip = (cidrs: string[], trustedProxies?: string[]): AccessRule => ({
			type: "ip_allow",
			cidrs,
			trustedProxies,
		});
		const signIn = (copyHeaders: string[]): AccessRule => ({
			type: "forward_auth",
			url: `http://host.docker.internal:${auth.port}/verify?app=1`,
			copyHeaders,
		});
		const visitor = "198.51.100.7";
		await push([
			route("password.test", { access: [password] }),
			route("inside.test", { access: [ip([me])] }),
			route("outside.test", { access: [password, ip([visitor])] }),
			route("behind-cdn.test", { access: [ip([visitor], [me])] }),
			route("cdn.apps.test", { access: [ip([visitor], [me])] }, https),
			route("other-cdn.test", { access: [ip([visitor], ["192.0.2.0/24"])] }),
			route("signin.test", { access: [signIn(["remote-user"])] }),
			route("both.test", { access: [password, signIn([])] }),
		]);
		const basic = (p: string) => ({
			authorization: `Basic ${btoa(`ops:${p}`)}`,
		});
		expect(await status("http://password.test/")).toBe(401);
		expect(await status("http://password.test/", basic("nope"))).toBe(401);
		expect(await status("http://password.test/", basic("s3cret"))).toBe(200);
		expect(await status("http://inside.test/")).toBe(200);
		expect(await status("http://outside.test/", basic("s3cret"))).toBe(403);
		// X-Forwarded-For counts only from the proxies that very rule trusts.
		const via = (ip: string) => ({ "x-forwarded-for": ip });
		expect(await status("http://behind-cdn.test/", via(visitor))).toBe(200);
		expect(await status("http://behind-cdn.test/", via("198.51.100.8"))).toBe(
			403,
		);
		expect(await status("http://behind-cdn.test/")).toBe(403);
		// Nor does trusting a proxy for one site let clients pick their address for the dashboard.
		expect(
			JSON.parse((await get("https://ls.example.com/", via(visitor))).body).ip,
		).toBe(me);
		for (const host of ["other-cdn.test", "outside.test"])
			expect(await status(`http://${host}/`, via(visitor))).toBe(403);
		expect(await get("http://signin.test/")).toMatchObject({
			status: 401,
			body: "login first",
		});
		const user = async (token: string) =>
			JSON.parse(
				(
					await get("http://signin.test/", {
						"x-token": token,
						"remote-user": "mallory",
					})
				).body,
			).user;
		// A gateway that answers with its login page has not let anybody in.
		expect(await status("http://signin.test/", { "x-token": "expired" })).toBe(
			302,
		);
		expect(await user("good")).toBe("alice");
		expect(await user("nameless")).toBeNull();
		expect((await get("http://both.test/")).body).toBe("login first");
		expect(await status("http://both.test/", { "x-token": "good" })).toBe(401);
	});

	test("blocking, maintenance and error pages, with tenant text kept literal", async () => {
		const page = "<p>{env.SECRET}</p>";
		const block = { paths: ["/wp-admin*"], userAgents: ["sql.map"] };
		const dead = { host: "host.docker.internal", port: 1 };
		const upstream = Bun.serve({ port: 0, fetch: () => new Response() });
		const late = to(upstream);
		await upstream.stop(true);
		await push([
			route("blocked.test", { edge: { block } }),
			route("maintenance.test", { maintenance: { allowCidrs: [], page } }),
			route("staff.test", { maintenance: { allowCidrs: [me], page } }),
			route("stats.test", { webAnalytics: true }),
			route("stats.test", { webAnalytics: true, pathPrefix: "/blog" }),
			route("auth-down.test", {
				edge: { errorPage: page },
				access: [
					{
						type: "forward_auth",
						url: "http://host.docker.internal:1/",
						copyHeaders: [],
					},
				],
				upstream: dead,
			}),
			route("deploying.test", { upstream: late }),
		]);
		expect(await status("http://blocked.test/wp-admin/x")).toBe(403);
		expect(
			await status("http://blocked.test/", { "user-agent": "SQL.MAP" }),
		).toBe(403);
		expect(
			await status("http://blocked.test/", { "user-agent": "sqlxmap" }),
		).toBe(200);
		expect(await get("http://maintenance.test/")).toMatchObject({
			status: 503,
			body: page,
		});
		expect(await status("http://staff.test/")).toBe(200);
		expect(await get("http://auth-down.test/")).toMatchObject({
			status: 502,
			body: page,
		});
		expect((await get("http://stats.test/_ls/a.js")).body).toContain(
			"pageview",
		);
		expect(await status("http://stats.test/blog/_ls/e?n=x")).toBe(204);
		expect(await status("http://stats.test/page")).toBe(200);
		// A redeploy leaves a moment with nobody listening: requests wait instead of failing.
		const waiting = status("http://deploying.test/");
		await Bun.sleep(400);
		const started = Bun.serve({
			port: late.port,
			hostname: "0.0.0.0",
			fetch: () => new Response("new version"),
		});
		expect(await waiting).toBe(200);
		await started.stop(true);
	});

	test("a config Caddy refuses is reported and leaves the running one alone", async () => {
		await push([route("plain.test")]);
		const broken = local(compileProxy({ settings, dashboard, routes: [] }));
		broken.apps.http.servers.http?.routes.push({
			handle: [{ handler: "nope" } as never],
		});
		const [first, second] = await new ProxySync(
			[`http://127.0.0.1:${ports["2019"]}`, "http://127.0.0.1:1"],
			5000,
		).push(broken);
		expect(first).toMatchObject({
			ok: false,
			error: { failure: { kind: "http", status: 400 } },
		});
		expect(second).toMatchObject({
			ok: false,
			error: { failure: { kind: "network" } },
		});
		expect(await status("http://plain.test/")).toBe(200);
	});
});

test("pages carry the organization's text as text", () => {
	const html = maintenancePage(
		{ orgName: "<script>x</script>", logo: 'javascript:alert(1)"' },
		"<b>soon</b>",
	);
	expect(html).not.toMatch(/<script>|javascript:|<b>/);
	expect(html).toContain("&lt;b&gt;soon&lt;/b&gt;");
	const logo = "data:image/png;base64,iVBORw0KGgo=";
	expect(unavailablePage({ orgName: "Acme", logo })).toContain(logo);
});
