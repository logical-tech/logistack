import { expect, test } from "bun:test";
import type { FilterNode, PmDoc, RecurrenceRule } from "@logistack/contracts";
import {
	applyStatusChange,
	blockedState,
	canDeleteStatus,
	consumeOccurrence,
	docToEmailHtml,
	docToText,
	extractTaskRefs,
	type FieldDef,
	formatDuration,
	instantiateTemplate,
	type MatchableTask,
	mapClickUpTask,
	markdownToDoc,
	matchesTask,
	needsRebalance,
	newMentions,
	nextOccurrence,
	overlaps,
	parseCsv,
	parseCsvDate,
	parseDuration,
	parseFieldValue,
	parseWorkRefs,
	rankBetween,
	rankN,
	renderNotificationEmail,
	requiredFieldsMissing,
	resolveRelativeDates,
	rollupTime,
	sanitizeDoc,
	shiftDependants,
	signUnsubscribe,
	validateFilter,
	verifyUnsubscribe,
	wouldCycle,
} from "../src/index.ts";

const text = (s: string, ...marks: object[]) => ({
	type: "text",
	text: s,
	marks,
});
const doc = (...content: object[]) => ({ type: "doc", content }) as PmDoc;
const p = (...content: object[]) => ({ type: "paragraph", content });

test("a hostile document keeps its text and loses its scripts", () => {
	const link = (href: string) => ({
		type: "link",
		attrs: { href, onclick: "x()" },
	});
	const clean = sanitizeDoc(
		doc(
			p(
				text("js", link("javascript:alert(1)")),
				text("ok", link("https://a.example")),
			),
			{ type: "iframe", attrs: { src: "https://evil.example" } },
			{ type: "image", attrs: { src: "https://evil.example/pixel.png" } },
			{ type: "image", attrs: { src: "/api/work/attachments/att_1/../../me" } },
			{
				type: "image",
				attrs: { src: "/api/work/attachments/att_1", onerror: "x()" },
			},
		),
	);
	expect(clean).toEqual(
		doc(
			p(
				{ type: "text", text: "js" },
				{
					type: "text",
					text: "ok",
					marks: [{ type: "link", attrs: { href: "https://a.example" } }],
				},
			),
			{ type: "image", attrs: { src: "/api/work/attachments/att_1" } },
		),
	);
	expect(() => sanitizeDoc(doc(p(text("x".repeat(500)))), 400)).toThrow(
		"larger than",
	);
	const html = docToEmailHtml(
		doc(p(text("<script>&'\"", link("javascript:x")))),
	);
	expect(html).toBe("<p>&lt;script&gt;&amp;&#39;&quot;</p>");
	const imported = JSON.stringify(
		sanitizeDoc(markdownToDoc("[x](javascript:alert(1)) **b**")),
	);
	expect(imported).not.toContain("javascript:");
	expect(imported).toContain("bold");
});

test("an email escapes what people typed, and its unsubscribe link cannot be forged", async () => {
	const { html } = renderNotificationEmail({
		kind: "commented",
		actorName: "<b>Eve</b>",
		taskKey: "SHOP-1",
		taskTitle: "<img src=x onerror=y>",
		projectName: "Shop",
		taskUrl: 'https://a.example/"onclick="x',
		comment: doc(p(text("<script>"))),
		unsubscribeUrl: "https://a.example/u",
	});
	expect(html).not.toMatch(/<script>|<img|<b>|"onclick/);
	const claim = {
		userId: "usr_1",
		organizationId: "org_1",
		kind: "digest" as const,
	};
	const token = await signUnsubscribe(claim, "secret");
	expect(await verifyUnsubscribe(token, "secret")).toEqual(claim);
	expect(await verifyUnsubscribe(token, "other")).toBeNull();
	const forged = `${btoa(JSON.stringify(["usr_2", "org_1", "digest"]))}.${token.split(".")[1]}`;
	expect(await verifyUnsubscribe(forged, "secret")).toBeNull();
	expect(await verifyUnsubscribe("nonsense", "secret")).toBeNull();
});

test("only people newly mentioned are told, and code is not a reference", () => {
	const mention = (id: string) => ({
		type: "mention",
		attrs: { id, label: id },
	});
	expect(
		newMentions(doc(p(mention("a"))), doc(p(mention("a"), mention("b")))),
	).toEqual(["b"]);
	expect(
		extractTaskRefs(
			doc(p(text("SHOP-1 UTF-8 "), text("SHOP-2", { type: "code" }))),
			["SHOP"],
		),
	).toEqual([{ key: "SHOP", number: 1 }]);
	expect(
		extractTaskRefs("SHOP-1 `SHOP-2`\n```\nSHOP-3\n```\nWORKSHOP-4 SHOP-1", [
			"SHOP",
		]),
	).toEqual([{ key: "SHOP", number: 1 }]);
	expect(
		extractTaskRefs(
			doc(p({ type: "taskRef", attrs: { key: "SHOP", number: 7 } })),
			["SHOP"],
		),
	).toEqual([{ key: "SHOP", number: 7 }]);
});

test("a comment keeps its lists, links and pictures in an email and in plain text", () => {
	const item = (s: string) => ({ type: "listItem", content: [p(text(s))] });
	const body = doc(
		{ type: "heading", attrs: { level: 3 }, content: [text("Plan")] },
		{
			type: "orderedList",
			attrs: { start: 3 },
			content: [item("one"), item("two")],
		},
		p(
			text("docs", { type: "link", attrs: { href: "https://a.example/?a&b" } }),
			text("now", { type: "bold" }),
		),
	);
	expect(docToText(body)).toBe("Plan\n3. one\n4. two\ndocsnow");
	const html = docToEmailHtml(body);
	expect(html).toContain("<h3>Plan</h3><ol><li><p>one</p></li>");
	expect(html).toContain('href="https://a.example/?a&amp;b"');
	expect(html).toContain("<strong>now</strong>");
});

test("a commit closes only the tasks its closing words name", () => {
	const closes = (m: string, o = {}) =>
		parseWorkRefs(m, ["SHOP"], o).map(
			(r) => `${r.number}${r.closes ? "!" : ""}`,
		);
	expect(closes("Fixes SHOP-1, SHOP-2 and SHOP-3. See SHOP-4")).toEqual([
		"1!",
		"2!",
		"3!",
		"4",
	]);
	expect(closes("prefixes SHOP-5, OTHER-6, shop-7")).toEqual(["5"]);
	expect(closes("feature/shop-42-login", { caseInsensitive: true })).toEqual([
		"42",
	]);
});

const task: MatchableTask = {
	id: "t1",
	statusId: "s1",
	statusCategory: "active",
	assigneeIds: ["usr_me"],
	priority: "high",
	listId: "l1",
	tagIds: ["x", "y"],
	startDate: null,
	dueDate: "2026-01-06",
	createdAt: "2026-01-04T23:30:00Z",
	updatedAt: "2026-01-04T23:30:00Z",
	completedAt: null,
	createdBy: null,
	title: "Fix Login",
	descriptionText: null,
	parentId: null,
	isMilestone: false,
	blocked: false,
	fields: { budget: "10.50" },
};

test("a filter finds the tasks it describes, in the viewer's time zone", () => {
	const at = { me: "usr_me", now: new Date("2026-01-06T23:30:00Z") };
	const yes = (key: string, op: string, value?: unknown, tz = "UTC") =>
		matchesTask({ key, op, value } as FilterNode, task, { ...at, tz });
	for (const [key, op, value, expected] of [
		["assignee", "is", "me", true],
		["assignee", "none_of", ["me"], false],
		["tag", "all_of", ["x", "z"], false],
		["tag", "any_of", ["x", "z"], true],
		["text", "contains", "login", true],
		["dueDate", "relative", "today", true],
		["dueDate", "before", "2026-01-06", false],
		["startDate", "empty", undefined, true],
		["startDate", "before", "2027-01-01", false],
		["field:budget", "between", [10, 11], true],
		["field:budget", "gt", 10.5, false],
		["field:none", "lt", 5, false],
	] as const)
		expect([key, op, value, yes(key, op, value)]).toEqual([
			key,
			op,
			value,
			expected,
		]);
	expect(yes("dueDate", "relative", "overdue", "Europe/Rome")).toBe(true);
	expect(yes("createdAt", "on", "2026-01-05", "Europe/Rome")).toBe(true);
	const a = { key: "priority", op: "is", value: "high" } as FilterNode;
	const b = { key: "priority", op: "is", value: "low" } as FilterNode;
	expect(matchesTask({ and: [a, b] }, task, at)).toBe(false);
	expect(matchesTask({ or: [a, b] }, task, at)).toBe(true);
});

test("a relative date means the same days for everyone in one time zone", () => {
	// Wednesday 11 February 2026, already Thursday in Tokyo.
	const now = new Date("2026-02-11T20:00:00Z");
	const range = (value: string, tz?: string) => {
		const c = resolveRelativeDates(
			{ key: "dueDate", op: "relative", value } as FilterNode,
			now,
			tz,
		) as { op: string; value?: unknown };
		return c.value ?? c.op;
	};
	expect(range("today")).toBe("2026-02-11");
	expect(range("today", "Asia/Tokyo")).toBe("2026-02-12");
	expect(range("yesterday")).toBe("2026-02-10");
	expect(range("tomorrow")).toBe("2026-02-12");
	expect(range("this_week")).toEqual(["2026-02-09", "2026-02-15"]);
	expect(range("last_week")).toEqual(["2026-02-02", "2026-02-08"]);
	expect(range("next_week")).toEqual(["2026-02-16", "2026-02-22"]);
	expect(range("this_month")).toEqual(["2026-02-01", "2026-02-28"]);
	expect(range("next_7_days")).toEqual(["2026-02-11", "2026-02-18"]);
	expect(range("last_7_days")).toEqual(["2026-02-04", "2026-02-11"]);
	expect(range("next_30_days")).toEqual(["2026-02-11", "2026-03-13"]);
	expect(range("no_date")).toBe("empty");
});

test("a filter that the database could not run is refused", () => {
	const ok = (node: object) =>
		validateFilter(node as FilterNode, [{ id: "budget", kind: "number" }]).ok;
	expect(ok({ key: "field:budget", op: "gt", value: 10 })).toBe(true);
	expect(ok({ key: "field:nope", op: "gt", value: 10 })).toBe(false);
	expect(ok({ key: "field:budget", op: "contains", value: "x" })).toBe(false);
	expect(ok({ key: "password", op: "is", value: "x" })).toBe(false);
	expect(ok({ key: "dueDate", op: "relative", value: "someday" })).toBe(false);
	const leaf = { key: "priority", op: "is", value: "low" };
	expect(ok({ and: [{ or: [{ and: [{ or: [leaf] }] }] }] })).toBe(false);
	expect(ok({ and: Array(31).fill(leaf) })).toBe(false);
});

test("moving a task pushes what it blocks, never pulls it earlier, and refuses loops", () => {
	const t = (id: string, startDate: string, dueDate: string) => ({
		id,
		startDate,
		dueDate,
	});
	const tasks = [
		t("a", "2026-01-05", "2026-01-07"),
		t("b", "2026-01-08", "2026-01-09"),
		t("c", "2026-01-20", "2026-01-21"),
	];
	const edges = [
		{ taskId: "b", blockedById: "a" },
		{ taskId: "c", blockedById: "b" },
	];
	expect(shiftDependants(tasks, edges, "a", 2)).toEqual([
		t("a", "2026-01-07", "2026-01-09"),
		t("b", "2026-01-12", "2026-01-13"),
	]);
	expect(shiftDependants(tasks, edges, "a", -1).map((x) => x.id)).toEqual([
		"a",
	]);
	expect(wouldCycle(edges, "a", "c")).toEqual(["a", "c", "b", "a"]);
	expect(wouldCycle(edges, "c", "a")).toBeNull();
	expect(blockedState("b", edges, { a: "active" }).blocked).toBe(true);
	expect(blockedState("b", edges, { a: "cancelled" }).blocked).toBe(false);
});

test("a recurring task keeps its calendar and stops when its series ends", () => {
	const rule = (over: object): RecurrenceRule =>
		({
			freq: "monthly",
			interval: 1,
			ends: { kind: "never" },
			...over,
		}) as RecurrenceRule;
	const next = (
		r: RecurrenceRule,
		dueDate: string,
		startDate: string | null = null,
	) => nextOccurrence(r, { startDate, dueDate });
	expect(
		next(rule({ monthly: { kind: "dayOfMonth", day: -1 } }), "2026-01-31")
			?.dueDate,
	).toBe("2026-02-28");
	expect(
		next(
			rule({ monthly: { kind: "nthWeekday", n: -1, weekday: 5 } }),
			"2026-01-30",
		)?.dueDate,
	).toBe("2026-02-27");
	const weekly = rule({ freq: "weekly", interval: 2, byWeekday: [1, 3] });
	expect(next(weekly, "2026-01-05", "2026-01-04")).toEqual({
		startDate: "2026-01-06",
		dueDate: "2026-01-07",
	});
	expect(next(weekly, "2026-01-07")?.dueDate).toBe("2026-01-19");
	expect(
		next(rule({ freq: "daily", skipWeekends: true }), "2026-01-09")?.dueDate,
	).toBe("2026-01-12");
	expect(
		next(rule({ ends: { kind: "on", date: "2026-02-01" } }), "2026-01-15"),
	).toBeNull();
	let last = rule({ ends: { kind: "after", count: 3 } });
	let created = 1;
	while (next(last, "2026-01-01")) {
		last = consumeOccurrence(last);
		created++;
	}
	expect(created).toBe(3);
});

test("tracked time is split at local midnight and billed once", () => {
	const entry = (
		id: string,
		startedAt: string,
		endedAt: string | null,
		billable = true,
	) => ({
		id,
		userId: "u1",
		projectId: "p1",
		taskId: "t1",
		startedAt,
		endedAt,
		billable,
	});
	const now = new Date("2026-01-06T12:00:00Z");
	const entries = [
		entry("e1", "2026-01-05T22:00:00Z", "2026-01-06T00:00:00Z"),
		entry("e2", "2026-01-06T11:00:00Z", null, false),
	];
	const range = { from: "2026-01-05", to: "2026-01-06" };
	expect(rollupTime(entries, "day", range, "Europe/Rome", now)).toEqual({
		rows: [
			{ key: "2026-01-05", seconds: 3600, billableSeconds: 3600, entries: 1 },
			{ key: "2026-01-06", seconds: 7200, billableSeconds: 3600, entries: 2 },
		],
		totals: { seconds: 10800, billableSeconds: 7200, entries: 2 },
	});
	// A period cuts the entries that run past either end of it.
	expect(
		rollupTime(
			entries,
			"day",
			{ from: "2026-01-05", to: "2026-01-05" },
			"Europe/Rome",
			now,
		).totals,
	).toEqual({ seconds: 3600, billableSeconds: 3600, entries: 1 });
	expect(
		rollupTime(
			entries,
			"task",
			{ from: "2026-01-06", to: "2026-01-06" },
			"Europe/Rome",
			now,
		).rows,
	).toEqual([{ key: "t1", seconds: 7200, billableSeconds: 3600, entries: 2 }]);
	const clash = (startedAt: string, endedAt: string, userId = "u1") =>
		overlaps(entries, { id: "new", userId, startedAt, endedAt }, now)?.id;
	expect(clash("2026-01-06T11:30:00Z", "2026-01-06T11:40:00Z")).toBe("e2");
	expect(clash("2026-01-06T00:00:00Z", "2026-01-06T11:00:00Z")).toBeUndefined();
	expect(
		clash("2026-01-06T11:30:00Z", "2026-01-06T11:40:00Z", "u2"),
	).toBeUndefined();
});

test("a value is stored exactly as its field allows, or refused", () => {
	const parse = (config: object, raw: unknown) => {
		const r = parseFieldValue({ config } as FieldDef, raw);
		return r.ok ? r.value : "refused";
	};
	const money = { kind: "currency", currency: "EUR", decimals: 2 };
	expect(parse(money, "9007199254740993.005")).toBe("9007199254740993.01");
	expect(parse(money, "-1.005")).toBe("-1.01");
	expect(parse(money, "1,5")).toBe("refused");
	expect(parse({ kind: "url" }, "javascript:alert(1)")).toBe("refused");
	const options = [{ id: "o1", name: "One", color: "blue" }];
	expect(parse({ kind: "select", options }, "gone")).toBeNull();
	expect(
		parse({ kind: "multi_select", options }, ["o1", "o1", "gone"]),
	).toEqual(["o1"]);
	expect(parse({ kind: "percent", decimals: 0 }, 101)).toBe("refused");
	expect(parse({ kind: "number", decimals: 0, min: 1 }, "0")).toBe("refused");
	expect(parse({ kind: "user", multiple: false }, ["a", "b"])).toBe("refused");
});

test("a project always keeps a way in and a way out, and done needs its required fields", () => {
	const statuses = [
		{ id: "b", category: "backlog" as const },
		{ id: "d1", category: "done" as const },
		{ id: "d2", category: "done" as const },
	];
	expect(canDeleteStatus(statuses, "d1").ok).toBe(true);
	expect(canDeleteStatus(statuses.slice(0, 2), "d1").ok).toBe(false);
	expect(canDeleteStatus(statuses, "b").ok).toBe(false);
	const now = new Date("2026-01-02");
	const then = new Date("2026-01-01");
	const done = { category: "done" as const };
	const open = { category: "active" as const };
	expect(
		applyStatusChange({ completedAt: null }, open, done, now).completedAt,
	).toBe(now);
	expect(
		applyStatusChange({ completedAt: then }, done, done, now).completedAt,
	).toBe(then);
	expect(
		applyStatusChange({ completedAt: then }, done, open, now).completedAt,
	).toBeNull();
	const field = (id: string, listId: string | null) => ({
		id,
		name: id,
		listId,
		required: true,
		config: { kind: "text" } as never,
	});
	const fields = [field("f1", null), field("f2", "other"), field("f3", "l1")];
	const missing = (to: typeof open | typeof done | null) =>
		requiredFieldsMissing(
			{ listId: "l1", fields: { f1: "x" } },
			fields,
			to,
		).map((f) => f.id);
	expect(missing(done)).toEqual(["f3"]);
	expect(missing(null)).toEqual(["f3"]);
	expect(missing(open)).toEqual([]);
});

test("a position always fits between two others", () => {
	const keys: string[] = [rankBetween()];
	let seed = 7;
	for (let i = 0; i < 400; i++) {
		seed = (seed * 48271) % 2147483647;
		const at = seed % (keys.length + 1);
		keys.splice(at, 0, rankBetween(keys[at - 1], keys[at]));
	}
	expect(keys).toEqual([...new Set(keys)].sort());
	const many = rankN("a", "b", 200);
	expect(many).toEqual([...new Set(many)].sort());
	expect(many.every((k) => k > "a" && k < "b" && !needsRebalance(k))).toBe(
		true,
	);
});

test("a template turns offsets into working days and people into members", () => {
	const t = (title: string, over: object = {}) => ({
		title,
		description: null,
		priority: "none",
		isMilestone: false,
		estimateMinutes: null,
		statusRef: null,
		tagRefs: [],
		fieldValues: [],
		assigneeRefs: [],
		checklist: [],
		dependsOn: [],
		attachmentShas: [],
		subtasks: [],
		...over,
	});
	const payload = {
		tasks: [
			t("first", { startOffset: 0, dueOffset: 1, assigneeRefs: ["creator"] }),
			t("last", {
				dueOffset: 5,
				dependsOn: [0, 9],
				assigneeRefs: [{ placeholder: "designer" }],
				subtasks: [t("child")],
			}),
		],
	} as never;
	const make = (mode: "start" | "finish", users = {}) =>
		instantiateTemplate(
			payload,
			{ date: "2026-01-09", mode, creatorId: "u1" },
			{},
			users,
		);
	const { tasks, warnings } = make("start");
	expect(
		tasks.map((x) => [x.ref, x.parentRef, x.startDate, x.dueDate]),
	).toEqual([
		["0", null, "2026-01-09", "2026-01-12"],
		["1", null, null, "2026-01-16"],
		["1.0", "1", null, null],
	]);
	expect(tasks.map((x) => x.assigneeIds)).toEqual([["u1"], [], []]);
	expect(tasks[1]?.dependsOn).toEqual(["0"]);
	expect(warnings).toHaveLength(1);
	expect(make("finish", { designer: "u2" }).tasks[1]).toMatchObject({
		dueDate: "2026-01-09",
		assigneeIds: ["u2"],
	});
});

test("an import keeps every task's data and names whoever it could not match", () => {
	const draft = mapClickUpTask(
		{
			id: "cu1",
			name: " Fix ",
			status: { status: "In Progress" },
			priority: { id: "2" },
			start_date: "1767999600000",
			due_date: "1767654000000",
			due_date_time: true,
			assignees: [{ id: 1 }, { id: 2 }],
			parent: "cu0",
			custom_fields: [
				{ id: "cf1", value: "12.5" },
				{ id: "gone", value: 1 },
			],
			markdown_description: "**hi**",
		},
		{
			statuses: { "in progress": "s2" },
			fields: {
				cf1: {
					fieldId: "f1",
					config: { kind: "currency", currency: "EUR", decimals: 2 } as never,
				},
			},
			users: { "1": "u1" },
			tz: "Europe/Rome",
			fallbackStatusId: "s1",
		},
	);
	expect(draft).toMatchObject({
		title: "Fix",
		statusId: "s2",
		priority: "high",
		startDate: "2026-01-06",
		dueDate: "2026-01-06",
		dueTime: "00:00",
		parentExternalId: "cu0",
		assigneeIds: ["u1"],
		unmatchedAssignees: ["2"],
		fields: { f1: "12.50" },
	});
	const field = (config: object, value: unknown) =>
		mapClickUpTask(
			{
				id: "x",
				name: "x",
				status: { status: "open" },
				custom_fields: [{ id: "f", value }],
			},
			{
				statuses: {},
				fields: { f: { fieldId: "f", config: config as never } },
				users: { "1": "u1" },
				tz: "UTC",
				fallbackStatusId: "s1",
			},
		).fields.f;
	const options = [
		{ id: "a", name: "A" },
		{ id: "b", name: "B" },
	];
	expect(field({ kind: "select", options }, 1)).toBe("b");
	expect(field({ kind: "multi_select", options }, ["b", "a"])).toEqual([
		"b",
		"a",
	]);
	expect(field({ kind: "date" }, "1767654000000")).toBe("2026-01-05");
	expect(field({ kind: "checkbox" }, "true")).toBe(true);
	expect(
		field({ kind: "user", multiple: true }, [{ id: 1 }, { id: 9 }]),
	).toEqual(["u1"]);
	expect(field({ kind: "percent" }, { percent_completed: 40 })).toBe(40);
	expect(parseCsv('\uFEFFa,b\r\n"x, ""y""\nz",2\n\n')).toEqual([
		["a", "b"],
		['x, "y"\nz', "2"],
	]);
	expect(parseCsvDate("31/02/2026", "DD/MM/YYYY")).toBeNull();
	expect(parseCsvDate("03/02/2026", "DD/MM/YYYY")).toBe("2026-02-03");
	expect(parseCsvDate("03/02/2026", "MM/DD/YYYY")).toBe("2026-03-02");
});

test("a typed duration is the time the person meant", () => {
	for (const [typed, seconds] of [
		["1h30", 5400],
		["1h 30m", 5400],
		["90m", 5400],
		["1,5h", 5400],
		["1:30", 5400],
		["45", 2700],
		["0m", null],
		["abc", null],
	] as const)
		expect([typed, parseDuration(typed)]).toEqual([typed, seconds]);
	expect([5400, 3600, 59].map(formatDuration)).toEqual(["1h 30m", "1h", "0m"]);
});
