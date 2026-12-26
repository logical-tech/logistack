import { expect, test } from "bun:test";
import { taskViews } from "../src/reconcile.ts";

test("a stored task names the deployment it runs, and only live tasks are kept", () => {
	const task = (id: string, DesiredState: string, Labels?: object) => ({
		ID: id,
		Slot: 1,
		NodeID: "n1",
		DesiredState,
		Status: { State: "running", Message: "started", Timestamp: "t" },
		Spec: { ContainerSpec: { Labels } },
	});
	const views = taskViews([
		task("a", "running", { "logistack.deployment": "dep_2" }),
		task("b", "running"),
		task("c", "shutdown", { "logistack.deployment": "dep_1" }),
	] as unknown as Parameters<typeof taskViews>[0]);
	expect(views.map((t) => [t.id, t.deployment])).toEqual([
		["a", "dep_2"],
		["b", null],
	]);
});
