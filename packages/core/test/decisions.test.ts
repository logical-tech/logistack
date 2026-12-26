import { expect, test } from "bun:test";
import {
	applyResourceProfile,
	attachFixes,
	autoscaleChecks,
	breakingChanges,
	compareVersions,
	decideScale,
	evaluateTrigger,
	ingressPortHolder,
	newCriticals,
	onChannel,
	type PortHolder,
	parseTrivyReport,
	planFix,
	publishedPortConflicts,
	releasesBetween,
	satisfiesRange,
	scaledReplicas,
	seededResourceProfiles,
	suggestGamePort,
	suggestProfile,
	type TriggerEvent,
	type TriggerRules,
	versionChannel,
} from "../src/index.ts";
import { appSpec } from "./fixtures.ts";

test("a push deploys only the services it is addressed to", () => {
	const rules: TriggerRules = {
		on: "branch",
		tagPattern: "v*",
		waitForChecks: true,
		checksTimeoutMinutes: 30,
		branch: "main",
		watchPaths: ["/apps/web/", "packages/*/src/**"],
	};
	const decide = (
		ref: TriggerEvent["ref"],
		changedPaths?: string[],
		over: Partial<TriggerRules> = {},
		commitMessage = "work",
	) =>
		evaluateTrigger({ ref, changedPaths, commitMessage }, { ...rules, ...over })
			.action;
	const main = { kind: "branch", name: "main" } as const;
	const tag = (name: string) => ({ kind: "tag", name }) as const;
	expect(decide(main, ["apps/web/a.ts"])).toBe("deploy");
	expect(decide(main, ["packages/ui/src/x/a.ts"])).toBe("deploy");
	expect(decide(main, ["apps/website/a.ts"])).toBe("skip");
	expect(decide(main, undefined)).toBe("deploy");
	expect(decide(main, ["README.md"], { watchPaths: [] })).toBe("deploy");
	expect(decide({ kind: "branch", name: "dev" }, ["apps/web/a"])).toBe(
		"ignore",
	);
	expect(decide(tag("v1"), [])).toBe("ignore");
	expect(decide(tag("v1"), [], { on: "tag" })).toBe("deploy");
	expect(decide(tag("beta"), [], { on: "tag" })).toBe("skip");
	expect(decide(main, ["apps/web/a.ts"], {}, "x [Skip CI]")).toBe("skip");
	expect(
		evaluateTrigger(
			{ ref: main, commitMessage: "" },
			{ ...rules, watchPaths: [] },
		),
	).toEqual({ action: "deploy", waitForChecks: true });
});

test("versions order as semver and unknown builds are older than any release", () => {
	const ordered = [
		"dev",
		"0.9.9",
		"1.0.0-beta.2",
		"1.0.0-beta.11",
		"1.0.0-nightly.1",
		"v1.0.0",
		"1.0.1",
		"1.10.0",
	];
	expect(ordered.toReversed().sort(compareVersions)).toEqual(ordered);
});

test("each channel gets its own builds and calmer ones, never wilder", () => {
	const builds = ["1.0.0", "1.1.0-beta.1", "1.1.0-nightly.5", "dev"];
	const offered = (c: Parameters<typeof onChannel>[1]) =>
		builds.filter((v) => onChannel(v, c));
	expect(offered("stable")).toEqual(builds.slice(0, 1));
	expect(offered("beta")).toEqual(builds.slice(0, 2));
	expect(offered("nightly")).toEqual(builds.slice(0, 3));
	expect(versionChannel("1.0.0-rc.1")).toBe("beta");
});

test("a plugin's version range is honoured, and an unreadable one never matches", () => {
	for (const [version, range, ok] of [
		["0.9.0", ">=0.6.0 <1.0.0", true],
		["1.0.0", ">=0.6.0 <1.0.0", false],
		["1.4.0", "<1.0.0 || ^1.2.0", true],
		["2.0.0", "^1.2.0", false],
		["2.0.0-beta.1", "^1.2.0", false],
		["0.3.0", "^0.2.1", false],
		["1.3.0", "~1.2.0", false],
		["1.2.9", "~1.2.0", true],
		["1.0.0", "1.x", false],
		["1.0.0", "", false],
	] as const)
		expect([version, range, satisfiesRange(version, range)]).toEqual([
			version,
			range,
			ok,
		]);
});

test("an update lists the breaking changes of every release it crosses", () => {
	const releases = [
		"1.0.0",
		"1.1.0-beta.1",
		"1.1.0",
		"1.2.0-beta.1",
		"1.2.0",
		"1.3.0",
	].map((version) => ({ version }));
	const crossed = (from: string, to: string) =>
		releasesBetween(releases, from, to).map((r) => r.version);
	expect(crossed("1.0.0", "1.2.0")).toEqual(["1.2.0", "1.1.0"]);
	expect(crossed("1.0.0", "1.2.0-beta.1")).toEqual(["1.2.0-beta.1", "1.1.0"]);
	const notes = "## Breaking changes\n\n- drops X\n\n## Fixes\n\n- y";
	expect(breakingChanges(notes)).toBe("- drops X");
	expect(breakingChanges("## Fixes\n- y")).toBeNull();
});

test("the autoscaler steps up fast, down slowly, and never past its limits", () => {
	const now = new Date("2026-01-01T10:00:00Z");
	const decide = (over: Partial<Parameters<typeof decideScale>[0]>) =>
		decideScale({
			current: 4,
			min: 2,
			max: 10,
			targetCpu: 60,
			targetMemory: null,
			recent: { cpu: 60, memory: null },
			sustained: { cpu: 60, memory: null },
			lastScaledAt: null,
			now,
			pending: false,
			...over,
		})?.replicas;
	const ago = (s: number) => new Date(now.getTime() - s * 1000);
	const hot = { cpu: 300, memory: null };
	const idle = { cpu: 5, memory: null };
	expect(decide({})).toBeUndefined();
	expect(decide({ recent: { cpu: 65, memory: null } })).toBeUndefined();
	expect(decide({ recent: { cpu: 90, memory: null } })).toBe(6);
	expect(decide({ recent: hot })).toBe(8);
	expect(decide({ recent: hot, current: 8 })).toBe(10);
	expect(decide({ recent: hot, current: 10 })).toBeUndefined();
	expect(decide({ recent: hot, pending: true })).toBeUndefined();
	expect(decide({ recent: hot, lastScaledAt: ago(59) })).toBeUndefined();
	expect(decide({ sustained: idle })).toBe(3);
	expect(decide({ sustained: idle, lastScaledAt: ago(179) })).toBeUndefined();
	expect(decide({ sustained: idle, current: 2 })).toBeUndefined();
	const busyMemory = { cpu: 5, memory: 80 };
	expect(
		decide({ sustained: busyMemory, recent: busyMemory, targetMemory: 80 }),
	).toBeUndefined();
	const blind = { cpu: null, memory: null };
	expect(decide({ recent: blind, sustained: blind })).toBeUndefined();
	expect(decide({ sustained: idle, targetMemory: 80 })).toBeUndefined();
	expect(decide({ current: 1 })).toBe(2);
	expect(decide({ current: 12 })).toBe(10);
	expect(scaledReplicas({ enabled: false, replicas: 9 })).toBeUndefined();
	expect(scaledReplicas({ enabled: true, replicas: 9 })).toBe(9);
});

test("scaling out is refused when copies would share data or a port, and a fix clears its check", () => {
	const spec = appSpec({
		resources: {},
		ports: [{ target: 80, published: 80, protocol: "tcp" }],
	});
	const blocked = (s: typeof spec, volumes = 0) =>
		autoscaleChecks({ spec: s, volumes, nodes: 2, fallbackPort: 80 })
			.filter((c) => c.level === "blocker" && !c.ok)
			.map((c) => c.id);
	expect(blocked(spec, 1)).toEqual(["cpu_limit", "volumes", "host_ports"]);
	const bind = { kind: "bind", hostPath: "/srv", target: "/srv" } as const;
	expect(blocked(appSpec({ mounts: [bind] }))).toEqual(["volumes"]);
	expect(blocked(appSpec())).toEqual([]);
	const ctx = {
		profiles: seededResourceProfiles,
		usage: { cpu: 0.9, memoryMb: 100 },
	};
	const fixes = attachFixes(
		autoscaleChecks({ spec, volumes: 0, nodes: 2 }),
		spec,
		ctx,
	);
	const fix = fixes.find((c) => c.id === "cpu_limit")?.fix;
	expect(fix?.changes[0]?.after).toContain("Large");
});

test("a suggested size covers the measured peak with room, and never shrinks a chosen limit", () => {
	const pick = (
		usage: { cpu: number; memoryMb: number } | null,
		limits = {},
		profiles = seededResourceProfiles,
	) => {
		const s = suggestProfile(profiles, usage, limits);
		return s && [s.profile.name, s.fits, s.resources.memoryMb];
	};
	expect(pick(null)).toEqual(["Nano", true, 256]);
	expect(pick({ cpu: 0.3, memoryMb: 100 })).toEqual(["Small", true, 512]);
	expect(pick({ cpu: 0.05, memoryMb: 700 })).toEqual(["Medium", true, 1024]);
	expect(pick({ cpu: 8, memoryMb: 100 })).toEqual(["Large", false, 4096]);
	expect(pick({ cpu: 0.1, memoryMb: 3000 }, { memoryMb: 4000 })).toEqual([
		"Nano",
		true,
		4000,
	]);
	const medium = { ...seededResourceProfiles, defaultProfile: "Medium" };
	expect(pick({ cpu: 0.01, memoryMb: 10 }, {}, medium)?.[0]).toBe("Medium");
});

test("a fix changes only what its check is about, and is withdrawn when its probe fails", () => {
	const ctx = { profiles: seededResourceProfiles, usage: null };
	const spec = appSpec({
		ports: [
			{ target: 80, published: 8080, protocol: "tcp" },
			{ target: 83, protocol: "tcp" },
		],
	});
	const ports = planFix("ingress_ports", spec, ctx);
	expect("spec" in ports && ports.spec).toEqual({
		...spec,
		ports: [
			{ target: 80, published: 8080, protocol: "tcp", mode: "ingress" },
			{ target: 83, protocol: "tcp" },
		],
	});
	expect(
		planFix("ingress_ports", spec, {
			...ctx,
			blocked: { ingress_ports: "taken" },
		}),
	).toEqual({ unavailable: "taken" });
	const health = planFix("add_healthcheck", spec, ctx);
	expect("spec" in health && health.spec).toMatchObject({
		healthcheck: { type: "http", port: 80, path: "/" },
	});
	expect(
		planFix("add_healthcheck", spec, {
			...ctx,
			probe: { ok: false, reason: "no wget" },
		}),
	).toEqual({ unavailable: "no wget" });
	const checked = appSpec({ healthcheck: { type: "tcp", port: 1 } });
	expect(planFix("add_healthcheck", checked, ctx)).toHaveProperty(
		"unavailable",
	);
});

test("the organization's default size applies only when the caller set no limit", () => {
	const settings = { ...seededResourceProfiles, defaultProfile: "Small" };
	const sized = (resources: object, choice?: string | null) => {
		const spec = applyResourceProfile(appSpec({ resources }), choice, settings);
		return spec.kind === "application" ? spec.resources : null;
	};
	expect(sized({})).toEqual({ cpu: 0.5, memoryMb: 512 });
	expect(sized({ cpu: 4 })).toEqual({ cpu: 4 });
	expect(sized({}, null)).toEqual({});
	expect(sized({ cpu: 4 }, "Nano")).toEqual({ cpu: 0.25, memoryMb: 256 });
	expect(() => sized({}, "Huge")).toThrow();
});

test("two services never publish the same port on a node they share", () => {
	type Port = PortHolder["ports"][number];
	const holder = (
		id: string,
		nodeId: string | null,
		port: Partial<Port> = {},
	) => ({
		id,
		nodeId,
		ports: [{ target: 1, published: 25565, protocol: "tcp", ...port } as Port],
	});
	const clash = (a: PortHolder, b: PortHolder) =>
		publishedPortConflicts(a, [b]).length > 0;
	const a = holder("a", "n1");
	expect(clash(a, holder("b", "n1"))).toBe(true);
	expect(clash(a, holder("b", "n2"))).toBe(false);
	expect(clash(a, holder("b", null))).toBe(true);
	expect(clash(a, holder("b", "n2", { mode: "ingress" }))).toBe(true);
	expect(clash(a, holder("b", "n1", { protocol: "udp" }))).toBe(false);
	expect(clash(a, holder("a", "n1"))).toBe(false);
	expect(clash(holder("a", "n1", { published: 443 }), ingressPortHolder)).toBe(
		true,
	);
	const game = { game: "minecraft-java" } as const;
	expect(suggestGamePort(game, "n1", [holder("b", "n1")])).toBe(25566);
	expect(suggestGamePort(game, "n2", [holder("b", "n1")])).toBe(25565);
});

test("a scan alerts only on criticals that are new", () => {
	const v = (id: string, Severity: string) => ({
		VulnerabilityID: id,
		PkgName: "p",
		InstalledVersion: "1",
		Severity,
	});
	const { findings, counts } = parseTrivyReport({
		Results: [
			{ Vulnerabilities: [v("CVE-1", "LOW"), v("CVE-2", "CRITICAL")] },
			{ Vulnerabilities: [v("CVE-2", "CRITICAL"), v("CVE-3", "CRITICAL")] },
			{},
		],
	} as never);
	expect(counts).toMatchObject({ critical: 2, low: 1 });
	expect(findings.at(-1)?.id).toBe("CVE-1");
	expect(newCriticals(["CVE-2"], findings)).toEqual(["CVE-3"]);
});
