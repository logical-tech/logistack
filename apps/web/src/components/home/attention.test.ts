import { expect, test } from "bun:test";
import type { Overview, ProjectSummary } from "@/lib/api/types";
import { attentionItems } from "./attention";

const deployment = (id: string, service: string, status: string) =>
	({
		id,
		status,
		error: status === "failed" ? "exit code 1" : null,
		createdAt: "2026-01-01T00:00:00Z",
		service: { id: service, name: service },
		project: { id: "prj_1", name: "Shop" },
	}) as unknown as Overview["recentDeployments"][number];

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

const items = (
	recentDeployments: Overview["recentDeployments"],
	services: Record<string, string> = {},
) =>
	attentionItems(
		{
			recentDeployments,
			failedBackups: [],
			expiringCertificates: [],
		} as unknown as Overview,
		[],
		project(services),
	);

test("a failed deployment opens its own log, until a newer one works", () => {
	const failed = deployment("dep_1", "svc_web", "failed");
	expect(items([failed])[0]?.link).toMatchObject({
		params: { serviceId: "svc_web" },
		search: { d: "dep_1" },
	});
	// Newest first, as the server lists them.
	expect(items([deployment("dep_2", "svc_web", "healthy"), failed])).toEqual(
		[],
	);
	expect(
		items([deployment("dep_2", "svc_web", "cancelled"), failed]),
	).toHaveLength(1);
	expect(
		items([deployment("dep_2", "svc_api", "healthy"), failed]),
	).toHaveLength(1);
});

test("a broken service is listed once, the failing ones first", () => {
	const got = items([deployment("dep_1", "svc_web", "failed")], {
		svc_web: "failed",
		svc_queue: "unhealthy",
		svc_api: "failed",
		svc_ok: "running",
		svc_off: "stopped",
	});
	expect(got.map((i) => i.id)).toEqual(["dep_1", "svc_api", "svc_queue"]);
});
