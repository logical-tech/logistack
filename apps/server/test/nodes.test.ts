import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
	auditLog,
	node,
	nodeJoin,
	nodeToken,
	serviceStatus,
	sshKey,
} from "@logistack/db";
import { RedisClient } from "bun";
import { eq, like } from "drizzle-orm";
import {
	acquireLease,
	type Cluster,
	cluster,
	createCluster,
	withLock,
} from "../src/cluster.ts";
import { createRuns, type Runs } from "../src/database.ts";
import { startServer } from "../src/index.ts";
import { revokeNode } from "../src/node-tokens.ts";
import { hasDocker, startWorld, type World } from "./harness.ts";

const ENROLL = "enrollment-token-0123456789";
// biome-ignore lint/suspicious/noExplicitAny: frames of either direction.
type Frame = any;

/** Waits for something another connection is about to do. */
async function until<T>(what: () => T | Promise<T>): Promise<NonNullable<T>> {
	for (let i = 0; i < 200; i++) {
		const v = await what();
		if (v) return v as NonNullable<T>;
		await Bun.sleep(20);
	}
	throw new Error("it never happened");
}

describe.skipIf(!hasDocker)("servers and what runs on them", () => {
	let w: World;
	let running: Awaited<ReturnType<typeof startServer>>;
	beforeAll(async () => {
		w = await startWorld();
		running = await startServer({
			...w.config,
			PORT: 0,
			LOGISTACK_AGENT_TOKEN: ENROLL,
		});
	}, 60_000);
	afterAll(async () => {
		await running?.stop();
		await w?.deps.db.$client.end();
	});

	const wsUrl = (path: string) =>
		`${running.server.url.href.replace("http", "ws")}${path}`;
	const open = (url: string, headers: Record<string, string>) => {
		const frames: Frame[] = [];
		const socket = new WebSocket(url, { headers } as never);
		const closed = Promise.withResolvers<number>();
		socket.binaryType = "arraybuffer";
		socket.onmessage = (e) =>
			frames.push(
				typeof e.data === "string"
					? JSON.parse(e.data)
					: new TextDecoder().decode(e.data as ArrayBuffer),
			);
		socket.onclose = (e) => closed.resolve(e.code);
		socket.onerror = () => {};
		return {
			socket,
			frames,
			closed: closed.promise,
			send: (m: object) => socket.send(JSON.stringify(m)),
			next: (type: string) =>
				until(() => frames.find((f) => f.type === type)) as Promise<Frame>,
			opened: () => until(() => socket.readyState === WebSocket.OPEN),
		};
	};
	/** An agent as an older release speaks: protocol 1, no optional capabilities unless given. */
	const agent = async (
		token: string,
		nodeId: string,
		{ capabilities = [] as string[], says = nodeId } = {},
	) => {
		const a = open(wsUrl("api/agent/ws"), {
			authorization: `Bearer ${token}`,
			"x-logistack-node-id": nodeId,
		});
		await a.opened();
		a.send({
			type: "hello",
			protocol: 1,
			nodeId: says,
			hostname: `host-${nodeId}`,
			version: "0.1.0",
			capabilities,
		});
		return a;
	};
	/** The status a refused agent gets. */
	const refused = async (token: string, nodeId: string) => {
		const r = await fetch(`${running.server.url.href}api/agent/ws`, {
			headers: {
				authorization: `Bearer ${token}`,
				"x-logistack-node-id": nodeId,
				connection: "Upgrade",
				upgrade: "websocket",
				"sec-websocket-version": "13",
				"sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
			},
		});
		return r.status;
	};

	test("a server enrolls once and from then on only its own token admits it", async () => {
		expect(await refused("wrong", "n1")).toBe(401);
		const first = await agent(ENROLL, "n1");
		const { nodeToken: token } = await first.next("hello.ok");
		expect(token).toStartWith("lsn_");
		const [row] = await w.db.select().from(node);
		expect(row).toMatchObject({ organizationId: w.A, swarmNodeId: "n1" });
		expect(JSON.stringify(await w.db.select().from(nodeToken))).not.toContain(
			token,
		);

		// Any server holding the shared token must not become n1.
		expect(await refused(ENROLL, "n1")).toBe(409);
		expect(await refused(token, "n2")).toBe(403);
		const liar = await agent(ENROLL, "n2", { says: "n1" });
		expect(await liar.closed).toBe(1008);
		expect(await w.db.$count(node)).toBe(1);

		const again = await agent(token, "n1");
		expect((await again.next("hello.ok")).nodeToken).toBeUndefined();
		// The dashboard trusts what the server says now over the last status written.
		const shown = async () => (await w.ok("owner", "GET", "/nodes"))[0];
		for (const [status, desired, seen] of [
			["pending", "active", "ready"],
			["down", "active", "ready"],
			["ready", "drain", "draining"],
		] as const) {
			await w.db.update(node).set({ status, desired });
			expect((await shown()).status).toBe(seen);
		}
		const { lastSeenAt } = await shown();
		again.send({ type: "heartbeat", at: Date.now() });
		await until(async () => (await shown()).lastSeenAt > lastSeenAt);
		// The newer connection is the server's; the older one is dropped.
		expect(await first.closed).toBe(4000);

		await revokeNode(w.db, cluster(w.config.REDIS_URL), "n1");
		expect(await again.closed).toBe(4001);
		expect(await refused(token, "n1")).toBe(401);
		expect(await refused(ENROLL, "n1")).toBe(403);
		await w.db.delete(node);
		const back = await agent(ENROLL, "n1");
		expect((await back.next("hello.ok")).nodeToken).toStartWith("lsn_");
		back.socket.close();
	});

	test("two servers racing on one identity leave a single live token", async () => {
		const racers = await Promise.all(
			[1, 2, 3].map(() => agent(ENROLL, "raced").catch(() => undefined)),
		);
		await until(async () =>
			w.db.$count(nodeToken, like(nodeToken.tokenHash, "%")),
		);
		await Bun.sleep(200);
		const [raced] = await w.db
			.select()
			.from(node)
			.where(eq(node.swarmNodeId, "raced"));
		expect(
			await w.db.$count(nodeToken, eq(nodeToken.nodeId, raced?.id as string)),
		).toBe(1);
		for (const r of racers) r?.socket.close();
	});

	test("a terminal needs a fresh ticket, its own person and the right to a shell", async () => {
		const a = await agent(ENROLL, "term");
		await a.next("hello.ok");
		await w.db.insert(serviceStatus).values({
			serviceId: w.web,
			observed: "running",
			tasks: [
				{ id: "t1", slot: 1, nodeId: "term", state: "running", error: null },
			],
		});
		const body = { shell: "sh", rows: 24, cols: 80 };
		const ask = (who: "owner" | "admin" | "developer", extra: object = {}) =>
			w.as(who, "POST", `/services/${w.web}/exec`, { ...body, ...extra });
		expect((await ask("developer")).status).toBe(403);
		expect((await ask("owner", { taskId: "another" })).status).toBe(409);
		const ticket = async (who: "owner" | "admin") =>
			(await ask(who)).json.ticket as string;
		const shell = (who: "owner" | "admin", t: string) =>
			open(wsUrl(`ws/exec?ticket=${t}`), {
				...w.headers[who],
				origin: w.config.WEB_ORIGIN,
			});
		// Somebody else's ticket; and using it burns it.
		const stolen = await ticket("owner");
		expect(await shell("admin", stolen).closed).not.toBe(1000);
		expect(await shell("owner", stolen).closed).not.toBe(1000);
		const demoted = await ticket("admin");
		await w.setMemberRole("admin", "developer");
		expect(await shell("admin", demoted).closed).not.toBe(1000);
		await w.setMemberRole("admin", "admin");
		expect(a.frames.some((f) => f.type === "exec.start")).toBe(false);

		const t = shell("owner", await ticket("owner"));
		const start = await a.next("exec.start");
		expect(start).toMatchObject({
			target: { kind: "task", taskId: "t1" },
			cmd: ["sh"],
			tty: true,
		});
		await t.next("ready");
		t.send({ type: "input", data: "id\n" });
		const stdin = await a.next("exec.stdin");
		expect(Buffer.from(stdin.data, "base64").toString()).toBe("id\n");
		a.send({
			type: "exec.output",
			id: start.id,
			stream: "stdout",
			data: Buffer.from("uid=0").toString("base64"),
		});
		a.send({ type: "exec.exit", id: start.id, code: 3 });
		expect(await t.next("exit")).toEqual({ type: "exit", code: 3 });
		expect(t.frames).toContain("uid=0");
		const end = await until(async () => {
			const rows = await w.db
				.select()
				.from(auditLog)
				.where(like(auditLog.action, "service.exec%"));
			return rows.find((r) => r.action === "service.exec_end");
		});
		expect(end.diff).toMatchObject({ shell: "sh", exitCode: 3 });
		a.socket.close();
	}, 20_000);

	test("a request to a server fails at once when it is gone, dies under it, or is too old", async () => {
		const job = {
			kind: "container",
			image: "busybox",
			cmd: ["true"],
			containerName: "ls-test-job",
			timeoutSec: 60,
		};
		const run = async (nodeId: string) => {
			const h = w.deps.nodes.runJob(nodeId, job as never);
			for await (const _ of h);
			return h.result;
		};
		await expect(run("nowhere")).rejects.toMatchObject({ code: "offline" });
		const a = await agent(ENROLL, "old");
		await a.next("hello.ok");
		await until(() =>
			running.agents.connected().some((n) => n.nodeId === "old"),
		);
		await Bun.sleep(100);
		const dir = w.deps.nodes.archive("old", {
			op: "host-dirs",
			path: "/",
		} as never);
		await expect(
			(async () => {
				for await (const _ of dir);
				await dir.result;
			})(),
		).rejects.toMatchObject({ code: "bad_request" });
		const dying = run("old");
		await a.next("run.job");
		a.socket.close();
		await expect(dying).rejects.toMatchObject({ code: "disconnected" });
	}, 20_000);

	test("the server LogiStack runs on is never drained or removed", async () => {
		await w.db.insert(node).values(
			["lead", "spare"].map((id) => ({
				id,
				organizationId: w.A,
				swarmNodeId: `swarm-${id}`,
				hostname: id,
				address: "10.0.0.1",
				role: "manager" as const,
				facts: { leader: id === "lead" },
				labels: { "logistack.system": "true" },
			})),
		);
		const patch = (id: string, body: object) =>
			w.as("owner", "PATCH", `/nodes/${id}`, body);
		expect((await patch("lead", { desired: "drain" })).status).toBe(400);
		expect((await w.as("owner", "DELETE", "/nodes/lead")).status).toBe(400);
		expect((await patch("spare", { desired: "drain" })).status).toBe(200);
		expect((await w.as("owner", "DELETE", "/nodes/spare")).status).toBe(202);
		expect((await patch("spare", { desired: "active" })).status).toBe(409);
		const rows = await w.db
			.select()
			.from(node)
			.where(like(node.swarmNodeId, "swarm-%"));
		expect(Object.fromEntries(rows.map((r) => [r.id, r.desired]))).toEqual({
			lead: "active",
			spare: "remove",
		});
	});

	test("adding a server goes step by step, with a key of the organization", async () => {
		await w.db.insert(sshKey).values(
			(
				[
					["key-a", w.A],
					["key-b", w.B],
				] as const
			).map(([id, organizationId]) => ({
				id,
				organizationId,
				name: id,
				publicKey: "ssh-ed25519 AAAA",
				privateKeyEncrypted: "x",
				fingerprint: id,
			})),
		);
		const input = {
			name: "Second",
			host: "203.0.113.9",
			port: 22,
			sshUser: "root",
			sshKeyId: "key-a",
			role: "worker",
		};
		expect(
			(
				await w.as("owner", "POST", "/nodes/joins", {
					...input,
					sshKeyId: "key-b",
				})
			).status,
		).toBe(404);
		const { id } = await w.ok("owner", "POST", "/nodes/joins", input);
		const step = async (s: string) =>
			(await w.as("owner", "POST", `/nodes/joins/${id}/steps`, { step: s }))
				.status;
		const now = (values: Partial<typeof nodeJoin.$inferInsert>) =>
			w.db.update(nodeJoin).set(values).where(eq(nodeJoin.id, id));
		expect(await step("preflight")).toBe(409); // the test is still queued
		await now({ state: "succeeded", hostKey: "pinned" });
		expect(await step("bootstrap")).toBe(409);
		expect(await step("preflight")).toBe(202);
		await now({ state: "failed" });
		expect(await step("bootstrap")).toBe(409);
		// Another machine: the pinned host key and the finished steps no longer count.
		await w.ok("owner", "PUT", `/nodes/joins/${id}`, {
			...input,
			host: "203.0.113.10",
		});
		const [row] = await w.db.select().from(nodeJoin);
		expect(row).toMatchObject({ step: "test", state: "queued", hostKey: null });
		await now({ step: "bootstrap", state: "succeeded" });
		expect(await step("test")).toBe(409);
	});

	describe("what two copies of the api must not do together", () => {
		let a: RedisClient;
		let b: RedisClient;
		beforeAll(() => {
			a = new RedisClient(w.config.REDIS_URL);
			b = new RedisClient(w.config.REDIS_URL);
		});
		afterAll(() => {
			for (const c of [a, b]) c?.close();
		});

		test("a lease has one holder, who keeps it, notices losing it and frees only its own", async () => {
			const held = await acquireLease(a, "t:lease", 300);
			expect(await acquireLease(b, "t:lease", 300)).toBeUndefined();
			await Bun.sleep(500);
			expect(await acquireLease(b, "t:lease", 300)).toBeUndefined();
			expect(held?.lost).toBe(false);
			await b.send("SET", ["t:lease", "someone else"]);
			await Bun.sleep(250);
			expect(held?.lost).toBe(true);
			await held?.release();
			expect(await b.get("t:lease")).toBe("someone else");
		});

		test("a query is cancelled from the other copy, by its owner only, and runs under one id once", async () => {
			const clusters = [a, b].map(() => createCluster(w.config.REDIS_URL));
			const runs = [a, b].map((redis, i) =>
				createRuns(redis, clusters[i] as Cluster),
			) as [Runs, Runs];
			const owner = { serviceId: "svc", actorId: "me" };
			const started = Promise.withResolvers<void>();
			const running = runs[0].run(
				owner,
				"run-1",
				(signal) =>
					new Promise<string>((done) => {
						signal.addEventListener("abort", () => done("aborted"));
						started.resolve();
					}),
			);
			await started.promise;
			await expect(
				runs[1].run(owner, "run-1", async () => "twice"),
			).rejects.toThrow("already started");
			expect([
				await runs[1].cancel("svc", "someone else", "run-1"),
				await runs[1].cancel("another", "me", "run-1"),
				await runs[1].cancel("svc", "me", "run-1"),
			]).toEqual([false, false, true]);
			expect(await running).toBe("aborted");
			expect(await runs[1].cancel("svc", "me", "run-1")).toBe(false);
			for (const c of clusters) c.close();
		});

		test("work under one lock runs one after the other, and a failure frees it", async () => {
			const order: string[] = [];
			const work =
				(name: string, fails = false) =>
				async () => {
					order.push(`${name} in`);
					await Bun.sleep(50);
					order.push(`${name} out`);
					if (fails) throw new Error("failed");
				};
			const first = withLock(a, "t:lock", work("a", true), { pollMs: 5 });
			await Bun.sleep(10);
			const second = withLock(b, "t:lock", work("b"), { pollMs: 5 });
			await expect(first).rejects.toThrow("failed");
			await second;
			expect(order).toEqual(["a in", "a out", "b in", "b out"]);
		});
	});
});
