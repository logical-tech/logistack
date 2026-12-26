import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { auditLog, deployment, member, project } from "@logistack/db";
import { eq } from "drizzle-orm";
import { reconcilePass } from "../src/reconcile.ts";
import {
	hasSwarm,
	id,
	startAgent,
	type TestWorker,
	testWorker,
	until,
	webApp,
} from "./harness.ts";

const ORIGIN = "http://localhost:5173";
const owner = {
	...{ name: "Olivia Owner", email: "owner@example.com" },
	password: "correct horse battery",
};

/** What a browser sees of a running service: worker, api, agent and container together. */
describe.skipIf(!hasSwarm)("a service seen from the browser", () => {
	let t: TestWorker;
	let agent: Awaited<ReturnType<typeof startAgent>>;
	let web: string;
	let cookie: string;

	const base = () => `127.0.0.1:${agent.api.server.port}`;
	const call = (method: string, path: string, body?: unknown) =>
		fetch(`http://${base()}${path}`, {
			method,
			headers: { cookie, origin: ORIGIN, "content-type": "application/json" },
			body: body === undefined ? undefined : JSON.stringify(body),
		});
	const socket = async (path: string) => {
		const ws = new WebSocket(`ws://${base()}${path}`, {
			headers: { cookie },
		} as unknown as string[]);
		ws.binaryType = "arraybuffer";
		// biome-ignore lint/suspicious/noExplicitAny: arbitrary JSON messages.
		const messages: any[] = [];
		let output = "";
		ws.onmessage = (e) => {
			if (typeof e.data === "string") messages.push(JSON.parse(e.data));
			else output += new TextDecoder().decode(e.data);
		};
		const closed = new Promise<void>((r) => {
			ws.onclose = () => r();
		});
		await until(`socket ${path}`, () => ws.readyState === WebSocket.OPEN);
		return {
			...{ messages, closed, output: () => output },
			send: (m: object) => ws.send(JSON.stringify(m)),
			of: (type: string) => messages.filter((m) => m.type === type),
			close: () => ws.close(),
		};
	};

	beforeAll(async () => {
		t = await testWorker("pag", { swarm: true });
		agent = await startAgent(t);
		cookie = "";
		const setup = await call("POST", "/api/setup", {
			...{ owner, organization: { name: "Browser" } },
			instance: {
				...{ publicUrl: "https://ls.example.com", localRegistryEnabled: false },
				...{ generatedDomainBase: "sslip", letsencryptEmail: "o@example.com" },
			},
		});
		expect(setup.status).toBe(201);
		const signIn = await call("POST", "/api/auth/sign-in/email", owner);
		cookie = signIn.headers
			.getSetCookie()
			.map((c) => c.split(";")[0])
			.join("; ");
		const [m] = await t.db.select().from(member);
		await t.db.update(project).set({ organizationId: m?.organizationId });
		web = await t.addService(
			webApp({
				command: [
					"sh",
					"-c",
					"i=0; while :; do echo tick $i; i=$((i+1)); sleep 0.2; done",
				],
			}),
		);
		expect((await t.deploy(web)).status).toBe("healthy");
		await reconcilePass(t.ctx);
	}, 90_000);
	afterAll(async () => {
		await agent?.stop();
		await t?.stop();
	}, 60_000);

	test("its logs arrive live, in order, from the lines asked for", async () => {
		const s = await socket("/ws");
		const channel = `service-logs:${web}`;
		s.send({ type: "subscribe", channel, options: { tail: 3 } });
		await until("six lines", () => s.of("line").length >= 6);
		s.close();
		expect(s.of("line")[0]).toMatchObject({
			...{ channel, slot: 1, stream: "stdout" },
			at: expect.stringMatching(/Z$/),
		});
		const ticks = s.of("line").map((l) => Number(l.line.split(" ")[1]));
		expect(ticks.slice(1)).toEqual(ticks.slice(0, -1).map((n) => n + 1));
	}, 30_000);

	test("a terminal runs in its container, once per ticket, and leaves an audit trail", async () => {
		const res = await call("POST", `/api/services/${web}/exec`, {
			...{ shell: "sh", rows: 24, cols: 80 },
		});
		expect(res.status).toBe(201);
		const { ticket } = (await res.json()) as { ticket: string };
		const s = await socket(`/ws/exec?ticket=${ticket}`);
		await until("ready", () => s.of("ready").length);
		s.send({ type: "input", data: "echo $((6*7))\n" });
		await until("the answer", () => /\r\n42\r\n/.test(s.output()));
		s.send({ type: "input", data: "exit 7\n" });
		await s.closed;
		expect(s.of("exit")).toEqual([{ type: "exit", code: 7 }]);
		const [end] = await until("the audit entry", async () => {
			const rows = await t.db
				.select()
				.from(auditLog)
				.where(eq(auditLog.action, "service.exec_end"));
			return rows.length > 0 && rows;
		});
		expect(end).toMatchObject({
			...{ resourceId: web, diff: { shell: "sh", exitCode: 7 } },
		});
	}, 30_000);

	test("a deployment's log is replayed, then followed, each line once", async () => {
		const running = id(
			await t.db
				.insert(deployment)
				.values({ serviceId: web, trigger: "manual", status: "building" })
				.returning(),
		);
		const say = (n: number) => t.ctx.bus.publishLog(running, `step ${n}`);
		await say(0);
		await say(1);
		const s = await socket("/ws");
		s.send({ type: "subscribe", channel: `deployment-log:${running}` });
		await until("the replay", () => s.of("line").length === 2);
		await say(2);
		await until("the live line", () => s.of("line").length === 3);
		s.close();
		expect(s.of("line").map((m) => [m.seq, m.line])).toEqual([
			...[0, 1, 2].map((n) => [n, `step ${n}`]),
		]);
	}, 30_000);
});
