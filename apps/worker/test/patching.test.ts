import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
} from "bun:test";
import { node, nodePatchStatus, patchPolicy, patchRun } from "@logistack/db";
import { asc, eq } from "drizzle-orm";
import {
	agentHost,
	claimRun,
	clusterDeps,
	newRunNode,
	type PatchDeps,
	type PatchNode,
	processRun,
	queueWindowRun,
	scanAll,
	scanNode,
	unhealthyServices,
} from "../src/patching.ts";
import { hasSwarm, id, type TestWorker, testWorker } from "./harness.ts";

/** An apt host that only exists as answers to commands: rebooting a real one is not an option. */
class Host {
	os = 'ID=debian\nPRETTY_NAME="Debian 12"';
	updates = ["openssl:security", "libssl3:security", "vim:main"];
	rebootFlag = false;
	boots = 1;
	fails: Record<string, number | null> = {};
	ran: string[] = [];

	async run(argv: string[]) {
		const line = argv.join(" ");
		const answer = (stdout = "", code: number | null = 0) => {
			return { code, stdout, stderr: code ? "it broke" : "" };
		};
		for (const [part, code] of Object.entries(this.fails))
			if (line.includes(part)) return answer("", code);
		if (line === "cat /etc/os-release") return answer(this.os);
		if (line === "uname -r") return answer("6.1.0-1");
		if (line.includes("boot_id"))
			return answer(`boot-${this.boots}\n1 (init) S`);
		if (line === "test -e /var/run/reboot-required")
			return answer("", this.rebootFlag ? 0 : 1);
		if (line.startsWith("apt-get -s upgrade"))
			return answer(
				this.updates
					.map((u) => u.split(":"))
					.map(([n, s]) => `Inst ${n} [1] (2 Debian:12/stable-${s} [arm64])`)
					.join("\n"),
			);
		if (line.startsWith("apt-get -y")) {
			this.ran.push(line);
			this.updates = line.includes("--only-upgrade")
				? this.updates.filter((u) => !argv.includes(u.split(":")[0] as string))
				: [];
		}
		return answer();
	}
	async reboot() {
		this.ran.push("reboot");
		this.boots++;
		this.rebootFlag = false;
	}
}

describe.skipIf(!hasSwarm)("node patching", () => {
	let t: TestWorker;
	const hosts = new Map<string, Host>();
	const events: string[] = [];
	const moves: string[] = [];
	const bus = {
		publish: async (type: string, org: string, _r: unknown, p?: object) =>
			void events.push(`${type} ${org} ${(p as { message: string }).message}`),
	};
	const host = (n: { swarmNodeId: string }) => hosts.get(n.swarmNodeId) as Host;
	const deps: PatchDeps = {
		host,
		setAvailability: async (n, a) => void moves.push(`${n.hostname} ${a}`),
		tasksLeft: async () => 0,
		online: async () => true,
		unhealthy: async () => [],
		sleep: () => Bun.sleep(1),
		pollMs: 1,
		timeouts: { drainMs: 40, rejoinMs: 40, healthyMs: 40, upgradeSec: 1 },
	};

	const addNode = async (
		hostname: string,
		o: Partial<typeof node.$inferInsert> = {},
	) => {
		hosts.set(hostname, new Host());
		const [row] = await t.db
			.insert(node)
			.values({
				...{ organizationId: t.orgId, swarmNodeId: hostname, hostname },
				...{ address: "127.0.0.1", role: "worker", status: "ready" },
				...o,
			})
			.returning();
		return row as PatchNode;
	};
	const addRun = async (
		nodes: PatchNode[],
		o: Partial<typeof patchRun.$inferInsert> = {},
	) =>
		id(
			await t.db
				.insert(patchRun)
				.values({
					...{ organizationId: t.orgId, trigger: "manual" },
					...{ reboot: "if_needed", nodes: nodes.map(newRunNode), ...o },
				})
				.returning(),
		);
	const work = async (d: Partial<PatchDeps> = {}) => {
		const run = await claimRun(t.db);
		if (!run) throw new Error("nothing to claim");
		await processRun({ db: t.db, bus }, { ...deps, ...d }, run);
		const [done] = await t.db
			.select()
			.from(patchRun)
			.where(eq(patchRun.id, run.id));
		return done as typeof patchRun.$inferSelect;
	};
	const status = async (n: PatchNode) => {
		const [s] = await t.db
			.select()
			.from(nodePatchStatus)
			.where(eq(nodePatchStatus.nodeId, n.id));
		return s;
	};

	beforeAll(async () => {
		t = await testWorker("pat");
	}, 60_000);
	afterAll(() => t?.stop());
	beforeEach(async () => {
		await t.db.delete(patchRun);
		await t.db.delete(node);
		for (const list of [events, moves]) list.length = 0;
	});

	test("a scan tells about each security update once; a failed one keeps the last list", async () => {
		const n = await addNode("n1");
		const scan = () => scanNode({ db: t.db, bus }, deps, n);
		await scan();
		expect(events).toEqual([
			`node.patches_available ${t.orgId} 2 new security updates: openssl, libssl3`,
		]);
		expect(await status(n)).toMatchObject({
			...{ packageManager: "apt", os: "Debian 12", securityCount: 2 },
			...{ rebootRequired: false, error: null },
		});
		await scan();
		expect(events).toHaveLength(1);
		host(n).updates.push("curl:security");
		host(n).rebootFlag = true;
		await scan();
		expect(events[1]).toEndWith("1 new security update: curl");
		expect((await status(n))?.rebootRequired).toBe(true);

		host(n).fails = { "apt-get -q update": 100 };
		await scan();
		expect(await status(n)).toMatchObject({
			error: "apt-get -q update exited 100: it broke",
			securityCount: 3,
		});
		expect(events).toHaveLength(2);
	});

	test("nodes are patched one after the other, rebooted only when needed", async () => {
		const [plain, reboots, drained, leader, leaving] = [
			await addNode("plain"),
			await addNode("reboots"),
			await addNode("drained", { desired: "drain" }),
			await addNode("leader", { facts: { leader: true } }),
			await addNode("leaving", { desired: "remove" }),
		];
		host(reboots).rebootFlag = true;
		await addRun([plain, reboots, drained, leader, leaving]);
		let polls = 0;
		const done = await work({
			// The host answers before Swarm counts its node ready again.
			online: async () => ++polls > 2,
			unhealthy: async () => (++polls % 2 ? ["web"] : []),
		});
		expect(done).toMatchObject({ state: "succeeded", error: null });
		expect(done.nodes.map((n) => [n.hostname, n.state, n.rebooted])).toEqual([
			["plain", "succeeded", false],
			["reboots", "succeeded", true],
			["drained", "succeeded", false],
			["leader", "succeeded", false],
			["leaving", "skipped", false],
		]);
		expect(done.nodes[0]?.upgraded).toBe(3);
		expect(moves).toEqual([
			...["plain drain", "plain active"],
			...["reboots drain", "reboots active"],
		]);
		expect(host(reboots).ran.at(-1)).toBe("reboot");
		expect(host(leaving).ran).toEqual([]);
		expect((await status(reboots))?.updates).toEqual([]);
		expect(events).toEqual([
			`node.patch_succeeded ${t.orgId} 4 nodes patched, 12 packages upgraded`,
		]);
	});

	test("a security-only run without reboots leaves the rest alone", async () => {
		const n = await addNode("n1");
		host(n).rebootFlag = true;
		await addRun([n], { securityOnly: true, reboot: "never" });
		expect((await work()).nodes[0]).toMatchObject({
			...{ state: "succeeded", upgraded: 2, rebooted: false },
		});
		expect(host(n).ran).toHaveLength(1);
		expect(host(n).ran[0]).toEndWith("--only-upgrade openssl libssl3");
	});

	const failures: {
		what: string;
		step: string;
		error: string;
		breaks?: (h: Host) => unknown;
		deps?: Partial<PatchDeps>;
	}[] = [
		{
			...{ what: "an unknown OS", step: "scan", error: "no supported" },
			breaks: (h) => (h.os = "ID=alpine"),
		},
		{
			...{ what: "tasks that stay", step: "drain", error: "leave" },
			deps: { tasksLeft: async () => 1 },
		},
		{
			...{ what: "a failed upgrade", step: "upgrade", error: "it broke" },
			breaks: (h) => (h.fails = { "apt-get -y": 100 }),
		},
		{
			...{ what: "an upgrade cut short", step: "upgrade", error: "null" },
			breaks: (h) => (h.fails = { "dpkg --configure": null }),
		},
		{
			...{ what: "a host that stays up", step: "rejoin", error: "come back" },
			breaks: (h) => {
				h.rebootFlag = true;
				h.reboot = async () => {};
			},
		},
		{
			...{ what: "a node Swarm misses", step: "rejoin", error: "come back" },
			breaks: (h) => (h.rebootFlag = true),
			deps: { online: async () => false },
		},
		{
			...{ what: "a service down", step: "healthy", error: "every service" },
			deps: { unhealthy: async () => ["web"] },
		},
	];
	test.each(failures)(
		"$what stops the run at $step; no node stays drained",
		async ({ step, breaks, error, ...f }) => {
			const [bad, next] = [await addNode("bad"), await addNode("next")];
			breaks?.(host(bad));
			await addRun([bad, next]);
			const done = await work(f.deps);
			expect(done).toMatchObject({
				state: "failed",
				error: expect.stringContaining(error),
			});
			expect(done.nodes).toMatchObject([
				{ state: "failed", step },
				{ state: "skipped", error: "an earlier node failed" },
			]);
			expect(moves.at(-1)).toBe("bad active");
			expect(host(next).ran).toEqual([]);
			expect(events).toHaveLength(1);
			expect(events[0]).toStartWith("node.patch_failed");
		},
	);

	test("a failure or a cancel leaves a node its owner drained as it was", async () => {
		const n = await addNode("n1", { desired: "drain" });
		host(n).fails = { "apt-get -y": 1 };
		await addRun([n]);
		expect((await work()).state).toBe("failed");
		expect(moves).toEqual([]);

		const free = await addNode("n2");
		const runId = await addRun([free, n]);
		const done = await work({
			tasksLeft: async () => {
				await t.db
					.update(patchRun)
					.set({ cancelRequested: true })
					.where(eq(patchRun.id, runId));
				return 1;
			},
		});
		expect(done).toMatchObject({ state: "cancelled", error: "cancelled" });
		expect(done.nodes.map((x) => x.state)).toEqual(["skipped", "skipped"]);
		expect(moves).toEqual(["n2 drain", "n2 active"]);
		expect(host(free).ran).toEqual([]);
	});

	test("a run whose worker died goes on where it was, without a second reboot", async () => {
		const n = await addNode("n1");
		const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000);
		const runId = await addRun([n], {
			...{ state: "running", claimedAt: minutesAgo(2) },
			nodes: [
				{
					...newRunNode(n),
					...{ state: "running", step: "rejoin", bootId: "boot-0:" },
				},
			],
		});
		const waiting = await addRun([n]);
		const other = await t.addOrg("Other");
		const elsewhere = id(
			await t.db
				.insert(patchRun)
				.values({ organizationId: other.orgId, trigger: "manual", nodes: [] })
				.returning(),
		);
		// One run at a time in an organization; another one's does not wait for it.
		expect((await claimRun(t.db))?.id).toBe(elsewhere);
		expect(await claimRun(t.db)).toBeUndefined();
		await t.db
			.update(patchRun)
			.set({ claimedAt: minutesAgo(4) })
			.where(eq(patchRun.id, runId));
		const done = await work();
		expect(done).toMatchObject({ id: runId, state: "succeeded" });
		expect(done.nodes[0]?.rebooted).toBe(true);
		expect(host(n).ran).toEqual([]);
		expect(moves).toEqual(["n1 active"]);
		expect((await claimRun(t.db))?.id).toBe(waiting);
	});

	test("the patch window queues its organization's active nodes, the leader last", async () => {
		await addNode("a-leader", { role: "manager", facts: { leader: true } });
		await addNode("b-worker");
		await addNode("c-manager", { role: "manager" });
		await addNode("d-drained", { desired: "drain" });
		const other = await t.addOrg("Another");
		await addNode("e-other", { organizationId: other.orgId });
		const queued = () =>
			t.db.select().from(patchRun).orderBy(asc(patchRun.createdAt));
		await queueWindowRun(t.ctx, t.orgId);
		await t.db.insert(patchPolicy).values({
			...{ organizationId: t.orgId, enabled: false },
			...{ securityOnly: true, reboot: "never" },
		});
		await queueWindowRun(t.ctx, t.orgId);
		expect(await queued()).toEqual([]);
		await t.db.update(patchPolicy).set({ enabled: true });
		await queueWindowRun(t.ctx, t.orgId);
		const [run, ...rest] = await queued();
		expect(rest).toEqual([]);
		expect(run).toMatchObject({
			...{ organizationId: t.orgId, trigger: "window", state: "queued" },
			...{ securityOnly: true, reboot: "never" },
		});
		const order = run?.nodes.map((n) => n.hostname);
		expect(order).toHaveLength(3);
		expect(order?.at(-1)).toBe("a-leader");
		expect(order?.toSorted()).toEqual(["a-leader", "b-worker", "c-manager"]);
	});

	test("a drained node is empty once only its global services still run", async () => {
		const ctx = {
			...t.ctx,
			docker: {
				services: {
					list: async () => [
						{ ID: "agent", Spec: { Mode: { Global: {} } } },
						{ ID: "web", Spec: { Mode: { Replicated: {} } } },
					],
				},
				tasks: {
					list: async (f: { node: string[] }) =>
						["agent running", "web running", "web shutdown"].map((s) => ({
							ServiceID: s.split(" ")[0],
							Status: { State: f.node[0] === "n1" ? s.split(" ")[1] : "new" },
						})),
				},
			},
		} as unknown as typeof t.ctx;
		const n = { swarmNodeId: "n1" } as PatchNode;
		expect(await clusterDeps(ctx).tasksLeft(n)).toBe(1);
	});

	test("every connected node is scanned, whatever happens to the one before", async () => {
		const [bad, good, offline, leaving] = [
			await addNode("a-bad"),
			await addNode("b-good"),
			await addNode("c-offline"),
			await addNode("d-leaving", { desired: "remove" }),
		];
		host(bad).os = "ID=alpine";
		for (const n of [bad, good, leaving])
			await t.ctx.bus.redis.set(`ls:nodes:${n.swarmNodeId}`, "{}");
		const nodes = {
			runJob(nodeId: string, { cmd }: { cmd: string[] }) {
				const done = host({ swarmNodeId: nodeId }).run(
					cmd.slice(cmd.indexOf("--") + 1),
				);
				const chunks = (async function* () {
					yield { stream: "stdout", data: Buffer.from((await done).stdout) };
				})();
				return Object.assign(chunks, {
					result: done.then((r) => ({ exitCode: r.code })),
				});
			},
		} as unknown as typeof t.ctx.nodes;
		await scanAll({ ...t.ctx, nodes });
		expect((await status(bad))?.error).toContain("no supported package");
		expect(await status(good)).toMatchObject({ securityCount: 2, error: null });
		expect(await status(offline)).toBeUndefined();
		expect(await status(leaving)).toBeUndefined();
	});

	test("only replicated services short of tasks hold a run back", async () => {
		const s = (Name: string, Mode: object, RunningTasks: number) => ({
			...{ Spec: { Name, Mode } },
			ServiceStatus: { RunningTasks, DesiredTasks: 2 },
		});
		const list = async () => [
			s("short", { Replicated: {} }, 1),
			s("full", { Replicated: {} }, 2),
			s("agent", { Global: {} }, 1),
		];
		expect(
			await unhealthyServices({ services: { list } } as never, {}),
		).toEqual(["short"]);
	});

	test("host commands enter the host's namespaces as argv, output and exit code come back", async () => {
		const jobs: Record<string, unknown>[] = [];
		const runner = {
			runJob(nodeId: string, job: object) {
				jobs.push({ nodeId, ...job });
				const chunks = (async function* () {
					yield { stream: "stdout", data: Buffer.from("out") };
					yield { stream: "stderr", data: Buffer.from("err") };
				})();
				return Object.assign(chunks, {
					result: Promise.resolve({ exitCode: 3 }),
				});
			},
		};
		const n = { id: "n", swarmNodeId: "swarm-1", organizationId: t.orgId };
		expect(
			await agentHost(runner as never, "busybox", n).run(["echo", "$(id)"]),
		).toEqual({ code: 3, stdout: "out", stderr: "err" });
		expect(jobs[0]).toMatchObject({ nodeId: "swarm-1", host: true });
		expect((jobs[0] as { cmd: string[] }).cmd.slice(-3)).toEqual([
			...["--", "echo", "$(id)"],
		]);
	});
});
