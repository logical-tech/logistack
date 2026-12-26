import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import {
	apikey,
	invitation,
	member,
	organizationRole,
	roleGrant,
	ssoProvider,
	user,
} from "@logistack/db";
import { eq } from "drizzle-orm";
import {
	cookies,
	hasDocker,
	outside,
	startWorld,
	type Who,
	type World,
} from "./harness.ts";

describe.skipIf(!hasDocker)("people and their rights", () => {
	let w: World;
	beforeAll(async () => {
		w = await startWorld({ env: { RATE_LIMIT_LOGIN_PER_MINUTE: "1000" } });
	}, 60_000);
	afterAll(() => w?.close());

	const project = (id: string) => ({ kind: "project", id });
	const org = (id: string) => ({ kind: "organization", id });

	test("nobody hands out more than they hold", async () => {
		// Runs the shop project, but not the organization.
		await w.grant("viewer", "admin", "project", w.shop.id);
		await w.db.insert(user).values({
			id: "user-squatter",
			name: "Squatter",
			email: "squatter@example.com",
			emailVerified: false,
		});
		const scoped = await w.key("owner", [
			{ role: "admin", kind: "organization", id: w.A },
		]);
		const robot = await w.ok("owner", "POST", "/service-accounts", {
			name: "robot",
			role: "admin",
		});
		// better-auth reads a role as a list, so this one is an owner too.
		await w.person("both", w.A, "viewer,owner");
		const guest = { userId: "user-guest" };
		const cases: [
			string,
			Who | Record<string, string>,
			string,
			string,
			unknown,
			number,
		][] = [
			[
				"admin makes an owner",
				"admin",
				"PATCH",
				"/members/member-viewer",
				{ role: "owner" },
				403,
			],
			[
				"owner hidden in a list",
				"admin",
				"PATCH",
				"/members/member-viewer",
				{ role: "viewer,owner" },
				400,
			],
			[
				"admin demotes the owner",
				"admin",
				"PATCH",
				"/members/member-owner",
				{ role: "viewer" },
				403,
			],
			[
				"admin removes the owner",
				"admin",
				"DELETE",
				"/members/member-owner",
				undefined,
				403,
			],
			[
				"admin invites an owner",
				"admin",
				"POST",
				"/invitations",
				{ email: "x@example.com", role: "owner" },
				403,
			],
			[
				"admin makes an owner account",
				"admin",
				"POST",
				"/service-accounts",
				{ name: "x", role: "owner" },
				403,
			],
			[
				"narrowed owner key makes an owner",
				scoped,
				"PATCH",
				"/members/member-viewer",
				{ role: "owner" },
				403,
			],
			[
				"admin demotes an owner by list",
				"admin",
				"PATCH",
				"/members/member-both",
				{ role: "viewer" },
				403,
			],
			[
				"invited to another organization's project",
				"outsider",
				"POST",
				"/invitations",
				{
					email: "x@example.com",
					role: "guest",
					grants: [{ role: "viewer", scope: project(w.shop.id) }],
				},
				404,
			],
			[
				"key of a service account by a non-admin",
				"developer",
				"POST",
				"/api-keys",
				{ name: "x", ownerId: robot.id },
				403,
			],
			[
				"last owner steps down",
				"owner",
				"PATCH",
				"/members/member-owner",
				{ role: "admin" },
				409,
			],
			[
				"last owner leaves",
				"owner",
				"DELETE",
				"/members/member-owner",
				undefined,
				409,
			],
			[
				"project admin grants elsewhere",
				"viewer",
				"POST",
				"/grants",
				{ ...guest, role: "viewer", scope: project(w.internal.id) },
				403,
			],
			[
				"project admin grants on everything",
				"viewer",
				"POST",
				"/grants",
				{ ...guest, role: "viewer", scope: org(w.A) },
				403,
			],
			[
				"project admin adds a role",
				"viewer",
				"POST",
				"/roles",
				{ name: "mine", actions: ["admin"] },
				403,
			],
			[
				"owner by grant",
				"owner",
				"POST",
				"/grants",
				{ ...guest, role: "owner", scope: project(w.shop.id) },
				400,
			],
			[
				"guest of everything",
				"owner",
				"POST",
				"/grants",
				{ ...guest, role: "guest", scope: org(w.A) },
				400,
			],
			[
				"grant to a stranger",
				"owner",
				"POST",
				"/grants",
				{ userId: "user-outsider", role: "viewer", scope: project(w.shop.id) },
				404,
			],
			[
				"grant on another organization",
				"outsider",
				"POST",
				"/grants",
				{ userId: "user-outsider", role: "admin", scope: project(w.shop.id) },
				404,
			],
			[
				"made-up role",
				"owner",
				"PATCH",
				"/members/member-viewer",
				{ role: "root" },
				400,
			],
			[
				"unverified email joins",
				"owner",
				"POST",
				"/members",
				{ email: "squatter@example.com", role: "viewer" },
				409,
			],
			[
				"key wider than its owner",
				"viewer",
				"POST",
				"/api-keys",
				{ name: "x", scopes: [{ role: "developer", scope: org(w.A) }] },
				403,
			],
			[
				"key for someone else",
				"owner",
				"POST",
				"/api-keys",
				{ name: "x", ownerId: "user-admin" },
				404,
			],
			[
				"built-in role redefined",
				"owner",
				"POST",
				"/roles",
				{ name: "viewer", actions: ["admin"] },
				400,
			],
			[
				"last owner stays",
				"owner",
				"PATCH",
				"/members/member-owner",
				{ role: "owner" },
				200,
			],
			[
				"guest of the whole organization",
				"owner",
				"POST",
				"/members",
				{ email: "outsider@example.com", role: "guest" },
				400,
			],
			[
				"made-up role added",
				"owner",
				"POST",
				"/members",
				{ email: "outsider@example.com", role: "root" },
				400,
			],
			[
				"made-up role invited",
				"owner",
				"POST",
				"/invitations",
				{ email: "x@example.com", role: "root" },
				400,
			],
			[
				"made-up role granted by invitation",
				"owner",
				"POST",
				"/invitations",
				{
					email: "x@example.com",
					role: "guest",
					grants: [{ role: "root", scope: project(w.shop.id) }],
				},
				400,
			],
			[
				"invited while a member",
				"owner",
				"POST",
				"/invitations",
				{ email: "viewer@example.com", role: "viewer" },
				409,
			],
			[
				"invited from another organization",
				"owner",
				"POST",
				"/invitations",
				{ email: "outsider@example.com", role: "viewer" },
				201,
			],
			[
				"a person edited as a service account",
				"owner",
				"PATCH",
				"/service-accounts/user-viewer",
				{ name: "x", role: "viewer" },
				404,
			],
			[
				"a person deleted as a service account",
				"owner",
				"DELETE",
				"/service-accounts/user-viewer",
				undefined,
				404,
			],
			[
				"another organization's service account deleted",
				"outsider",
				"DELETE",
				`/service-accounts/${robot.id}`,
				undefined,
				404,
			],
		];
		const got: [string, number][] = [];
		for (const [name, who, method, path, body] of cases)
			got.push([name, (await w.as(who, method, path, body)).status]);
		expect(got).toEqual(cases.map(([name, , , , , status]) => [name, status]));
		const roles = await w.db.select().from(member);
		expect(
			roles
				.filter((m) => m.role === "owner")
				.map((m) => m.id)
				.sort(),
		).toEqual(["member-outsider", "member-owner"]);
		expect(roles.find((m) => m.id === "member-viewer")?.role).toBe("viewer");
		expect(await w.db.$count(organizationRole)).toBe(0);
		const keys = await w.db.select().from(apikey);
		expect(keys.map((k) => k.referenceId)).toEqual(["user-owner"]);
		// What the project admin may do.
		const g = await w.ok("viewer", "POST", "/grants", {
			...guest,
			role: "viewer",
			scope: project(w.shop.id),
		});
		await w.ok("viewer", "DELETE", `/grants/${g.id}`);
	});

	test("a service account, a key or a role never carries more than whoever hands it out holds", async () => {
		const account = (name: string, role: string) =>
			w.ok("owner", "POST", "/service-accounts", { name, role });
		const boss = await account("boss", "owner");
		const helper = await account("helper", "viewer");
		const keyOf = (ownerId: string, extra: object = {}) =>
			w.ok("owner", "POST", "/api-keys", { name: "k", ownerId, ...extra });
		const bossKey = await keyOf(boss.id);
		const narrowKey = await keyOf(boss.id, {
			scopes: [{ role: "viewer", scope: org(w.A) }],
		});
		// Runs the people of the organization, but not its services.
		await w.ok("owner", "POST", "/roles", {
			name: "hr",
			actions: ["read", "admin"],
		});
		const hr = { cookie: await w.person("hr", w.A, "hr") };
		const invite = (role: string, grants?: object[]) => ({
			...{ email: `${crypto.randomUUID()}@example.com`, role, grants },
		});
		const developer = { role: "developer", scope: org(w.A) };
		const cases: [Who | typeof hr, string, string, unknown, number][] = [
			["admin", "POST", "/api-keys", { name: "x", ownerId: boss.id }, 403],
			["admin", "POST", `/api-keys/${bossKey.id}/rotate`, undefined, 403],
			["admin", "DELETE", `/service-accounts/${boss.id}`, undefined, 403],
			["admin", "POST", `/api-keys/${narrowKey.id}/rotate`, undefined, 201],
			["admin", "POST", "/api-keys", { name: "x", ownerId: helper.id }, 201],
			["owner", "POST", `/api-keys/${bossKey.id}/rotate`, undefined, 201],
			[hr, "POST", "/service-accounts", { name: "x", role: "developer" }, 403],
			[hr, "PATCH", `/service-accounts/${helper.id}`, { role: "admin" }, 403],
			[hr, "PATCH", "/members/member-viewer", { role: "developer" }, 403],
			[hr, "POST", "/invitations", invite("developer"), 403],
			[hr, "POST", "/invitations", invite("hr", [developer]), 403],
			[hr, "POST", "/grants", { userId: "user-guest", ...developer }, 403],
			[hr, "POST", "/roles", { name: "ops", actions: ["deploy"] }, 403],
			[hr, "PATCH", "/roles/hr", { actions: ["read", "admin", "delete"] }, 403],
			[hr, "POST", "/roles", { name: "reader", actions: ["read"] }, 201],
			[hr, "POST", "/service-accounts", { name: "x", role: "hr" }, 201],
		];
		const got: number[] = [];
		for (const [who, method, path, body] of cases)
			got.push((await w.as(who, method, path, body)).status);
		expect(cases.map((c, i) => [c[1], c[2], got[i]])).toEqual(
			cases.map((c) => [c[1], c[2], c[4]]),
		);
	});

	test("a custom role means what one's own organization made of it", async () => {
		for (const [org, actions] of [
			[w.B, ["read", "write", "deploy", "admin"]],
			[w.A, ["read"]],
		] as const)
			await w.db.insert(organizationRole).values({
				id: `namesake-${org}`,
				organizationId: org,
				role: "namesake",
				permission: JSON.stringify({ logistack: actions }),
			});
		const cookie = await w.person("namesake", w.A, "namesake");
		expect((await w.as({ cookie }, "GET", `/services/${w.web}`)).status).toBe(
			200,
		);
		expect(
			(await w.as({ cookie }, "POST", `/services/${w.web}/deploy`)).status,
		).toBe(403);
		await w.db.delete(organizationRole);
	});

	test("a grant on a folder reaches every project below it, and stops when one is moved out", async () => {
		const below = await w.ok("owner", "POST", "/folders", {
			name: "Below",
			parentId: w.folder,
		});
		const deep = await w.project("owner", "Deep", below.id);
		const gardener = { cookie: await w.person("gardener", w.A, "guest") };
		const status = async (path: string, method = "GET") =>
			(await w.as(gardener, method, path)).status;
		expect(await status(`/projects/${w.shop.id}`)).toBe(403);
		const grant = await w.ok("owner", "POST", "/grants", {
			userId: "user-gardener",
			role: "developer",
			scope: { kind: "folder", id: w.folder },
		});
		expect({
			inside: await status(`/services/${w.web}`),
			deploy: await status(`/services/${w.web}/deploy`, "POST"),
			deeper: await status(`/projects/${deep.id}`),
			beside: await status(`/services/${w.api}`),
			remove: await status(`/projects/${deep.id}`, "DELETE"),
		}).toEqual({
			inside: 200,
			deploy: 202,
			deeper: 200,
			beside: 403,
			remove: 403,
		});
		await w.ok("owner", "PATCH", `/projects/${deep.id}`, { folderId: null });
		expect(await status(`/projects/${deep.id}`)).toBe(403);
		await w.ok("owner", "DELETE", `/grants/${grant.id}`);
		expect(await status(`/services/${w.web}`)).toBe(403);
	});

	test("an invitation admits only the invited address, once, with exactly its grants", async () => {
		const invite = (email: string, extra: object = {}) =>
			w.ok("admin", "POST", "/invitations", {
				email,
				role: "guest",
				grants: [{ role: "developer", scope: project(w.shop.id) }],
				...extra,
			});
		const accept = (id: string, headers: Record<string, string>) =>
			w.call("POST", "/api/auth/organization/accept-invitation", {
				headers,
				body: { invitationId: id },
			});
		const first = await invite("newcomer@example.com");
		const second = await invite("newcomer@example.com");
		await w.db.insert(user).values(
			["newcomer", "late"].map((n) => ({
				id: `user-${n}`,
				name: n,
				email: `${n}@example.com`,
				emailVerified: true,
			})),
		);
		const me = { cookie: await w.signedIn("user-newcomer") };
		const outcomes = {
			"another person": (await accept(second.id, w.headers.outsider)).status,
			"replaced invitation": (await accept(first.id, me)).status,
		};
		expect(outcomes).toEqual({
			"another person": 403,
			"replaced invitation": 400,
		});
		expect((await accept(second.id, me)).status).toBe(200);
		const grants = await w.db
			.select()
			.from(roleGrant)
			.where(eq(roleGrant.userId, "user-newcomer"));
		expect(
			grants.map((g) => [g.role, g.scopeKind, g.scopeId, g.organizationId]),
		).toEqual([["developer", "project", w.shop.id, w.A]]);
		expect((await w.as(me, "GET", `/services/${w.web}`)).status).toBe(200);
		expect((await w.as(me, "GET", `/services/${w.api}`)).status).toBe(403);
		expect((await w.as(me, "GET", "/members")).status).toBe(403);

		const late = { cookie: await w.signedIn("user-late") };
		const expired = await invite("late@example.com");
		await w.db
			.update(invitation)
			.set({ expiresAt: new Date(Date.now() - 1000) })
			.where(eq(invitation.id, expired.id));
		expect((await accept(expired.id, late)).status).toBe(400);
		const cancelled = await invite("late@example.com");
		await w.ok("admin", "DELETE", `/invitations/${cancelled.id}`);
		expect((await accept(cancelled.id, late)).status).toBe(400);
		expect(
			(await w.as(late, "GET", "/projects")).status,
		).toBeGreaterThanOrEqual(400);
		const plain = await invite("late@example.com", {
			role: "viewer",
			grants: [],
		});
		expect((await accept(plain.id, late)).status).toBe(200);
		expect((await w.as(late, "GET", `/services/${w.api}`)).status).toBe(200);
		for (const grants of [
			[{ role: "owner", scope: project(w.shop.id) }],
			[{ role: "guest", scope: org(w.A) }],
		])
			expect(
				(
					await w.as("admin", "POST", "/invitations", {
						email: "x@example.com",
						role: "guest",
						grants,
					})
				).status,
			).toBe(400);
	});

	test("changing a role or removing a person takes effect on their sessions and keys at once", async () => {
		const leaver = { cookie: await w.person("leaver", w.A, "developer") };
		const key = {
			"x-api-key": (await w.ok(leaver, "POST", "/api-keys", { name: "ci" }))
				.key,
		};
		const deploy = async (who: Record<string, string>) =>
			(await w.as(who, "POST", `/services/${w.web}/deploy`)).status;
		expect([await deploy(leaver), await deploy(key)]).toEqual([202, 202]);

		await w.ok("owner", "POST", "/roles", {
			name: "ops",
			actions: ["read", "deploy"],
		});
		await w.ok("owner", "PATCH", "/members/member-leaver", { role: "ops" });
		expect([await deploy(leaver), await deploy(key)]).toEqual([202, 202]);
		await w.ok("owner", "PATCH", "/roles/ops", { actions: ["read"] });
		expect([await deploy(leaver), await deploy(key)]).toEqual([403, 403]);
		expect((await w.as("owner", "DELETE", "/roles/ops")).status).toBe(409);

		await w.ok("owner", "POST", "/grants", {
			userId: "user-leaver",
			role: "developer",
			scope: project(w.shop.id),
		});
		expect(await deploy(key)).toBe(202);
		await w.ok("owner", "DELETE", "/members/member-leaver");
		expect(
			[await deploy(leaver), await deploy(key)].every((s) => s >= 401),
		).toBe(true);
		expect(
			await w.db.$count(roleGrant, eq(roleGrant.userId, "user-leaver")),
		).toBe(0);
	});

	test("a key dies when rotated, revoked, expired, or with its service account", async () => {
		const works = async (key: string) =>
			(await w.as({ "x-api-key": key }, "GET", "/projects")).status === 200;
		const make = (body: object = {}) =>
			w.ok("owner", "POST", "/api-keys", { name: "k", ...body });
		const a = await make({
			scopes: [{ role: "viewer", scope: org(w.A) }],
			expiresInDays: 30,
		});
		const rotated = await w.ok("owner", "POST", `/api-keys/${a.id}/rotate`);
		expect([await works(a.key), await works(rotated.key)]).toEqual([
			false,
			true,
		]);
		// The new secret is no wider than the old one.
		expect(
			(
				await w.as({ "x-api-key": rotated.key }, "POST", "/projects", {
					name: "Wider",
				})
			).status,
		).toBe(403);
		expect(rotated.expiresAt).not.toBeNull();
		// The list says when and from where a key was last used, never the key.
		const list = await w.as("owner", "GET", "/api-keys");
		expect(list.text).not.toContain(rotated.key);
		const used = list.json.find((k: { id: string }) => k.id === rotated.id);
		expect(Date.parse(used.lastUsedAt)).toBeGreaterThan(Date.now() - 60_000);
		await w.ok("owner", "DELETE", `/api-keys/${rotated.id}`);
		expect(await works(rotated.key)).toBe(false);

		const robot = await w.ok("admin", "POST", "/service-accounts", {
			name: "robot",
			role: "viewer",
		});
		const k = await w.ok("admin", "POST", "/api-keys", {
			name: "robot",
			ownerId: robot.id,
		});
		expect(await works(k.key)).toBe(true);
		await w.ok("admin", "DELETE", `/service-accounts/${robot.id}`);
		expect(await works(k.key)).toBe(false);

		// The owner's own key runs the server too; a machine's or a narrowed one never does.
		const admins = async (who: Record<string, string>) =>
			(await w.as(who, "GET", "/instance/admins")).status;
		const machine = await w.ok("owner", "POST", "/service-accounts", {
			name: "machine",
			role: "admin",
		});
		await w.db
			.update(user)
			.set({ role: "admin" })
			.where(eq(user.id, machine.id));
		const its = await make({ ownerId: machine.id });
		expect([
			await admins(await w.key("owner")),
			await admins({ "x-api-key": its.key }),
		]).toEqual([200, 403]);

		// A narrowed key manages itself only, and what it mints inherits its limits.
		const narrow = await w.key("owner", [
			{ role: "viewer", kind: "organization", id: w.A },
		]);
		expect(
			(await w.as(narrow, "POST", `/api-keys/${k.id}/rotate`)).status,
		).toBe(403);
		const child = await w.ok(narrow, "POST", "/api-keys", { name: "child" });
		expect(
			(
				await w.as({ "x-api-key": child.key }, "POST", "/projects", {
					name: "Escaped",
				})
			).status,
		).toBe(403);
	});

	describe("single sign-on", () => {
		// An address, so nothing is looked up; requests to it are answered here.
		const host = "8.8.8.8";
		const issuer = `https://${host}/idp`;
		const { privateKey, publicKey } = generateKeyPairSync("rsa", {
			modulusLength: 2048,
		});
		let claims: Record<string, unknown> = {};
		let discovery: Record<string, unknown> = {};
		const jwt = () => {
			const part = (v: unknown) =>
				Buffer.from(JSON.stringify(v)).toString("base64url");
			const now = Math.floor(Date.now() / 1000);
			const body = `${part({ alg: "RS256", kid: "k" })}.${part({ iss: issuer, aud: "client-1234", iat: now, exp: now + 600, ...claims })}`;
			return `${body}.${sign("sha256", Buffer.from(body), privateKey).toString("base64url")}`;
		};
		beforeAll(() => {
			discovery = {
				issuer,
				authorization_endpoint: `${issuer}/authorize`,
				token_endpoint: `${issuer}/token`,
				userinfo_endpoint: `${issuer}/userinfo`,
				jwks_uri: `${issuer}/jwks`,
				token_endpoint_auth_methods_supported: ["client_secret_post"],
			};
			outside.set(host, (req) => {
				const { pathname } = new URL(req.url);
				if (pathname.endsWith("openid-configuration"))
					return Response.json(discovery);
				if (pathname.endsWith("/token"))
					return Response.json({
						access_token: "at",
						token_type: "Bearer",
						expires_in: 600,
						id_token: jwt(),
					});
				if (pathname.endsWith("/jwks"))
					return Response.json({
						keys: [
							{
								...publicKey.export({ format: "jwk" }),
								kid: "k",
								alg: "RS256",
							},
						],
					});
				return Response.json(claims);
			});
		});
		const provider = (who: Parameters<typeof w.as>[0], extra: object = {}) =>
			w.as(who, "POST", "/sso/providers/oidc", {
				providerId: "idp",
				issuer,
				clientId: "client-1234",
				clientSecret: "client-secret",
				domain: "example.com",
				defaultRole: "viewer",
				...extra,
			});
		/** The whole browser round trip; returns the new session's cookie, or null when refused. */
		const signIn = async (email: string, providerId = "idp") => {
			claims = { sub: `sub-${email}`, email, email_verified: true, name: "N" };
			const start = await w.call("POST", "/api/auth/sign-in/sso", {
				body: { providerId, callbackURL: "/done" },
			});
			const state = new URL(start.json.url).searchParams.get("state");
			const back = await w.call(
				"GET",
				`/api/auth/sso/callback/${providerId}?code=c&state=${state}`,
				{ headers: { cookie: cookies(start.headers) } },
			);
			const cookie = cookies(back.headers);
			return cookie.includes("session_token=") ? { cookie } : null;
		};
		const roleOf = async (email: string) =>
			(
				await w.db
					.select({ role: member.role, org: member.organizationId })
					.from(member)
					.innerJoin(user, eq(user.id, member.userId))
					.where(eq(user.email, email))
			).map((m) => `${m.org} ${m.role}`);

		test("a provider is set up by an admin, never joins people as owner, and points only at public https", async () => {
			expect((await provider("developer")).status).toBe(403);
			expect((await provider("owner", { defaultRole: "owner" })).status).toBe(
				400,
			);
			for (const token_endpoint of [
				`http://${host}/idp/token`,
				"https://127.0.0.1:2019/stop",
				"https://169.254.169.254/latest",
			]) {
				const good = discovery.token_endpoint;
				discovery.token_endpoint = token_endpoint;
				expect([token_endpoint, (await provider("owner")).status]).toEqual([
					token_endpoint,
					400,
				]);
				discovery.token_endpoint = good;
			}
			expect((await provider(await w.key("owner"))).text).toContain(
				"not an API key",
			);
			const { jwks_uri, ...lacking } = discovery;
			discovery = lacking;
			expect((await provider("owner")).status).toBe(400);
			discovery = { ...lacking, jwks_uri };
			expect(await w.db.$count(ssoProvider)).toBe(0);
			const enabled = async () =>
				(await w.call("GET", "/api/sso/status")).json.enabled;
			expect(await enabled()).toBe(false);
			const made = await provider("owner");
			expect(made.status).toBe(201);
			expect(await enabled()).toBe(true);
			for (const seen of [made, await w.as("owner", "GET", "/sso/providers")])
				expect(seen.text).not.toContain("client-secret");
			// One organization per email domain.
			expect((await provider("outsider", { providerId: "squat" })).status).toBe(
				409,
			);
		});

		test("a SAML provider comes from its metadata, and goes when deleted", async () => {
			const cert = (
				await Bun.file(`${import.meta.dir}/fixtures/custom-cert.pem`).text()
			).replace(/-----[A-Z ]+-----|\s/g, "");
			const saml = (metadataXml: string) =>
				w.as("owner", "POST", "/sso/providers/saml", {
					providerId: "saml",
					metadataXml,
					domain: "saml.example.com",
					defaultRole: "viewer",
				});
			expect((await saml("<not-metadata/>")).status).toBe(400);
			const made = await saml(`<?xml version="1.0"?>
<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" xmlns:ds="http://www.w3.org/2000/09/xmldsig#" entityID="https://idp.example.com/saml">
<md:IDPSSODescriptor protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol" WantAuthnRequestsSigned="false">
<md:KeyDescriptor use="signing"><ds:KeyInfo><ds:X509Data><ds:X509Certificate>${cert}</ds:X509Certificate></ds:X509Data></ds:KeyInfo></md:KeyDescriptor>
<md:SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect" Location="https://idp.example.com/sso"/>
</md:IDPSSODescriptor></md:EntityDescriptor>`);
			expect(made.status).toBe(201);
			expect(made.json).toMatchObject({
				type: "saml",
				issuer: "https://idp.example.com/saml",
				defaultRole: "viewer",
			});
			const ids = async () =>
				(await w.ok("owner", "GET", "/sso/providers")).map(
					(p: { providerId: string }) => p.providerId,
				);
			expect((await ids()).sort()).toEqual(["idp", "saml"]);
			expect(
				(await w.as("outsider", "DELETE", "/sso/providers/saml")).status,
			).toBe(404);
			await w.ok("owner", "DELETE", "/sso/providers/saml");
			expect(await ids()).toEqual(["idp"]);
		});

		test("signing in joins people of the provider's domain with the chosen role, and nobody else", async () => {
			const sam = await signIn("sam@example.com");
			expect(await roleOf("sam@example.com")).toEqual([`${w.A} viewer`]);
			expect((await w.as(sam ?? {}, "GET", "/projects")).status).toBe(200);
			// A role given by hand survives the next sign-in.
			await w.db
				.update(member)
				.set({ role: "developer" })
				.where(eq(member.role, "viewer"));
			await signIn("sam@example.com");
			expect(await roleOf("sam@example.com")).toEqual([`${w.A} developer`]);
			for (const email of ["eve@elsewhere.org", "eve@notexample.com"]) {
				await signIn(email);
				expect(await roleOf(email)).toEqual([]);
			}
		});
	});
});
