import { describe, expect, test } from "bun:test";
import type { DeploymentStatus } from "@logistack/contracts";
import { type DeploymentEvent, transition } from "@logistack/core";
import type { ChecksSummary } from "@logistack/providers";
import { judgeSanity } from "../src/backup-scripts.ts";
import { checksVerdict } from "../src/checks.ts";
import {
	type AbortReason,
	type DeploymentRow,
	drive,
	Interrupted,
	planQueue,
	type Steps,
} from "../src/deploy.ts";
import type { DomainRow } from "../src/load.ts";
import { ExecFailed } from "../src/node-runner.ts";
import { domainRoute, routeAccess, routeEdge } from "../src/proxy.ts";
import { crashLoop, observe } from "../src/reconcile.ts";
import { tagsToDelete } from "../src/retention.ts";

const MINUTE = 60_000;

describe("which deployment runs next", () => {
	const row = (spec: string) => {
		const [id, status, at] = spec.split(" ");
		return { id, status, createdAt: new Date(Number(at)) } as DeploymentRow;
	};
	test.each([
		[["a queued 1", "c queued 3", "b queued 2"], "run c", ["a", "b"]],
		[["a building 1", "b queued 2"], "resume a", undefined],
		[["b queued 2", "a releasing 1"], "resume a", undefined],
		[["a queued 1", "b awaiting_checks 2"], "run a", []],
		[["a awaiting_checks 1"], "idle", undefined],
		[["a healthy 1", "b failed 2", "c superseded 3"], "idle", undefined],
		[[], "idle", undefined],
	])("%j: %s", (rows, decision, superseded) => {
		const plan = planQueue(rows.map(row));
		expect(
			plan.kind === "idle" ? "idle" : `${plan.kind} ${plan.deployment.id}`,
		).toBe(decision);
		if (superseded)
			expect(plan).toMatchObject({
				supersede: superseded.map((id) => ({ id })),
			});
	});
});

describe("one deployment, step by step", () => {
	const image = { source: "image" as const };
	const fails = async () => {
		throw new Error("no");
	};
	/** Runs `drive` on the real state machine; `at` replaces one step. */
	const run = async (o: {
		status?: DeploymentStatus;
		source?: "git" | "image";
		push?: boolean;
		release?: boolean;
		at?: Partial<Steps>;
		abortIn?: [keyof Steps, AbortReason];
		movedOn?: DeploymentEvent["type"];
	}) => {
		let state = o.status ?? "queued";
		const done: string[] = [];
		let last: Record<string, unknown> = {};
		const controller = new AbortController();
		const step = (name: keyof Steps, value: unknown) => async () => {
			done.push(name);
			if (o.abortIn?.[0] === name) {
				controller.abort(o.abortIn[1]);
				throw new Error("killed");
			}
			return ((await o.at?.[name]?.()) ?? value) as never;
		};
		const end = await drive({
			...{ status: state, source: o.source ?? "git" },
			...{ push: o.push ?? false, release: o.release ?? false },
			signal: controller.signal,
			steps: {
				clone: step("clone", { commitSha: "abc" }),
				build: step("build", { imageRef: "r/a:1" }),
				push: step("push", undefined),
				release: step("release", undefined),
				deploy: step("deploy", { ok: true }),
			},
			advance: async (e, patch = {}) => {
				if (e.type === o.movedOn) throw new Interrupted();
				const r = transition(state, e);
				if (!r.ok) throw new Error(`illegal ${e.type} from ${state}`);
				state = r.state;
				last = { ...last, ...patch };
				return state;
			},
		});
		return [end, done.join(" "), last.error ?? last.warning] as const;
	};

	test.each([
		["an image", image, "healthy", "deploy", undefined],
		["git", {}, "healthy", "clone build deploy", undefined],
		[
			...["git, registry and pre-deploy", { push: true, release: true }],
			...["healthy", "clone build push release deploy", undefined],
		],
		[
			...["a failed build", { at: { build: fails } }],
			...["failed", "clone build", "no"],
		],
		[
			...["a failed push", { push: true, at: { push: fails } }],
			...["failed", "clone build push", "no"],
		],
		[
			...[
				"a failed pre-deploy",
				{ ...image, release: true, at: { release: fails } },
			],
			...["failed", "release", "no"],
		],
		[
			"a failed rollout",
			{
				...image,
				at: {
					deploy: async () => ({ ok: false, error: "x", rolledBack: true }),
				},
			},
			...["failed", "deploy", "x"],
		],
		[
			"a failed post-deploy",
			{ ...image, at: { deploy: async () => ({ ok: true, warning: "w" }) } },
			...["healthy", "deploy", "w"],
		],
		[
			...["cancelled while building", { abortIn: ["build", "cancel"] }],
			...["cancelled", "clone build", undefined],
		],
		[
			"cancelled once Swarm owns the rollout",
			{ ...image, abortIn: ["deploy", "cancel"] },
			...["failed", "deploy", "killed"],
		],
		[
			...["shut down while building", { abortIn: ["build", "shutdown"] }],
			...["failed", "clone build", "interrupted: the worker shut down"],
		],
		[
			"shut down while rolling out",
			{ ...image, abortIn: ["deploy", "shutdown"] },
			...["deploying", "deploy", undefined],
		],
		[
			...["resumed while rolling out", { status: "deploying" }],
			...["healthy", "deploy", undefined],
		],
		[
			...["found stranded in a build", { status: "building" }],
			...["failed", "", "interrupted: the worker stopped during building"],
		],
		[
			...["moved on by the api", { movedOn: "cloned" }],
			...["cloning", "clone", undefined],
		],
	] as [
		string,
		Parameters<typeof run>[0],
		string,
		string,
		string | undefined,
	][])("ends as told: %s", async (_, o, end, steps, message) => {
		expect(await run(o)).toEqual([end as never, steps, message as never]);
	});
});

test("a commit's checks decide whether its deployment waits, runs or is skipped", () => {
	const read = (state: ChecksSummary["state"]) => ({
		...{ state, failed: ["lint"], pending: ["e2e", "unit"] },
	});
	const error = { error: "HTTP 403" };
	const pass = { event: "checks_passed" };
	const wait = (reason: string) => ({ wait: reason });
	const skip = (reason: string) => ({ event: "skip", reason });
	const limit = 30 * MINUTE;
	for (const [r, age, timeout, verdict] of [
		[read("success"), 0, limit, pass],
		[read("failure"), 0, limit, skip("Checks failed: lint")],
		[read("pending"), limit - 1, limit, wait("Waiting on e2e, unit")],
		[
			...[read("pending"), limit, limit],
			skip("Checks still running after 30 min: e2e, unit"),
		],
		[read("none"), 2 * MINUTE - 1, limit, wait("Waiting for checks to start")],
		[read("none"), 2 * MINUTE, limit, pass],
		[read("none"), MINUTE, MINUTE, pass],
		[error, limit - 1, limit, wait("Could not read checks yet: HTTP 403")],
		[error, limit, limit, skip("Could not read checks: HTTP 403")],
	] as const)
		expect(checksVerdict(r as ChecksSummary, age, timeout)).toEqual(
			verdict as never,
		);
});

test("the state shown for a service follows its tasks", () => {
	const tasks = (spec: string) =>
		spec
			.split(" ")
			.filter(Boolean)
			.map((s) => ({
				DesiredState: s.startsWith("-") ? "shutdown" : "running",
				Status: { State: s.replace("-", ""), Timestamp: "", Message: "" },
			})) as Parameters<typeof observe>[0]["tasks"];
	for (const [exists, desired, list, updateState, observed, running] of [
		[false, 1, "running", undefined, "unknown", 0],
		[true, 0, "", undefined, "stopped", 0],
		[true, 0, "running", undefined, "stopped", 1],
		[true, 2, "running running", undefined, "running", 2],
		[true, 1, "running running", undefined, "running", 2],
		[true, 2, "running starting", undefined, "starting", 1],
		[true, 2, "running -running failed", undefined, "failed", 1],
		[true, 1, "ready", "rollback_started", "starting", 0],
		[true, 1, "-failed", "rollback_paused", "unhealthy", 0],
		[true, 1, "-failed", "paused", "unhealthy", 0],
		[true, 1, "-failed", "completed", "failed", 0],
		[true, 1, "", undefined, "failed", 0],
	] as const)
		expect([
			list,
			observe({
				...{ exists, desired, tasks: tasks(list) },
				...(updateState && { updateState }),
			}),
		]).toEqual([list, { observed, running }]);
});

test("a crash loop starts at three failures in five minutes and ends when none is left", () => {
	const now = Date.parse("2026-11-06T10:00:00Z");
	const task = (state: string, secondsAgo: number, exit = 1) =>
		({
			Status: {
				...{ State: state, Message: "started", Err: `exit ${exit}` },
				Timestamp: new Date(now - secondsAgo * 1000).toISOString(),
				ContainerStatus: { ExitCode: exit },
			},
		}) as Parameters<typeof crashLoop>[0][number];
	const three = [
		...[task("failed", 299, 2), task("rejected", 100), task("failed", 20, 137)],
	];
	const loop = crashLoop([...three, task("running", 5)], null, now);
	expect(loop).toEqual({
		...{ since: new Date(now).toISOString(), failures: 3 },
		...{ reason: "exit 137", exitCode: 137 },
	});
	for (const calm of [
		three.slice(1),
		[...three.slice(1), task("failed", 300)],
		[...three.slice(1), task("complete", 10), task("shutdown", 10)],
		[],
	])
		expect(crashLoop(calm, null, now)).toBeNull();

	const since = "2026-11-06T09:50:00.000Z";
	const prev = { since, failures: 3, reason: "x", exitCode: 1 };
	expect(crashLoop([task("failed", 299)], prev, now)).toMatchObject({
		...{ since, failures: 1 },
	});
	expect(crashLoop([task("failed", 300)], prev, now)).toBeNull();
});

test("the image that runs outlives newer failed ones", () => {
	const deps = ["healthy", "healthy", "failed", "failed"].map((status, i) => ({
		...{ id: `d${i}`, createdAt: new Date(i), status: status as "failed" },
	}));
	const tags = ["d0", "d1", "d2", "d3", "unknown"];
	const cases: [string[], number, string[]][] = [
		[tags, 1, ["d2", "d0"]],
		[tags, 3, ["d0"]],
		[tags, 4, []],
		// Already deleted tags do not count towards the limit.
		[["d0", "d1", "d3"], 2, ["d0"]],
	];
	for (const [present, keep, drop] of cases)
		expect(tagsToDelete(present, deps, keep)).toEqual(drop);
	expect(tagsToDelete(["d2", "d3"], deps.slice(2), 1)).toEqual(["d2"]);
});

describe("a domain's row becomes its route", () => {
	const row = {
		...{ id: "dom_1", serviceId: "svc_1", hostname: "app.example.com" },
		...{ port: 8080, pathPrefix: null, https: true, cert: "auto" },
		...{ customCertificateId: null, redirectTo: null, dnsProviderId: null },
	} as DomainRow;
	const route = {
		...{ domainId: "dom_1", hostname: "app.example.com" },
		...{ upstream: { host: "web", port: 8080 }, https: true, cert: "auto" },
	};
	const dnsChallenge = { provider: "cloudflare", config: {} } as never;
	test.each([
		[{}, {}, { route }],
		[{ pathPrefix: "/api" }, {}, { route: { ...route, pathPrefix: "/api" } }],
		[
			...[{ https: false, redirectTo: "www.example.com" }, {}],
			{
				route: {
					...{ ...route, https: false, cert: "none" },
					redirectTo: "https://www.example.com",
				},
			},
		],
		[
			...[{ hostname: "*.example.com" }, {}],
			{ error: "a wildcard domain needs a DNS provider" },
		],
		[
			...[{ hostname: "*.example.com" }, { dnsChallenge }],
			{ route: { ...route, hostname: "*.example.com", dnsChallenge } },
		],
		[{ cert: "custom" }, {}, { error: "custom certificate not found" }],
	] as [object, object, object][])(
		"the route of a domain with %j",
		(change, extra, expected) => {
			expect(
				domainRoute({ ...row, ...change } as DomainRow, "web", extra as never),
			).toEqual({ ok: "route" in expected, ...expected } as never);
		},
	);

	test("basic auth of the service covers each domain; the domain's own user wins", () => {
		const ip = { type: "ip_allow" as const, cidrs: ["10.0.0.0/8"] };
		const user = (username: string, hash: string) => ({ username, hash });
		const svc = [user("ops", "svc"), user("ci", "svc")];
		const own = { type: "basic_auth" as const, users: [user("ops", "dom")] };
		expect(routeAccess([ip], null)).toEqual([ip]);
		expect(routeAccess([own], [])).toEqual([own]);
		expect(routeAccess([ip], svc)).toEqual([
			...[ip, { type: "basic_auth" as const, users: svc }],
		]);
		expect(routeAccess([own, ip], svc)).toEqual([
			ip,
			{ type: "basic_auth", users: [user("ops", "dom"), user("ci", "svc")] },
		]);
	});

	test("maintenance and edge rules apply only when set; the error page is always there", () => {
		const brand = { orgName: "Acme", logo: null };
		const plain = routeEdge({}, null, brand);
		expect(Object.keys(plain)).toEqual(["edge"]);
		expect(Object.keys(plain.edge ?? {})).toEqual(["errorPage"]);
		expect(plain.edge?.errorPage).toContain("Acme");
		const rules = {
			rateLimit: { requestsPerSecond: 5, burst: 10, exemptCidrs: [] },
			block: { paths: ["/x*"], userAgents: [] },
			errorPage: "<p>own</p>",
		};
		expect(routeEdge(rules, null, brand).edge).toEqual(rules);
		const off = { enabled: false, allowCidrs: ["10.0.0.1"], message: "At 9" };
		expect(routeEdge({}, off, brand).maintenance).toBeUndefined();
		expect(routeEdge({}, { ...off, enabled: true }, brand)).toMatchObject({
			maintenance: {
				allowCidrs: ["10.0.0.1"],
				page: expect.stringContaining("At 9"),
			},
		});
	});
});

test("a restored copy counts only with at least one table or database in it", () => {
	const ok = (engine: "postgres" | "mysql" | "mongo", output: string) =>
		judgeSanity(engine, output).ok;
	expect(ok("postgres", "1\n")).toBe(true);
	expect(ok("mysql", "mysql: [Warning] ignored\n3\n")).toBe(true);
	expect(ok("mongo", "shop,blog\n")).toBe(true);
	for (const output of ["0\n", "", "ERROR 1045"])
		expect(ok("mysql", output)).toBe(false);
	expect(ok("mongo", "\n")).toBe(false);
});

test("a command that fails without a word still leaves a readable error", () => {
	expect(new ExecFailed(1, "").message).toBe("exit 1: no output on stderr");
	expect(new ExecFailed(1, "disk full").message).toBe("exit 1: disk full");
});
