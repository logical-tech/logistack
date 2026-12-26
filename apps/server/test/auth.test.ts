import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
	account,
	auditLog,
	instanceSettings,
	member,
	organization,
	passkey,
	twoFactorLockout,
	user,
} from "@logistack/db";
import { RedisClient } from "bun";
import { eq } from "drizzle-orm";
import { authPathAllowed } from "../src/app.ts";
import { envelope } from "../src/events.ts";
import { completeSetup, SetupInput } from "../src/routes/setup.ts";
import { websocket } from "../src/ws.ts";
import {
	type Harness,
	hasDocker,
	owner,
	setupBody,
	startHarness,
	startWorld,
	type World,
} from "./harness.ts";

const signIn = (h: Harness, email: string, password: string, ip: string) =>
	h.call("POST", "/api/auth/sign-in/email", {
		body: { email, password },
		headers: { "x-forwarded-for": ip },
	});

describe.skipIf(!hasDocker)("first run", () => {
	let h: Harness;
	const token = "a-token-the-installer-printed";
	const setup = (headers: Record<string, string> = {}, n = 0) =>
		h.call("POST", "/api/setup", {
			body: {
				...setupBody,
				owner: { ...owner, email: `owner${n}@example.com` },
				organization: { name: `Acme ${n}` },
			},
			headers,
		});

	beforeAll(async () => {
		h = await startHarness({
			env: {
				LOGISTACK_SETUP_TOKEN: token,
				BETTER_AUTH_URL: "https://ls.example.com",
				LOGISTACK_TUNNEL_ORIGIN: "http://localhost:3999",
			},
		});
	}, 60_000);
	afterAll(() => h?.close());

	test("only the token's holder claims the server, once, and nobody signs up before", async () => {
		const status = async () => {
			const { json } = await h.call("GET", "/api/setup/status");
			return [json.setupCompleted, json.setupTokenRequired];
		};
		expect(await status()).toEqual([false, true]);
		const early = await h.call("POST", "/api/auth/sign-up/email", {
			body: { ...owner, email: "stranger@example.com" },
		});
		expect(early.status).toBeGreaterThanOrEqual(400);
		expect((await setup()).status).toBe(401);
		expect((await setup({ "x-setup-token": `${token}x` })).status).toBe(401);
		expect(await h.deps.db.$count(user)).toBe(0);

		// Through the tunnel the installer opens on the operator's own machine.
		const tunnel = await h.call("POST", "/api/setup", {
			body: {},
			headers: { "x-setup-token": token, origin: "http://localhost:3999" },
		});
		expect(tunnel.status).toBe(400);

		const tries = await Promise.all(
			[1, 2, 3, 4].map((n) => setup({ "x-setup-token": token }, n)),
		);
		expect(tries.map((r) => r.status).sort()).toEqual([201, 409, 409, 409]);
		expect(await h.deps.db.$count(user)).toBe(1);
		expect(await h.deps.db.$count(organization)).toBe(1);
		const [m] = await h.deps.db.select().from(member);
		const [u] = await h.deps.db.select().from(user);
		const [a] = await h.deps.db.select().from(account);
		expect([m?.role, u?.role]).toEqual(["owner", "admin"]);
		expect(a?.password).not.toContain(owner.password);

		expect(await status()).toEqual([true, false]);
		// Behind HTTPS the session never travels in clear, and no script reads it.
		const session = await signIn(
			h,
			u?.email ?? "",
			owner.password,
			"198.51.100.1",
		);
		expect(session.headers.getSetCookie().join()).toMatch(
			/session_token=[^,]*HttpOnly[^,]*Secure|session_token=[^,]*Secure[^,]*HttpOnly/i,
		);

		// The token dies with setup.
		expect((await setup({ "x-setup-token": token }, 9)).status).toBe(409);
		const probe = await h.call("POST", "/api/setup/dns-check", {
			body: { hostname: "ls.example.com" },
			headers: { "x-setup-token": token },
		});
		expect(probe.status).toBe(401);
	});
});

test.skipIf(!hasDocker)(
	"setups that overlap inside the database still make one owner",
	async () => {
		// Over HTTP the password hash spaces the callers out; the transaction itself does not.
		const h = await startHarness();
		try {
			const input = SetupInput.parse(setupBody);
			const results = await Promise.allSettled(
				[1, 2, 3, 4, 5, 6].map((n) =>
					completeSetup(
						h.deps.db,
						{
							...input,
							owner: { ...input.owner, email: `r${n}@example.com` },
							organization: { name: `R${n}` },
						},
						"not-a-real-hash",
					),
				),
			);
			expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
			expect(await h.deps.db.$count(user)).toBe(1);
			expect(await h.deps.db.$count(organization)).toBe(1);
		} finally {
			await h.close();
		}
	},
	30_000,
);

describe.skipIf(!hasDocker)("signing in", () => {
	let w: World;
	let server: ReturnType<typeof Bun.serve>;
	const password = "a long enough password";

	beforeAll(async () => {
		w = await startWorld({
			env: {
				RATE_LIMIT_LOGIN_PER_MINUTE: "5",
				RATE_LIMIT_API_KEY_PER_MINUTE: "12",
				TRUSTED_PROXY_PREFIXES: "10.",
			},
		});
		const hash = await (await w.deps.auth.$context).password.hash(password);
		await w.db.insert(account).values({
			id: "credential-viewer",
			accountId: "user-viewer",
			providerId: "credential",
			userId: "user-viewer",
			password: hash,
		});
		server = Bun.serve({ port: 0, fetch: w.app.fetch, websocket });
	}, 60_000);
	afterAll(async () => {
		await server?.stop(true);
		await w?.close();
	});

	/** Counters live in one-minute windows: do not start a count that would cross into the next. */
	const wholeMinute = async () => {
		const left = 60_000 - (Date.now() % 60_000);
		if (left < 4_000) await Bun.sleep(left + 50);
	};

	test("guessing passwords is cut off per address and per account", async () => {
		await wholeMinute();
		const mail = "viewer@example.com";
		expect((await signIn(w, mail, password, "198.51.100.1")).status).toBe(200);
		const statuses: number[] = [];
		for (let i = 0; i < 5; i++)
			statuses.push(
				(await signIn(w, mail, "wrong", `198.51.100.${10 + i}`)).status,
			);
		expect(statuses).toEqual([401, 401, 401, 401, 429]);
		// Even the right password waits, however the address is written.
		const refused = await signIn(
			w,
			"Viewer@Example.com",
			password,
			"198.51.100.99",
		);
		expect(refused.status).toBe(429);
		expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(0);

		const oneAddress: number[] = [];
		for (let i = 0; i < 6; i++)
			oneAddress.push(
				(await signIn(w, `p${i}@example.com`, "wrong", "198.51.100.200"))
					.status,
			);
		expect(oneAddress).toEqual([401, 401, 401, 401, 401, 429]);

		// Over a real connection, an address the client made up does not give it a fresh count.
		const claimed: number[] = [];
		for (let i = 0; i < 6; i++)
			claimed.push(
				(
					await fetch(`${server.url.href}api/auth/sign-in/email`, {
						method: "POST",
						headers: {
							"content-type": "application/json",
							origin: w.config.WEB_ORIGIN,
							"x-forwarded-for": `192.0.2.${i}`,
							"x-logistack-client-ip": `192.0.2.${i}`,
						},
						body: JSON.stringify({ email: `q${i}@example.com`, password: "x" }),
					})
				).status,
			);
		expect(claimed).toEqual([401, 401, 401, 401, 401, 429]);
	}, 15_000);

	test("an API key has its own budget of requests", async () => {
		await wholeMinute();
		const [mine, other] = [await w.key("viewer"), await w.key("developer")];
		const got = [];
		for (let i = 0; i < 13; i++)
			got.push((await w.as(mine, "GET", "/me")).status);
		expect(got).toEqual([...Array(12).fill(200), 429]);
		expect((await w.as(other, "GET", "/me")).status).toBe(200);
		// Counters clean up after themselves.
		const redis = new RedisClient(w.config.REDIS_URL);
		const counters = await redis.keys("ls:rl:*");
		expect(counters.length).toBeGreaterThan(1);
		for (const key of counters) expect(await redis.ttl(key)).toBeGreaterThan(0);
		redis.close();
	}, 15_000);

	test("better-auth's own organization, user and key endpoints stay shut", async () => {
		const open = [
			"accept-invitation",
			"reject-invitation",
			"get-invitation",
			"list",
			"list-user-invitations",
			"set-active",
		].map((p) => `/organization/${p}`);
		const paths = Object.values(w.deps.auth.api)
			.map((e) => (e as { path?: string }).path)
			.filter((p): p is string =>
				/^\/(organization|admin|api-key)\//.test(p ?? ""),
			);
		expect(paths.length).toBeGreaterThan(40);
		const spellings = [
			...paths,
			"/sso/register",
			"/sso/update-provider",
			"/sso/delete-provider",
		].filter((p) => !open.includes(p));
		const reached: string[] = [];
		for (const p of spellings)
			for (const method of ["GET", "POST"]) {
				const r = await w.call(method, `/api/auth${p}`, {
					headers: w.headers.owner,
					...(method === "POST" && { body: {} }),
				});
				if (r.status !== 404) reached.push(`${method} ${p} ${r.status}`);
			}
		expect(reached).toEqual([]);
		// The router behind the filter may one day accept what it refuses now.
		for (const p of ["%61dmin/ban", "Admin/ban", "organization/list/x", "%"])
			expect([p, authPathAllowed(`/api/auth/${p}`)]).toEqual([p, false]);
		expect(
			(
				await w.call("GET", "/api/auth/organization/list", {
					headers: w.headers.owner,
				})
			).status,
		).toBe(200);
	});

	test("which pages may use the cookie follows the dashboard's address", async () => {
		const from = async (headers: Record<string, string>) =>
			(
				await w.call("POST", "/api/folders", {
					body: { name: crypto.randomUUID() },
					headers: { ...w.headers.owner, ...headers },
				})
			).status;
		expect(await from({ origin: "https://ls.example.com" })).toBe(201);
		expect(await from({ origin: "https://app.ls.example.com" })).toBe(403);
		expect(await from({ origin: "null" })).toBe(403);
		expect(
			await from({
				origin: "https://ls.example.com",
				"sec-fetch-site": "same-site",
			}),
		).toBe(201);
		await w.db
			.update(instanceSettings)
			.set({ publicUrl: "https://moved.example.com" });
		expect(await from({ origin: "https://ls.example.com" })).toBe(403);
		expect(await from({ origin: "https://moved.example.com" })).toBe(201);
		await w.db
			.update(instanceSettings)
			.set({ primaryDomain: "apps.example.com" });
		expect(await from({ origin: "https://apps.example.com" })).toBe(201);

		// A passkey belongs to the address the browser is on, if it is one of ours.
		const rpId = async (origin: string, host = "") =>
			(
				await w.call("GET", "/api/auth/passkey/generate-register-options", {
					headers: { ...w.headers.owner, origin, host },
				})
			).json.rp?.id;
		expect(await rpId("https://apps.example.com")).toBe("apps.example.com");
		expect(await rpId("https://tenant.example.net")).toBe("moved.example.com");
		// A page's own GET carries no Origin.
		expect(await rpId("", "apps.example.com")).toBe("apps.example.com");
		await w.db
			.update(instanceSettings)
			.set({ publicUrl: "https://ls.example.com", primaryDomain: null });
	});

	const socket = (headers: Record<string, string>, path = "/ws") => {
		const messages: Record<string, unknown>[] = [];
		const ws = new WebSocket(`ws://localhost:${server.port}${path}`, {
			headers,
		} as never);
		const closed = new Promise<number>((done) => {
			ws.onclose = (e) => done(e.code);
		});
		ws.onmessage = (e) => messages.push(JSON.parse(String(e.data)));
		const opened = new Promise<boolean>((done) => {
			ws.onopen = () => done(true);
			void closed.then(() => done(false));
		});
		const until = async (n: number) => {
			for (let i = 0; i < 200 && messages.length < n; i++) await Bun.sleep(10);
			return messages;
		};
		return { ws, messages, opened, closed, until };
	};

	test("a live socket opens for the dashboard only, carries only what its owner may read, and dies with their access", async () => {
		const origin = w.config.WEB_ORIGIN;
		for (const headers of [
			{ origin },
			{ ...w.headers.guest, origin: "https://tenant.example.net" },
		])
			expect(await socket(headers).opened).toBe(false);

		await w.grant("guest", "viewer", "project", w.shop.id);
		const s = socket({ ...w.headers.guest, origin });
		expect(await s.opened).toBe(true);
		const channels = [
			`service:${w.web}`,
			`service:${w.api}`,
			`service-logs:${w.api}`,
			`org:${w.A}`,
			`org:${w.B}`,
		];
		for (const channel of channels)
			s.ws.send(JSON.stringify({ type: "subscribe", channel }));
		const answers = Object.fromEntries(
			(await s.until(5)).map((m) => [m.channel, m.code ?? m.type]),
		);
		expect(answers).toEqual({
			[`service:${w.web}`]: "subscribed",
			[`service:${w.api}`]: "forbidden",
			[`service-logs:${w.api}`]: "forbidden",
			[`org:${w.A}`]: "forbidden",
			[`org:${w.B}`]: "forbidden",
		});

		// Events reach only who subscribed, until they stop.
		const deployed = (serviceId: string) =>
			w.deps.bus.publishEvent(
				envelope(
					"deployment.queued",
					w.A,
					{ type: "deployment", id: `dep-${serviceId}` },
					{ serviceId },
				),
			);
		await deployed(w.api);
		await deployed(w.web);
		expect((await s.until(6)).slice(5)).toMatchObject([
			{
				type: "event",
				channel: `service:${w.web}`,
				event: { resource: { id: `dep-${w.web}` } },
			},
		]);
		s.ws.send(
			JSON.stringify({ type: "unsubscribe", channel: `service:${w.web}` }),
		);
		expect((await s.until(7)).at(-1)).toMatchObject({ type: "unsubscribed" });
		await deployed(w.web);

		const own = socket({ ...w.headers.owner, origin });
		await own.opened;
		for (const channel of [`org:${w.A}`, `org:${w.B}`])
			own.ws.send(JSON.stringify({ type: "subscribe", channel }));
		expect(
			(await own.until(2))
				.map((m) => `${m.channel} ${m.code ?? m.type}`)
				.sort(),
		).toEqual([`org:${w.A} subscribed`, `org:${w.B} forbidden`]);
		own.ws.close();

		await w.ok("owner", "DELETE", "/members/member-guest");
		expect(await s.closed).toBe(4403);
		expect(s.messages).toHaveLength(7);
	});

	test("the two-factor lockout starts when the grace ends, covers better-auth's endpoints, and is audited once", async () => {
		const day = 86_400_000;
		const enable = (agoDays: number) =>
			w.db
				.update(organization)
				.set({
					metadata: JSON.stringify({
						twoFactor: {
							mode: "required",
							graceDays: 7,
							trustIdpMfa: false,
							enabledAt: new Date(Date.now() - agoDays * day),
						},
					}),
				})
				.where(eq(organization.id, w.A));
		await w.db
			.update(member)
			.set({ createdAt: new Date(Date.now() - 100 * day) });
		const status = async () => (await w.as("admin", "GET", "/projects")).status;
		/** What better-auth itself says, behind the filter that closes this path. */
		const direct = async (query: string) =>
			(
				await w.deps.auth.handler(
					new Request(
						`${w.config.BETTER_AUTH_URL}/api/auth/organization/get-full-organization?${query}`,
						{ headers: w.headers.admin },
					),
				)
			).text();
		const byName = [`organizationId=${w.A}`, "organizationSlug=acme"];
		const adminKey = await w.key("admin");
		await enable(6);
		expect(await status()).toBe(200);
		const prompt = async () =>
			(await w.ok("admin", "GET", "/me")).twoFactor?.kind;
		expect(await prompt()).toBe("enroll_prompt");
		await enable(8);
		expect(
			await Promise.all(Array.from({ length: 5 }, () => status())),
		).toEqual(Array(5).fill(403));
		expect(await prompt()).toBe("blocked");
		expect(
			await w.db.$count(
				auditLog,
				eq(auditLog.action, "member.two_factor_blocked"),
			),
		).toBe(1);
		expect(await w.db.$count(twoFactorLockout)).toBe(1);
		// A machine's key has no second factor to add; a passkey is one.
		expect((await w.as(adminKey, "GET", "/projects")).status).toBe(200);
		await w.db.insert(passkey).values({
			id: "passkey-admin",
			userId: "user-admin",
			publicKey: "pk",
			credentialID: "cred",
			counter: 0,
			deviceType: "multiDevice",
			backedUp: true,
		});
		expect(await status()).toBe(200);
		await w.db.delete(passkey);
		expect(await status()).toBe(403);

		// better-auth's own endpoints act on the organization the request names.
		for (const query of byName)
			expect(await direct(query)).toContain("two_factor_required");

		// Someone who joined yesterday still has their own grace.
		await w.db
			.update(member)
			.set({ createdAt: new Date(Date.now() - day) })
			.where(eq(member.id, "member-developer"));
		expect((await w.as("developer", "GET", "/projects")).status).toBe(200);
		await w.db
			.update(user)
			.set({ twoFactorEnabled: true })
			.where(eq(user.id, "user-admin"));
		expect(await status()).toBe(200);
		for (const query of byName) expect(await direct(query)).toContain("Acme");

		// Saving the rule again does not restart everyone's grace; switching it off frees them.
		const save = async (body: object) => {
			await w.db.update(user).set({ twoFactorEnabled: true });
			await w.ok("owner", "PUT", "/organization/two-factor", {
				mode: "required",
				graceDays: 7,
				trustIdpMfa: false,
				...body,
			});
			await w.db.update(user).set({ twoFactorEnabled: false });
			return status();
		};
		expect(await save({ graceDays: 5 })).toBe(403);
		expect(await save({ mode: "off" })).toBe(200);
		expect(await save({})).toBe(200);
	});
});
