import { expect, test } from "bun:test";
import type {
	ClusterNode,
	HomeFault,
	Overview,
	ProjectSummary,
} from "@/lib/api/types";
import { attentionItems, missingChecks } from "./attention";

const inDays = (n: number) =>
	new Date(Date.now() + n * 86_400_000).toISOString();

const fault = (kind: HomeFault["kind"], over: Partial<HomeFault> = {}) => ({
	kind,
	id: "x_1",
	name: "web",
	project: { id: "prj_1", name: "Shop" },
	service: { id: "svc_web", name: "web" },
	since: inDays(-3),
	error: "exit code 1",
	...over,
});

const overview = (faults: HomeFault[], unchecked: Overview["unchecked"] = []) =>
	({ faults, unchecked }) as unknown as Overview;

const node = (over: Partial<ClusterNode>) =>
	({
		id: "node_1",
		hostname: "fra-1",
		status: "ready",
		live: { diskUsed: 10, diskTotal: 100 },
		...over,
	}) as ClusterNode;

const project = (services: Record<string, string>) =>
	[
		{
			id: "prj_1",
			name: "Shop",
			services: Object.entries(services).map(([id, status]) => ({
				id,
				name: id,
				status,
			})),
		},
	] as unknown as ProjectSummary[];

test("each fault says since when and opens the place that fixes it", () => {
	const items = attentionItems(
		overview([
			fault("deployment", { id: "dep_1" }),
			fault("backup"),
			fault("schedule", { id: "sch_1", service: null }),
		]),
	);
	expect(items.map((i) => i.when)).toEqual(Array(3).fill("3 days ago"));
	expect(items.map((i) => i.link)).toMatchObject([
		{ params: { serviceId: "svc_web" }, search: { d: "dep_1" } },
		{ to: "/projects/$projectId/services/$serviceId/backups" },
		{ to: "/schedules/$scheduleId", params: { scheduleId: "sch_1" } },
	]);
});

test("a broken service is listed once, failures before warnings", () => {
	const got = attentionItems(
		overview([
			fault("certificate", { id: "a.example.com", since: inDays(5) }),
			fault("deployment", { id: "dep_1" }),
			fault("uploaded_certificate", { id: "crt_1", since: inDays(-1) }),
		]),
		[],
		project({
			svc_web: "failed",
			svc_queue: "unhealthy",
			svc_api: "failed",
			svc_ok: "running",
		}),
	);
	expect(got.map((i) => i.id)).toEqual([
		"deployment:dep_1",
		"uploaded_certificate:crt_1",
		"svc_api",
		"certificate:a.example.com",
		"svc_queue",
	]);
	expect(got[1]?.title).toBe("web has an expired certificate");
});

test("a nearly full disk is listed, one with room is not", () => {
	const full = node({
		live: { diskUsed: 91, diskTotal: 100 } as ClusterNode["live"],
	});
	expect(attentionItems(undefined, [full])).toHaveLength(1);
	expect(attentionItems(undefined, [node({})])).toEqual([]);
});

test("all is well only when every check answered", () => {
	const ok = { data: overview([]), error: null };
	const nodes = { data: [node({})], error: null };
	const projects = { data: project({}), error: null };
	expect(missingChecks(ok, nodes, projects)).toBeNull();

	const down = { error: new Error("Server unreachable") };
	expect(missingChecks(down, nodes, projects)?.what).toContain("backups");
	expect(missingChecks(ok, down, down)).toEqual({
		what: "services and servers",
		why: "Server unreachable",
	});
	// A refetch that fails keeps the old data, which proves nothing about now.
	expect(missingChecks({ ...ok, ...down }, nodes, projects)).not.toBeNull();
	expect(
		missingChecks(
			{ data: overview([], ["certificates"]), error: null },
			nodes,
			projects,
		)?.what,
	).toBe("automatic certificates");
	expect(
		missingChecks(ok, { data: [node({ live: null })], error: null }, projects)
			?.what,
	).toBe("disk space on fra-1");
});
