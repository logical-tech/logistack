import { expect, test } from "bun:test";
import { leavesEditor } from "./unsaved-guard";

const settings = "/projects/prj_1/services/svc_1/settings";
const asks = (next: { pathname?: string; search?: object }, search = {}) =>
	leavesEditor({
		current: { pathname: settings, search },
		next: { pathname: settings, search, ...next },
	} as Parameters<typeof leavesEditor>[0]);

test("asks before anything that takes the editor off the page", () => {
	expect(asks({ pathname: "/projects" })).toBe(true);
	expect(asks({ search: { tab: "raw" } })).toBe(true);
	expect(asks({ search: { env: "env_2" } })).toBe(true);
	// The automatic scaling wizard takes the place of the settings form.
	expect(asks({ search: { scaling: "setup", step: "ready" } })).toBe(true);
});

test("stays quiet for what opens over the editor, and for signing out", () => {
	expect(asks({ search: { task: "tsk_1" } })).toBe(false);
	expect(asks({ search: { scaling: "setup" } }, { scaling: "setup" })).toBe(
		false,
	);
	expect(asks({ pathname: "/sign-in" })).toBe(false);
});
