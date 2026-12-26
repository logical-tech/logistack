import { expect, test } from "bun:test";
import type { ServiceSpec } from "@logistack/contracts";
import { follow, isDirty, openForm, specOf } from "./settings-draft";

const spec = {
	kind: "application",
	source: { type: "image", image: "nginx:1.27" },
	build: { type: "image" },
	ports: [{ target: 80, protocol: "tcp" }],
	replicas: 2,
	resources: { cpu: 1, memoryMb: 512 },
	placement: ["node.labels.region==eu", "node.hostname==node-1"],
} as unknown as ServiceSpec & { kind: "application" };
const saved = { name: "Web", spec };

/** The same value read back from a jsonb column: shorter keys first, then by bytes. */
const fromPostgres = <T>(value: T): T =>
	JSON.parse(JSON.stringify(value), (_, v) =>
		v && typeof v === "object" && !Array.isArray(v)
			? Object.fromEntries(
					Object.entries(v).sort(
						([a], [b]) => a.length - b.length || (a < b ? -1 : 1),
					),
				)
			: v,
	);
const edit = (
	form: ReturnType<typeof openForm>,
	patch: Partial<ServiceSpec & { kind: "application" }>,
) => ({
	...form,
	draft: {
		...form.draft,
		spec: { ...form.draft.spec, ...patch } as ServiceSpec,
	},
});

test("a saved draft is clean, whatever key order the database answers in", () => {
	const edited = edit(openForm(saved), {
		resources: { memoryMb: 1024, cpu: 2 },
		drainTimeout: 30,
	});
	expect(isDirty(edited)).toBe(true);
	const stored = fromPostgres({ name: "Web", spec: specOf(edited.draft) });
	expect(JSON.stringify(stored.spec)).not.toBe(
		JSON.stringify(specOf(edited.draft)),
	);
	const after = follow(edited, stored);
	expect(isDirty(after)).toBe(false);
	expect(after.clashes).toBeNull();
});

test("opening a service edits nothing, and undoing an edit leaves nothing to save", () => {
	const form = openForm(saved);
	expect(isDirty(form)).toBe(false);
	expect(isDirty(edit(form, { replicas: 3 }))).toBe(true);
	expect(isDirty(edit(edit(form, { replicas: 3 }), { replicas: 2 }))).toBe(
		false,
	);
});

test("an untouched form follows a change saved elsewhere", () => {
	const theirs = {
		name: "Shop",
		spec: { ...spec, replicas: 5, command: ["node", "server.js"] },
	};
	const form = follow(openForm(saved), theirs);
	expect(isDirty(form)).toBe(false);
	expect(form.clashes).toBeNull();
	expect(form.draft).toEqual(openForm(theirs).draft);
});

test("an edited form keeps its edits and takes in everything else", () => {
	const mine = edit(openForm(saved), { replicas: 3 });
	mine.draft.command = "node\nmine.js";
	const form = follow(mine, {
		name: "Shop",
		spec: { ...spec, resources: { cpu: 4 }, drainTimeout: 60 },
	});
	expect(form.clashes).toEqual([]);
	expect(form.draft.name).toBe("Shop");
	expect(specOf(form.draft)).toMatchObject({
		replicas: 3,
		command: ["node", "mine.js"],
		resources: { cpu: 4 },
		drainTimeout: 60,
	});
});

test("a field changed on both sides keeps the edit and is named", () => {
	const mine = edit(openForm(saved), { replicas: 3, drainTimeout: 20 });
	const form = follow(mine, {
		...saved,
		spec: { ...spec, replicas: 9, drainTimeout: 20 },
	});
	expect(form.clashes).toEqual(["replicas"]);
	expect(specOf(form.draft)).toMatchObject({ replicas: 3, drainTimeout: 20 });
	// Still true after yet another change elsewhere.
	const later = { name: "Shop", spec: { ...spec, replicas: 9 } };
	expect(follow(form, later).clashes).toEqual(["replicas"]);
});
