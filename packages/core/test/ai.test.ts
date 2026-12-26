import { expect, test } from "bun:test";
import {
	type AiProviderDef,
	AnthropicStreamEncoder,
	aiProvider,
	anthropicToChat,
	anthropicUsage,
	backoffSeconds,
	type ChatChunk,
	chatToAnthropic,
	chatToResponses,
	classifyFailure,
	costMicros,
	dailyAllowance,
	parseModelRef,
	priceFor,
	ResponsesStreamEncoder,
	responsesToChat,
	SseLines,
	servedModels,
	upstreamAuth,
} from "../src/index.ts";

const provider = (id: string) => aiProvider(id) as AiProviderDef;

test("a call is billed at its price, cached input at its own, never rounded to free", () => {
	const price = { input: 3, output: 15, cacheRead: 0.3 };
	const usage = { input: 1000, output: 100, cached: 400 };
	expect(costMicros(price, usage)).toBe(3420);
	expect(costMicros({ input: 3, output: 15 }, usage)).toBe(4500);
	expect(
		costMicros({ input: 0.01, output: 0 }, { input: 1, output: 0, cached: 0 }),
	).toBe(1);
	expect(costMicros(undefined, usage)).toBe(0);
	expect(
		anthropicUsage({
			input_tokens: 10,
			output_tokens: 5,
			cache_read_input_tokens: 20,
			cache_creation_input_tokens: 7,
		}),
	).toEqual({ input: 37, output: 5, cached: 20 });
});

test("a model is priced by its own provider first, else at the cheapest market price", () => {
	const cost = (input: number, output: number) => ({ cost: { input, output } });
	const catalog = {
		a: { models: { "m-1": cost(5, 5), "free-1": cost(0, 0) } },
		b: { models: { "vendor/M-1-Instruct": cost(1, 1), "free-1": cost(2, 2) } },
	};
	expect(priceFor(catalog, "a", "m-1")?.input).toBe(5);
	expect(priceFor(catalog, "c", "m-1:free")?.input).toBe(1);
	expect(priceFor(catalog, "a", "free-1")?.input).toBe(2);
	expect(priceFor(catalog, "a", "unknown")).toBeUndefined();
});

test("the free tier serves only free models and counts what it gives per day", () => {
	expect(
		servedModels(provider("openrouter"), ["b:free", "paid", "a:free"]),
	).toEqual(["a:free", "b:free"]);
	expect(
		dailyAllowance([
			{ amount: 100, unit: "tokens", per: "hour" },
			{ amount: 300, unit: "tokens", per: "month" },
			{ amount: 40, unit: "requests", per: "minute" },
			{ amount: 5, unit: "requests", per: "day" },
		]),
	).toEqual({ tokens: 2410, requests: 5 });
});

test("a failed call blames the request, the quota, the key or the provider", () => {
	for (const [status, message, kind] of [
		[429, "", "quota"],
		[402, "", "quota"],
		[400, "Your credit balance is too low", "quota"],
		[403, "free tier exceeded", "quota"],
		[401, "bad key", "auth"],
		[404, "no such model", "missing"],
		[503, "", "transient"],
		[400, "messages: required", "request"],
	] as const)
		expect([status, message, classifyFailure(status, message)]).toEqual([
			status,
			message,
			kind,
		]);
	expect([1, 2, 3, 20].map(backoffSeconds)).toEqual([2, 4, 8, 300]);
});

test("each provider gets its own key, at its own address", () => {
	expect(upstreamAuth(provider("cloudflare"), "acc:tok:en")).toMatchObject({
		baseUrl: expect.stringContaining("/acc/"),
		headers: { authorization: "Bearer tok:en" },
	});
	expect(upstreamAuth(provider("anthropic"), "k").headers["x-api-key"]).toBe(
		"k",
	);
	// A caller cannot redirect a fixed provider's key elsewhere.
	expect(
		upstreamAuth(provider("groq"), "k", "https://evil.example").baseUrl,
	).toBe("https://api.groq.com/openai/v1");
	expect(parseModelRef("groq/llama")).toEqual({
		kind: "pinned",
		provider: "groq",
		model: "llama",
	});
	expect(parseModelRef("meta/llama")).toEqual({
		kind: "any",
		model: "meta/llama",
	});
	expect(parseModelRef("auto:free")).toEqual({ kind: "auto" });
});

const call = {
	id: "c1",
	type: "function" as const,
	function: { name: "f", arguments: '{"a":1}' },
};
const answer = {
	id: "r1",
	choices: [
		{
			message: { role: "assistant", content: "hi", tool_calls: [call] },
			finish_reason: "tool_calls",
		},
	],
	usage: {
		prompt_tokens: 10,
		completion_tokens: 2,
		prompt_tokens_details: { cached_tokens: 4 },
	},
} as never;

test("Anthropic and Responses clients keep tools, results and usage through the gateway", () => {
	const chat = [
		{ role: "system", content: "be brief" },
		{ role: "user", content: "go" },
		{ role: "assistant", content: null, tool_calls: [call] },
		{ role: "tool", tool_call_id: "c1", content: "42" },
	];
	const anthropic = anthropicToChat({
		model: "m",
		max_tokens: 9,
		system: "be brief",
		messages: [
			{ role: "user", content: "go" },
			{
				role: "assistant",
				content: [{ type: "tool_use", id: "c1", name: "f", input: { a: 1 } }],
			},
			{
				role: "user",
				content: [{ type: "tool_result", tool_use_id: "c1", content: "42" }],
			},
		],
		tools: [{ name: "f", input_schema: {} }],
		tool_choice: { type: "any" },
	} as never);
	expect(anthropic).toMatchObject({ max_tokens: 9, tool_choice: "required" });
	expect(anthropic.messages as unknown[]).toEqual(chat);
	const responses = responsesToChat({
		model: "m",
		instructions: "be brief",
		input: [
			{ role: "user", content: "go" },
			{ type: "function_call", call_id: "c1", name: "f", arguments: '{"a":1}' },
			{ type: "function_call_output", call_id: "c1", output: "42" },
		],
	} as never);
	expect(responses.messages as unknown[]).toEqual(chat);
	expect(chatToAnthropic(answer, "m")).toMatchObject({
		content: [
			{ type: "text", text: "hi" },
			{ type: "tool_use", id: "c1", input: { a: 1 } },
		],
		stop_reason: "tool_use",
		usage: { input_tokens: 6, output_tokens: 2, cache_read_input_tokens: 4 },
	});
	expect(chatToResponses(answer, "m")).toMatchObject({
		status: "completed",
		output: [{ type: "message" }, { type: "function_call", call_id: "c1" }],
		usage: { input_tokens: 10, output_tokens: 2 },
	});
});

test("a Responses request keeps its pictures, parallel calls and forced tool", () => {
	const chat = responsesToChat({
		model: "m",
		max_output_tokens: 7,
		input: [
			{
				role: "user",
				content: [
					{ type: "input_text", text: "what is it" },
					{ type: "input_image", image_url: "data:image/png;base64,AA" },
				],
			},
			{ type: "function_call", call_id: "a", name: "f", arguments: "{}" },
			{ type: "function_call", call_id: "b", name: "f", arguments: "{}" },
		],
		tools: [{ type: "function", name: "f" }, { type: "web_search" }],
		tool_choice: { type: "function", name: "f" },
	} as never);
	expect(chat).toMatchObject({
		max_tokens: 7,
		tool_choice: { type: "function", function: { name: "f" } },
		messages: [
			{
				role: "user",
				content: [
					{ type: "text", text: "what is it" },
					{ image_url: { url: "data:image/png;base64,AA" } },
				],
			},
			{ role: "assistant", tool_calls: [{ id: "a" }, { id: "b" }] },
		],
	});
	expect(chat.tools).toHaveLength(1);
	expect(chat.messages).toHaveLength(2);
});

test("a stream re-encoded for another API carries the same text, calls and usage", () => {
	const chunk = (delta: object, finish_reason: string | null = null) =>
		({ id: "s", choices: [{ delta, finish_reason }] }) as ChatChunk;
	const piece = (
		id: string | undefined,
		name: string | undefined,
		args: string,
	) => ({
		tool_calls: [{ index: 0, id, function: { name, arguments: args } }],
	});
	const chunks = [
		chunk({ content: "he" }),
		chunk({ content: "y" }),
		chunk(piece("c1", "f", '{"a"')),
		chunk(piece(undefined, undefined, ":1}"), "tool_calls"),
		{ choices: [], usage: { prompt_tokens: 7, completion_tokens: 3 } } as never,
	];
	const run = (e: AnthropicStreamEncoder | ResponsesStreamEncoder) =>
		[...chunks.flatMap((c) => e.push(c)), ...e.finish()].map((event) =>
			JSON.parse(event.split("data: ")[1] as string),
		);
	const a = run(new AnthropicStreamEncoder("m"));
	const deltas = a
		.filter((e) => e.type === "content_block_delta")
		.map((e) => e.delta);
	expect(deltas.map((d) => d.text ?? "").join("")).toBe("hey");
	expect(deltas.map((d) => d.partial_json ?? "").join("")).toBe('{"a":1}');
	const count = (type: string) => a.filter((e) => e.type === type).length;
	expect(count("content_block_start")).toBe(2);
	expect(count("content_block_stop")).toBe(2);
	expect(a.at(-2)).toMatchObject({
		delta: { stop_reason: "tool_use" },
		usage: { input_tokens: 7, output_tokens: 3 },
	});
	expect(a.at(-1)?.type).toBe("message_stop");
	const last = run(new ResponsesStreamEncoder("m")).at(-1);
	expect(last).toMatchObject({
		type: "response.completed",
		response: {
			output: [
				{ content: [{ text: "hey" }] },
				{ call_id: "c1", arguments: '{"a":1}' },
			],
			usage: { input_tokens: 7, output_tokens: 3 },
		},
	});
	const sse = new SseLines();
	expect([
		...sse.push('data: {"a"'),
		...sse.push(":1}\r\nda"),
		...sse.push("ta: x\n"),
	]).toEqual(['{"a":1}', "x"]);
});
