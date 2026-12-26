import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import { deriveNodeStatus } from "@logistack/contracts";
import { encrypt } from "@logistack/core";
import { node, nodeJoin, sshKey } from "@logistack/db";
import { eq } from "drizzle-orm";
import { claimJoin, runJoinStep } from "../src/node-join.ts";
import {
	bootstrapScript,
	parsePreflight,
	preflightScript,
} from "../src/node-scripts.ts";
import { syncNodes } from "../src/nodes.ts";
import { sshArgv } from "../src/ssh.ts";
import {
	docker,
	hasDocker,
	hasSwarm,
	id,
	type TestWorker,
	testWorker,
	until,
} from "./harness.ts";

const INGRESS = "logistack.ingress";
const labelsOf = (nodeId: string) =>
	JSON.parse(
		docker("node", "inspect", nodeId, "--format", "{{json .Spec.Labels}}"),
	) as Record<string, string>;

const self = hasSwarm ? docker("info", "--format", "{{.Swarm.NodeID}}") : "";
/** A real install on this machine owns the ingress label: leave that node alone. */
const free = !!self && labelsOf(self)[INGRESS] === undefined;

describe.skipIf(!free)("nodes of the Swarm", () => {
	let t: TestWorker;
	const zone = `ls-test.zone-${crypto.randomUUID().slice(0, 4)}`;

	const row = async (swarmNodeId = self) =>
		(
			await t.db.select().from(node).where(eq(node.swarmNodeId, swarmNodeId))
		)[0];
	const set = (values: Partial<typeof node.$inferInsert>) =>
		t.db.update(node).set(values).where(eq(node.swarmNodeId, self));

	beforeAll(async () => {
		t = await testWorker("nod");
		docker("node", "update", "--label-add", `${INGRESS}=pending`, self);
	}, 60_000);
	afterAll(async () => {
		Bun.spawnSync(["docker", "node", "update", "--label-rm", INGRESS, self], {
			stdout: "ignore",
			stderr: "ignore",
		});
		Bun.spawnSync(["docker", "node", "update", "--label-rm", zone, self], {
			stdout: "ignore",
			stderr: "ignore",
		});
		await t?.stop();
	});

	test("the installer's labels flow in, the user's flow out, neither overwrites the other", async () => {
		await syncNodes(t.ctx);
		expect(await row()).toMatchObject({
			organizationId: t.orgId,
			desired: "active",
			status: "pending",
			labels: { [INGRESS]: "pending" },
		});

		docker("node", "update", "--label-add", `${INGRESS}=true`, self);
		await set({ labels: { [zone]: "a", [INGRESS]: "pending" } });
		await syncNodes(t.ctx);
		expect(labelsOf(self)).toMatchObject({ [INGRESS]: "true", [zone]: "a" });
		expect((await row())?.labels).toEqual({ [INGRESS]: "true", [zone]: "a" });

		await set({ labels: {} });
		await syncNodes(t.ctx);
		expect(labelsOf(self)[zone]).toBeUndefined();
		expect(labelsOf(self)[INGRESS]).toBe("true");
	});

	test("the node this runs on is never removed; a node that left is marked down, or forgotten when asked", async () => {
		await set({ desired: "remove" });
		const gone = (swarmNodeId: string, desired: "active" | "remove") => ({
			...{ organizationId: t.orgId, swarmNodeId, desired },
			...{ hostname: swarmNodeId, address: "203.0.113.9", role: "worker" },
			status: "ready",
		});
		await t.db
			.insert(node)
			.values([
				gone("left", "active"),
				gone("removed", "remove"),
			] as (typeof node.$inferInsert)[]);
		await syncNodes(t.ctx);
		expect(await row()).toMatchObject({ desired: "active" });
		expect(
			docker("node", "inspect", self, "--format", "{{.Spec.Availability}}"),
		).toBe("active");
		expect(await row("left")).toMatchObject({ status: "down" });
		expect(await row("removed")).toBeUndefined();
	});
});

describe.skipIf(!hasDocker)("adding a node", () => {
	let t: TestWorker;
	beforeAll(async () => {
		t = await testWorker("joi");
	}, 60_000);
	afterAll(() => t?.stop());

	const addKey = async (privateKey: string) =>
		id(
			await t.db
				.insert(sshKey)
				.values({
					...{ organizationId: t.orgId, name: "k", publicKey: "p" },
					...{ fingerprint: crypto.randomUUID(), type: "ed25519" },
					privateKeyEncrypted: await encrypt(t.ctx.masterKey, privateKey),
				} as typeof sshKey.$inferInsert)
				.returning(),
		);
	const addJoin = async (values: Partial<typeof nodeJoin.$inferInsert>) =>
		id(
			await t.db
				.insert(nodeJoin)
				.values({
					...{ organizationId: t.orgId, name: "n", host: "203.0.113.9" },
					sshUser: "root",
					...values,
				} as typeof nodeJoin.$inferInsert)
				.returning(),
		);

	test("a queued step is taken once, and again only when its worker died", async () => {
		const joinId = await addJoin({ sshKeyId: await addKey("k") });
		const claims = await Promise.all([claimJoin(t.ctx), claimJoin(t.ctx)]);
		expect(claims.filter(Boolean).map((c) => c?.id)).toEqual([joinId]);
		const age = (minutes: number) =>
			t.db
				.update(nodeJoin)
				.set({ claimedAt: new Date(Date.now() - minutes * 60_000) });
		await age(14);
		expect(await claimJoin(t.ctx)).toBeUndefined();
		await age(16);
		expect((await claimJoin(t.ctx))?.id).toBe(joinId);
	});

	test.skipIf(!hasSwarm)(
		"the first connection pins the host key; a different one is refused from then on",
		async () => {
			const key = join(t.workDir, "id");
			Bun.spawnSync(["ssh-keygen", "-qt", "ed25519", "-N", "", "-f", key]);
			const sshd = `${t.prefix}sshd`;
			docker(
				...["run", "-d", "--name", sshd, "-p", "127.0.0.1::2222"],
				...["-e", `PUBLIC_KEY=${(await Bun.file(`${key}.pub`).text()).trim()}`],
				...["-e", "USER_NAME=deploy", "-e", "SUDO_ACCESS=true"],
				"lscr.io/linuxserver/openssh-server:10.3_p1-r1-ls241",
			);
			const port = Number(docker("port", sshd, "2222").split(":").at(-1));
			await until("sshd", () =>
				Bun.spawnSync(["ssh-keyscan", "-p", String(port), "127.0.0.1"], {
					stderr: "ignore",
				})
					.stdout.toString()
					.includes("ssh-ed25519"),
			);
			const joinId = await addJoin({
				...{ host: "127.0.0.1", port, sshUser: "deploy" },
				sshKeyId: await addKey(await Bun.file(key).text()),
			});
			const step = async (values: Partial<typeof nodeJoin.$inferInsert>) => {
				await t.db
					.update(nodeJoin)
					.set({ state: "queued", ...values })
					.where(eq(nodeJoin.id, joinId));
				const claimed = await claimJoin(t.ctx);
				if (claimed?.id !== joinId) throw new Error("claimed another step");
				await runJoinStep(t.ctx, claimed);
				const [after] = await t.db
					.select()
					.from(nodeJoin)
					.where(eq(nodeJoin.id, joinId));
				if (!after) throw new Error("the join vanished");
				return after;
			};
			const tested = await step({ step: "test" });
			expect(tested).toMatchObject({ state: "succeeded", error: null });
			expect(tested.hostKey).toContain("ssh-ed25519");
			expect(tested.log.join("\n")).toContain("Connected as deploy");

			// This image cannot join a Swarm: the preflight says why instead of going on.
			const checked = await step({ step: "preflight" });
			expect(checked.checks?.find((c) => c.id === "privileges")?.status).toBe(
				"ok",
			);
			const failed = checked.checks?.filter((c) => c.status === "fail") ?? [];
			expect(checked.state).toBe(failed.length ? "failed" : "succeeded");

			const other =
				"AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl";
			const spoofed = await step({
				step: "test",
				hostKey: `[127.0.0.1]:${port} ssh-ed25519 ${other}\n`,
			});
			expect(spoofed.state).toBe("failed");
			expect(spoofed.error).toMatch(/host key|verification/i);
			expect(spoofed.hostKey).toContain(other);
		},
		60_000,
	);

	/** An `ssh` that notes how it was called and answers as the host would. */
	const withSsh = async (answer: string, run: () => Promise<unknown>) => {
		const bin = join(t.workDir, crypto.randomUUID());
		await Bun.write(
			join(bin, "ssh"),
			`#!/bin/sh
printf '%s\\n' "$@" >> '${bin}/argv'
for a; do case "$a" in UserKnownHostsFile=*) cat "\${a#*=}" >> '${bin}/argv' ;; esac; done
cat >> '${bin}/stdin'
${answer}
`,
		);
		Bun.spawnSync(["chmod", "+x", join(bin, "ssh")]);
		// Bun looks programs up in the PATH it was started with, so the name is swapped here.
		const { spawn } = Bun;
		const swapped = spyOn(Bun, "spawn").mockImplementation(((
			[program, ...args]: string[],
			options: object,
		) =>
			spawn(
				[program === "ssh" ? join(bin, "ssh") : `${program}`, ...args],
				options,
			)) as typeof spawn);
		try {
			await run();
		} finally {
			swapped.mockRestore();
		}
		const read = async (name: string) => {
			const file = Bun.file(join(bin, name));
			return (await file.exists()) ? file.text() : "";
		};
		return { argv: await read("argv"), stdin: await read("stdin") };
	};

	test.skipIf(!hasSwarm)(
		"a host joins with its role's token on stdin; its row and labels follow, a failure says why",
		async () => {
			const specs: { Labels?: Record<string, string> }[] = [];
			const { nodes, swarm } = t.ctx.docker;
			const ctx = {
				...t.ctx,
				docker: {
					...t.ctx.docker,
					nodes: {
						...nodes,
						update: async (_i: string, _v: number, spec: object) =>
							void specs.push(spec),
					},
					swarm: {
						...swarm,
						joinTokens: async () => ({ Worker: "TOKEN-W", Manager: "TOKEN-M" }),
					},
				},
			} as unknown as typeof t.ctx;
			await t.ctx.bus.redis.set(`ls:nodes:${self}`, "{}");
			const sshKeyId = await addKey("k");
			const joinWith = async (
				answer: string,
				values: Partial<typeof nodeJoin.$inferInsert> = {},
			) => {
				const joinId = await addJoin({
					...{ sshKeyId, step: "bootstrap", hostKey: "pinned", ...values },
				});
				const claimed = await claimJoin(ctx);
				if (claimed?.id !== joinId) throw new Error("claimed another step");
				const sent = await withSsh(answer, () => runJoinStep(ctx, claimed));
				const [row] = await t.db
					.select()
					.from(nodeJoin)
					.where(eq(nodeJoin.id, joinId));
				return { ...sent, row };
			};
			const ok = await joinWith(`echo LS_NODE_ID=${self}`, {
				labels: { disk: "ssd" },
			});
			expect(ok.row).toMatchObject({
				...{ state: "succeeded", error: null, swarmNodeId: self },
			});
			expect(ok.stdin).toContain("TOKEN-W");
			expect(ok.stdin).not.toContain("TOKEN-M");
			expect(ok.argv).not.toContain("TOKEN");
			expect(ok.argv).toContain("StrictHostKeyChecking=yes\n");
			expect(ok.argv).toContain("pinned");
			expect(specs[0]?.Labels).toMatchObject({ disk: "ssd" });
			const [added] = await t.db
				.select()
				.from(node)
				.where(eq(node.swarmNodeId, self));
			expect(added).toMatchObject({
				...{ id: ok.row?.nodeId, organizationId: t.orgId },
				labels: { disk: "ssd" },
			});

			const manager = await joinWith(`echo LS_NODE_ID=${self}`, {
				role: "manager",
			});
			expect(manager.stdin).toContain("TOKEN-M");
			const failed = await joinWith(
				"echo first >&2; echo no route >&2; exit 1",
			);
			expect(failed.row).toMatchObject({ state: "failed", error: "no route" });
			expect((await joinWith("echo joined")).row).toMatchObject({
				state: "failed",
			});
			await t.db.delete(node);
		},
	);

	test.skipIf(!hasSwarm)(
		"removing a node drains it, waits for its tasks, then forgets it",
		async () => {
			const [real] = await t.ctx.docker.nodes.list();
			if (!real) throw new Error("no node");
			// A second machine cannot be had here, so the engine's answers about one are made up.
			let worker = {
				...{ ...real, ID: "second" },
				ManagerStatus: undefined,
				Spec: { ...real.Spec, Role: "worker", Availability: "active" },
				Status: { ...real.Status, State: "down" },
			} as typeof real;
			let running = 1;
			const removed: unknown[] = [];
			const { nodes, tasks } = t.ctx.docker;
			const ctx = {
				...t.ctx,
				docker: {
					...t.ctx.docker,
					nodes: {
						...nodes,
						list: async () => (removed.length ? [] : [worker]),
						update: async (
							_i: string,
							_v: number,
							Spec: typeof worker.Spec,
						) => {
							worker = { ...worker, Spec };
						},
						remove: async (...args: unknown[]) => void removed.push(args),
					},
					tasks: { ...tasks, list: async () => Array(running).fill({}) },
				},
			} as unknown as typeof t.ctx;
			await syncNodes(ctx);
			await t.db.update(node).set({ desired: "remove" });
			await syncNodes(ctx);
			expect(worker.Spec.Availability).toBe("drain");
			await syncNodes(ctx);
			await syncNodes(ctx);
			expect(removed).toEqual([]);
			running = 0;
			await syncNodes(ctx);
			expect(removed).toEqual([["second", true]]);
			expect(await t.db.select().from(node)).toEqual([]);

			// One still up is told to leave first, with the key and host key it was added with.
			removed.length = 0;
			await addJoin({
				...{ sshKeyId: await addKey("k"), state: "succeeded" },
				...{ hostKey: "pinned", swarmNodeId: "second" },
			});
			worker = { ...worker, Status: { ...worker.Status, State: "ready" } };
			await syncNodes(ctx);
			await t.db.update(node).set({ desired: "remove" });
			const { argv, stdin } = await withSsh("exit 255", () => syncNodes(ctx));
			expect(argv).toContain("pinned");
			expect(stdin).toContain("docker swarm leave");
			expect(removed).toEqual([["second", true]]);
		},
	);
});

describe("ssh to a new node", () => {
	const files = { key: "/tmp/k", knownHosts: "/tmp/kh" };
	const root = { host: "203.0.113.9", port: 22, user: "root" };

	test("the target sits in its own argv slots after the options, and the remote command is constant", () => {
		const argv = sshArgv({ ...root, port: 2222, user: "deploy" }, files, false);
		expect(argv.slice(-4)).toEqual(["--", "203.0.113.9", "sh", "-s"]);
		expect(argv[argv.indexOf("-l") + 1]).toBe("deploy");
		expect(argv[argv.indexOf("-p") + 1]).toBe("2222");
		expect(argv).toContain("BatchMode=yes");
		expect(argv).toContain("UserKnownHostsFile=/tmp/kh");
		expect(argv).toContain("StrictHostKeyChecking=accept-new");
		expect(sshArgv(root, files, true)).toContain("StrictHostKeyChecking=yes");
	});

	test.each([
		{ host: "-oProxyCommand=touch /tmp/pwned" },
		{ host: "host; rm -rf /" },
		{ host: "$(id)" },
		{ user: "-oProxyCommand=x" },
		{ user: "root user" },
		{ port: 0 },
		{ port: 65_536 },
	])("refuses %p", (bad) => {
		expect(() => sshArgv({ ...root, ...bad }, files, false)).toThrow();
	});

	test("a hostile join token stays data in the script", () => {
		const script = (token: string) =>
			bootstrapScript({ token, manager: "10.0.0.1:2377", role: "worker" });
		const token = `a'b $(echo pwned) \`echo pwned\``;
		const line = script(token)
			.split("\n")
			.find((l) => l.includes("TOKEN="));
		const p = Bun.spawnSync(["sh"], {
			stdin: new TextEncoder().encode(`${line}\nprintf %s "$TOKEN"`),
		});
		expect(p.stdout.toString()).toBe(token);
		for (const s of [
			script("t"),
			preflightScript({ host: "10.0.0.1", port: 2377 }),
		])
			expect(
				Bun.spawnSync(["sh", "-n"], { stdin: new TextEncoder().encode(s) })
					.exitCode,
			).toBe(0);
	});
});

test("the preflight blocks a host that cannot join and warns about the rest", () => {
	const healthy = {
		...{ os: "Ubuntu 24.04 LTS", os_id: "ubuntu", arch: "x86_64" },
		mem_kb: String(4 * 1024 ** 2),
		disk_kb: String(80 * 1024 ** 2),
		...{ privileges: "sudo", docker: "", swarm: "inactive" },
		...{ port_2377: "free", port_7946: "free", manager: "reachable" },
	};
	const status = (changes: Partial<typeof healthy> = {}) =>
		Object.fromEntries(
			parsePreflight(
				Object.entries({ ...healthy, ...changes })
					.map(([k, v]) => `${k}=${v}`)
					.join("\n"),
			).map((c) => [c.id, c.status]),
		);
	expect(Object.values(status())).not.toContain("fail");
	expect(status()).toMatchObject({ os: "ok", overlay: "warn" });
	expect(
		status({
			...{ privileges: "none", manager: "unreachable" },
			...{ mem_kb: "400000", disk_kb: "1000000" },
		}),
	).toMatchObject({
		...{ privileges: "fail", manager: "fail", memory: "fail", disk: "fail" },
	});
	expect(status({ os_id: "arch", swarm: "active" })).toMatchObject({
		os: "warn",
		swarm: "warn",
	});
});

test.each([
	[{}, "ready"],
	[{ availability: "drain" }, "draining"],
	[{ swarmState: "down" }, "down"],
	[{ agentPresent: false }, "down"],
	[{ agentPresent: false, agentEverSeen: false }, "pending"],
] as const)("a node with %p is %s", (change, status) => {
	const healthy = {
		swarmState: "ready",
		availability: "active",
		agentPresent: true,
		agentEverSeen: true,
	} as const;
	expect(deriveNodeStatus({ ...healthy, ...change })).toBe(status);
});
