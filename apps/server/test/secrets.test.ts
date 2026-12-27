import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { encrypt } from "@logistack/core";
import {
	auditLog,
	envVar,
	instanceSettings,
	secret,
	secretKey,
	secretVersion,
} from "@logistack/db";
import { loadService } from "@logistack/worker/load";
import { convertLegacySecrets } from "@logistack/worker/secrets";
import { and, eq, inArray } from "drizzle-orm";
import { redact, redactResult } from "../src/audit.ts";
import { serviceEnvValues } from "../src/secret-refs.ts";
import { generateEd25519 } from "../src/ssh.ts";
import {
	hasDocker,
	imageSpec,
	outside,
	startWorld,
	type Who,
	type World,
} from "./harness.ts";
import { type Route, routesOf } from "./routes.ts";
import { seedEveryTable } from "./seed.ts";

describe.skipIf(!hasDocker)("credentials", () => {
	let w: World;
	let routes: Route[];
	let configured: string;
	/** What was handed to the API, by a word that names it. */
	const given = new Map<string, string>();
	const canary = (name: string) => {
		const value = `canary-${name}-7f3a`;
		given.set(name, value);
		return value;
	};
	const found = (text: string) =>
		[...given].filter(([, v]) => text.includes(v)).map(([name]) => name);

	beforeAll(async () => {
		outside.set("api.cloudflare.com", () =>
			Response.json({ success: true, result: { status: "active" } }),
		);
		outside.set("cloudflare-dns.com", () => Response.json({ Answer: [] }));
		w = await startWorld();
		await w.db.update(instanceSettings).set({ allowPrivateHosts: true });
		const vault = Bun.serve({
			port: 0,
			fetch: () => Response.json({ data: { id: "x", keys: {}, data: {} } }),
		});
		const local = `http://127.0.0.1:${vault.port}`;
		const pem = generateEd25519("ci").privateKey;
		given.set("ssh-key", pem.split("\n")[3] ?? "");

		const ids = await seedEveryTable(w.db, w.A, "user-admin");
		// The seeded data key opens nothing; let the server mint a real one.
		await w.db.delete(secretKey);
		const file = [
			{ kind: "config", target: "/etc/app.conf", content: canary("file") },
		];
		configured = await w.service("owner", w.shop.env, "Configured", imageSpec, {
			mounts: file,
		});
		const add = async (table: string, path: string, body: object) => {
			const { id } = await w.ok("owner", "POST", path, body);
			ids.set(table, id);
			return id as string;
		};
		ids.set("project", w.shop.id);
		ids.set("environment", w.shop.env);
		const app = configured;
		ids.set("service", app);
		await add("secret", "/secrets", {
			scope: "project",
			scopeId: w.shop.id,
			key: "MANAGED",
			value: canary("managed"),
		});
		await add("env_var", "/env-vars", {
			scope: "project",
			scopeId: w.shop.id,
			key: "PLAIN_SECRET",
			value: canary("env-var"),
			isSecret: true,
			isBuildTime: false,
		});
		await w.ok("owner", "PUT", `/services/${app}/env-vars`, {
			variables: [
				{
					key: "TYPED",
					value: canary("typed"),
					isSecret: true,
					isBuildTime: false,
				},
			],
		});
		await w.ok("owner", "PUT", `/services/${app}/basic-auth`, {
			users: [{ username: "me", password: canary("basic-auth") }],
		});
		await add("stack", `/environments/${w.shop.env}/stacks`, {
			name: "pasted",
			composeYaml: `services:\n  app:\n    image: nginx:1.27\n    environment:\n      DB_PASSWORD: ${canary("compose")}\n`,
		});
		await add("ssh_key", "/ssh-keys", { name: "deploy", privateKey: pem });
		await add("dns_provider", "/dns-providers", {
			kind: "cloudflare",
			name: "Cloudflare",
			credentials: { apiToken: canary("dns") },
			zones: [{ id: "z", name: "example.com" }],
		});
		await add("git_provider", "/git-providers", {
			name: "Forge",
			provider: {
				kind: "gitea",
				baseUrl: "https://git.example.com",
				token: canary("git"),
			},
		});
		await add("registry", "/registries", {
			kind: "generic",
			url: "registry.example.com",
			username: "ci",
			password: canary("registry"),
		});
		await add("s3_destination", "/s3-destinations", {
			name: "Backups",
			endpoint: "https://s3.example.com",
			bucket: "backups",
			accessKeyId: "id",
			secretAccessKey: canary("s3"),
		});
		await add("notification_channel", "/notification-channels", {
			kind: "webhook",
			name: "Hook",
			config: { url: "https://hooks.example.com", secret: canary("webhook") },
		});
		await add("log_drain", "/log-drains", {
			name: "Loki",
			config: {
				kind: "loki",
				url: "https://loki.example.com",
				bearerToken: canary("drain"),
			},
			projectIds: [w.shop.id],
			serviceIds: [],
		});
		await add("ai_provider_key", "/ai/provider-keys", {
			provider: "custom",
			label: "Local",
			baseUrl: local,
			key: canary("ai"),
		});
		await add("secret_provider", "/secret-providers", {
			kind: "vault",
			name: "vault",
			config: { url: local, token: canary("vault") },
		});
		await w.ok("owner", "PUT", "/instance/mail", {
			transport: "smtp",
			host: "smtp.example.com",
			username: "mailer",
			password: canary("mail"),
			from: "LogiStack <ls@example.com>",
		});
		await add("api_key", "/api-keys", { name: "ci" });
		vault.stop(true);

		routes = (await routesOf(w, ids)).filter(
			(r) =>
				r.method === "GET" &&
				!/^\w+ \/(auth|agent|webhooks|storage)\//.test(r.name),
		);
	}, 60_000);
	afterAll(() => w?.close());

	test("none is in the database in clear, audit log included", async () => {
		// Refused and failed requests are on record too.
		const manifest = await w.ok(
			"owner",
			"GET",
			`/projects/${w.shop.id}/manifest`,
		);
		const files = await w.ok("owner", "GET", `/services/${configured}/files`);
		const refused: [Who, string, string, object][] = [
			[
				"developer",
				"POST",
				"/ai/provider-keys",
				{ provider: "openai", label: "x", key: given.get("ai") },
			],
			[
				"viewer",
				"PUT",
				`/services/${configured}/files/${files.files[0].id}`,
				{ content: given.get("file") },
			],
			[
				"viewer",
				"POST",
				`/environments/${w.shop.env}/stacks`,
				{ name: "x", composeYaml: `x: ${given.get("compose")}` },
			],
			["viewer", "POST", `/projects/${w.shop.id}/apply`, { manifest }],
			[
				"viewer",
				"POST",
				`/projects/${w.shop.id}/apply`,
				{ manifest: JSON.stringify(manifest) },
			],
		];
		for (const [who, method, path, body] of refused)
			expect((await w.as(who, method, path, body)).status).toBe(403);
		// Denied to a viewer, and invalid or impossible from an owner: `Configured` is no database.
		const database = `/databases/${configured}`;
		const row = {
			key: { id: canary("row-key") },
			values: { a: canary("row") },
		};
		const failing: [string, object][] = [
			[
				`${database}/tables/public/users/rows`,
				{ ops: [{ op: "update", ...row }] },
			],
			[
				`${database}/collections/app/users/documents`,
				{ op: "insert", document: { card: canary("document") } },
			],
			[
				`${database}/keys`,
				{ db: 0, op: "sadd", key: "k", member: canary("member") },
			],
			[
				`/environments/${w.shop.env}/templates/none`,
				{ inputs: { login: canary("template-input") } },
			],
		];
		for (const [path, body] of failing) {
			expect((await w.as("viewer", "POST", path, body)).status).toBe(403);
			for (const sent of [body, { ...body, op: "nonsense" }])
				expect(
					(await w.as("owner", "POST", path, sent)).status,
				).toBeGreaterThanOrEqual(400);
		}
		const tables = await w.db.$client<{ t: string }[]>`
			select relname t from pg_class where relkind in ('r', 'p') and not relispartition
			and relnamespace = 'public'::regnamespace`;
		const leaks: string[] = [];
		for (const { t } of tables) {
			const rows = await w.db.$client<{ j: string }[]>`
				select to_jsonb(x)::text j from ${w.db.$client(t)} x`;
			leaks.push(...found(rows.map((r) => r.j).join()).map((n) => `${t} ${n}`));
		}
		expect(given.size).toBeGreaterThan(14);
		expect(leaks).toEqual([]);
	});

	test("the audit log still says what a DNS record was set to", () => {
		const input = { records: [{ content: "203.0.113.7" }] };
		expect(redact({ input }, "dns_record.upsert")).toEqual({ input });
		// The Agent's operations are named as MCP tools are.
		expect(redact({ key: "k" }, "ai_provider_key_create")).toEqual({
			key: "[redacted]",
		});
		const call = { ops: [{ op: "delete", key: { id: 1 } }] };
		expect(redact({ arguments: call }, "database_rows_write")).toEqual({
			arguments: { ops: [{ op: "delete", key: "[redacted]" }] },
		});
	});

	test("the Agent keeps an operation's result without its secrets", () => {
		const hidden = "[redacted]";
		const result = (action: string, value: unknown) =>
			redactResult(value, action);
		expect(
			result("lsdc_provision", {
				...{ backupKey: "AGE-SECRET-KEY-1X", adminPassword: "p" },
				instance: { id: "stk_1", hostname: "acme.invalid" },
			}),
		).toEqual({
			...{ backupKey: hidden, adminPassword: hidden },
			instance: { id: "stk_1", hostname: "acme.invalid" },
		});
		expect(result("api_key_create", { id: "k1", key: "ls_1" })).toEqual({
			...{ id: "k1", key: hidden },
		});
		expect(
			result("get_env_vars", [
				{ key: "PORT", value: "80", isSecret: false },
				{ key: "PASS", value: "p", isSecret: true },
			]),
		).toEqual([
			{ key: "PORT", value: "80", isSecret: false },
			{ key: "PASS", value: hidden, isSecret: true },
		]);
		// What its next step needs stays.
		const kept = { secretId: "sec_1", tokenPrefix: "ls_", maxTokens: 10 };
		expect(result("get_secrets", kept)).toEqual(kept);
	});

	test("no GET shows one to a viewer, and an owner sees only what they could edit in place", async () => {
		const seen = async (who: "viewer" | "owner") => {
			const out: string[] = [];
			for (const r of routes) {
				const { text } = await w.as(who, "GET", r.path);
				out.push(...found(text).map((n) => `${r.name} ${n}`));
			}
			return out.sort();
		};
		expect(await seen("viewer")).toEqual([]);
		expect(await seen("owner")).toEqual([
			"GET /env-vars env-var",
			"GET /environments/:id/manifest file",
			"GET /projects/:id/manifest file",
			"GET /registries/:id/credentials registry",
			"GET /services/:id/env-vars env-var",
			"GET /services/:id/files file",
		]);
	}, 60_000);
});

describe.skipIf(!hasDocker)("managed secrets", () => {
	let w: World;
	beforeAll(async () => {
		w = await startWorld();
	}, 60_000);
	afterAll(() => w?.close());

	const create = (scope: string, scopeId: string, key: string, value: string) =>
		w.ok("owner", "POST", "/secrets", { scope, scopeId, key, value });
	const reveal = (id: string, version?: number) =>
		w.as("owner", "POST", `/secrets/${id}/reveal`, { version });
	const setVars = (who: "owner" | "developer", id: string, vars: object[]) =>
		w.as(who, "PUT", `/services/${id}/env-vars`, {
			variables: vars.map((v) => ({
				isSecret: true,
				isBuildTime: false,
				...v,
			})),
		});

	test("a value is read back only through reveal, which leaves a trace without the value", async () => {
		const s = await create("organization", w.A, "TOKEN", "value-one");
		expect(JSON.stringify(s)).not.toContain("value-one");
		const res = await reveal(s.id);
		expect(res.json).toEqual({ version: 1, value: "value-one" });
		expect(res.headers.get("cache-control")).toBe("no-store");
		await w.as("viewer", "POST", `/secrets/${s.id}/reveal`, {});
		const trail = await w.db
			.select()
			.from(auditLog)
			.where(
				and(
					eq(auditLog.action, "secret.reveal"),
					eq(auditLog.resourceId, s.id),
				),
			);
		expect(trail.map((r) => [r.actorId, r.outcome]).sort()).toEqual([
			["user-owner", "success"],
			["user-viewer", "denied"],
		]);
		expect(JSON.stringify(trail)).not.toContain("value-one");
	});

	test("an SSH key is made here, and its private half never leaves", async () => {
		const made = await w.as("owner", "POST", "/ssh-keys", {
			name: "deploy key",
		});
		expect(made.json.publicKey).toMatch(
			/^ssh-ed25519 \S+ deploy-key@logistack$/,
		);
		expect(made.json.fingerprint).toStartWith("SHA256:");
		for (const seen of [made, await w.as("owner", "GET", "/ssh-keys")])
			expect(seen.text).not.toContain("PRIVATE");
		const pasted = await w.as("owner", "POST", "/ssh-keys", {
			name: "bad",
			privateKey: "nope",
		});
		expect(pasted.status).toBe(400);
	});

	test("every change is a version; restoring copies the old value forward; a key rotation keeps them all", async () => {
		const s = await create("organization", w.A, "ROTATED", "v-one");
		await w.ok("owner", "PATCH", `/secrets/${s.id}`, {
			value: "v-two",
			description: "Second",
		});
		const [changed] = await w.db
			.select()
			.from(auditLog)
			.where(eq(auditLog.action, "secret.update"));
		expect(changed?.diff).toEqual({
			key: "ROTATED",
			version: { from: 1, to: 2 },
			description: "Second",
		});
		expect((await w.ok("owner", "GET", `/secrets/${s.id}`)).description).toBe(
			"Second",
		);
		await w.ok("owner", "POST", `/secrets/${s.id}/rollback`, { version: 1 });
		const values = async () =>
			Promise.all([1, 2, 3].map(async (v) => (await reveal(s.id, v)).json));
		const expected = [
			{ version: 1, value: "v-one" },
			{ version: 2, value: "v-two" },
			{ version: 3, value: "v-one" },
		];
		expect(await values()).toEqual(expected);
		expect((await reveal(s.id, 4)).status).toBe(404);

		const stored = () =>
			w.db
				.select({ value: secretVersion.valueEncrypted })
				.from(secretVersion)
				.where(eq(secretVersion.secretId, s.id));
		const before = JSON.stringify(await stored());
		await w.ok("owner", "POST", "/organization/secret-keys/rotate");
		expect(JSON.stringify(await stored())).not.toBe(before);
		const versions = await w.db.select().from(secretVersion);
		expect(new Set(versions.map((v) => v.dekVersion)).size).toBe(1);
		expect(await values()).toEqual(expected);
		expect((await reveal(s.id)).json.value).toBe("v-one");
	});

	test("a service references only secrets of its own chain that its editor can read", async () => {
		const [org, mine, other] = [
			await create("organization", w.A, "ORG", "o"),
			await create("project", w.shop.id, "MINE", "m"),
			await create("project", w.internal.id, "OTHER", "x"),
		];
		const foreign = (
			await w.ok("outsider", "POST", "/secrets", {
				scope: "organization",
				scopeId: w.B,
				key: "FOREIGN",
				value: "f",
			})
		).id;
		const ref = (secretId: string) => [{ key: "K", secretId }];
		expect((await setVars("owner", w.web, ref(other.id))).status).toBe(400);
		expect((await setVars("owner", w.web, ref(foreign))).status).toBe(400);
		// A developer of the project alone cannot pull the organization's secret into it.
		await w.setMemberRole("developer", "guest");
		await w.grant("developer", "developer", "project", w.shop.id);
		expect((await setVars("developer", w.web, ref(org.id))).status).toBe(400);
		expect((await setVars("developer", w.web, ref(mine.id))).status).toBe(200);
		expect((await setVars("owner", w.web, ref(org.id))).status).toBe(200);
		expect((await w.as("owner", "DELETE", `/secrets/${org.id}`)).status).toBe(
			409,
		);
		await w.setMemberRole("developer", "developer");
	});

	test("saving a service's variables keeps masked ones, drops missing ones and their secrets", async () => {
		const id = await w.service("owner", w.shop.env, "Vars");
		await setVars("owner", id, [
			{ key: "KEEP", value: "stay" },
			{ key: "DROP", value: "go" },
			{ key: "OPEN", value: "text", isSecret: false },
		]);
		const own = () =>
			w.db
				.select()
				.from(secret)
				.where(and(eq(secret.scope, "service"), eq(secret.scopeId, id)));
		expect((await own()).map((s) => s.key).sort()).toEqual(["DROP", "KEEP"]);
		const saved = await setVars("owner", id, [
			{ key: "KEEP" },
			{ key: "OPEN", value: "new", isSecret: false },
		]);
		expect(await serviceEnvValues(w.deps, id, ["KEEP", "OPEN"])).toEqual({
			KEEP: "stay",
			OPEN: "new",
		});
		expect(
			saved.json.map((v: { key: string; value: string | null }) => [
				v.key,
				v.value,
			]),
		).toEqual([
			["KEEP", null],
			["OPEN", "new"],
		]);
		const [kept] = await own();
		expect((await own()).map((s) => s.key)).toEqual(["KEEP"]);
		expect((await reveal(kept?.id ?? "")).json.value).toBe("stay");
		// The same name in another service, or another name here, is another secret.
		const twin = await w.service("owner", w.shop.env, "Twin");
		await setVars("owner", twin, [{ key: "KEEP", value: "twin" }]);
		await setVars("owner", id, [
			{ key: "KEEP", value: "stay" },
			{ key: "MORE", value: "more" },
		]);
		const value = async (service: string, key: string) =>
			(await serviceEnvValues(w.deps, service, [key]))[key];
		expect([
			await value(twin, "KEEP"),
			await value(id, "KEEP"),
			await value(id, "MORE"),
		]).toEqual(["twin", "stay", "more"]);
		// Saving the form unchanged is not a new version.
		expect((await reveal(kept?.id ?? "")).json.version).toBe(1);
		// Turning a masked secret into plain text without its value would print it.
		expect(
			(await setVars("owner", id, [{ key: "KEEP", isSecret: false }])).status,
		).toBe(400);
	});

	test("a writer who may not read secrets cannot unmask one or copy it into a readable environment", async () => {
		await w.ok("owner", "POST", "/roles", {
			name: "writer",
			actions: ["read", "write", "deploy"],
		});
		await w.setMemberRole("developer", "writer");
		const v = await w.ok("owner", "POST", "/env-vars", {
			scope: "environment",
			scopeId: w.shop.env,
			key: "HIDDEN",
			value: "hidden-text",
			isSecret: true,
			isBuildTime: false,
		});
		expect(
			(
				await w.as("developer", "PATCH", `/env-vars/${v.id}`, {
					isSecret: false,
				})
			).status,
		).toBe(403);
		const copy = await w.ok(
			"developer",
			"POST",
			`/environments/${w.shop.env}/duplicate`,
			{ name: "Copy", kind: "staging" },
		);
		expect(copy.warnings.join()).toContain("HIDDEN");
		expect(
			await w.db.$count(
				envVar,
				and(
					eq(envVar.key, "HIDDEN"),
					inArray(envVar.scopeId, [copy.environment.id]),
				),
			),
		).toBe(0);
		await w.setMemberRole("developer", "developer");
	});

	test("one shared variable is edited in place, at a scope of the organization", async () => {
		const shared = (
			scope: string,
			scopeId: string,
			who: "owner" | "outsider",
		) =>
			w.as(who, "POST", "/env-vars", {
				scope,
				scopeId,
				key: "REGION",
				value: "eu",
				isSecret: false,
				isBuildTime: false,
			});
		expect((await shared("organization", w.A, "outsider")).status).toBe(404);
		const { id } = (await shared("project", w.internal.id, "owner")).json;
		const read = async () =>
			(await serviceEnvValues(w.deps, w.api, ["REGION"])).REGION ??
			(
				await w.ok(
					"owner",
					"GET",
					`/env-vars?scope=project&scopeId=${w.internal.id}`,
				)
			).find((v: { id: string }) => v.id === id)?.value;
		await w.ok("owner", "PATCH", `/env-vars/${id}`, { value: "us" });
		await w.ok("owner", "PATCH", `/env-vars/${id}`, { isBuildTime: true });
		expect(await read()).toBe("us");

		// A variable that references a managed secret is changed there, not here.
		const own = await w.service("owner", w.internal.env, "Own");
		await setVars("owner", own, [{ key: "LINKED", value: "sealed" }]);
		const [linked] = await w.db
			.select()
			.from(envVar)
			.where(eq(envVar.scopeId, own));
		for (const body of [{ value: "typed" }, { isSecret: false }])
			expect(
				(await w.as("owner", "PATCH", `/env-vars/${linked?.id}`, body)).status,
			).toBe(400);
		expect(
			(
				await w.as("owner", "PATCH", `/env-vars/${linked?.id}`, {
					isBuildTime: true,
				})
			).status,
		).toBe(200);
	});

	test("a deploy gets the secrets its service names, in their current version, and no others", async () => {
		const near = await create("folder", w.folder, "SHARED", "folder-1");
		await create("organization", w.A, "SHARED", "org-1");
		const id = await w.service("owner", w.shop.env, "Reader");
		const available = await w.ok(
			"owner",
			"GET",
			`/secrets/available?serviceId=${id}`,
		);
		expect(
			available
				.filter((s: { key: string }) => s.key === "SHARED")
				.map((s: { scope: string; shadowed: boolean }) => [
					s.scope,
					s.shadowed,
				]),
		).toEqual([
			["folder", false],
			["organization", true],
		]);
		await setVars("owner", id, [{ key: "TOKEN", secretId: near.id }]);
		const env = async (service = id) => {
			const loaded = await loadService(w.deps, service, { gitAuth: false });
			return Object.fromEntries(
				Object.entries(loaded?.env ?? {}).map(([k, v]) => [k, v.value]),
			);
		};
		expect((await env()).TOKEN).toBe("folder-1");
		expect(await env()).not.toHaveProperty("SHARED");
		expect(await env(w.api)).not.toHaveProperty("TOKEN");
		await w.ok("owner", "PATCH", `/secrets/${near.id}`, { value: "folder-2" });
		expect((await env()).TOKEN).toBe("folder-2");
		await w.ok("owner", "POST", `/secrets/${near.id}/rollback`, { version: 1 });
		expect((await env()).TOKEN).toBe("folder-1");
		const used = await w.as("owner", "DELETE", `/secrets/${near.id}`);
		expect(used.json.error.details.usages).toMatchObject([
			{ key: "TOKEN", serviceId: id },
		]);

		await setVars("owner", id, [{ key: "OWN", value: "tmp" }]);
		expect((await w.as("owner", "DELETE", `/secrets/${near.id}`)).status).toBe(
			204,
		);
		await w.ok("owner", "DELETE", `/services/${id}`);
		expect(await w.db.$count(secret, eq(secret.scopeId, id))).toBe(0);
		expect(await w.db.$count(envVar, eq(envVar.scopeId, id))).toBe(0);
	});

	test("a ciphertext moved to another secret does not open", async () => {
		const [a, b] = [
			await create("project", w.shop.id, "SWAP_A", "value-a"),
			await create("project", w.shop.id, "SWAP_B", "value-b"),
		];
		const [from] = await w.db
			.select()
			.from(secretVersion)
			.where(eq(secretVersion.secretId, a.id));
		expect(from?.valueEncrypted).toStartWith("v2:");
		await w.db
			.update(secretVersion)
			.set({ valueEncrypted: from?.valueEncrypted as string })
			.where(eq(secretVersion.secretId, b.id));
		const res = await reveal(b.id);
		expect(res.status).toBe(500);
		expect(res.text).not.toContain("value-a");
	});

	test("secret variables from before managed secrets convert once, and every service keeps its values", async () => {
		const id = await w.service("owner", w.internal.env, "Old");
		for (const [scope, scopeId, key, value] of [
			["project", w.internal.id, "LEGACY", "shared"],
			["service", id, "LEGACY", "override"],
			["service", id, "LEGACY_OWN", "own"],
		] as const)
			await w.db.insert(envVar).values({
				scope,
				scopeId,
				key,
				isSecret: true,
				valueEncrypted: await encrypt(w.deps.masterKey, value),
			});
		const values = async () =>
			Promise.all(
				[w.api, id].map(async (service) => {
					const { env } =
						(await loadService(w.deps, service, { gitAuth: false })) ?? {};
					return [env?.LEGACY?.value, env?.LEGACY_OWN?.value];
				}),
			);
		const before = [
			["shared", undefined],
			["override", "own"],
		];
		expect(await values()).toEqual(before);
		expect(await convertLegacySecrets(w.deps)).toBeGreaterThanOrEqual(3);
		expect(await convertLegacySecrets(w.deps)).toBe(0);
		expect(await values()).toEqual(before);
		expect(
			await w.db.$count(
				envVar,
				and(eq(envVar.scopeId, w.internal.id), eq(envVar.key, "LEGACY")),
			),
		).toBe(0);
	});

	test("pointing a secret at an external provider takes an organization admin", async () => {
		const body = {
			scope: "project",
			scopeId: w.shop.id,
			key: "EXT",
			reference: "secret://vault/kv/data/app#password",
		};
		await w.db
			.$client`insert into secret_provider (id, organization_id, kind, name, url, config_encrypted)
			values ('sp', ${w.A}, 'vault', 'vault', 'https://vault.example.com', 'x')`;
		expect((await w.as("developer", "POST", "/secrets", body)).status).toBe(
			403,
		);
		await w.db
			.$client`insert into secret_provider (id, organization_id, kind, name, url, config_encrypted)
			values ('theirs', ${w.B}, 'vault', 'rival', 'https://vault.example.net', 'x')`;
		for (const reference of [
			"vault/kv/data/app",
			"secret://nowhere/kv/data/app#password",
			"secret://rival/kv/data/app#password",
			"secret://vault/kv/data/app",
		])
			expect([
				reference,
				(await w.as("admin", "POST", "/secrets", { ...body, reference }))
					.status,
			]).toEqual([reference, 400]);
		const typed = await create("project", w.shop.id, "TYPED", "t");
		expect(
			(
				await w.as("admin", "PATCH", `/secrets/${typed.id}`, {
					reference: body.reference,
				})
			).status,
		).toBe(400);
		const { id } = await w.ok("admin", "POST", "/secrets", body);
		const patch = (reference: string) =>
			w.as("developer", "PATCH", `/secrets/${id}`, {
				reference,
				description: "Shared",
			});
		expect((await patch(body.reference)).status).toBe(200);
		expect((await patch("secret://vault/kv/data/root#password")).status).toBe(
			403,
		);
	});
});
