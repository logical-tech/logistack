import { expect, test } from "bun:test";
import "."; // service-ops reads the api it is part of
import { runningInstead } from "./service-ops";

type Overview = Parameters<typeof runningInstead>[0];
const after = (
	current: string | null,
	observed: Overview["status"]["observed"],
) =>
	runningInstead({
		current: current && { id: current },
		latest: { id: "dep_2" },
		status: { observed },
	} as Overview);

test("after a failed deployment, each state says what runs now", () => {
	expect(after("dep_1", "running")).toContain("version before it is still");
	expect(after("dep_1", "stopped")).toContain("is stopped");
	for (const short of ["starting", "unhealthy", "failed"] as const)
		expect(after("dep_1", short)).toContain("Fewer replicas");
	expect(after("dep_1", "unknown")).toContain("not known");
	expect(after(null, "failed")).toContain("No version");
});

test("a rollout that finished after the time limit is what runs", () => {
	expect(after("dep_2", "running")).toContain("this version is the one");
	expect(after("dep_2", "running")).not.toContain("before it");
});
