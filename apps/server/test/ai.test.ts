import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
	aiBudget,
	aiBudgetReservation,
	aiProviderKey,
	aiUsage,
	instanceSettings,
	member,
	project,
} from "@logistack/db";
import { eq, ne } from "drizzle-orm";
import { setPriceCatalog } from "../src/ai/catalog.ts";
import { hasDocker, startWorld, type Who, type World } from "./harness.ts";

type Msg = { role: string; content?: string | null };

/** An OpenAI-compatible provider: 1000 tokens in and 500 out per answer; the model name picks the behaviour. */
function provider(target: () => string) {
	let calls = 0;
	const usage = { prompt_tokens: 1000, completion_tokens: 500 };
	const sse = (chunks: unknown[]) =>
		new Response(
			`${[...chunks, { choices: [], usage }].map((c) => `data: ${JSON.stringify(c)}\n\n`).join("")}data: [DONE]\n\n`,
			{ headers: { "content-type": "text/event-stream" } },
		);
	const server = Bun.serve({
		port: 0,
		async fetch(req) {
			if (new URL(req.url).pathname === "/v1/models")
				return Response.json({
					data: ["ok", "down", "unpriced", "agent"].map((id) => ({ id })),
				});
			calls++;
			const body = (await req.json()) as {
				model: string;
				stream?: boolean;
				messages: Msg[];
			};
			if (body.model === "down")
				return Response.json({ error: { message: "x" } }, { status: 500 });
			if (body.model === "agent") {
				if (body.messages.some((m) => m.role === "tool"))
					return sse([{ choices: [{ delta: { content: "Done." } }] }]);
				const rename = JSON.stringify(body.messages).includes("rename it");
				const call = {
					index: 0,
					id: "c1",
					function: {
						name: "call_operation",
						arguments: JSON.stringify(
							rename
								? {
										name: "project_update",
										arguments: { id: target(), body: { name: "Renamed" } },
									}
								: {
										name: "project_delete",
										// A model that grants itself the confirmation gets nowhere.
										arguments: { id: target(), confirm: true },
									},
						),
					},
				};
				return sse([{ choices: [{ delta: { tool_calls: [call] } }] }]);
			}
			if (body.stream)
				return sse([{ choices: [{ delta: { content: "hi" } }] }]);
			return Response.json({
				id: "c",
				choices: [{ message: { content: "hi" }, finish_reason: "stop" }],
				usage,
			});
		},
	});
	return {
		url: `http://127.0.0.1:${server.port}/v1`,
		calls: () => calls,
		stop: () => server.stop(true),
	};
}

describe.skipIf(!hasDocker)("AI on the organization's money", () => {
	let w: World;
	let doomed = "";
	const upstream = provider(() => doomed);
	const keys = {} as Record<Who, string>;

	beforeAll(async () => {
		const cost = { input: 1, output: 2 };
		setPriceCatalog({
			acme: {
				models: {
					ok: { cost },
					down: { cost },
					agent: { cost },
					gone: { cost },
				},
			},
		});
		w = await startWorld();
		await w.db.update(instanceSettings).set({ allowPrivateHosts: true });
		await w.ok("owner", "POST", "/ai/provider-keys", {
			provider: "custom",
			label: "Local",
			baseUrl: upstream.url,
		});
		await w.ok("owner", "PUT", "/ai/settings", {
			gatewayEnabled: true,
			autoChain: ["custom/ok"],
		});
		await w.ok("owner", "POST", "/roles", {
			name: "ai-user",
			actions: ["read", "ai"],
		});
		await w.setMemberRole("developer", "ai-user");
		for (const who of ["owner", "developer"] as const)
			keys[who] = (
				await w.ok(who, "POST", "/ai/gateway-keys", { name: "laptop" })
			).key;
	}, 60_000);
	afterAll(async () => {
		upstream.stop();
		setPriceCatalog({});
		await w?.close();
	});

	const chat = (who: Who, model = "custom/ok", extra: object = {}) =>
		w.call("POST", "/v1/chat/completions", {
			headers: { authorization: `Bearer ${keys[who]}` },
			body: {
				model,
				max_tokens: 1000,
				messages: [{ role: "user", content: "hi" }],
				...extra,
			},
		});
	const budget = (who: Who, dollars: number | null) =>
		w.ok("owner", "PUT", `/ai/budgets/user-${who}`, {
			free: dollars,
			paid: dollars,
		});
	const spent = async (who: Who) =>
		(
			await w.db
				.select()
				.from(aiUsage)
				.where(eq(aiUsage.userId, `user-${who}`))
		).reduce((sum, r) => sum + Number(r.costMicros), 0);
	const holds = () => w.db.$count(aiBudgetReservation);

	test("a member spends nothing until given a budget, and racing calls stop at it", async () => {
		const before = upstream.calls();
		expect((await chat("developer")).status).toBe(429);
		expect(upstream.calls()).toBe(before);

		// An answer costs $0.002; the budget has room for three.
		await budget("developer", 0.0069);
		const all = await Promise.all(
			Array.from({ length: 10 }, () => chat("developer")),
		);
		const served = all.filter((r) => r.status === 200).length;
		expect(all.filter((r) => r.status === 429)).toHaveLength(10 - served);
		expect(served).toBeGreaterThan(0);
		expect(await spent("developer")).toBe(served * 2000);
		expect(await spent("developer")).toBeLessThanOrEqual(6900);
		expect(upstream.calls()).toBe(before + served);
		expect(await holds()).toBe(0);
	});

	test("streams are billed like answers, failures cost nothing, and an unknown price is not free", async () => {
		await budget("developer", 1);
		const before = await spent("developer");
		await chat("developer", "custom/ok", { stream: true });
		for (let i = 0; i < 100 && (await holds()); i++) await Bun.sleep(10);
		expect(await spent("developer")).toBe(before + 2000);
		expect((await chat("developer", "custom/down")).status).toBe(503);
		expect([await spent("developer"), await holds()]).toEqual([
			before + 2000,
			0,
		]);
		expect((await chat("developer", "custom/unpriced")).status).toBe(429);

		// A provider that is not even there.
		const { id } = await w.ok("owner", "POST", "/ai/provider-keys", {
			provider: "custom",
			label: "Gone",
			baseUrl: "http://127.0.0.1:1/v1",
			enabled: false,
		});
		const only = async (gone: boolean) => {
			for (const [key, enabled] of [
				[eq(aiProviderKey.id, id), gone],
				[ne(aiProviderKey.id, id), !gone],
			] as const)
				await w.db.update(aiProviderKey).set({ enabled }).where(key);
		};
		await w.db
			.update(aiProviderKey)
			.set({ models: ["gone"], status: "healthy" })
			.where(eq(aiProviderKey.id, id));
		await only(true);
		expect((await chat("developer", "custom/gone")).status).toBe(503);
		await only(false);
		expect([await spent("developer"), await holds()]).toEqual([
			before + 2000,
			0,
		]);
		await w.ok("owner", "DELETE", `/ai/provider-keys/${id}`);
	});

	test("a budget is of one organization: the other's is not theirs to spend here", async () => {
		await w.db.insert(member).values({
			id: "member-elsewhere",
			organizationId: w.B,
			userId: "user-viewer",
			role: "viewer",
			createdAt: new Date(),
		});
		await w.db.insert(aiBudget).values({
			organizationId: w.B,
			userId: "user-viewer",
			freeCapMicros: 1_000_000,
			paidCapMicros: 1_000_000,
		});
		await w.setMemberRole("viewer", "ai-user");
		keys.viewer = (
			await w.ok("viewer", "POST", "/ai/gateway-keys", { name: "laptop" })
		).key;
		expect((await chat("viewer")).status).toBe(429);
	});

	test("a gateway key works only for its member, its organization and while the gateway is on", async () => {
		const models = async (key: string) =>
			(
				await w.call("GET", "/v1/models", {
					headers: { authorization: `Bearer ${key}` },
				})
			).status;
		expect(await models("lsai_made-up")).toBe(401);
		expect(await models((await w.key("owner"))["x-api-key"])).toBe(401);
		expect(await models(keys.developer)).toBe(200);
		const { id } = await w.ok("owner", "POST", "/ai/provider-keys", {
			provider: "custom",
			label: "Paused",
			baseUrl: upstream.url,
			enabled: false,
		});
		await w.db
			.update(aiProviderKey)
			.set({ enabled: false, models: ["paused"] })
			.where(eq(aiProviderKey.id, id));
		const list = await w.call("GET", "/v1/models", {
			headers: { authorization: `Bearer ${keys.developer}` },
		});
		expect(list.text).toContain("custom/ok");
		expect(list.text).not.toContain("paused");
		// The other organization's key sees none of this one's providers.
		await w.ok("outsider", "PUT", "/ai/settings", {
			gatewayEnabled: true,
			autoChain: [],
		});
		keys.outsider = (
			await w.ok("outsider", "POST", "/ai/gateway-keys", { name: "x" })
		).key;
		expect((await chat("outsider")).status).toBe(404);

		await w.setMemberRole("developer", "guest");
		expect(await models(keys.developer)).toBe(403);
		await w.setMemberRole("developer", "ai-user");
		const [mine] = await w.ok("developer", "GET", "/ai/gateway-keys");
		await w.ok("developer", "DELETE", `/ai/gateway-keys/${mine.id}`);
		expect(await models(keys.developer)).toBe(401);
		await w.ok("owner", "PUT", "/ai/settings", {
			gatewayEnabled: false,
			autoChain: [],
		});
		expect(await models(keys.owner)).toBe(403);
	});

	describe("the agent", () => {
		const start = async (who: Who, text = "delete it") => {
			const { id } = await w.ok(who, "POST", "/ai/agent/conversations", {
				text,
				model: "custom/agent",
			});
			return id as string;
		};
		const settled = async (who: Who, id: string) => {
			for (let i = 0; i < 200; i++) {
				const d = await w.ok(who, "GET", `/ai/agent/conversations/${id}`);
				if (d.conversation.status !== "running") return d;
				await Bun.sleep(20);
			}
			throw new Error("the run never settled");
		};
		const answer = (who: Who, id: string, approved: boolean) =>
			w.as(who, "POST", `/ai/agent/conversations/${id}/approvals`, {
				toolCallId: "c1",
				approved,
			});
		const alive = () => w.db.$count(project, eq(project.id, doomed));

		test("changes something only after its member approves, and only what they may delete", async () => {
			doomed = (await w.project("owner", "Doomed")).id;
			const no = await start("owner");
			expect((await settled("owner", no)).conversation.status).toBe("waiting");
			expect(await alive()).toBe(1);
			// Someone else in the organization can neither read nor approve it.
			await budget("developer", 1);
			expect((await answer("admin", no, true)).status).toBe(404);
			expect(
				(await w.as("admin", "GET", `/ai/agent/conversations/${no}`)).status,
			).toBe(404);
			const rename = await start("owner", "rename it");
			expect((await settled("owner", rename)).conversation.status).toBe(
				"waiting",
			);
			expect((await w.ok("owner", "GET", `/projects/${doomed}`)).name).toBe(
				"Doomed",
			);
			await answer("owner", no, false);
			await settled("owner", no);
			expect(await alive()).toBe(1);

			const powerless = await start("developer");
			await settled("developer", powerless);
			await answer("developer", powerless, true);
			const said = await settled("developer", powerless);
			expect(JSON.stringify(said.messages)).toContain("missing permission");
			expect(await alive()).toBe(1);

			const yes = await start("owner");
			await settled("owner", yes);
			await answer("owner", yes, true);
			await settled("owner", yes);
			expect(await alive()).toBe(0);
		}, 20_000);
	});
});
