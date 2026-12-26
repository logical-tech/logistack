import { expect, test } from "bun:test";
import { crashOf, crashReason } from "../src/apply.ts";

const task = (
	ID: string,
	deploymentId: string,
	at: string,
	Status: Record<string, unknown>,
) =>
	({
		ID,
		Status: { Timestamp: at, Message: "started", ...Status },
		Spec: {
			ContainerSpec: { Labels: { "logistack.deployment": deploymentId } },
		},
	}) as unknown as Parameters<typeof crashReason>[0][number];

const exited = (code: number) => ({
	State: "failed",
	Err: `task: non-zero exit (${code})`,
	ContainerStatus: { ExitCode: code },
});

test("names the exit code of the newest failed task of this deployment", () => {
	const tasks = [
		task("old", "dep_1", "2026-01-01T00:00:01Z", exited(2)),
		task("new", "dep_1", "2026-01-01T00:00:05Z", exited(1)),
		task("other", "dep_0", "2026-01-01T00:00:09Z", exited(3)),
		task("up", "dep_1", "2026-01-01T00:00:09Z", { State: "running" }),
	];
	expect(crashReason(tasks, "dep_1")).toEqual({
		taskId: "new",
		reason: "the container exited with code 1",
	});
	expect(crashReason(tasks, "dep_2")).toBeUndefined();
});

test("a health check and a missing image say so", () => {
	const reason = (s: Record<string, unknown>) =>
		crashReason([task("t", "d", "2026-01-01T00:00:00Z", s)], "d")?.reason;
	expect(
		reason({
			State: "failed",
			Err: "task: non-zero exit (137): dockerexec: unhealthy container",
			ContainerStatus: { ExitCode: 137 },
		}),
	).toBe("the health check failed");
	expect(reason({ State: "rejected", Err: "No such image: a:1" })).toBe(
		"No such image: a:1",
	);
});

test("keeps the reason when the container's output cannot be read", async () => {
	const docker = {
		tasks: {
			list: async () => [task("t", "d", "2026-01-01T00:00:00Z", exited(1))],
			logs: async () => {
				throw new Error("log driver does not support reading");
			},
		},
	} as unknown as Parameters<typeof crashOf>[0]["docker"];
	expect(await crashOf({ docker }, "svc", "d")).toEqual({
		reason: "the container exited with code 1",
		output: [],
	});
});
