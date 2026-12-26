import { describe, expect, test } from "bun:test";
import {
	createHmac,
	createPublicKey,
	generateKeyPairSync,
	verify,
} from "node:crypto";
import {
	buildGitHubAppManifest,
	exchangeGitHubManifestCode,
	type GitProvider,
	gitProviders,
	instantiate,
	ProviderError,
	type PullRequestEvent,
	type PushEvent,
	pointGitHubAppHook,
	WebhookRejectedError,
} from "../src/index.ts";
import * as fx from "./fixtures/git.ts";
import { type Call, json, mockFetch } from "./helpers.ts";

const SECRET = "whsec_0123456789";
const { privateKey: appKey, publicKey: appPublicKey } = generateKeyPairSync(
	"rsa",
	{
		modulusLength: 2048,
		// The format GitHub hands out.
		privateKeyEncoding: { type: "pkcs1", format: "pem" },
		publicKeyEncoding: { type: "spki", format: "pem" },
	},
);

type Kind = "github" | "gitlab" | "gitea" | "bitbucket";
const configs = {
	github: {
		appId: "123",
		privateKey: appKey,
		webhookSecret: SECRET,
		installationId: "456",
	},
	gitlab: {
		baseUrl: "https://gitlab.acme.dev/",
		token: "glpat-x",
		webhookSecret: SECRET,
	},
	gitea: {
		baseUrl: "https://gitea.acme.dev/",
		token: "tea",
		webhookSecret: SECRET,
	},
	bitbucket: { workspace: "team", accessToken: "bbt", webhookSecret: SECRET },
};
const provider = (kind: Kind, deps = mockFetch()): GitProvider =>
	instantiate(gitProviders[kind], configs[kind], deps);

// node:crypto signs here, so the verifier is not checked against itself.
const hmac = (raw: string, key: string) =>
	createHmac("sha256", key).update(raw).digest("hex");

/** The headers `kind` sends with `raw`: [event header, signature header, signature]. */
const signing = {
	github: (raw: string, key: string) =>
		[
			"x-github-event",
			"x-hub-signature-256",
			`sha256=${hmac(raw, key)}`,
		] as const,
	gitlab: (_raw: string, key: string) =>
		["x-gitlab-event", "x-gitlab-token", key] as const,
	gitea: (raw: string, key: string) =>
		["x-gitea-event", "x-gitea-signature", hmac(raw, key)] as const,
	bitbucket: (raw: string, key: string) =>
		["x-event-key", "x-hub-signature", `sha256=${hmac(raw, key)}`] as const,
};

function delivery(kind: Kind, event: string, body: unknown, key = SECRET) {
	const raw = JSON.stringify(body);
	const [eventHeader, signatureHeader, signature] = signing[kind](raw, key);
	return {
		raw,
		signatureHeader,
		headers: new Headers({
			[eventHeader]: event,
			[signatureHeader]: signature,
		}),
	};
}

async function deliver(kind: Kind, event: string, body: unknown) {
	const d = delivery(kind, event, body);
	return provider(kind).verifyWebhook(d.headers, d.raw);
}
const pushed = async (kind: Kind, event: string, body: unknown) =>
	(await deliver(kind, event, body)) as PushEvent;
const pull = async (kind: Kind, event: string, body: unknown) =>
	(await deliver(kind, event, body)) as PullRequestEvent;

const rejection = (p: Promise<unknown>) =>
	p.then(
		() => "accepted",
		(e) => (e instanceof WebhookRejectedError ? e.reason : `threw ${e}`),
	);

const gitlabMr = (attributes: object) => ({
	...fx.gitlabMergeRequest,
	object_attributes: {
		...fx.gitlabMergeRequest.object_attributes,
		...attributes,
	},
});
const githubPr = (over: object, pr: object = {}) => ({
	...fx.githubPullRequest,
	...over,
	pull_request: { ...fx.githubPullRequest.pull_request, ...pr },
});
const bitbucketPr = (pr: object) => ({
	...fx.bitbucketPullRequest,
	pullrequest: { ...fx.bitbucketPullRequest.pullrequest, ...pr },
});

describe("webhooks", () => {
	test.each([
		["github", "push", fx.githubPush],
		["gitlab", "Push Hook", fx.gitlabPush],
		["gitea", "push", fx.giteaPush],
		["bitbucket", "repo:push", fx.bitbucketPush],
	] as const)(
		"%s: only a delivery signed with our secret is accepted",
		async (kind, event, body) => {
			const p = provider(kind);
			const good = delivery(kind, event, body);
			expect(await rejection(p.verifyWebhook(good.headers, good.raw))).toBe(
				"accepted",
			);
			// GitLab sends the secret itself and signs nothing, so a changed body cannot be told apart.
			if (kind !== "gitlab")
				expect(
					await rejection(
						p.verifyWebhook(good.headers, good.raw.replace('"', ' "')),
					),
				).toBe("invalid_signature");
			const forged = delivery(kind, event, body, "another secret");
			expect(await rejection(p.verifyWebhook(forged.headers, forged.raw))).toBe(
				"invalid_signature",
			);
			good.headers.delete(good.signatureHeader);
			expect(await rejection(p.verifyWebhook(good.headers, good.raw))).toBe(
				"missing_signature",
			);
		},
	);

	test("Forgejo signs under its own header names", async () => {
		const raw = JSON.stringify(fx.giteaPullRequest);
		const headers = (signature: string) =>
			new Headers({
				"x-forgejo-event": "pull_request",
				"x-forgejo-signature": signature,
			});
		const gitea = provider("gitea");
		expect(
			await gitea.verifyWebhook(headers(hmac(raw, SECRET)), raw),
		).toMatchObject({ kind: "pull_request", repo: "gitea/webhooks" });
		expect(
			await rejection(gitea.verifyWebhook(headers(hmac(raw, "other")), raw)),
		).toBe("invalid_signature");
	});

	test("a provider that cannot verify rejects everything", async () => {
		const raw = JSON.stringify(fx.bitbucketPush);
		const unsigned = instantiate(gitProviders.bitbucket, {
			workspace: "team",
			accessToken: "t",
		});
		const ssh = instantiate(gitProviders.generic, {
			repoUrl: "git@host:a/b.git",
			sshKeyId: "ssh_1",
		});
		for (const p of [unsigned, ssh])
			expect(
				await rejection(
					p.verifyWebhook(new Headers({ "x-event-key": "repo:push" }), raw),
				),
			).toBe("not_configured");
	});

	test("a push names its repository, branch, head commit and changed files", async () => {
		expect(await deliver("github", "push", fx.githubPush)).toEqual({
			kind: "push",
			repo: "Codertocat/Hello-World",
			ref: { kind: "branch", name: "main" },
			commitSha: fx.githubPush.after,
			commitMessage: "Update README.md",
			author: "Codertocat",
			changedPaths: ["README.md", "apps/web/new.ts"],
			commits: [
				{
					sha: fx.githubPush.after,
					message: "Update README.md",
					url: fx.githubPush.commits[0]?.url as string,
					author: "Codertocat",
				},
			],
			defaultBranch: "main",
		});
		const gitlab = await pushed("gitlab", "Push Hook", fx.gitlabPush);
		expect(gitlab).toMatchObject({
			repo: "mike/diaspora",
			ref: { kind: "branch", name: "master" },
			commitSha: fx.gitlabPush.after,
			commitMessage: "fixed readme",
			author: "GitLab dev user",
			// Added, modified and removed files, over every commit of the push.
			changedPaths: [
				"CHANGELOG",
				"README.md",
				"app/controller/application.rb",
				"old.txt",
			],
		});
		expect(gitlab.commits?.map((c) => c.sha)).toEqual(
			fx.gitlabPush.commits.map((c) => c.id),
		);
		expect(await deliver("gitea", "push", fx.giteaPush)).toMatchObject({
			repo: "gitea/webhooks",
			ref: { kind: "branch", name: "develop" },
			commitSha: fx.giteaPush.after,
			changedPaths: ["services/web/index.ts"],
		});
		expect(
			await deliver("bitbucket", "repo:push", fx.bitbucketPush),
		).toMatchObject({
			repo: "team/repo",
			ref: { kind: "branch", name: "main" },
			commitSha: "709d658dc5b6d6afcd46049c2f332ee3f515a67d",
			author: "Emma",
		});
	});

	test("changed files are unknown when the provider cut the list or sends none", async () => {
		const many = Array.from({ length: 20 }, () => fx.githubPush.commits[0]);
		expect(
			(await pushed("github", "push", { ...fx.githubPush, commits: many }))
				.changedPaths,
		).toBeUndefined();
		expect(
			(
				await pushed("gitlab", "Push Hook", {
					...fx.gitlabPush,
					total_commits_count: 21,
				})
			).changedPaths,
		).toBeUndefined();
		expect(
			(await pushed("bitbucket", "repo:push", fx.bitbucketPush)).changedPaths,
		).toBeUndefined();
	});

	test("a tag deploys the commit it points at, a release its tag", async () => {
		const tag = { kind: "tag" };
		expect(await deliver("github", "push", fx.githubTagPush)).toMatchObject({
			ref: { ...tag, name: "v1.4.0" },
			// Not `after`, which is the annotated tag object.
			commitSha: fx.githubTagPush.head_commit.id,
			changedPaths: undefined,
		});
		expect(
			await deliver("gitlab", "Tag Push Hook", fx.gitlabTagPush),
		).toMatchObject({
			ref: { ...tag, name: "v1.0.0" },
			commitSha: fx.gitlabTagPush.checkout_sha,
		});
		expect(await deliver("gitea", "push", fx.giteaTagPush)).toMatchObject({
			ref: { ...tag, name: "v2.0.0" },
		});
		expect(
			await deliver("bitbucket", "repo:push", fx.bitbucketTagPush),
		).toMatchObject({
			ref: { ...tag, name: "v3.1.0" },
			commitMessage: "Bump to 3.1.0 [ci skip]\n",
		});

		const release = { kind: "release" };
		expect(await deliver("github", "release", fx.githubRelease)).toMatchObject({
			ref: { ...release, name: "v1.4.0" },
			commitMessage: "1.4.0",
		});
		expect(await deliver("gitea", "release", fx.giteaRelease)).toMatchObject({
			ref: { ...release, name: "v2.0.0-rc.1" },
		});
		expect(
			await deliver("gitlab", "Release Hook", fx.gitlabRelease),
		).toMatchObject({
			ref: { ...release, name: "v1.1" },
			commitSha: fx.gitlabRelease.commit.id,
			commitMessage: "Release v1.1 [skip deploy]",
		});
	});

	test("deletions, drafts and events nobody deploys are ignored", async () => {
		const gone = "0".repeat(40);
		const ignored: [Kind, string, unknown][] = [
			["github", "ping", { zen: "hi" }],
			["github", "push", { ...fx.githubPush, ref: "refs/notes/commits" }],
			["github", "push", { ...fx.githubPush, deleted: true }],
			["gitea", "push", { ...fx.giteaPush, after: gone }],
			["gitlab", "Push Hook", { ...fx.gitlabPush, after: gone }],
			[
				"gitlab",
				"Tag Push Hook",
				{ ...fx.gitlabTagPush, after: gone, checkout_sha: null },
			],
			[
				"bitbucket",
				"repo:push",
				{ ...fx.bitbucketPush, push: { changes: [{ new: null }] } },
			],
			["github", "release", { ...fx.githubRelease, action: "created" }],
			["gitlab", "Release Hook", { ...fx.gitlabRelease, action: "update" }],
			["github", "pull_request", githubPr({ action: "labeled" })],
			// An edited title: `oldrev` comes only with new commits.
			["gitlab", "Merge Request Hook", gitlabMr({ oldrev: undefined })],
		];
		for (const [kind, event, body] of ignored)
			expect([kind, event, await deliver(kind, event, body)]).toEqual([
				kind,
				event,
				null,
			]);
	});

	test("a pull request names its base, head commit and action", async () => {
		expect(
			await deliver("github", "pull_request", fx.githubPullRequest),
		).toEqual({
			kind: "pull_request",
			repo: "Codertocat/Hello-World",
			branch: "master",
			commitSha: fx.githubPullRequest.pull_request.head.sha,
			commitMessage: "Update the README with new information.",
			author: "Codertocat",
			pr: {
				number: 2,
				action: "updated",
				headBranch: "changes",
				fromFork: false,
				url: "https://github.com/Codertocat/Hello-World/pull/2",
				body: "This is a pretty simple change that we need to pull into master.",
				merged: false,
				state: "open",
			},
		});
		expect(
			await deliver("gitlab", "Merge Request Hook", fx.gitlabMergeRequest),
		).toMatchObject({
			repo: "gitlabhq/gitlab-test",
			branch: "master",
			commitSha: fx.gitlabPush.after,
			pr: { number: 1, action: "updated", headBranch: "ms-viewport" },
		});
		expect(
			await deliver("gitea", "pull_request", fx.giteaPullRequest),
		).toMatchObject({
			branch: "main",
			commitSha: fx.giteaPullRequest.pull_request.head.sha,
			pr: { number: 7, action: "updated", headBranch: "feature/preview" },
		});
		expect(
			await deliver(
				"bitbucket",
				"pullrequest:created",
				fx.bitbucketPullRequest,
			),
		).toMatchObject({
			branch: "main",
			commitSha: "d3fe0e9a7c4b",
			pr: { number: 12, action: "opened", headBranch: "feature/x" },
		});
	});

	test("every way a pull request ends closes its preview", async () => {
		const closed = async (kind: Kind, event: string, body: unknown) => {
			const { pr } = await pull(kind, event, body);
			return `${pr.action} ${pr.state} ${pr.merged}`;
		};
		const merged = "closed merged true";
		const refused = "closed closed false";
		const shut = { state: "closed" };
		expect(
			await closed(
				"github",
				"pull_request",
				githubPr({ action: "closed" }, { ...shut, merged: true }),
			),
		).toEqual(merged);
		expect(
			await closed(
				"github",
				"pull_request",
				githubPr({ action: "closed" }, shut),
			),
		).toEqual(refused);
		const mr = "Merge Request Hook";
		expect(
			await closed(
				"gitlab",
				mr,
				gitlabMr({ action: "merge", state: "merged" }),
			),
		).toEqual(merged);
		expect(
			await closed(
				"gitlab",
				mr,
				gitlabMr({ action: "close", state: "closed" }),
			),
		).toEqual(refused);
		expect(
			await closed(
				"bitbucket",
				"pullrequest:fulfilled",
				bitbucketPr({ state: "MERGED" }),
			),
		).toEqual(merged);
		expect(
			await closed(
				"bitbucket",
				"pullrequest:rejected",
				bitbucketPr({ state: "DECLINED" }),
			),
		).toEqual(refused);
	});

	test("a pull request from a fork, or from an unknown repository, says so", async () => {
		const github = async (repo: unknown) =>
			(
				await pull(
					"github",
					"pull_request",
					githubPr(
						{},
						{ head: { ...fx.githubPullRequest.pull_request.head, repo } },
					),
				)
			).pr.fromFork;
		expect(await github({ full_name: "mallory/Hello-World" })).toBe(true);
		expect(await github(null)).toBe(true);
		expect(await github({ full_name: "codertocat/hello-world" })).toBe(false);

		const gitlab = async (source_project_id?: number) =>
			(
				await pull(
					"gitlab",
					"Merge Request Hook",
					gitlabMr({ source_project_id }),
				)
			).pr.fromFork;
		expect(await gitlab(1)).toBe(false);
		expect(await gitlab(99)).toBe(true);
		expect(await gitlab(undefined)).toBe(true);

		const bitbucket = async (repository: unknown) =>
			(
				await pull(
					"bitbucket",
					"pullrequest:updated",
					bitbucketPr({
						source: {
							...fx.bitbucketPullRequest.pullrequest.source,
							repository,
						},
					}),
				)
			).pr.fromFork;
		expect(await bitbucket({ full_name: "team/repo" })).toBe(false);
		expect(await bitbucket({ full_name: "mallory/repo" })).toBe(true);
		expect(await bitbucket(null)).toBe(true);
	});
});

/** GitHub's API: mints installation tokens and answers everything else through `handler`. */
const githubApi = (
	handler: (path: string, call: Call) => Response,
	lifetimeMs = 3_600_000,
) => {
	let minted = 0;
	return mockFetch((c) => {
		const path = new URL(c.url).pathname;
		if (path === "/app/installations/456/access_tokens")
			return Response.json({
				token: `ghs_${++minted}`,
				expires_at: new Date(Date.now() + lifetimeMs).toISOString(),
			});
		return handler(path, c);
	});
};

describe("commit checks hold a deployment back", () => {
	test("github reads commit statuses and check runs, without LogiStack's own", async () => {
		const answer = async (statuses: object[], check_runs: object[]) => {
			const api = githubApi((path) =>
				path === "/repos/acme/api/commits/v1.0%2Frc/status"
					? Response.json({ statuses })
					: path === "/repos/acme/api/commits/v1.0%2Frc/check-runs"
						? Response.json({ check_runs })
						: new Response("unexpected", { status: 500 }),
			);
			return provider("github", api).commitChecks("acme/api", "v1.0/rc");
		};
		const status = (context: string, state: string) => ({ context, state });
		const run = (name: string, conclusion: string | null) => ({
			name,
			status: conclusion ? "completed" : "in_progress",
			conclusion,
		});
		const own = status("LogiStack", "failure");
		expect(
			await answer(
				[status("ci", "success"), own],
				[run("docs", "skipped"), run("build", "success"), run("n", "neutral")],
			),
		).toEqual({ state: "success", failed: [], pending: [] });
		expect(
			await answer([status("ci", "success"), own], [run("e2e", null)]),
		).toEqual({ state: "pending", failed: [], pending: ["e2e"] });
		expect(
			await answer(
				[status("ci", "error"), status("slow", "pending")],
				[run("e2e", "timed_out")],
			),
		).toEqual({ state: "failure", failed: ["ci", "e2e"], pending: ["slow"] });
		// Not "success": the CI may simply not have reported yet.
		expect((await answer([own], [])).state).toBe("none");
	});

	test("gitlab: allowed failures and manual jobs pass, canceled ones do not", async () => {
		const m = mockFetch(() =>
			Response.json([
				{ name: "test", status: "success" },
				{ name: "flaky", status: "failed", allow_failure: true },
				{ name: "deploy-docs", status: "manual" },
				{ name: "lint", status: "failed" },
				{ name: "e2e", status: "canceled" },
				{ name: "build", status: "running" },
			]),
		);
		expect(await provider("gitlab", m).commitChecks("g/p", "abc")).toEqual({
			state: "failure",
			failed: ["lint", "e2e"],
			pending: ["build"],
		});
		expect(m.calls[0]?.url).toStartWith(
			"https://gitlab.acme.dev/api/v4/projects/g%2Fp/repository/commits/abc/statuses?",
		);
	});

	test("gitea: warnings pass, errors do not", async () => {
		const checks = (statuses: unknown) =>
			provider(
				"gitea",
				mockFetch(() => Response.json({ statuses })),
			).commitChecks("o/r", "abc");
		const warning = { context: "audit", status: "warning" };
		expect((await checks([warning])).state).toBe("success");
		expect(
			await checks([warning, { context: "build", status: "error" }]),
		).toEqual({ state: "failure", failed: ["build"], pending: [] });
		expect((await checks(null)).state).toBe("none");
	});

	test("bitbucket: a stopped build fails", async () => {
		const m = mockFetch(() =>
			Response.json({
				values: [
					{ key: "p1", name: "Pipeline #1", state: "STOPPED" },
					{ key: "p2", state: "INPROGRESS" },
				],
			}),
		);
		expect(
			await provider("bitbucket", m).commitChecks("team/repo", "abc"),
		).toEqual({
			state: "failure",
			failed: ["Pipeline #1"],
			pending: ["p2"],
		});
	});
});

describe("GitHub App", () => {
	const jwtOf = (c: Call | undefined) => {
		const [h = "", p = "", s = ""] = (c?.headers.authorization ?? "")
			.replace("Bearer ", "")
			.split(".");
		return {
			valid: verify(
				"sha256",
				Buffer.from(`${h}.${p}`),
				createPublicKey(appPublicKey),
				Buffer.from(s, "base64url"),
			),
			claims: JSON.parse(Buffer.from(p, "base64url").toString()),
		};
	};

	test("the manifest asks for exactly the permissions LogiStack uses", () => {
		const m = buildGitHubAppManifest({
			name: "LogiStack acme",
			url: "https://ls.acme.dev",
			webhookUrl: "https://ls.acme.dev/api/webhooks/github",
			redirectUrl: "https://ls.acme.dev/setup/github/callback",
		});
		expect(m).toMatchObject({
			hook_attributes: {
				url: "https://ls.acme.dev/api/webhooks/github",
				active: true,
			},
			redirect_url: "https://ls.acme.dev/setup/github/callback",
			public: false,
		});
		expect(m.default_permissions).toEqual({
			contents: "read",
			metadata: "read",
			pull_requests: "write",
			statuses: "write",
			checks: "read",
		});
		expect(m.default_events).toEqual(["push", "pull_request", "release"]);
	});

	test("the setup code becomes the app's credentials", async () => {
		const m = mockFetch(() =>
			Response.json({
				id: 42,
				slug: "logistack-acme",
				pem: appKey,
				webhook_secret: "ws",
				client_id: "Iv1.x",
				client_secret: "cs",
				html_url: "https://github.com/apps/logistack-acme",
			}),
		);
		expect(await exchangeGitHubManifestCode("abc123", m)).toEqual({
			appId: "42",
			slug: "logistack-acme",
			privateKey: appKey,
			webhookSecret: "ws",
			clientId: "Iv1.x",
			clientSecret: "cs",
			htmlUrl: "https://github.com/apps/logistack-acme",
		});
		expect(`${m.calls[0]?.method} ${m.calls[0]?.url}`).toBe(
			"POST https://api.github.com/app-manifests/abc123/conversions",
		);
	});

	test("a signed app token buys one installation token, used until it nears its end", async () => {
		const repos = () =>
			Response.json({
				total_count: 1,
				repositories: [
					{ full_name: "acme/api", private: true, default_branch: "main" },
				],
			});
		const api = githubApi(repos);
		const gh = provider("github", api);
		expect(await gh.listRepos()).toEqual([
			{ fullName: "acme/api", private: true, defaultBranch: "main" },
		]);
		expect(await gh.getCloneUrl("acme/api")).toBe(
			"https://x-access-token:ghs_1@github.com/acme/api.git",
		);
		expect(api.calls.map((c) => c.headers.authorization)).toEqual([
			expect.any(String),
			"Bearer ghs_1",
		]);
		const { valid, claims } = jwtOf(api.calls[0]);
		expect(valid).toBe(true);
		expect(claims.iss).toBe("123");
		// GitHub refuses more than ten minutes, and a clock that runs ahead of its own.
		expect(claims.exp - claims.iat).toBeLessThanOrEqual(600);
		expect(claims.iat).toBeLessThan(Date.now() / 1000 - 30);

		const expiring = provider("github", githubApi(repos, 60_000));
		await expiring.listRepos();
		expect(await expiring.getCloneUrl("acme/api")).toContain(":ghs_2@");
	});

	test("a pull request comment is edited in place, posted again once deleted", async () => {
		const api = githubApi((path) =>
			path === "/repos/acme/api/issues/comments/11"
				? Response.json({ id: 11 })
				: path === "/repos/acme/api/issues/comments/12"
					? new Response("Not Found", { status: 404 })
					: path === "/repos/acme/api/issues/4/comments"
						? Response.json({ id: 13 })
						: new Response("no", { status: 403 }),
		);
		const comment = (id?: string) =>
			provider("github", api).commentOnPullRequest?.("acme/api", 4, "hi", id);
		expect(await comment()).toBe("13");
		expect(json(api.calls.at(-1) as Call)).toEqual({ body: "hi" });
		expect(await comment("11")).toBe("11");
		expect(api.calls.at(-1)?.method).toBe("PATCH");
		expect(await comment("12")).toBe("13");
		await expect(comment("99")).rejects.toThrow("HTTP 403");
	});

	test("moving the webhook here keeps the app's secret and TLS checks", async () => {
		const m = mockFetch();
		const url = "https://ls.example.com/api/webhooks/git/git_1";
		await pointGitHubAppHook(configs.github, url, m);
		const [call] = m.calls;
		expect(`${call?.method} ${call?.url}`).toBe(
			"PATCH https://api.github.com/app/hook/config",
		);
		expect(jwtOf(call).valid).toBe(true);
		expect(json(call as Call)).toEqual({
			url,
			content_type: "json",
			insecure_ssl: "0",
			secret: SECRET,
		});
		const refused = mockFetch(() => new Response("no", { status: 401 }));
		await expect(
			pointGitHubAppHook(configs.github, url, refused),
		).rejects.toThrow("HTTP 401");
	});
});

describe("repositories", () => {
	/** `total` items served in pages of `size`, as `item(n)`. */
	const page = <T>(
		c: Call,
		total: number,
		size: number,
		item: (n: number) => T,
	) => {
		const n = Number(new URL(c.url).searchParams.get("page") ?? 1);
		const all = Array.from({ length: total }, (_, i) => item(i));
		return {
			items: all.slice((n - 1) * size, n * size),
			next: n * size < total ? n + 1 : undefined,
		};
	};

	test("every page of repositories and branches is read", async () => {
		const branch = (n: number) => ({ name: `b${n}` });
		const github = githubApi((path, c) =>
			path === "/installation/repositories"
				? Response.json({
						total_count: 150,
						repositories: page(c, 150, 100, (n) => ({
							full_name: `acme/r${n}`,
							private: false,
						})).items,
					})
				: Response.json(page(c, 150, 100, branch).items),
		);
		expect(await provider("github", github).listRepos()).toHaveLength(150);
		expect(
			await provider("github", github).listBranches("acme/a"),
		).toHaveLength(150);

		const gitlab = mockFetch((c) => {
			const { items, next } = page(c, 150, 100, (n) => ({
				path_with_namespace: `grp/r${n}`,
				visibility: n ? "public" : "internal",
				default_branch: "main",
			}));
			return Response.json(items, {
				headers: { "x-next-page": String(next ?? "") },
			});
		});
		const projects = await provider("gitlab", gitlab).listRepos();
		expect(projects).toHaveLength(150);
		expect(projects.slice(0, 2).map((r) => r.private)).toEqual([true, false]);
		expect(gitlab.calls[0]?.headers["private-token"]).toBe("glpat-x");

		const gitea = mockFetch((c) =>
			Response.json(page(c, 75, 50, branch).items),
		);
		expect(await provider("gitea", gitea).listBranches("o/r")).toHaveLength(75);
		expect(gitea.calls[0]?.headers.authorization).toBe("token tea");
	});

	test("bitbucket's next link is followed only on its own API", async () => {
		const m = mockFetch((c) =>
			Response.json({
				values: [{ full_name: `team/${m.calls.length}`, is_private: true }],
				next: c.url.includes("page=2")
					? "https://evil.example/steal"
					: "https://api.bitbucket.org/2.0/repositories/team?page=2",
			}),
		);
		expect(await provider("bitbucket", m).listRepos()).toHaveLength(2);
		expect(m.calls).toHaveLength(2);
	});

	test("clone URLs carry the token for the right host", async () => {
		expect(await provider("gitlab").getCloneUrl("grp/sub/app")).toBe(
			"https://oauth2:glpat-x@gitlab.acme.dev/grp/sub/app.git",
		);
		expect(await provider("gitea").getCloneUrl("acme/app")).toBe(
			"https://oauth2:tea@gitea.acme.dev/acme/app.git",
		);
		expect(await provider("bitbucket").getCloneUrl("team/app")).toBe(
			"https://x-token-auth:bbt@bitbucket.org/team/app.git",
		);
	});

	test("a file is read at the asked ref", async () => {
		const files: [Kind, string, string][] = [
			[
				"github",
				"acme/app",
				"https://api.github.com/repos/acme/app/contents/deploy/compose.yml?ref=feat%2Fx",
			],
			[
				"gitlab",
				"grp/sub/app",
				"https://gitlab.acme.dev/api/v4/projects/grp%2Fsub%2Fapp/repository/files/deploy%2Fcompose.yml/raw?ref=feat%2Fx",
			],
			[
				"gitea",
				"acme/app",
				"https://gitea.acme.dev/api/v1/repos/acme/app/raw/deploy/compose.yml?ref=feat%2Fx",
			],
			[
				"bitbucket",
				"team/app",
				"https://api.bitbucket.org/2.0/repositories/team/app/src/feat%2Fx/deploy/compose.yml",
			],
		];
		for (const [kind, repo, url] of files) {
			const api = githubApi(() => new Response("services: {}\n"));
			expect(
				await provider(kind, api).readFile(
					repo,
					"feat/x",
					"./deploy/compose.yml",
				),
			).toBe("services: {}\n");
			expect(api.calls.at(-1)?.url).toBe(url);
		}
	});

	test("neither a file path nor a repository name escapes its API path", async () => {
		for (const kind of ["github", "gitlab", "gitea", "bitbucket"] as const) {
			const m = mockFetch();
			for (const path of ["../secrets", "a/../../b", "", "a//b"])
				await expect(
					provider(kind, m).readFile("acme/app", "main", path),
				).rejects.toThrow(ProviderError);
			// GitLab's nested groups have no fixed depth: the whole name is one encoded segment.
			if (kind !== "gitlab")
				for (const repo of ["../etc", "acme/..", "a/b/c", "acme/api?x=1", "a"])
					await expect(provider(kind, m).listBranches(repo)).rejects.toThrow(
						ProviderError,
					);
			expect(m.calls).toEqual([]);
		}
	});

	test("a plain SSH repository takes SSH URLs only and clones what was configured", async () => {
		const parses = (repoUrl: string) =>
			gitProviders.generic.configSchema.safeParse({
				repoUrl,
				sshKeyId: "ssh_1",
			}).success;
		expect(parses("git@github.com:acme/api.git")).toBe(true);
		expect(parses("ssh://git@git.acme.dev:2222/acme/api.git")).toBe(true);
		for (const bad of ["https://github.com/acme/api.git", "git@host:"])
			expect(parses(bad)).toBe(false);
		const ssh = instantiate(gitProviders.generic, {
			repoUrl: "git@host:a/b.git",
			sshKeyId: "ssh_1",
		});
		expect(await ssh.getCloneUrl("ignored")).toBe("git@host:a/b.git");
	});
});
