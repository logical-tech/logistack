import {
	instanceSettings,
	member,
	organization,
	session,
	user,
} from "@logistack/db";
import { eq } from "drizzle-orm";
import { hasDocker, testInfra } from "../../../packages/db/test/infra.ts";
import { createApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { closeDeps, createDeps } from "../src/index.ts";
import { setLogLevel } from "../src/log.ts";

export { hasDocker };

/**
 * Third parties, by hostname. Tests register a handler for the ones they need; any other
 * request that would leave this machine fails, so the suite never reaches the internet.
 */
export const outside = new Map<
	string,
	(req: Request) => Response | Promise<Response>
>();
const realFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
	async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
		const req = new Request(input as Request, init);
		req.signal.throwIfAborted();
		const { hostname } = new URL(req.url);
		const handler = outside.get(hostname);
		if (handler) return handler(req);
		// Docker, over its socket.
		if (init && "unix" in init) return realFetch(input, init);
		if (["localhost", "127.0.0.1", "[::1]"].includes(hostname))
			return realFetch(input, init);
		throw new TypeError(`no network in tests: ${hostname}`);
	},
	realFetch,
);

export type Harness = Awaited<ReturnType<typeof startHarness>>;

type Opts = { body?: unknown; headers?: Record<string, string> };

/** The real app over a fresh database and Redis. */
export async function startHarness({
	env = {},
}: {
	env?: Record<string, string>;
} = {}) {
	setLogLevel("silent");
	const infra = await testInfra();
	const config = loadConfig({
		DATABASE_URL: infra.databaseUrl,
		REDIS_URL: infra.redisUrl,
		LOGISTACK_MASTER_KEY: crypto.getRandomValues(new Uint8Array(32)).toBase64(),
		BETTER_AUTH_SECRET: crypto.randomUUID() + crypto.randomUUID(),
		BETTER_AUTH_URL: "http://localhost:3000",
		WEB_ORIGIN: "http://localhost:5173",
		PUBLIC_IP: "203.0.113.7",
		LOG_LEVEL: "silent",
		WEB_DIST_DIR: "/nonexistent",
		RATE_LIMIT_API_KEY_PER_MINUTE: "100000",
		...env,
	});
	const deps = await createDeps(config);
	const app = createApp(deps);
	const call = async (method: string, path: string, opts: Opts = {}) => {
		const raw = typeof opts.body === "string";
		const res = await app.request(path, {
			method,
			headers: {
				origin: config.WEB_ORIGIN,
				...(opts.body === undefined || raw
					? {}
					: { "content-type": "application/json" }),
				...opts.headers,
			},
			body: raw ? (opts.body as string) : JSON.stringify(opts.body),
		});
		const text = await res.text();
		// biome-ignore lint/suspicious/noExplicitAny: tests poke at arbitrary JSON.
		const json: any =
			text && res.headers.get("content-type")?.includes("json")
				? JSON.parse(text)
				: text;
		return { status: res.status, json, text, headers: res.headers };
	};
	/** Signs in and returns a `cookie` header value. */
	const signIn = async (email: string, password: string) => {
		const res = await call("POST", "/api/auth/sign-in/email", {
			body: { email, password },
		});
		if (res.status !== 200) throw new Error(`sign-in failed: ${res.status}`);
		return cookies(res.headers);
	};
	return { app, deps, config, call, signIn, close: () => closeDeps(deps) };
}

export const cookies = (headers: Headers) =>
	headers
		.getSetCookie()
		.map((c) => c.split(";")[0])
		.join("; ");

export const owner = {
	name: "Olivia Owner",
	email: "owner@example.com",
	password: "correct horse battery",
};

export const setupBody = {
	owner,
	organization: { name: "Acme" },
	instance: {
		publicUrl: "https://ls.example.com",
		generatedDomainBase: "sslip",
		letsencryptEmail: "ops@example.com",
		localRegistryEnabled: true,
	},
};

export const imageSpec = {
	kind: "application",
	source: { type: "image", image: "nginx:1.27" },
	build: { type: "image" },
	ports: [{ target: 80, protocol: "tcp" }],
	replicas: 1,
	resources: {},
	placement: [],
};

/** People of organization A by role, plus `outsider`, who owns organization B. Only `owner` is an instance admin. */
const roles = {
	owner: "owner",
	admin: "admin",
	developer: "developer",
	viewer: "viewer",
	manager: "guest",
	guest: "guest",
	outsider: "owner",
} as const;
export type Who = keyof typeof roles;
export type World = Awaited<ReturnType<typeof startWorld>>;

/**
 * Two organizations. A holds folder `Clients` > project `shop` > service `web`, and project
 * `internal` > service `api` outside the folder; `manager` and `guest` are granted on `shop` only.
 */
export async function startWorld(
	opts: Parameters<typeof startHarness>[0] = {},
) {
	const h = await startHarness(opts);
	const { db } = h.deps;
	const [A, B] = ["org-a", "org-b"];
	const now = new Date();
	await db.insert(organization).values([
		{ id: A, name: "Acme", slug: "acme", createdAt: now },
		{ id: B, name: "Rival", slug: "rival", createdAt: now },
	]);
	await db.insert(instanceSettings).values({
		id: "singleton",
		setupCompleted: true,
		publicUrl: "https://ls.example.com",
		letsencryptEmail: "ops@example.com",
	});

	/** A signed-in person without going through a password hash; returns the cookie. */
	const signedIn = async (userId: string) => {
		const token = crypto.randomUUID();
		await db.insert(session).values({
			id: crypto.randomUUID(),
			token,
			userId,
			expiresAt: new Date(Date.now() + 86_400_000),
			createdAt: now,
			updatedAt: now,
		});
		const mac = new Bun.CryptoHasher("sha256", h.config.BETTER_AUTH_SECRET)
			.update(token)
			.digest("base64");
		return `better-auth.session_token=${encodeURIComponent(`${token}.${mac}`)}`;
	};
	/** A new signed-in member `user-<id>`; returns the cookie. */
	const person = async (id: string, organizationId: string, role: string) => {
		await db.insert(user).values({
			id: `user-${id}`,
			name: `${id} person`,
			email: `${id}@example.com`,
			emailVerified: true,
			role: id === "owner" ? "admin" : null,
		});
		await db.insert(member).values({
			id: `member-${id}`,
			organizationId,
			userId: `user-${id}`,
			role,
			createdAt: now,
		});
		return signedIn(`user-${id}`);
	};
	const headers = {} as Record<Who, Record<string, string>>;
	for (const [who, role] of Object.entries(roles))
		headers[who as Who] = {
			cookie: await person(who, who === "outsider" ? B : A, role),
		};

	/** `w.as("viewer", "GET", "/projects")`; the path is under /api. */
	const as = (
		who: Who | Record<string, string>,
		method: string,
		path: string,
		body?: unknown,
	) =>
		h.call(method, `/api${path}`, {
			body,
			headers: typeof who === "string" ? headers[who] : who,
		});
	const ok = async (
		who: Who | Record<string, string>,
		method: string,
		path: string,
		body?: unknown,
	) => {
		const r = await as(who, method, path, body);
		if (r.status >= 300)
			throw new Error(`${method} ${path}: ${r.status} ${r.text}`);
		return r.json;
	};
	const grant = (who: Who, role: string, kind: string, id: string) =>
		ok("owner", "POST", "/grants", {
			userId: `user-${who}`,
			role,
			scope: { kind, id },
		});
	/** An API key of `who`'s, as request headers. */
	const key = async (
		who: Who,
		scopes?: { role: string; kind: string; id: string }[],
	) => {
		const { key } = await ok(who, "POST", "/api-keys", {
			name: "test",
			...(scopes && {
				scopes: scopes.map(({ role, kind, id }) => ({
					role,
					scope: { kind, id },
				})),
			}),
		});
		return { "x-api-key": key as string };
	};
	const project = async (who: Who, name: string, folderId?: string) => {
		const p = await ok(who, "POST", "/projects", { name, folderId });
		const [env] = await ok(who, "GET", `/projects/${p.id}/environments`);
		return { id: p.id as string, env: env.id as string };
	};
	const service = async (
		who: Who,
		envId: string,
		name: string,
		spec: unknown = imageSpec,
		extra: object = {},
	) =>
		(
			await ok(who, "POST", `/environments/${envId}/services`, {
				name,
				spec,
				...extra,
			})
		).id as string;

	const folder = (await ok("owner", "POST", "/folders", { name: "Clients" }))
		.id as string;
	const shop = await project("owner", "Shop", folder);
	const internal = await project("owner", "Internal");
	const web = await service("owner", shop.env, "Web");
	const api = await service("owner", internal.env, "Api");
	await grant("manager", "manager", "project", shop.id);
	await grant("guest", "guest", "project", shop.id);

	return {
		...h,
		db,
		A,
		B,
		folder,
		shop,
		internal,
		web,
		api,
		headers,
		as,
		ok,
		grant,
		key,
		project,
		service,
		person,
		signedIn,
		setMemberRole: (who: Who, role: string) =>
			db
				.update(member)
				.set({ role })
				.where(eq(member.id, `member-${who}`)),
	};
}
