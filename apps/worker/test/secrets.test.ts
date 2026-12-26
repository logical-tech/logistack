import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
	decrypt,
	deriveCaddyStorageKey,
	encrypt,
	loadMasterKeys,
} from "@logistack/core";
import * as db from "@logistack/db";
import {
	envVar,
	instanceSettings,
	mount,
	registry,
	secret,
	secretKey,
	secretProvider,
	secretVersion,
	sshKey,
} from "@logistack/db";
import { eq, getTableName, is } from "drizzle-orm";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import {
	recheckExternalSecrets,
	resolveExternalSecrets,
} from "../src/external-secrets.ts";
import { startWorker } from "../src/index.ts";
import { loadService } from "../src/load.ts";
import { rotateMasterKey, v1Columns } from "../src/master-key.ts";
import {
	convertLegacySecrets,
	createSecret,
	readSecretValue,
	rotateDataKey,
	setSecretValue,
} from "../src/secrets.ts";
import {
	hasDocker,
	id,
	newMasterKey,
	type TestWorker,
	testWorker,
	webApp,
} from "./harness.ts";

const secretRef = (secret: string) => `\${{ secrets.${secret} }}`;

test("every encrypted column is in the master key rotation", () => {
	const covered = new Set(v1Columns.map((c) => c.value));
	const missing = Object.values(db)
		.filter((table) => is(table, PgTable))
		.flatMap((table) => getTableConfig(table).columns)
		.filter((c) => c.name.endsWith("_encrypted") && !covered.has(c))
		.map((c) => `${getTableName(c.table)}.${c.name}`);
	// Under the organization's data key, which the rotation wraps again.
	expect(missing).toEqual(["secret_version.value_encrypted"]);
});

describe.skipIf(!hasDocker)("secrets", () => {
	let t: TestWorker;
	beforeAll(async () => {
		t = await testWorker("sec");
		await t.db.insert(instanceSettings).values({}).onConflictDoNothing();
	}, 60_000);
	afterAll(() => t?.stop());

	const envOf = async (serviceId: string) =>
		Object.fromEntries(
			Object.entries((await loadService(t.ctx, serviceId))?.env ?? {}).map(
				([k, v]) => [k, `${v.value}${v.isSecret ? " (secret)" : ""}`],
			),
		);
	const managed = (key: string, value: string, orgId = t.orgId) =>
		createSecret(
			t.ctx,
			{
				organizationId: orgId,
				scope: "organization",
				scopeId: orgId,
				key,
				value,
			},
			null,
		);
	const current = async (secretId: string) =>
		(
			await t.db.select().from(secret).where(eq(secret.id, secretId))
		)[0] as typeof secret.$inferSelect;

	test("moving legacy secret variables into managed secrets leaves every service's env as it was", async () => {
		const web = await t.addService(webApp());
		const api = await t.addService(webApp());
		const legacy = async (
			scope: "organization" | "project" | "environment" | "service",
			scopeId: string,
			key: string,
			value: string,
			isSecret = true,
		) =>
			t.db.insert(envVar).values({
				...{ scope, scopeId, key, isSecret },
				valueEncrypted: await encrypt(t.ctx.masterKey, value),
			});
		await legacy("organization", t.orgId, "TOKEN", "org");
		await legacy("project", t.projectId, "TOKEN", "project");
		await legacy("environment", t.envId, "DSN", "env");
		await legacy("service", api, "DSN", "own");
		await legacy("service", web, "TOKEN", "plain", false);
		await legacy("project", "prj_deleted", "GONE", "nobody");
		const before = [await envOf(web), await envOf(api)];
		expect(before).toEqual([
			{ TOKEN: "plain", DSN: "env (secret)" },
			{ TOKEN: "project (secret)", DSN: "own (secret)" },
		]);

		await convertLegacySecrets(t.ctx);

		expect([await envOf(web), await envOf(api)]).toEqual(before);
		const left = await t.db.select().from(envVar);
		expect(left.filter((v) => v.isSecret && !v.secretId)).toEqual([]);
		expect(await convertLegacySecrets(t.ctx)).toBe(0);
	});

	test("rotating an organization's data key keeps every version readable and other organizations' keys", async () => {
		const other = await t.addOrg("Other");
		const foreign = await managed("K", "foreign", other.orgId);
		const s = await managed("ROTATED", "one");
		await setSecretValue(t.ctx, s.id, "two", null);

		const { version } = await rotateDataKey(t.ctx, t.orgId);

		const now = await current(s.id);
		expect(await readSecretValue(t.ctx, now, 1)).toBe("one");
		expect(await readSecretValue(t.ctx, now)).toBe("two");
		const versions = await t.db
			.select()
			.from(secretVersion)
			.where(eq(secretVersion.secretId, s.id));
		expect(versions.map((v) => v.dekVersion)).toEqual([version, version]);
		expect(await readSecretValue(t.ctx, foreign)).toBe("foreign");
	});

	test("a value copied onto another secret or organization does not decrypt", async () => {
		const mine = await managed("MINE", "mine");
		const [theirs] = await t.db
			.select()
			.from(secret)
			.where(eq(secret.key, "K"));
		if (!theirs) throw new Error("no foreign secret");
		const [stolen] = await t.db
			.select()
			.from(secretVersion)
			.where(eq(secretVersion.secretId, mine.id));
		const twin = await managed("TWIN", "twin");
		for (const target of [theirs, twin]) {
			await t.db
				.update(secretVersion)
				.set({ valueEncrypted: stolen?.valueEncrypted })
				.where(eq(secretVersion.secretId, target.id));
			await expect(readSecretValue(t.ctx, target)).rejects.toThrow();
		}
	});

	test("a service cannot use another organization's secret", async () => {
		const other = await t.addOrg("Neighbour");
		const s = await managed("THEIRS", "private", other.orgId);
		const app = await t.addService(webApp());
		const ref = {
			scope: "service" as const,
			scopeId: app,
			key: "X",
			isSecret: true,
			valueEncrypted: await encrypt(t.ctx.masterKey, "copy"),
		};
		await t.db.insert(envVar).values({ ...ref, secretId: s.id });
		await expect(loadService(t.ctx, app)).rejects.toThrow("cannot use");
		await t.db.delete(envVar).where(eq(envVar.scopeId, app));
		await t.setEnv(app, "X", secretRef("THEIRS"));
		await expect(loadService(t.ctx, app)).rejects.toThrow(
			"no secret of that name",
		);
	});

	test("a secret mounted as a file leaves the environment, which only names the file", async () => {
		const app = await t.addService(webApp());
		const s = await managed("AS_FILE", "in the file");
		await t.db.insert(envVar).values({
			...{ scope: "service", scopeId: app, key: "PASSWORD", isSecret: true },
			...{ secretId: s.id, asFile: true, valueEncrypted: "" },
		});
		const loaded = await loadService(t.ctx, app);
		expect(loaded?.env.PASSWORD).toBeUndefined();
		expect(loaded?.env.PASSWORD_FILE?.value).toBe("/run/secrets/PASSWORD");
		expect(loaded?.mounts).toMatchObject([
			{
				kind: "secret",
				target: "/run/secrets/PASSWORD",
				content: "in the file",
			},
		]);
	});

	describe("external secrets", () => {
		const answers: Record<string, () => Response> = {};
		const vault = async (url: string | URL | Request) =>
			answers[new URL(String(url)).pathname]?.() ??
			new Response("{}", { status: 404 });
		const value = (password: string) => () =>
			Response.json({ data: { data: { password } } });
		let app: string;
		let providerId: string;
		const external = async (key: string, path: string) =>
			id(
				await t.db
					.insert(secret)
					.values({
						...{ organizationId: t.orgId, scope: "organization" },
						...{ scopeId: t.orgId, key, currentVersion: 0, providerId },
						externalRef: `kv/${path}#password`,
					} as typeof secret.$inferInsert)
					.returning(),
			);
		const ctx = () => ({ ...t.ctx, fetch: vault as typeof fetch });

		beforeAll(async () => {
			providerId = id(
				await t.db
					.insert(secretProvider)
					.values({
						organizationId: t.orgId,
						kind: "vault",
						name: "vault",
						url: "http://127.0.0.1:8200",
						configEncrypted: await encrypt(
							t.ctx.masterKey,
							JSON.stringify({ url: "http://127.0.0.1:8200", token: "root" }),
						),
					})
					.returning(),
			);
			app = await t.addService(webApp());
		});

		test("the value is read at load time and never stored", async () => {
			answers["/v1/kv/data/db"] = value("hunter2");
			await external("DB_PASSWORD", "db");
			await t.setEnv(app, "URL", `db:${secretRef("DB_PASSWORD")}`);
			const env = (await loadService(ctx(), app))?.env;
			expect(env?.URL).toMatchObject({ value: "db:hunter2", isSecret: true });
			expect(env?.URL?.snapshotValue).not.toContain("hunter2");
		});

		test("a secret does not read through another organization's provider", async () => {
			answers["/v1/kv/data/db"] = value("hunter2");
			const other = await t.addOrg("Borrower");
			const [row] = await t.db
				.select()
				.from(secret)
				.where(eq(secret.id, await external("BORROWED", "db")));
			if (!row) throw new Error("no secret");
			const read = await resolveExternalSecrets(ctx(), [
				{ ...row, organizationId: other.orgId },
			]).catch((e: Error) => e);
			expect(String(read)).toContain("provider not found");
		});

		test("one unreadable secret fails the load by name and says nothing it was sent", async () => {
			answers["/v1/kv/data/broken"] = () => new Response("oops hunter3 {");
			await external("BROKEN", "broken");
			await t.setEnv(app, "OTHER", secretRef("BROKEN"));
			const error = await loadService(ctx(), app).catch((e: Error) => e);
			expect(String(error)).toContain("BROKEN");
			expect(String(error)).not.toContain("hunter");
		});

		test("a value changed at the provider changes the stored fingerprint, a failed check keeps it", async () => {
			const s = (await t.db.select().from(secret)).find(
				(r) => r.key === "DB_PASSWORD",
			) as typeof secret.$inferSelect;
			const link = {
				...{ scope: "service" as const, scopeId: app, key: "P" },
				...{ isSecret: true, secretId: s.id, valueEncrypted: "" },
			};
			await t.db.insert(envVar).values(link);
			const print = async () => {
				const row = await current(s.id);
				return {
					hash: await decrypt(t.ctx.masterKey, row.externalFingerprint ?? ""),
					error: row.externalError,
				};
			};
			const first = await print();
			answers["/v1/kv/data/db"] = value("changed");
			expect(await recheckExternalSecrets(ctx())).toEqual({
				checked: 1,
				failed: 0,
			});
			const second = await print();
			expect(second.hash).not.toBe(first.hash);
			answers["/v1/kv/data/db"] = () => new Response("", { status: 503 });
			expect(await recheckExternalSecrets(ctx())).toMatchObject({ failed: 1 });
			const third = await print();
			expect(third.hash).toBe(second.hash);
			expect(third.error).toBeTruthy();
		});

		test("a provider on a private address is refused until the instance allows it", async () => {
			let reached = 0;
			const real = Bun.serve({
				port: 0,
				fetch: () => {
					reached++;
					return value("inside")();
				},
			});
			const url = `http://127.0.0.1:${real.port}`;
			await t.db.update(secretProvider).set({
				configEncrypted: await encrypt(
					t.ctx.masterKey,
					JSON.stringify({ url, token: "root" }),
				),
			});
			const row = await current(await external("INSIDE", "inside"));
			try {
				await expect(resolveExternalSecrets(t.ctx, [row])).rejects.toThrow(
					"INSIDE",
				);
				await Bun.sleep(100);
				expect(reached).toBe(0);
				await t.db.update(instanceSettings).set({ allowPrivateHosts: true });
				const read = await resolveExternalSecrets(t.ctx, [row]);
				expect(read.get(row.id)?.value).toBe("inside");
			} finally {
				real.stop(true);
				await t.db.update(instanceSettings).set({ allowPrivateHosts: false });
			}
		});
	});

	// Last: it leaves rows under a key the shared context does not hold.
	test("a master key rotation re-encrypts credentials and data keys, and touches nothing it cannot read", async () => {
		const oldKey = t.ctx.cfg.LOGISTACK_MASTER_KEY;
		const newKey = newMasterKey();
		const s = await managed("SURVIVES", "still here");
		const seal = (v: string) => encrypt(t.ctx.masterKey, v);
		const reg = id(
			await t.db
				.insert(registry)
				.values({
					...{ organizationId: t.orgId, kind: "generic", username: "u" },
					url: "registry.example.test",
					passwordEncrypted: await seal("registry-pw"),
				} as typeof registry.$inferInsert)
				.returning(),
		);
		const foreignKey = await loadMasterKeys(newMasterKey());
		const lost = await encrypt(foreignKey.masterKey, "sealed elsewhere");
		const ssh = id(
			await t.db
				.insert(sshKey)
				.values({
					...{ organizationId: t.orgId, name: "k", publicKey: "p" },
					...{ fingerprint: "f", privateKeyEncrypted: lost },
				})
				.returning(),
		);
		const app = await t.addService(webApp());
		await t.db.insert(mount).values({
			...{ serviceId: app, kind: "config", target: "/etc/app.conf" },
			contentEncrypted: await seal("a config file"),
		});
		const during = { ...t.ctx, ...(await loadMasterKeys(newKey, oldKey)) };
		expect(await readSecretValue(during, s)).toBe("still here");

		const first = await rotateMasterKey(t.db, newKey, oldKey);
		expect(first.unreadable).toBe(1);

		const after = { ...t.ctx, ...(await loadMasterKeys(newKey)) };
		const [r] = await t.db.select().from(registry).where(eq(registry.id, reg));
		expect(await decrypt(after.masterKey, r?.passwordEncrypted ?? "")).toBe(
			"registry-pw",
		);
		expect(await readSecretValue(after, s)).toBe("still here");
		const [file] = await t.db.select().from(mount);
		expect(await decrypt(after.masterKey, file?.contentEncrypted ?? "")).toBe(
			"a config file",
		);
		const [k] = await t.db.select().from(sshKey).where(eq(sshKey.id, ssh));
		expect(k?.privateKeyEncrypted).toBe(lost);
		await expect(
			readSecretValue({ ...t.ctx, ...(await loadMasterKeys(oldKey)) }, s),
		).rejects.toThrow();

		const wrapped = await t.db.select().from(secretKey);
		expect(await rotateMasterKey(t.db, newKey, oldKey)).toEqual({
			values: 0,
			dataKeys: 0,
			unreadable: 1,
		});
		expect(await t.db.select().from(secretKey)).toEqual(wrapped);

		// The worker does it by itself at boot, and Caddy's certificates keep the key they have.
		const latest = newMasterKey();
		const boot = await startWorker({
			...{ ...t.ctx.cfg, LS_CADDY_STORAGE_ENCRYPTION: true },
			LOGISTACK_MASTER_KEY: latest,
			LOGISTACK_MASTER_KEY_PREVIOUS: newKey,
		});
		await boot.stop();
		const { masterKey } = await loadMasterKeys(latest);
		const [rotated] = await t.db
			.select()
			.from(registry)
			.where(eq(registry.id, reg));
		expect(await decrypt(masterKey, rotated?.passwordEncrypted ?? "")).toBe(
			"registry-pw",
		);
		const [settings] = await t.db.select().from(instanceSettings);
		expect(
			await decrypt(masterKey, settings?.caddyStorageKeyEncrypted ?? ""),
		).toBe(await deriveCaddyStorageKey(newKey));
	});
});
