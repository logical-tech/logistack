import { expect, test } from "bun:test";
import {
	type DeploymentStatus,
	deploymentStatuses,
	type MigrationItemStatus,
	migrationItemStatuses,
} from "@logistack/contracts";
import {
	advanceHomeDns,
	certWarning,
	confirm,
	currentPatchNode,
	type DeploymentEvent,
	decommissionBlocker,
	homeDnsAlert,
	inMaintenance,
	isTerminal,
	migrationItemTransition,
	newerKernelInstalled,
	nextPatchStep,
	packageManagerFor,
	parseAptSimulate,
	parseBootId,
	parseDnfCheckUpdate,
	parseDnfSecurity,
	parseOsRelease,
	shouldResend,
	transition,
	upgradeCommands,
} from "../src/index.ts";

test("a deployment moves only along the pipeline", () => {
	const events: Record<string, DeploymentEvent> = {
		checks: { type: "checks_passed" },
		skip: { type: "skip" },
		git: { type: "start", source: "git" },
		image: { type: "start", source: "image" },
		imageRelease: { type: "start", source: "image", release: true },
		cloned: { type: "cloned" },
		built: { type: "built", push: false },
		builtRelease: { type: "built", push: false, release: true },
		builtPush: { type: "built", push: true, release: true },
		pushed: { type: "pushed" },
		pushedRelease: { type: "pushed", release: true },
		released: { type: "released" },
		healthy: { type: "healthy" },
		fail: { type: "fail" },
		cancel: { type: "cancel" },
		supersede: { type: "supersede" },
	};
	const abort = {
		fail: "failed",
		cancel: "cancelled",
		supersede: "superseded",
	};
	const legal: Partial<Record<DeploymentStatus, Record<string, string>>> = {
		awaiting_checks: {
			checks: "queued",
			skip: "skipped",
			cancel: "cancelled",
			supersede: "superseded",
		},
		queued: {
			git: "cloning",
			image: "deploying",
			imageRelease: "releasing",
			...abort,
		},
		cloning: { cloned: "building", ...abort },
		building: {
			built: "deploying",
			builtRelease: "releasing",
			builtPush: "pushing",
			...abort,
		},
		pushing: { pushed: "deploying", pushedRelease: "releasing", ...abort },
		releasing: { released: "deploying", ...abort },
		deploying: { healthy: "healthy", fail: "failed" },
	};
	for (const from of deploymentStatuses) {
		const reached = Object.fromEntries(
			Object.entries(events).flatMap(([name, event]) => {
				const r = transition(from, event);
				return r.ok ? [[name, r.state]] : [];
			}),
		);
		expect([from, reached as Record<string, string>]).toEqual([
			from,
			legal[from] ?? {},
		]);
		expect(isTerminal(from)).toBe(!legal[from]);
	}
});

test("a migrated item can go back until it is decommissioned, never skip once cut over", () => {
	const legal: Record<
		MigrationItemStatus,
		Record<string, MigrationItemStatus>
	> = {
		planned: { imported: "imported", import_failed: "failed", skip: "skipped" },
		failed: { imported: "imported", import_failed: "failed", skip: "skipped" },
		imported: {
			cut_over: "cut_over",
			rolled_back: "rolled_back",
			skip: "skipped",
		},
		rolled_back: {
			cut_over: "cut_over",
			rolled_back: "rolled_back",
			skip: "skipped",
		},
		cut_over: { rolled_back: "rolled_back" },
		skipped: { unskip: "planned" },
	};
	const events = [
		"imported",
		"import_failed",
		"cut_over",
		"rolled_back",
		"skip",
		"unskip",
	] as const;
	for (const from of migrationItemStatuses)
		for (const type of events) {
			const r = migrationItemTransition(from, { type });
			expect([from, type, r.ok ? r.state : undefined]).toEqual([
				from,
				type,
				legal[from][type],
			]);
		}
});

test("the old platform is removed only when every item is settled and traffic moved", () => {
	const items = (...s: string[]) => s.map((status) => ({ status }));
	expect(
		decommissionBlocker(items("cut_over", "skipped"), true),
	).toBeUndefined();
	expect(decommissionBlocker(items("cut_over"), false)).toContain("proxy");
	for (const status of ["planned", "imported", "failed", "rolled_back"])
		expect(decommissionBlocker(items("cut_over", status), true)).toContain(
			"1 item",
		);
});

test("a monitor alerts once per confirmed outage and once on recovery", () => {
	const run = (results: string, maintenanceAt: number[] = []) => {
		let state: Parameters<typeof confirm>[0] = { status: "pending", streak: 0 };
		return [...results].map((r, i) => {
			const next = confirm(
				state,
				r === "+",
				{ downAfter: 3, upAfter: 2 },
				maintenanceAt.includes(i),
			);
			state = next;
			return next.emit ?? ".";
		});
	};
	expect(run("++---- +++".replace(" ", "")).join(" ")).toBe(
		". . . . down . . up .",
	);
	expect(run("+-+--+--+").join("")).toBe(".........");
	expect(run("-----", [0, 1, 2, 3, 4]).join("")).toBe(".....");
	const now = new Date("2026-01-01T10:00:00Z");
	const minutesAgo = (m: number) => new Date(now.getTime() - m * 60_000);
	expect(shouldResend("down", 30, minutesAgo(30), now)).toBe(true);
	expect(shouldResend("down", 30, minutesAgo(29), now)).toBe(false);
	expect(shouldResend("down", 0, minutesAgo(99), now)).toBe(false);
	expect(shouldResend("up", 30, minutesAgo(99), now)).toBe(false);
});

test("maintenance covers its own monitors, in each weekly repeat", () => {
	const window = {
		monitorIds: ["a"],
		startsAt: new Date("2026-01-05T02:00:00Z"),
		endsAt: new Date("2026-01-05T04:00:00Z"),
		repeat: "weekly" as const,
	};
	const quiet = (at: string, id = "a") =>
		inMaintenance([window], id, new Date(at));
	expect(quiet("2026-01-12T03:59:00Z")).toBe(true);
	expect(quiet("2026-01-12T04:00:00Z")).toBe(false);
	expect(quiet("2025-12-29T03:00:00Z")).toBe(false);
	expect(quiet("2026-01-12T03:00:00Z", "b")).toBe(false);
});

test("a certificate warns once per threshold and starts over after renewal", () => {
	const seen: (number | undefined)[] = [];
	let warned: number | null = null;
	for (const days of [40, 14, 13, 7, 3, 1, 89, 14]) {
		const r = certWarning(days, [14, 7, 3], warned);
		warned = r.warned;
		seen.push(r.announce);
	}
	const no = undefined;
	expect(seen).toEqual([no, 14, no, 7, 3, no, no, 14]);
});

test("home DNS alerts when it breaks and resolves only after a full success", () => {
	const walk = (...events: Parameters<typeof advanceHomeDns>[1][]) =>
		events.reduce(advanceHomeDns, "stopped" as const as never) as string;
	expect(walk("deployed", "api_up", "configured")).toBe("ready");
	expect(walk("deployed", "fail", "deployed", "api_up")).toBe("error");
	expect(walk("deployed", "fail", "configured")).toBe("ready");
	expect(homeDnsAlert("ready", "error")).toBe("firing");
	expect(homeDnsAlert("error", "error")).toBeNull();
	expect(homeDnsAlert("error", "ready")).toBe("resolved");
});

test("patching drains before upgrading and returns the node to work last", () => {
	const steps = (o: Parameters<typeof nextPatchStep>[1]) => {
		const out: string[] = [];
		for (let s = nextPatchStep("scan", o); s; s = nextPatchStep(s, o))
			out.push(s);
		return out.join(" ");
	};
	const quiet = "drain upgrade healthy undrain";
	expect(steps({ reboot: "if_needed", rebootRequired: true })).toBe(
		"drain upgrade reboot rejoin healthy undrain",
	);
	expect(steps({ reboot: "if_needed", rebootRequired: false })).toBe(quiet);
	expect(steps({ reboot: "never", rebootRequired: true })).toBe(quiet);
	const nodes = [{ state: "pending" }, { state: "running" }] as const;
	expect(currentPatchNode([...nodes])?.state).toBe("running");
});

test("a node is patched with its own package manager, and a reboot is seen", () => {
	const pm = (text: string) => packageManagerFor(parseOsRelease(text));
	expect(pm('ID=rocky\nID_LIKE="rhel centos fedora"')).toBe("dnf");
	expect(pm("ID=linuxmint")).toBe("apt");
	expect(pm("ID=kali\nID_LIKE=debian")).toBe("apt");
	expect(pm("ID=alpine")).toBeNull();
	const boot = (id: string, start: number) =>
		parseBootId(
			`${id}\n1 (init (x) y) S ${Array(18).fill(0).join(" ")} ${start} 0`,
		);
	expect(boot("a", 5)).toBe("a:5");
	expect(boot("a", 6)).not.toBe(boot("a", 5));
});

test("package lists are read right and no package name becomes an option", () => {
	const apt = parseAptSimulate(
		[
			"Inst openssl [3.0.2-1] (3.0.2-2 Ubuntu:22.04/jammy-security [amd64])",
			"Inst vim [1] (2 Ubuntu:22.04/jammy-updates [amd64])",
			"Conf openssl (3.0.2-2)",
		].join("\n"),
	);
	expect(apt.map((u) => [u.name, u.to, u.security])).toEqual([
		["openssl", "3.0.2-2", true],
		["vim", "2", false],
	]);
	const evil = { name: "--reinstall", from: null, to: "1", security: true };
	expect(
		upgradeCommands("apt", { securityOnly: true, updates: [...apt, evil] }).at(
			-1,
		),
	).toEqual(expect.arrayContaining(["--only-upgrade", "openssl"]));
	const last = upgradeCommands("apt", {
		securityOnly: true,
		updates: [...apt, evil],
	}).at(-1);
	expect(last).not.toContain("vim");
	expect(last).not.toContain("--reinstall");
	const advisories = parseDnfSecurity(
		"RHSA-1 Important/Sec. openssl-libs-1:3.0.7-2.el9.x86_64",
	);
	expect(
		parseDnfCheckUpdate(
			"openssl-libs.x86_64  1:3.0.7-2.el9  baseos\nObsoleting Packages\nold.noarch 1 x",
			advisories,
		),
	).toEqual([
		{ name: "openssl-libs", from: null, to: "1:3.0.7-2.el9", security: true },
	]);
	expect(newerKernelInstalled("6.8.0-51", "vmlinuz-6.11.0-9\nconfig-6")).toBe(
		true,
	);
	expect(newerKernelInstalled("6.8.0-51", "vmlinuz-6.8.0-49")).toBe(false);
});
