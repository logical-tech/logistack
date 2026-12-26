import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { generateKeyPairSync, verify } from "node:crypto";
import { decrypt } from "@logistack/core";
import {
	deployment,
	environment,
	envVar,
	gitProvider,
	mount,
	project,
	service,
} from "@logistack/db";
import { hmacSha256 } from "@logistack/providers";
import { and, desc, eq, inArray } from "drizzle-orm";
import { github, gitSpec } from "./github.ts";
import { hasDocker, outside, startWorld, type World } from "./harness.ts";

const sha = (n: number) => n.toString(16).padStart(40, "a");

describe.skipIf(!hasDocker)("git events", () => {
	let w: World;
	let hub: Awaited<ReturnType<typeof github>>;
	const queued: string[] = [];
	beforeAll(async () => {
		w = await startWorld();
		hub = await github(w);
		w.deps.bus.onEvent((e) => {
			if (e.type === "deployment.queued") queued.push(e.resource.id);
		});
	}, 60_000);
	afterAll(() => w?.close());

	const servicesOf = (envId: string) =>
		w.db.select().from(service).where(eq(service.environmentId, envId));
	const last = async (serviceId: string) =>
		(
			await w.db
				.select()
				.from(deployment)
				.where(eq(deployment.serviceId, serviceId))
				.orderBy(desc(deployment.createdAt))
				.limit(1)
		)[0];

	test("only a body signed with the provider's secret deploys", async () => {
		const p = await w.project("owner", "Signed");
		// The provider belongs to one organization: nobody else builds with its token.
		const theirs = await w.project("outsider", "Borrowing");
		expect(
			(
				await w.as("outsider", "POST", `/environments/${theirs.env}/services`, {
					name: "web",
					spec: gitSpec(hub.id),
				})
			).status,
		).toBe(400);
		const id = await w.service("owner", p.env, "web", gitSpec(hub.id));
		const event = hub.pushed(sha(1));
		const count = () => w.db.$count(deployment, eq(deployment.serviceId, id));
		const unsigned = await w.call("POST", `/api/webhooks/git/${hub.id}`, {
			body: event,
			headers: { "x-github-event": "push" },
		});
		const statuses = {
			unsigned: unsigned.status,
			forged: (await hub.send("push", event, { secret: "guess" })).status,
			tampered: (await hub.send("push", event, { sent: hub.pushed(sha(2)) }))
				.status,
			unknown: (await hub.send("push", event, { to: "git-nowhere" })).status,
			unreadable: (await hub.send("push", { ref: 1 })).status,
		};
		expect(statuses).toEqual({
			unsigned: 401,
			forged: 401,
			tampered: 401,
			unknown: 404,
			unreadable: 400,
		});
		expect(await count()).toBe(0);
		const res = await hub.send("push", event);
		expect([res.status, res.json.outcome]).toEqual([200, "deployed"]);
		expect(await last(id)).toMatchObject({
			id: res.json.deployments[0],
			trigger: "git_push",
			status: "queued",
			commitSha: sha(1),
		});
		await w.ok("owner", "DELETE", `/projects/${p.id}`);
	});

	test("a push deploys the services that follow it, by their own rules, and no one else's", async () => {
		const p = await w.project("owner", "Rules");
		const add = (name: string, source = {}) =>
			w.service("owner", p.env, name, gitSpec(hub.id, source));
		const ids = {
			plain: await add("plain", { repository: "Acme/Shop" }),
			watched: await add("watched"),
			checks: await add("checks"),
			branch: await add("branch", { branch: "staging" }),
			repository: await add("repository", { repository: "acme/other" }),
			stopped: await add("stopped"),
			foreign: await w.service("outsider", await foreignEnv(), "theirs"),
		};
		await w.db
			.update(service)
			.set({ spec: gitSpec(hub.id) as never })
			.where(eq(service.id, ids.foreign));
		await w.ok("owner", "PUT", `/services/${ids.watched}/watch-paths`, {
			paths: ["api/**"],
		});
		const trigger = await w.ok(
			"owner",
			"GET",
			`/services/${ids.checks}/git-trigger`,
		);
		await w.ok("owner", "PUT", `/services/${ids.checks}/git-trigger`, {
			...trigger,
			waitForChecks: true,
		});
		await w.ok("owner", "POST", `/services/${ids.stopped}/stop`);

		queued.length = 0;
		const res = await hub.push(sha(3));
		const outcome: Record<string, string | undefined> = {};
		for (const [name, id] of Object.entries(ids))
			outcome[name] = (await last(id))?.status;
		expect(outcome).toEqual({
			plain: "queued",
			watched: "skipped",
			checks: "awaiting_checks",
			branch: undefined,
			repository: undefined,
			stopped: undefined,
			foreign: undefined,
		});
		// The worker hears of the one ready to run, not of the one waiting for CI.
		for (let i = 0; i < 100 && !queued.length; i++) await Bun.sleep(5);
		await Bun.sleep(20);
		expect(queued).toEqual([(await last(ids.plain))?.id ?? ""]);
		expect(res.json.skipped).toEqual([(await last(ids.watched))?.id]);
		expect((await last(ids.plain))?.reason).toBeNull();
		expect((await last(ids.watched))?.reason).toContain("watch");
		expect((await last(ids.checks))?.reason).toContain("checks");

		const skipped = await hub.push(sha(4), { message: "docs [skip ci]" });
		expect(skipped.json.deployments).toEqual([]);
		await hub.push(sha(5), { modified: ["api/x.ts"] });
		expect((await last(ids.watched))?.status).toBe("queued");
		await w.ok("owner", "DELETE", `/projects/${p.id}`);
	});
	const foreignEnv = async () =>
		(await w.project("outsider", `Theirs ${crypto.randomUUID()}`)).env;

	test("a pull request gets its own copy: fresh data, overridden secrets, nothing left after it closes", async () => {
		const p = await w.project("owner", "Previewed");
		const web = await w.service("owner", p.env, "web", gitSpec(hub.id), {
			mounts: [{ kind: "volume", target: "/data", name: "uploads" }],
		});
		await w.service("owner", p.env, "db", {
			kind: "database",
			engine: "postgres",
			version: "17",
			credentialsRef: "env",
			resources: {},
		});
		await w.ok("owner", "PUT", `/services/${web}/env-vars`, {
			variables: [
				{
					key: "PAY_KEY",
					value: "live-key",
					isSecret: true,
					isBuildTime: false,
				},
			],
		});
		await w.ok("owner", "POST", `/services/${web}/domains`, {
			hostname: "shop.example.com",
			port: 3000,
			https: true,
			cert: "auto",
		});
		const settings = {
			enabled: true,
			sourceEnvironmentId: p.env,
			services: ["web"],
			domainPattern: "pr-{number}.preview.example.com",
			variables: [{ key: "PAY_KEY", value: "test-key", secret: true }],
			maxPreviews: 1,
			ttlHours: 24,
		};
		const saved = await w.ok(
			"owner",
			"PUT",
			`/projects/${p.id}/previews`,
			settings,
		);
		const read = await w.ok("owner", "GET", `/projects/${p.id}/previews`);
		expect(JSON.stringify([saved, read])).not.toContain("test-key");
		const [stored] = await w.db
			.select()
			.from(project)
			.where(eq(project.id, p.id));
		expect(JSON.stringify(stored)).not.toContain("test-key");
		// Saved again as shown, without the value: the stored one stays.
		await w.ok("owner", "PUT", `/projects/${p.id}/previews`, read);
		const source = (await servicesOf(p.env)).map((s) => s.id).sort();
		const env = async (n: number) =>
			(
				await w.db
					.select()
					.from(environment)
					.where(
						and(
							eq(environment.projectId, p.id),
							eq(environment.slug, `pr-${n}`),
						),
					)
			)[0];

		const fork = await hub.pull(6, "opened", sha(6), "mallory/shop");
		expect([fork.json.outcome, await env(6)]).toEqual(["skipped", undefined]);

		const opened = await hub.pull(7, "opened", sha(7));
		expect(opened.json.outcome).toBe("deployed");
		const preview = await env(7);
		const copies = await servicesOf(preview?.id ?? "");
		expect(copies.map((s) => s.slug).sort()).toEqual(["db", "web"]);
		expect(copies.some((s) => source.includes(s.id))).toBe(false);
		const copy = copies.find((s) => s.slug === "web");
		expect(copy?.spec).toMatchObject({ source: { branch: "feature-7" } });
		expect(await last(copy?.id ?? "")).toMatchObject({ commitSha: sha(7) });
		const [vol] = await w.db
			.select()
			.from(mount)
			.where(eq(mount.serviceId, copy?.id ?? ""));
		expect(vol).toMatchObject({ target: "/data", volumeName: "uploads" });
		const keys = await w.db
			.select()
			.from(envVar)
			.where(
				and(
					eq(envVar.key, "PAY_KEY"),
					inArray(envVar.scopeId, [preview?.id ?? "", copy?.id ?? ""]),
				),
			);
		expect(
			await Promise.all(
				keys.map((v) => decrypt(w.deps.masterKey, v.valueEncrypted)),
			),
		).toEqual(["test-key"]);
		expect(hub.comments.at(-1)?.body).toContain(
			"https://pr-7.preview.example.com",
		);

		const more = await hub.pull(7, "synchronize", sha(8));
		expect(more.json.deployments).toHaveLength(1);
		expect((await env(7))?.id).toBe(preview?.id);
		expect((await hub.push(sha(8), { branch: "feature-7" })).json.outcome).toBe(
			"ignored",
		);
		const capped = await hub.pull(9, "opened", sha(9));
		expect([capped.json.outcome, await env(9)]).toEqual(["skipped", undefined]);

		expect((await hub.pull(7, "closed", sha(8))).json.outcome).toBe("removed");
		expect(await env(7)).toBeUndefined();
		expect(await servicesOf(preview?.id ?? "")).toEqual([]);
		expect((await servicesOf(p.env)).map((s) => s.id).sort()).toEqual(source);
		// An environment a person named `pr-10` is theirs: the event must not touch it.
		await w.ok("owner", "POST", `/projects/${p.id}/environments`, {
			name: "Mine",
			slug: "pr-10",
			kind: "custom",
		});
		await hub.pull(10, "opened", sha(10));
		await hub.pull(10, "closed", sha(10));
		expect((await env(10))?.name).toBe("Mine");
		await w.ok("owner", "DELETE", `/projects/${p.id}`);
	});

	test("a git stack follows its branch; a file it cannot run leaves it as it was", async () => {
		const p = await w.project("owner", "Stacked");
		const compose = (web: string, extra = "") =>
			`services:\n  web:\n    image: ${web}\n${extra}`;
		const file = "deploy/compose.yaml";
		const cache = "  cache:\n    image: redis:7\n";
		hub.files.set(`main:${file}`, compose("nginx:1.27", cache));
		const git = {
			gitProviderId: hub.id,
			repository: "acme/stack",
			branch: "main",
			composePath: file,
		};
		const { stackId } = await w.ok(
			"owner",
			"POST",
			`/environments/${p.env}/stacks/git`,
			{ name: "site", git },
		);
		const push = (n: number, yaml: string, branch?: string) => {
			hub.files.set(`${sha(n)}:${file}`, yaml);
			return hub.push(sha(n), { repo: "acme/stack", branch });
		};
		const images = async () =>
			Object.fromEntries(
				(await servicesOf(p.env)).map((s) => [
					s.slug,
					"source" in s.spec && s.spec.source.type === "image"
						? s.spec.source.image
						: s.spec.kind,
				]),
			);
		const before = await images();
		expect(Object.keys(before).sort()).toEqual(["cache", "web"]);
		await push(20, compose("nginx:9.9"), "dev");
		for (const refused of [
			"services:\n  web:\n    image: nginx:9.9\n    privileged: true\n",
			compose("nginx:9.9", "    volumes: ['/etc:/host']\n"),
		]) {
			const res = await push(21, refused);
			expect(res.json.deployments).toEqual([]);
			expect(res.json.reason).toContain("stack site");
		}
		expect(await images()).toEqual(before);
		expect(
			(await w.ok("owner", "GET", `/stacks/${stackId}`)).gitSyncError.commitSha,
		).toBe(sha(21));

		const res = await push(
			22,
			compose("nginx:1.29", "  api:\n    image: caddy:2\n"),
		);
		expect(res.json.outcome).toBe("deployed");
		expect(await images()).toEqual({ web: "nginx:1.29", api: "caddy:2" });
		expect(
			(
				await w.as("owner", "PUT", `/stacks/${stackId}/compose`, {
					composeYaml: compose("nginx:0"),
				})
			).status,
		).toBe(400);
	});

	test("a tag, or a commit whose checks are pending, deploys by the rules saved for it", async () => {
		// Gitea: LogiStack makes the webhook's secret itself.
		const { id: gitea } = await w.ok("owner", "POST", "/git-providers", {
			name: "Forgejo",
			provider: {
				kind: "gitea",
				baseUrl: "https://forgejo.example.com",
				token: "tok",
			},
		});
		const [row] = await w.db
			.select()
			.from(gitProvider)
			.where(eq(gitProvider.id, gitea));
		const { webhookSecret } = JSON.parse(
			await decrypt(w.deps.masterKey, row?.configEncrypted as string),
		);
		expect(webhookSecret.length).toBeGreaterThan(20);
		const deliver = async (event: string, body: object) =>
			w.call("POST", `/api/webhooks/git/${gitea}`, {
				body,
				headers: {
					"x-gitea-event": event,
					"x-gitea-signature": (
						await hmacSha256(webhookSecret, JSON.stringify(body))
					).toHex(),
				},
			});
		const p = await w.project("owner", "Released");
		const id = await w.service("owner", p.env, "web", gitSpec(gitea));
		const rules = {
			on: "tag",
			tagPattern: "v*.*.*",
			waitForChecks: true,
			checksTimeoutMinutes: 15,
		};
		await w.ok("owner", "PUT", `/services/${id}/git-trigger`, rules);
		const tag = (name: string) =>
			deliver("push", { ...hub.pushed(sha(30)), ref: `refs/tags/${name}` });

		expect((await tag("v1.2.3")).status).toBe(200);
		expect(await last(id)).toMatchObject({
			status: "awaiting_checks",
			gitRef: "v1.2.3",
			commitSha: sha(30),
		});
		const nightly = await tag("nightly");
		expect([nightly.status, nightly.json.reason]).toEqual([
			202,
			"Tag nightly does not match v*.*.*",
		]);
		const branch = await deliver("push", hub.pushed(sha(31)));
		expect([branch.status, branch.json.outcome]).toEqual([202, "ignored"]);
		expect((await deliver("ping", { zen: "hi" })).status).toBe(202);
		const [shown] = await w.ok("viewer", "GET", `/services/${id}/deployments`);
		expect(shown).toMatchObject({ id: nightly.json.skipped[0] });
		expect(shown.finishedAt).not.toBeNull();
		await w.ok("owner", "DELETE", `/projects/${p.id}`);
	});

	test("previews are only of services that follow a repository, in one comment kept up to date", async () => {
		const p = await w.project("owner", "Commented");
		await w.service("owner", p.env, "web", gitSpec(hub.id));
		const plain = await w.service("owner", p.env, "static");
		await w.db.insert(gitProvider).values({
			id: "rival-git",
			organizationId: w.B,
			kind: "github",
			name: "Theirs",
			configEncrypted: "sealed",
		});
		const theirs = { spec: gitSpec("rival-git") };
		expect(
			(await w.as("owner", "PATCH", `/services/${plain}`, theirs)).status,
		).toBe(400);
		expect(
			(
				await w.as("owner", "POST", `/environments/${p.env}/services`, {
					name: "x",
					...theirs,
				})
			).status,
		).toBe(400);
		const save = (extra: object) =>
			w.as("owner", "PUT", `/projects/${p.id}/previews`, {
				enabled: true,
				sourceEnvironmentId: p.env,
				domainPattern: null,
				...extra,
			});
		const variables = (...values: (string | null)[]) => ({
			services: ["web"],
			variables: values.map((value) => ({
				key: "TOKEN",
				...(value && { value }),
				secret: true,
			})),
		});
		for (const [bad, why] of [
			[{}, "follow at least one"],
			[{ services: ["static"] }, "static is not a service"],
			[{ stacks: ["web"] }, "web is not a stack"],
			[
				{ services: ["web"], sourceEnvironmentId: w.internal.env },
				"environment",
			],
			[
				{ services: ["web"], domainPattern: "pr-{number}.{wildcard}" },
				"custom wildcard",
			],
			[variables(null), "TOKEN needs a value"],
			[variables("1", "2"), "TOKEN is listed twice"],
		] as const) {
			const r = await save(bad);
			expect([r.status, r.text]).toEqual([400, expect.stringContaining(why)]);
		}
		const saved = await save({ services: ["web"] });
		expect([saved.status, saved.json.allowForks]).toEqual([200, false]);

		hub.comments.length = 0;
		await hub.pull(40, "opened", sha(40));
		await hub.pull(40, "synchronize", sha(41));
		await hub.pull(40, "closed", sha(41));
		expect(hub.comments[0]).toMatchObject({
			method: "POST",
			path: "/repos/acme/shop/issues/40/comments",
		});
		expect(hub.comments.length).toBeGreaterThan(2);
		for (const c of hub.comments.slice(1))
			expect(c).toMatchObject({
				method: "PATCH",
				path: "/repos/acme/shop/issues/comments/100",
			});
		expect(hub.comments.at(-1)?.body).toContain("removed");
		await w.ok("owner", "DELETE", `/projects/${p.id}`);
	});

	test("connecting a GitHub App: only the browser that started it finishes it, and its key is stored sealed", async () => {
		const start = await w.ok(
			"owner",
			"POST",
			"/git-providers/github/manifest",
			{
				name: "acme-logistack",
				organization: "acme",
			},
		);
		const { providerId, action, manifest } = start;
		const url = new URL(action);
		expect(url.origin + url.pathname).toBe(
			"https://github.com/organizations/acme/settings/apps/new",
		);
		expect(manifest).toMatchObject({
			hook_attributes: {
				url: `https://ls.example.com/api/webhooks/git/${providerId}`,
			},
			redirect_url: "https://ls.example.com/api/git-providers/github/callback",
			default_permissions: { statuses: "write", contents: "read" },
		});
		const state = encodeURIComponent(url.searchParams.get("state") as string);

		const { privateKey, publicKey } = generateKeyPairSync("rsa", {
			modulusLength: 2048,
		});
		// Until GitHub is done with it, it is listed as unfinished and not used.
		const listed = async () =>
			(await w.ok("owner", "GET", "/git-providers")).find(
				(g: { id: string }) => g.id === providerId,
			);
		expect(await listed()).toMatchObject({
			state: "pending",
			message: "The app was never created on GitHub",
			repoCount: null,
		});
		expect(
			await w.ok("owner", "POST", `/git-providers/${providerId}/test`),
		).toMatchObject({ ok: false, message: "The app isn't installed yet" });
		const others = outside.get("api.github.com");
		outside.set("api.github.com", (req) => {
			const { pathname } = new URL(req.url);
			if (pathname.endsWith("/app-manifests/code-123/conversions"))
				return Response.json({
					id: 4242,
					slug: "acme-logistack",
					pem: privateKey.export({ type: "pkcs8", format: "pem" }),
					webhook_secret: "whsec",
					client_id: "Iv1.abc",
					client_secret: "cs",
					html_url: "https://github.com/apps/acme-logistack",
				});
			if (pathname.endsWith("/access_tokens"))
				return Response.json({
					token: "ghs_test",
					expires_at: new Date(Date.now() + 3_600_000).toISOString(),
				});
			if (pathname === "/app/installations/777") {
				// GitHub answers only the app itself.
				const [head, body, mac] = (req.headers.get("authorization") ?? "")
					.replace(/^Bearer /i, "")
					.split(".");
				const own = verify(
					"sha256",
					Buffer.from(`${head}.${body}`),
					publicKey,
					Buffer.from(mac ?? "", "base64url"),
				);
				return Response.json({ id: 777 }, { status: own ? 200 : 401 });
			}
			return Response.json({
				total_count: 1,
				repositories: [
					{ full_name: "acme/shop", private: true, default_branch: "main" },
				],
			});
		});
		try {
			const visit = (step: string, who: "owner" | "outsider" = "owner") =>
				w.as(who, "GET", `/git-providers/github/${step}`);
			const callback = (s: string) => `callback?code=code-123&state=${s}`;
			expect((await visit(callback(`${providerId}.wrong`))).status).toBe(403);
			expect(
				(await visit(callback(state), "outsider")).status,
			).toBeGreaterThanOrEqual(400);
			const back = await visit(callback(state));
			expect([back.status, back.headers.get("location")]).toEqual([
				302,
				`/integrations/git/new?kind=github&provider=${providerId}&step=install`,
			]);
			const setup = await visit(
				`setup?installation_id=777&setup_action=install&state=${state}`,
			);
			expect(setup.headers.get("location")).toContain("step=test");
			expect(await listed()).toMatchObject({
				state: "connected",
				repoCount: 1,
			});
			const [row] = await w.db
				.select()
				.from(gitProvider)
				.where(eq(gitProvider.id, providerId));
			expect(JSON.stringify(row)).not.toContain("PRIVATE KEY");
			expect(
				JSON.parse(
					await decrypt(w.deps.masterKey, row?.configEncrypted as string),
				),
			).toMatchObject({
				appId: "4242",
				installationId: "777",
				webhookSecret: "whsec",
			});
			const remove = (who: "owner" | "outsider") =>
				w.as(who, "DELETE", `/git-providers/${providerId}`);
			const before = await w.db.$count(gitProvider);
			expect((await remove("outsider")).status).toBe(404);
			expect((await remove("owner")).status).toBe(204);
			expect(await w.db.$count(gitProvider)).toBe(before - 1);
		} finally {
			if (others) outside.set("api.github.com", others);
		}
	});
});
