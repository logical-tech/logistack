import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readdirSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { ApplicationSpec } from "@logistack/contracts";
import { instanceSettings } from "@logistack/db";
import { buildPlan, clone } from "../src/build.ts";
import {
	binfmtSpec,
	dockerConfig,
	parseWorkerPlatforms,
} from "../src/build-platforms.ts";
import {
	deploymentContext,
	type GitAuth,
	type ServiceContext,
} from "../src/load.ts";
import { hasDocker, type TestWorker, testWorker } from "./harness.ts";

const TOKEN = "ghs_very-secret";

describe.skipIf(!hasDocker)("source checkouts", () => {
	let t: TestWorker;
	let repo: string;
	const git = (...args: string[]) => {
		const identity = ["-c", "user.email=t@example.com", "-c", "user.name=t"];
		const p = Bun.spawnSync(["git", "-C", repo, ...identity, ...args]);
		if (p.exitCode) throw new Error(p.stderr.toString());
		return p.stdout.toString().trim();
	};
	const commit = (message: string) => {
		git("add", "-A");
		git("commit", "-q", "-m", message);
		return git("rev-parse", "HEAD");
	};
	const checkout = (
		o: {
			ref?: string;
			sha?: string;
			auth?: GitAuth;
			url?: string;
			deploymentId?: string;
		} = {},
	) => {
		const repository = o.url ?? `file://${repo}`;
		const deploymentId = o.deploymentId ?? `dep_${crypto.randomUUID()}`;
		return clone(
			t.ctx,
			{ type: "git", repository, branch: "main" } as Extract<
				ApplicationSpec["source"],
				{ type: "git" }
			>,
			{
				deploymentId,
				...{ ref: "main", ...o },
				log: () => {},
				signal: AbortSignal.timeout(20_000),
			},
		);
	};

	beforeAll(async () => {
		t = await testWorker("src");
		await t.db.insert(instanceSettings).values({}).onConflictDoNothing();
		repo = join(t.workDir, "repo");
		mkdirSync(repo);
		git("init", "-q", "-b", "main");
		git("config", "uploadpack.allowAnySHA1InWant", "true");
	}, 60_000);
	afterAll(() => t?.stop());

	test("the commit a trigger named is built, even after the branch moved on", async () => {
		writeFileSync(join(repo, "app.txt"), "one");
		const first = commit("first");
		writeFileSync(join(repo, "app.txt"), "two");
		const second = commit("second");
		const read = async (dir: string) => Bun.file(join(dir, "app.txt")).text();

		const named = await checkout({ sha: first });
		expect(named).toMatchObject({ commitSha: first, commitMessage: "first" });
		expect(await read(named.dir)).toBe("one");
		const head = await checkout();
		expect(head).toMatchObject({ commitSha: second, commitMessage: "second" });
		expect(await read(head.dir)).toBe("two");
	});

	test("refs, shas and URLs that look like options run nothing", async () => {
		const mark = join(t.workDir, "pwned");
		const option = `--upload-pack=touch ${mark};git-upload-pack`;
		for (const o of [{ ref: option }, { sha: option }, { url: option }])
			await expect(checkout(o)).rejects.toThrow("git exited");
		for (const url of ["ext::sh -c touch", "http://git.example.test/a.git"])
			await expect(checkout({ url })).rejects.toThrow();
		await Bun.sleep(300);
		expect(existsSync(mark)).toBe(false);
	});

	test("a symlink out of the checkout is refused, dangling or through a folder; one inside is fine", async () => {
		symlinkSync("app.txt", join(repo, "inside"));
		commit("inside");
		expect((await checkout()).commitMessage).toBe("inside");
		// The build keeps its credentials in a folder beside the checkout whose name starts the same.
		const deploymentId = "dep_evil";
		for (const target of [
			"/etc/hosts",
			"../../not-there-yet",
			`../../${deploymentId}.ssh/key`,
			"..",
		]) {
			git("checkout", "-q", "-B", "evil", "main");
			mkdirSync(join(repo, "sub"), { recursive: true });
			symlinkSync(target === ".." ? "../.." : target, join(repo, "sub", "l"));
			commit("evil");
			const keys = join(t.ctx.cfg.LS_WORK_DIR, "builds", `${deploymentId}.ssh`);
			mkdirSync(keys, { recursive: true });
			writeFileSync(join(keys, "key"), "private");
			expect(
				await checkout({ ref: "evil", deploymentId }).catch(String),
			).toContain("outside the repository");
			git("checkout", "-q", "main");
		}
	});

	test("clone credentials travel in the environment, to the vetted address only", async () => {
		const bin = join(t.workDir, "bin");
		const seen = join(t.workDir, "seen");
		mkdirSync(bin);
		mkdirSync(seen);
		writeFileSync(
			join(bin, "git"),
			`#!/bin/sh\nprintf '%s\\n' "$@" > '${seen}/argv'\nenv > '${seen}/env'\nexit 1\n`,
		);
		chmodSync(join(bin, "git"), 0o755);
		const path = process.env.PATH;
		process.env.PATH = `${bin}:${path}`;
		process.env.LS_TEST_PARENT_SECRET = "database-url";
		const url = "https://localhost:9/acme/app.git";
		const auth: GitAuth = {
			...{ kind: "https", url, username: "x-access-token", password: TOKEN },
		};
		try {
			expect(await checkout({ auth }).catch(String)).toContain("private");
			expect(readdirSync(seen)).toEqual([]);
			await t.db.update(instanceSettings).set({ allowPrivateHosts: true });
			expect(await checkout({ auth }).catch(String)).toContain("git exited");
		} finally {
			process.env.PATH = path;
			delete process.env.LS_TEST_PARENT_SECRET;
		}
		const argv = await Bun.file(join(seen, "argv")).text();
		const env = await Bun.file(join(seen, "env")).text();
		expect(argv).toContain(url);
		expect(argv).not.toContain(TOKEN);
		expect(env).toContain(btoa(`x-access-token:${TOKEN}`));
		expect(env).toMatch(/=localhost:9:(127\.0\.0\.1|\[::1\])\n/);
		const n = /KEY_(\d)=http\.followRedirects/.exec(env)?.[1];
		expect(env).toContain(`GIT_CONFIG_VALUE_${n}=false`);
		expect(env).not.toContain("database-url");
	});

	test("a deploy key clones over SSH from the vetted address, checked against the pinned host key", async () => {
		const bin = join(t.workDir, "ssh-bin");
		const seen = join(t.workDir, "ssh-seen");
		mkdirSync(bin);
		mkdirSync(seen);
		// Stands in for the server: notes how it was called, then serves the repository.
		writeFileSync(
			join(bin, "ssh"),
			`#!/bin/sh
printf '%s\\n' "$@" > '${seen}/argv'
cat "$2" > '${seen}/key'
for a; do
	case "$a" in UserKnownHostsFile=*) cat "\${a#*=}" > '${seen}/hosts' ;; esac
	last=$a
done
exec sh -c "$last"
`,
		);
		chmodSync(join(bin, "ssh"), 0o755);
		const path = process.env.PATH;
		process.env.PATH = `${bin}:${path}`;
		const allow = (allowPrivateHosts: boolean) =>
			t.db.update(instanceSettings).set({ allowPrivateHosts });
		const viaSsh = (url: string, knownHosts?: string) =>
			checkout({
				auth: { kind: "ssh", url, privateKey: "the-key", knownHosts },
			});
		const argv = () => Bun.file(join(seen, "argv")).text();
		try {
			await allow(false);
			expect(await viaSsh(`git@localhost:${repo}`).catch(String)).toContain(
				"private",
			);
			expect(readdirSync(seen)).toEqual([]);
			await allow(true);
			const { dir, commitMessage } = await viaSsh(
				`git@localhost:${repo}`,
				"pinned-host-key",
			);
			expect(commitMessage).toBe("inside");
			expect(await argv()).toMatch(/\ngit@(127\.0\.0\.1|\[?::1\]?)\n/);
			expect(await argv()).toContain("HostKeyAlias=localhost\n");
			expect(await argv()).toContain("StrictHostKeyChecking=yes\n");
			expect(await Bun.file(join(seen, "key")).text()).toBe("the-key");
			expect(await Bun.file(join(seen, "hosts")).text()).toBe(
				"pinned-host-key",
			);
			expect(existsSync(`${dir}.ssh`)).toBe(false);

			await viaSsh(`ssh://git@localhost:2222${repo}`);
			expect(await argv()).toContain("-p\n2222\n");
			expect(await argv()).toContain("StrictHostKeyChecking=accept-new\n");
		} finally {
			process.env.PATH = path;
			await allow(false);
		}
	});
});

describe("build plans", () => {
	const dockerfile = {
		type: "dockerfile" as const,
		dockerfilePath: "Dockerfile",
		context: ".",
	};
	const plan = (o: Partial<Parameters<typeof buildPlan>[0]>) =>
		buildPlan({
			...{ dir: "/work/dep_1", appPath: "/", build: dockerfile },
			buildEnv: [
				{ key: "PUBLIC", value: "shown", isSecret: false },
				{ key: "NPM_TOKEN", value: TOKEN, isSecret: true },
			],
			context: { LOGISTACK_SERVICE: "web" },
			imageRef: "ls-local/acme/web:dep_1",
			railpackFrontend: "railpack:1",
			platforms: ["linux/amd64"],
			...o,
		});

	test.each([
		dockerfile,
		{ type: "railpack" as const },
		{ type: "static" as const, publishDir: "dist" },
	])(
		"a $type build passes secrets by environment, never argv or a file",
		(build) => {
			const p = plan({ build });
			const visible = JSON.stringify([p.args, p.prepare, p.files]);
			expect(visible).not.toContain(TOKEN);
			expect(p.env).toEqual({ NPM_TOKEN: TOKEN });
			expect(p.args).toContain("id=NPM_TOKEN,env=NPM_TOKEN");
			expect(p.args).toContain("build-arg:PUBLIC=shown");
		},
	);

	test.each([
		{ appPath: "../other" },
		{ appPath: "/a/../../other" },
		{ build: { ...dockerfile, dockerfilePath: "../../dep_2/Dockerfile" } },
		{ build: { ...dockerfile, context: "../.." } },
		{ build: { type: "static" as const, publishDir: "../../etc" } },
	])("a path out of the checkout is refused: %j", (o) => {
		expect(() => plan(o)).toThrow("escapes the repository");
	});

	test("two platforms are pushed as one list, one comes back as a tarball", () => {
		const one = plan({});
		expect(one.pushes).toBe(false);
		expect(one.args).toContain("type=docker,name=ls-local/acme/web:dep_1");
		const two = plan({ platforms: ["linux/amd64", "linux/arm64"] });
		expect(two.pushes).toBe(true);
		expect(two.args).toContain("platform=linux/amd64,linux/arm64");
		expect(two.args).toContain(
			"type=image,name=ls-local/acme/web:dep_1,push=true",
		);
	});
});

test("BuildKit's platforms are read native first, each once", () => {
	const platform = (os: string, architecture: string, variant?: string) => ({
		...{ os, architecture, variant },
	});
	const workers = [
		{
			platforms: [
				platform("linux", "arm64"),
				platform("linux", "amd64"),
				platform("linux", "arm", "v7"),
			],
		},
		{ platforms: [platform("linux", "amd64")] },
	];
	expect(parseWorkerPlatforms(JSON.stringify(workers))).toEqual([
		...["linux/arm64", "linux/amd64", "linux/arm/v7"],
	]);
});

test("a push logs in to its own registry; Docker Hub also under its old name", () => {
	const hosts = (serveraddress: string) => {
		const { auths } = JSON.parse(
			dockerConfig({ username: "u", password: "p", serveraddress }),
		);
		expect(atob(auths[serveraddress].auth)).toBe("u:p");
		return Object.keys(auths);
	};
	expect(hosts("registry.example.com")).toEqual(["registry.example.com"]);
	expect(hosts("notdocker.io")).toEqual(["notdocker.io"]);
	expect(hosts("docker.io")).toEqual([
		...["docker.io", "https://index.docker.io/v1/"],
	]);
});

test("emulators are installed by a one-shot job on BuildKit's node with one capability", () => {
	const spec = binfmtSpec({
		...{ name: "ls-binfmt", image: "binfmt:1", nodeId: "n1" },
		...{ archs: ["amd64", "arm64"], labels: {} },
	});
	expect(spec.Mode).toEqual({
		ReplicatedJob: { MaxConcurrent: 1, TotalCompletions: 1 },
	});
	expect(spec.TaskTemplate.ContainerSpec).toMatchObject({
		...{ Args: ["--install", "amd64,arm64"], CapabilityAdd: ["CAP_SYS_ADMIN"] },
	});
	expect(spec.TaskTemplate.Placement?.Constraints).toEqual(["node.id==n1"]);
});

test("a deployment names its branch, unless it is a tag's", () => {
	const sc = {
		service: {
			name: "web",
			spec: { kind: "application", source: { type: "git", branch: "main" } },
		},
		domains: [],
	} as unknown as ServiceContext;
	const commit = (gitRef: string | null, commitSha: string | null = "abc") =>
		deploymentContext(sc, {
			...{ id: "dep_1", commitSha, commitMessage: "m", gitRef },
		}).commit;
	expect(commit(null)).toEqual({ sha: "abc", message: "m", branch: "main" });
	expect(commit("v1.2.0")).toEqual({ sha: "abc", message: "m" });
	expect(commit(null, null)).toBeUndefined();
});
