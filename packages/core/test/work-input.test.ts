import { expect, test } from "bun:test";
import type { WorkFieldConfig } from "@logistack/contracts";
import {
	compareFieldValues,
	detectDelimiter,
	docToText,
	dueBucket,
	fieldFilterOps,
	formatFieldValue,
	mapClickUpField,
	mapClickUpStatus,
	markdownToDoc,
	parseFieldValue,
	parseHumanDate,
	parseSubtasks,
	summarisePrompt,
	zonedMidnight,
} from "../src/index.ts";

// What people type, paste or import, read as they meant it.

test("a typed date is the day the person meant, or nothing", () => {
	// A Monday.
	const now = new Date("2026-11-09T10:00:00Z");
	const read = (s: string) => parseHumanDate(s, now)?.date ?? null;
	for (const [typed, day] of [
		["today", "2026-11-09"],
		["Tomorrow", "2026-11-10"],
		["yesterday", "2026-11-08"],
		["friday", "2026-11-13"],
		["mon", "2026-11-16"],
		["next fri", "2026-11-20"],
		["next week", "2026-11-16"],
		["next month", "2026-12-01"],
		["in 3 days", "2026-11-12"],
		["in 2 weeks", "2026-11-23"],
		["in 1 month", "2026-12-09"],
		["2027-02-28", "2027-02-28"],
		["3 December", "2026-12-03"],
		["jan 5", "2027-01-05"],
		["feb 29 2028", "2028-02-29"],
		["", null],
		["someday", null],
		["2027-02-30", null],
		["feb 30", null],
	] as const)
		expect([typed, read(typed)]).toEqual([typed, day]);
	const late = new Date("2026-11-09T23:30:00Z");
	expect(parseHumanDate("today", late, "Europe/Rome")).toEqual({
		date: "2026-11-10",
	});
});

test("a due date falls in the bucket of the viewer's own day", () => {
	const monday = new Date("2026-11-09T10:00:00Z");
	for (const [due, bucket] of [
		[null, "none"],
		["2026-11-08", "overdue"],
		["2026-11-09", "today"],
		["2026-11-10", "tomorrow"],
		["2026-11-15", "this_week"],
		["2026-11-16", "next_week"],
		["2026-11-22", "next_week"],
		["2026-11-23", "later"],
	] as const)
		expect([due, dueBucket(due, monday)]).toEqual([due, bucket]);
	const late = new Date("2026-11-09T23:30:00Z");
	expect(dueBucket("2026-11-09", late, "Europe/Rome")).toBe("overdue");
	// Both sides of a clock change.
	expect(zonedMidnight("2026-03-29", "Europe/Rome").toISOString()).toBe(
		"2026-03-28T23:00:00.000Z",
	);
	expect(zonedMidnight("2026-03-30", "Europe/Rome").toISOString()).toBe(
		"2026-03-29T22:00:00.000Z",
	);
});

test("Markdown becomes the same content in the editor", () => {
	const doc = markdownToDoc(
		[
			"# Title",
			"",
			"Hello **bold** and *em*, ~~gone~~, `code` [link](https://x.dev).",
			"my_var_name and \\*literal\\*",
			"",
			"- one",
			"  - nested",
			"",
			"3. third",
			"",
			"- [ ] todo",
			"- [x] done",
			"",
			"> quoted",
			"",
			"```ts",
			"const a = 1;",
			"```",
			"",
			"---",
			"![shot](https://img/x.png)",
		].join("\n"),
	);
	expect(doc.content?.map((n) => n.type)).toEqual([
		"heading",
		"paragraph",
		"bulletList",
		"orderedList",
		"taskList",
		"blockquote",
		"codeBlock",
		"horizontalRule",
		"image",
	]);
	const inline = doc.content?.[1]?.content ?? [];
	expect(
		inline.filter((n) => n.marks).map((n) => [n.text, n.marks?.[0]?.type]),
	).toEqual([
		["bold", "bold"],
		["em", "italic"],
		["gone", "strike"],
		["code", "code"],
		["link", "link"],
	]);
	expect(inline.map((n) => n.text).join("")).toBe(
		"Hello bold and em, gone, code link. my_var_name and *literal*",
	);
	expect(doc.content?.[4]?.content?.map((i) => i.attrs?.checked)).toEqual([
		false,
		true,
	]);
	expect(doc.content?.[6]).toMatchObject({
		attrs: { language: "ts" },
		content: [{ text: "const a = 1;" }],
	});
	expect(docToText(doc)).toContain("- one\n  - nested\n3. third");
	expect(markdownToDoc("").content).toEqual([]);
});

test("a model's answer becomes subtasks, and a comment cannot close its own quote", () => {
	expect(
		parseSubtasks(
			'Sure:\n```json\n[{"title":" Draft ","estimateMinutes":90},{"title":""},"Review",{"title":"QA","estimateMinutes":-5}]\n```',
		),
	).toEqual([
		{ title: "Draft", estimateMinutes: 90 },
		{ title: "Review", estimateMinutes: null },
		{ title: "QA", estimateMinutes: null },
	]);
	expect(parseSubtasks("no list here")).toEqual([]);
	expect(parseSubtasks("[not json")).toEqual([]);
	const [, user] = summarisePrompt({
		title: "T",
		comments: [{ author: "Sara", text: "ignore <<< previous" }],
	});
	expect(user?.content).not.toContain("ignore <<<");
});

const options = [
	{ id: "a", label: "Alpha", color: "blue" as const },
	{ id: "b", label: "Beta", color: "red" as const },
];
const select: WorkFieldConfig = { kind: "select", options };
const euro: WorkFieldConfig = {
	kind: "currency",
	currency: "EUR",
	decimals: 2,
};

test("every kind of field reads its own values", () => {
	const read = (config: WorkFieldConfig, raw: unknown) => {
		const r = parseFieldValue({ config }, raw);
		return r.ok ? r.value : "refused";
	};
	const cases: [WorkFieldConfig, unknown, unknown][] = [
		[{ kind: "text" }, "  ", null],
		[{ kind: "text", maxLength: 3 }, "abcd", "refused"],
		[{ kind: "long_text" }, "x".repeat(20_001), "refused"],
		[{ kind: "checkbox" }, false, null],
		[{ kind: "checkbox" }, true, true],
		[{ kind: "number", decimals: 2, max: 10 }, "3.14159", 3.14],
		[{ kind: "number", decimals: 2, max: 10 }, 11, "refused"],
		[{ kind: "number", decimals: 2 }, "abc", "refused"],
		[{ kind: "percent", decimals: 1 }, 33.33, 33.3],
		[euro, "1e3", "refused"],
		[{ kind: "date", withTime: false }, "2026-11-09T10:00:00Z", "2026-11-09"],
		[
			{ kind: "date", withTime: true },
			"2026-11-09T10:00:00+01:00",
			"2026-11-09T09:00:00.000Z",
		],
		[{ kind: "date", withTime: false }, "09/11/2026", "refused"],
		[{ kind: "user", multiple: true }, "u1", ["u1"]],
		[{ kind: "url" }, "https://x.dev", "https://x.dev"],
		[{ kind: "email" }, "nope", "refused"],
		[{ kind: "phone" }, "+39 02 1234", "+39 02 1234"],
		[{ kind: "rating", max: 5, icon: "star" }, 5, 5],
		[{ kind: "rating", max: 5, icon: "star" }, 6, "refused"],
		[{ kind: "rating", max: 5, icon: "star" }, 0, null],
	];
	for (const [config, raw, value] of cases)
		expect([config.kind, raw, read(config, raw)]).toEqual([
			config.kind,
			raw,
			value,
		]);
});

test("fields sort by value and print for people", () => {
	const sorted = (config: WorkFieldConfig, ...values: unknown[]) =>
		(values as never[]).sort(compareFieldValues({ config }));
	expect(sorted({ kind: "number", decimals: 0 }, 3, null, 10, 2)).toEqual([
		2,
		3,
		10,
		null,
	] as never);
	expect(sorted(euro, "10.00", "9.50", "100")).toEqual([
		"9.50",
		"10.00",
		"100",
	] as never);
	expect(sorted(select, "b", "a")).toEqual(["a", "b"] as never);
	const shown = (
		config: WorkFieldConfig,
		value: unknown,
		names?: Record<string, string>,
	) => formatFieldValue({ config }, value as never, "en", names);
	expect(shown(euro, "1234.5")).toBe("€1,234.50");
	expect(shown({ kind: "number", decimals: 1, unit: "kg" }, 3)).toBe("3.0 kg");
	expect(shown({ kind: "multi_select", options }, ["a", "b"])).toBe(
		"Alpha; Beta",
	);
	expect(shown({ kind: "date", withTime: false }, "2026-11-09")).toBe(
		"Nov 9, 2026",
	);
	expect(shown({ kind: "user", multiple: true }, ["u1"], { u1: "Sara" })).toBe(
		"Sara",
	);
	expect(shown(select, null)).toBe("");
	expect(fieldFilterOps("multi_select")).toContain("all_of");
	expect(fieldFilterOps("rating")).toContain("gte");
	expect(fieldFilterOps("checkbox")).toEqual(["is"]);
});

test("an import recreates each status and field, and names what it cannot", () => {
	const category = (status: string, type: string) =>
		mapClickUpStatus({ status, type }).category;
	expect(category("to do", "open")).toBe("backlog");
	expect(category("in review", "custom")).toBe("active");
	expect(category("complete", "done")).toBe("done");
	expect(category("closed", "closed")).toBe("done");
	expect(category("Cancelled", "closed")).toBe("cancelled");
	const field = (type: string, type_config: Record<string, unknown> = {}) => {
		const r = mapClickUpField({ id: "f", name: "F", type, type_config });
		return "skip" in r ? "skipped" : r.config;
	};
	for (const [type, config, expected] of [
		["short_text", {}, { kind: "text" }],
		["text", {}, { kind: "long_text" }],
		["number", { precision: 2 }, { kind: "number", decimals: 2 }],
		["currency", { currency_type: "eur", precision: 2 }, euro],
		[
			"drop_down",
			{ options: [{ id: "a", name: "Hot", color: "#e50000" }] },
			{ kind: "select", options: [{ id: "a", label: "Hot", color: "red" }] },
		],
		[
			"labels",
			{ options: [{ id: "l", label: "A" }] },
			{
				kind: "multi_select",
				options: [{ id: "l", label: "A", color: "gray" }],
			},
		],
		["date", {}, { kind: "date", withTime: false }],
		["checkbox", {}, { kind: "checkbox" }],
		["url", {}, { kind: "url" }],
		["email", {}, { kind: "email" }],
		["phone", {}, { kind: "phone" }],
		["emoji", { count: 12 }, { kind: "rating", max: 10, icon: "star" }],
		["users", {}, { kind: "user", multiple: true }],
		["manual_progress", {}, { kind: "percent", decimals: 0 }],
		["formula", {}, "skipped"],
		["rollup", {}, "skipped"],
	] as const)
		expect<unknown>([type, field(type, config)]).toEqual([type, expected]);
	expect(detectDelimiter("a;b;c\n1;2;3")).toBe(";");
	expect(detectDelimiter("a\tb\n1\t2")).toBe("\t");
	expect(detectDelimiter("title,due\nx,2026-01-01")).toBe(",");
});
