import { expect, test } from "bun:test";
import {
	PLUGIN_HEADERS,
	type PluginManifest,
	type PluginUserClaims,
} from "@logistack/contracts";
import { Hono } from "hono";
import {
	createPlugin,
	defineManifest,
	logistackClient,
	type PluginEnv,
	type PluginHandlers,
	requirePermission,
	sign,
} from "../src/index.ts";

const manifest = (contributes: object = {}): PluginManifest =>
	defineManifest({
		id: "dev.test.gate",
		version: "1.0.0",
		name: "Gate",
		contributes,
	});

/** A plugin and the way LogiStack calls it. */
function plugin(handlers: Partial<PluginHandlers>) {
	const app = createPlugin({
		manifest: manifest(),
		env: { LOGISTACK_SIGNING_SECRET: "s" },
		...handlers,
	});
	const call = async (
		path: string,
		sent: { body?: unknown; user?: unknown; method?: string } = {},
		signed: {
			secret?: string;
			at?: number;
			path?: string;
			body?: string;
			user?: string;
		} = {},
	) => {
		const { method = "POST" } = sent;
		const body = method === "GET" ? "" : JSON.stringify(sent.body ?? {});
		const user = sent.user ? JSON.stringify(sent.user) : undefined;
		const at = signed.at ?? Math.floor(Date.now() / 1000);
		return app.request(path, {
			method,
			...(body && { body }),
			headers: {
				"content-type": "application/json",
				...(user && { [PLUGIN_HEADERS.user]: user }),
				[PLUGIN_HEADERS.timestamp]: String(at),
				[PLUGIN_HEADERS.signatureV2]: await sign(
					signed.secret ?? "s",
					at,
					{ method, path: signed.path ?? path },
					signed.body ?? body,
					signed.user ?? user,
				),
			},
		});
	};
	return { app, call };
}

test("a plugin answers only requests LogiStack signed for that very route, body and moment", async () => {
	const { app, call } = plugin({
		manifest: manifest({ gates: { deploy: true } }),
		gates: { deploy: () => ({ allow: false, reason: "frozen" }) },
	});
	const path = "/v1/gates/deploy";
	const now = Math.floor(Date.now() / 1000);
	expect(await (await call(path)).json()).toEqual({
		allow: false,
		reason: "frozen",
	});
	for (const forged of [
		{ secret: "other" },
		{ at: now - 3600 },
		{ at: now + 3600 },
		{ path: "/v1/events" },
		{ body: '{"x":1}' },
	])
		expect([forged, (await call(path, {}, forged)).status]).toEqual([
			forged,
			401,
		]);
	expect((await app.request(path, { method: "POST", body: "{}" })).status).toBe(
		401,
	);
	// Read before installing, so public.
	expect((await app.request("/v1/manifest")).status).toBe(200);
});

test("a page's backend serves the viewer LogiStack names, with that viewer's rights", async () => {
	const ui = new Hono<PluginEnv>().post(
		"/api/deploy",
		requirePermission("deploy"),
		(c) => c.text(c.get("user").userId),
	);
	const { call } = plugin({ ui });
	const viewer = (...permissions: string[]) =>
		({
			userId: "u1",
			name: "Sara",
			organizationId: "o",
			installId: "i",
			permissions,
			context: {},
		}) as PluginUserClaims;
	const path = "/ui/api/deploy";
	const allowed = await call(path, { user: viewer("deploy") });
	expect([allowed.status, await allowed.text()]).toEqual([200, "u1"]);
	expect((await call(path, { user: viewer("read") })).status).toBe(403);
	expect((await call(path)).status).toBe(401);
	// Claims are part of what is signed: a viewer cannot raise their own.
	expect(
		(
			await call(
				path,
				{ user: viewer("deploy") },
				{ user: JSON.stringify(viewer("read")) },
			)
		).status,
	).toBe(401);
});

test("an event that a plugin fails to handle is not reported as delivered", async () => {
	const seen: unknown[] = [];
	const { call } = plugin({
		onEvent: async (event) => {
			await Bun.sleep(1);
			if (event.id === "bad") throw new Error("boom");
			seen.push(event.id);
		},
	});
	const deliver = (id: string) =>
		call("/v1/events", { body: { event: { id } } });
	expect((await deliver("good")).status).toBe(200);
	expect(seen).toEqual(["good"]);
	expect((await deliver("bad")).status).toBeGreaterThanOrEqual(500);
});

test("LogiStack reaches only the declared operations of a provider", async () => {
	const { call } = plugin({
		providers: {
			secretProviders: {
				memory: (config) =>
					({
						test: async () => {},
						read: async (path: string[], key: string) => {
							if (key === "gone") throw new Error("no such key");
							return `${config.token}:${path.join("/")}#${key}`;
						},
						reset: async () => "wiped",
					}) as never,
			},
		},
	});
	const run = async (name: string, ...args: unknown[]) => {
		const res = await call(`/v1/providers/secretProviders/${name}`, {
			body: { config: { token: "t" }, args },
		});
		return [res.status, await res.json()];
	};
	expect(await run("memory/read", ["a", "b"], "k")).toEqual([
		200,
		{ result: "t:a/b#k" },
	]);
	expect(await run("memory/read", ["a"], "gone")).toEqual([
		502,
		{ error: "no such key" },
	]);
	for (const unknown of ["memory/reset", "memory/toString", "other/read"])
		expect((await run(unknown))[0]).toBe(404);
	expect((await run("constructor/read"))[0]).toBe(404);
});

test("tools and settings checks answer, unknown tools do not", async () => {
	const { call } = plugin({
		validateConfig: (config) => (config.token ? undefined : "token missing"),
		tools: { double: (input) => (input as number) * 2 },
	});
	const post = async (path: string, body: object) =>
		(await call(path, { body })).json();
	expect(await post("/v1/tools/double", { input: 21 })).toEqual({ output: 42 });
	expect((await call("/v1/tools/other")).status).toBe(404);
	const check = (config: object) => post("/v1/config/validate", { config });
	expect(await check({ token: "x" })).toEqual({ ok: true });
	expect(await check({})).toEqual({ ok: false, error: "token missing" });
});

test("the plugin's client calls the API with its own token and reports refusals", async () => {
	const seen: string[] = [];
	const api = logistackClient({
		url: "https://ls.example.com/",
		token: "tok",
		fetch: (async (url: string, init: RequestInit) => {
			seen.push(`${url} ${new Headers(init.headers).get("x-api-key")}`);
			return url.endsWith("/plugins/self")
				? Response.json({ config: { a: 1 } })
				: new Response("nope", { status: 403 });
		}) as unknown as typeof fetch,
	});
	expect(await api.config<{ a: number }>()).toEqual({ a: 1 });
	expect(await api.config<{ a: number }>()).toEqual({ a: 1 });
	expect(seen).toEqual(["https://ls.example.com/api/plugins/self tok"]);
	await expect(api.request("/services")).rejects.toThrow("403");
});
