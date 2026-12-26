import type { ServiceSpec } from "@logistack/contracts";
import { hashKey } from "@tanstack/react-query";
import type { ServiceOverview } from "@/lib/api/service-ops";

/** The placement constraint the node picker owns. */
export const PIN = "node.hostname==";

/** What the settings form edits. Command and constraints stay as typed text until they are saved. */
export type Draft = {
	name: string;
	spec: ServiceSpec;
	command: string;
	constraints: string;
	pin: string;
};

type Saved = Pick<ServiceOverview, "name" | "spec">;

export function draftOf(o: Saved): Draft {
	const app = o.spec.kind === "application" ? o.spec : null;
	return {
		name: o.name,
		spec: o.spec,
		command: app?.command?.join("\n") ?? "",
		constraints:
			app?.placement.filter((p) => !p.startsWith(PIN)).join("\n") ?? "",
		pin: app?.placement.find((p) => p.startsWith(PIN))?.slice(PIN.length) ?? "",
	};
}

const lines = (v: string) =>
	v
		.split("\n")
		.map((l) => l.trim())
		.filter(Boolean);

export function specOf({ spec, command, constraints, pin }: Draft) {
	if (spec.kind !== "application") return spec;
	return {
		...spec,
		command: lines(command).length ? lines(command) : undefined,
		placement: [...(pin ? [`${PIN}${pin}`] : []), ...lines(constraints)],
	};
}

/** Equal as JSON in any key order: Postgres stores an object's keys in an order of its own. */
const same = (a: unknown, b: unknown) => hashKey([a]) === hashKey([b]);

export type Form = {
	/** The saved settings the draft started from. */
	base: Draft;
	draft: Draft;
	/**
	 * Set when the saved settings changed under an edited draft: the fields edited here and
	 * changed there too, where saving replaces the other value.
	 */
	clashes: string[] | null;
};

export const openForm = (o: Saved): Form => ({
	base: draftOf(o),
	draft: draftOf(o),
	clashes: null,
});

export const isDirty = ({ base, draft }: Form) =>
	draft.name.trim() !== base.name || !same(specOf(draft), specOf(base));

/** Takes in settings saved elsewhere: fields nobody edited here follow them, edited ones stay. */
export function follow(form: Form, o: Saved): Form {
	const theirs = draftOf(o);
	if (same(form.base, theirs)) return form;
	const clashes = new Set(form.clashes);
	const merge = <T extends object>(base: T, mine: T, now: T) => {
		const at = (o: object, key: string) => (o as Record<string, unknown>)[key];
		return Object.fromEntries(
			Object.keys({ ...mine, ...now }).map((key) => {
				const [was, edited, saved] = [
					at(base, key),
					at(mine, key),
					at(now, key),
				];
				if (same(was, edited)) return [key, saved];
				if (!same(was, saved) && !same(edited, saved)) clashes.add(key);
				return [key, edited];
			}),
		) as T;
	};
	const { spec: baseSpec, ...base } = form.base;
	const { spec: mySpec, ...mine } = form.draft;
	const { spec: theirSpec, ...now } = theirs;
	const draft = {
		...merge(base, mine, now),
		spec: merge(baseSpec, mySpec, theirSpec),
	};
	const next = { base: theirs, draft, clashes: null };
	return isDirty(next) ? { ...next, clashes: [...clashes] } : next;
}
