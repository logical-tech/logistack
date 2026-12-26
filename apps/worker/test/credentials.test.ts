// What an organization's rows open: git hosts, plugins, backup destinations. Never another's.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { PluginManifest } from "@logistack/contracts";
import { encrypt } from "@logistack/core";
import {
	gitProvider,
	instanceSettings,
	pluginInstall,
	s3Destination,
	sshKey,
} from "@logistack/db";
import { loadService } from "../src/load.ts";
import { openDestination } from "../src/open-destination.ts";
import { openPluginProvider } from "../src/plugin-providers.ts";
import {
	hasDocker,
	id,
	type TestWorker,
	testWorker,
	webApp,
} from "./harness.ts";

describe.skipIf(!hasDocker)("stored credentials", () => {
	let t: TestWorker;
	let other: string;
	const seal = (v: unknown) =>
		encrypt(t.ctx.masterKey, typeof v === "string" ? v : JSON.stringify(v));

	beforeAll(async () => {
		t = await testWorker("crd");
		await t.db.insert(instanceSettings).values({}).onConflictDoNothing();
		other = (await t.addOrg("Other")).orgId;
	}, 60_000);
	afterAll(() => t?.stop());

	test("a service clones with its own organization's git credentials only", async () => {
		const key = async (organizationId: string) =>
			id(
				await t.db
					.insert(sshKey)
					.values({
						...{ organizationId, name: "k", publicKey: "p" },
						fingerprint: crypto.randomUUID(),
						privateKeyEncrypted: await seal(`key of ${organizationId}`),
					})
					.returning(),
			);
		const provider = async (
			kind: "gitlab" | "generic",
			config: object,
			organizationId = t.orgId,
		) =>
			id(
				await t.db
					.insert(gitProvider)
					.values({
						...{ organizationId, kind, name: kind },
						configEncrypted: await seal(config),
					} as typeof gitProvider.$inferInsert)
					.returning(),
			);
		const auth = async (gitProviderId: string) => {
			const serviceId = await t.addService(
				webApp({
					source: {
						...{ type: "git", repository: "acme/app", branch: "main" },
						...{ path: "/", gitProviderId },
					},
				}),
			);
			return (await loadService(t.ctx, serviceId))?.git;
		};
		const gitlab = {
			...{ baseUrl: "https://git.example.test", token: "gl/pa t" },
			webhookSecret: "w",
		};
		expect(await auth(await provider("gitlab", gitlab))).toEqual({
			...{ kind: "https", url: "https://git.example.test/acme/app.git" },
			...{ username: "oauth2", password: "gl/pa t" },
		});
		const repoUrl = "git@git.example.test:acme/app.git";
		const generic = async (owner: string) =>
			provider("generic", {
				...{ repoUrl, sshKeyId: await key(owner), knownHosts: "pinned" },
			});
		expect(await auth(await generic(t.orgId))).toEqual({
			...{ kind: "ssh", url: repoUrl, knownHosts: "pinned" },
			privateKey: `key of ${t.orgId}`,
		});
		await expect(auth(await generic(other))).rejects.toThrow(
			"its SSH key was removed",
		);
		await expect(auth(await provider("gitlab", gitlab, other))).rejects.toThrow(
			"was removed",
		);
	});

	test("a plugin's provider answers only its own organization, while enabled and still offered", async () => {
		const manifest = (names: string[]) =>
			PluginManifest.parse({
				...{ id: "dev.example.vault", version: "1.0.0", name: "Vault" },
				...{ description: "d", author: { name: "Example" }, license: "MIT" },
				...{ port: 5000, resources: { memory: "96Mi", cpu: 0.1 } },
				contributes: {
					secretProviders: names.map((name) => ({
						...{ name, title: name, configSchema: { type: "object" } },
					})),
				},
			});
		const install = id(
			await t.db
				.insert(pluginInstall)
				.values({
					...{ organizationId: t.orgId, pluginId: "dev.example.vault" },
					...{ version: "1.0.0", image: "vault:1" },
					manifest: manifest(["kv"]),
					configEncrypted: await seal({}),
					signingSecretEncrypted: await seal("signing"),
				} as typeof pluginInstall.$inferInsert)
				.returning(),
		);
		const open = (organizationId = t.orgId) =>
			openPluginProvider(
				{ db: t.db, masterKey: t.ctx.masterKey, namePrefix: t.prefix },
				"secretProviders",
				{ organizationId, pluginInstallId: install, pluginProvider: "kv" },
				{},
			);
		const set = (values: Partial<typeof pluginInstall.$inferInsert>) =>
			t.db.update(pluginInstall).set(values);
		expect(await open()).toBeDefined();
		await expect(open(other)).rejects.toThrow();
		await set({ enabled: false });
		await expect(open()).rejects.toThrow();
		await set({ enabled: true, manifest: manifest(["other"]) });
		await expect(open()).rejects.toThrow("no longer provides kv");
	});

	describe("backup destinations", () => {
		const open = async (values: Partial<typeof s3Destination.$inferInsert>) => {
			const destinationId = id(
				await t.db
					.insert(s3Destination)
					.values({
						...{ organizationId: t.orgId, name: "dst", kind: "s3" },
						...{
							endpoint: "",
							region: "r",
							bucket: "backups",
							accessKeyId: "a",
						},
						secretEncrypted: await seal({}),
						...values,
					} as typeof s3Destination.$inferInsert)
					.returning(),
			);
			return openDestination(t.ctx, destinationId);
		};
		const sftp = (host: string) => ({
			...{ kind: "sftp" as const, config: { host, user: "u", path: "/b" } },
		});
		const webdav = (url: string) => ({
			...{ kind: "webdav" as const, config: { url, path: "b" } },
		});
		test.each([
			["an S3 endpoint over http", { endpoint: "http://203.0.113.9" }, "https"],
			["a private S3 endpoint", { endpoint: "https://127.0.0.1" }, "private"],
			["a private SFTP host", sftp("127.0.0.1"), "private"],
			["a private WebDAV host", webdav("https://10.0.0.1/dav"), "private"],
			["WebDAV over http", webdav("http://203.0.113.9/dav"), "only https"],
			["a folder on a removed node", { kind: "local" as const }, "removed"],
			["an unknown kind", { kind: "floppy" as never }, "unknown kind"],
		])("%s is refused", async (_, values, error) => {
			await expect(open(values)).rejects.toThrow(error);
		});

		test("private hosts and plain http open once the instance allows them", async () => {
			const secretEncrypted = await seal({ password: "pw" });
			const allow = (allowPrivateHosts: boolean) =>
				t.db.update(instanceSettings).set({ allowPrivateHosts });
			await allow(true);
			try {
				for (const d of [
					{ endpoint: "http://127.0.0.1:9000" },
					{ ...sftp("127.0.0.1"), secretEncrypted },
					{ ...webdav("http://127.0.0.1/dav"), secretEncrypted },
				])
					expect(await open(d)).toHaveProperty("list");
			} finally {
				await allow(false);
			}
		});

		test("one kept on a storage service goes with that service", async () => {
			const storage = await t.addService({
				...{ kind: "storage", engine: "minio", resources: {} },
			});
			const app = await t.addService(webApp());
			expect(await open({ storageServiceId: storage })).toHaveProperty("list");
			await expect(open({ storageServiceId: app })).rejects.toThrow(
				"its storage service is gone",
			);
		});
	});
});
