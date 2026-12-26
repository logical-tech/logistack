import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	spyOn,
	test,
} from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { type EventType, PluginManifest } from "@logistack/contracts";
import { encrypt } from "@logistack/core";
import {
	deployment,
	gitProvider,
	instanceSettings,
	pluginInstall,
	project,
	serviceGitTrigger,
} from "@logistack/db";
import { verifyPluginRequest } from "@logistack/providers";
import { eq } from "drizzle-orm";
import { pollChecks } from "../src/checks.ts";
import { reportCommitStatus } from "../src/commit-status.ts";
import { processService } from "../src/deploy.ts";
import {
	BUSYBOX,
	docker,
	hasSwarm,
	id,
	type TestWorker,
	testWorker,
	webApp,
} from "./harness.ts";

const MINUTE = 60_000;

describe.skipIf(!hasSwarm)("what a deployment waits for", () => {
	let t: TestWorker;
	let asked: { signed: boolean; path: string; body: Record<string, unknown> }[];
	let answer: () => Response | Promise<Response>;
	const web = Bun.serve({
		...{ port: 0, hostname: "127.0.0.1" },
		async fetch(req) {
			const path = new URL(req.url).pathname;
			const body = await req.text();
			const route = { method: req.method, path };
			asked.push({
				path,
				signed: await verifyPluginRequest("s3cret", req.headers, route, body),
				body: body ? JSON.parse(body) : {},
			});
			return answer();
		},
	});
	const base = `http://127.0.0.1:${web.port}`;
	const swarmServices = () =>
		docker("service", "ls", "--format", "{{.Name}}")
			.split("\n")
			.filter((n) => n.startsWith(t.prefix));

	beforeAll(async () => {
		t = await testWorker("gat", { swarm: true });
		await t.db.insert(instanceSettings).values({ allowPrivateHosts: true });
	}, 60_000);
	beforeEach(() => {
		asked = [];
		answer = () => Response.json({ allow: false, reason: "freeze" });
	});
	afterAll(async () => {
		web.stop(true);
		await t?.stop();
	}, 60_000);

	describe("deploy gates of plugins", () => {
		let app: string;
		const idOf = (name: string) => `dev.test.${name.toLowerCase()}`;
		const install = async (
			name: string,
			o: Partial<typeof pluginInstall.$inferInsert> = {},
			gate = true,
		) =>
			id(
				await t.db
					.insert(pluginInstall)
					.values({
						...{ organizationId: t.orgId, pluginId: idOf(name) },
						...{ version: "1.0.0", devUrl: base, gateTimeoutSeconds: 1 },
						manifest: PluginManifest.parse({
							...{ id: idOf(name), version: "1.0.0", name },
							contributes: gate ? { gates: { deploy: true } } : {},
						}),
						configEncrypted: await encrypt(t.ctx.masterKey, "{}"),
						signingSecretEncrypted: await encrypt(t.ctx.masterKey, "s3cret"),
						...o,
					})
					.returning(),
			);
		const set = (
			installId: string,
			patch: Partial<typeof pluginInstall.$inferInsert>,
		) =>
			t.db
				.update(pluginInstall)
				.set(patch)
				.where(eq(pluginInstall.id, installId));

		beforeAll(async () => {
			const other = await t.addOrg("Other");
			// None of these may be asked: another organization's, a disabled one, one without a gate.
			await install("theirs", { organizationId: other.orgId });
			await install("off", { enabled: false });
			await install("page", {}, false);
			app = await t.addService(webApp(), { name: "web" });
		});

		test("a refusal, a silent plugin and a nonsense answer stop the rollout; fail-open lets it go", async () => {
			const gate = await install("Freeze");
			const refused = await t.deploy(app);
			expect(refused).toMatchObject({
				...{
					status: "failed",
					error: "rejected by deploy gate Freeze: freeze",
				},
				log: expect.stringContaining("==> failed: rejected by deploy gate"),
			});
			expect(asked).toMatchObject([
				{
					...{ signed: true, path: "/v1/gates/deploy" },
					body: {
						...{ deploymentId: refused.id, organizationId: t.orgId },
						...{ imageRef: BUSYBOX, trigger: "api" },
						service: { id: app, name: "web" },
						environment: { id: t.envId, kind: "production" },
						project: { id: t.projectId, name: "Shop" },
					},
				},
			]);

			for (const bad of [
				() => Bun.sleep(1_500).then(() => Response.json({ allow: true })),
				() => Response.json({ allow: "yes" }),
				() => new Response("oops", { status: 500 }),
			]) {
				answer = bad;
				expect((await t.deploy(app)).error).toMatch(
					/^deploy gate Freeze did not answer .*; it fails closed$/s,
				);
			}
			expect(swarmServices()).toEqual([]);

			await set(gate, { gateFailOpen: true });
			const open = await t.deploy(app);
			expect(open.status).toBe("healthy");
			expect(open.log).toContain("fail-open, going ahead");
			await set(gate, { enabled: false });
		}, 60_000);

		test("every gate must allow; an answer given once is not asked for again", async () => {
			await install("One");
			await install("Two");
			let n = 0;
			answer = () => Response.json({ allow: ++n === 1 });
			const d = await t.deploy(app);
			expect(d.error).toStartWith("rejected by deploy gate ");
			expect(asked).toHaveLength(2);

			// The same deployment, resumed by another worker.
			answer = () => Response.json({ allow: true });
			await t.db
				.update(deployment)
				.set({ status: "deploying", error: null, finishedAt: null })
				.where(eq(deployment.id, d.id));
			await processService(t.ctx, app);
			expect((await t.finished(d.id)).error).toBe(d.error);
			expect(asked).toHaveLength(2);
		}, 60_000);
	});

	test("commit checks release, skip or supersede a waiting deployment", async () => {
		// Providers are asked over https only; the one here has no certificate.
		const real = globalThis.fetch;
		const plain = spyOn(globalThis, "fetch").mockImplementation(((
			url: string | URL,
			init?: RequestInit,
		) =>
			real(
				String(url).replace("https:", "http:"),
				init,
			)) as unknown as typeof fetch);
		using _ = { [Symbol.dispose]: () => plain.mockRestore() };
		const addProvider = async (organizationId: string) =>
			id(
				await t.db
					.insert(gitProvider)
					.values({
						...{ organizationId, kind: "gitea", name: "g" },
						configEncrypted: await encrypt(
							t.ctx.masterKey,
							JSON.stringify({
								baseUrl: base.replace("http:", "https:"),
								...{ token: "t", webhookSecret: "w" },
							}),
						),
					})
					.returning(),
			);
		const mine = await addProvider(t.orgId);
		const [other] = await t.db
			.select()
			.from(project)
			.where(eq(project.name, "Shop"))
			.then((rows) => rows.filter((p) => p.organizationId !== t.orgId));
		const theirs = await addProvider(other?.organizationId ?? "");
		const waiting = async (
			gitProviderId: string,
			minutesAgo: number,
			more: Partial<typeof deployment.$inferInsert> = {},
		) => {
			const serviceId = await t.addService(
				webApp({
					source: {
						...{ type: "git", gitProviderId, repository: "acme/web" },
						...{ branch: "main", path: "/" },
					},
				}),
			);
			const createdAt = new Date(Date.now() - minutesAgo * MINUTE);
			const status = "awaiting_checks" as const;
			const values = { status, createdAt, commitSha: "abc123", ...more };
			return { serviceId, d: await t.queue(serviceId, values) };
		};
		const statuses = (...states: string[]) => {
			answer = () =>
				Response.json({
					statuses: states.map((status, i) => ({ context: `c${i}`, status })),
				});
		};
		const queued = async (serviceId: string) =>
			(await t.ctx.queues.deploy.getJobs()).some(
				(j) => j.data.serviceId === serviceId,
			);

		statuses("success", "pending");
		const a = await waiting(mine, 1);
		await pollChecks(t.ctx);
		expect(await t.row(a.d)).toMatchObject({
			...{ status: "awaiting_checks", reason: "Waiting on c1" },
		});
		expect(asked[0]?.path).toBe("/api/v1/repos/acme/web/commits/abc123/status");
		expect(await queued(a.serviceId)).toBe(false);
		statuses("success", "success");
		await pollChecks(t.ctx);
		expect(await t.row(a.d)).toMatchObject({ status: "queued", reason: null });
		expect(await queued(a.serviceId)).toBe(true);

		statuses("failure", "pending");
		const b = await waiting(mine, 1);
		await pollChecks(t.ctx);
		expect(await t.row(b.d)).toMatchObject({
			...{ status: "skipped", reason: "Checks failed: c0" },
			finishedAt: expect.any(Date),
		});
		expect(await queued(b.serviceId)).toBe(false);

		// A limit of its own, against the 30 minutes everyone else gets.
		statuses("pending");
		const short = await waiting(mine, 6);
		await t.db.insert(serviceGitTrigger).values({
			...{ serviceId: short.serviceId, on: "branch", tagPattern: "*" },
			...{ waitForChecks: true, checksTimeoutMinutes: 5 },
		});
		const long = await waiting(mine, 6);
		await pollChecks(t.ctx);
		expect((await t.row(short.d)).status).toBe("skipped");
		expect((await t.row(long.d)).status).toBe("awaiting_checks");

		// A newer commit makes this one moot, unless the newer one was skipped.
		await t.queue(long.serviceId, { status: "skipped" });
		await pollChecks(t.ctx);
		expect((await t.row(long.d)).status).toBe("awaiting_checks");
		const newer = await t.queue(long.serviceId);
		await pollChecks(t.ctx);
		expect(await t.row(long.d)).toMatchObject({
			...{ status: "superseded", supersededBy: newer },
		});

		asked = [];
		const foreign = await waiting(theirs, 1);
		const commitless = await waiting(mine, 31, { commitSha: null });
		await pollChecks(t.ctx);
		expect(asked).toEqual([]);
		expect((await t.row(foreign.d)).reason).toContain("no git provider");
		expect(await t.row(commitless.d)).toMatchObject({
			...{ status: "skipped", reason: expect.stringContaining("no commit") },
		});
	}, 30_000);

	test("a deployment's state lands on its own commit at GitHub, with an installation token", async () => {
		const config = {
			...{ appId: "7", installationId: "42", webhookSecret: "hook" },
			privateKey: generateKeyPairSync("rsa", {
				modulusLength: 2048,
				privateKeyEncoding: { type: "pkcs1", format: "pem" },
				publicKeyEncoding: { type: "spki", format: "pem" },
			}).privateKey,
		};
		const provider = async (organizationId: string) =>
			id(
				await t.db
					.insert(gitProvider)
					.values({
						...{ organizationId, kind: "github", name: "gh" },
						configEncrypted: await encrypt(
							t.ctx.masterKey,
							JSON.stringify(config),
						),
					})
					.returning(),
			);
		const deployed = async (gitProviderId: string, commitSha: string | null) =>
			t.queue(
				await t.addService(
					webApp({
						source: {
							...{ type: "git", gitProviderId, repository: "acme/web" },
							...{ branch: "main", path: "/" },
						},
					}),
				),
				{ status: "healthy", commitSha },
			);
		const sent: { url: string; authorization: string; body: string }[] = [];
		const github = spyOn(globalThis, "fetch").mockImplementation((async (
			url: string,
			init: RequestInit,
		) => {
			const authorization = new Headers(init.headers).get("authorization");
			if (!url.endsWith("/access_tokens"))
				sent.push({
					...{ url, authorization: authorization ?? "" },
					body: String(init.body),
				});
			return Response.json({
				token: "ghs_fresh",
				expires_at: new Date(Date.now() + 3_600_000).toISOString(),
			});
		}) as unknown as typeof fetch);
		try {
			const mine = await provider(t.orgId);
			const d = await deployed(mine, "abc123");
			const report = (type: EventType, deploymentId = d) =>
				reportCommitStatus(t.ctx, {
					...{ id: "evt", type, organizationId: t.orgId, payload: {} },
					...{ resource: { type: "deployment", id: deploymentId } },
					at: new Date(),
				});
			for (const type of [
				...(["started", "succeeded", "failed", "cancelled"] as const),
			])
				expect(await report(`deployment.${type}`)).toBe(true);
			expect(sent.map((s) => JSON.parse(s.body).state)).toEqual([
				...["pending", "success", "failure", "error"],
			]);
			expect(sent[0]).toMatchObject({
				url: "https://api.github.com/repos/acme/web/statuses/abc123",
				authorization: "Bearer ghs_fresh",
			});

			sent.length = 0;
			const other = await t.addOrg("Elsewhere");
			const foreign = await provider(other.orgId);
			expect(await report("deployment.queued")).toBe(false);
			expect(
				await report("deployment.failed", await deployed(mine, null)),
			).toBe(false);
			expect(
				await report("deployment.failed", await deployed(foreign, "abc123")),
			).toBe(false);
			expect(sent).toEqual([]);
		} finally {
			github.mockRestore();
		}
	}, 30_000);
});
