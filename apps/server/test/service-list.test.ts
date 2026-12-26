import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
	deployment,
	environment,
	organization,
	project,
	service,
} from "@logistack/db";
import { eq } from "drizzle-orm";
import { listServices } from "../src/routes/services.ts";
import { type Harness, hasDocker, startHarness } from "./harness.ts";

describe.skipIf(!hasDocker)("listServices", () => {
	let h: Harness;
	beforeAll(async () => {
		h = await startHarness({ area: "svclist", label: "svclist" });
	}, 120_000);
	afterAll(() => h?.close());

	test("each service carries its newest deployment that was not skipped", async () => {
		const { db } = h.deps;
		const spec = {
			kind: "application" as const,
			source: { type: "image" as const, image: "nginx:1.27" },
			build: { type: "image" as const },
			ports: [],
			replicas: 1,
			resources: {},
			placement: [],
		};
		await db.insert(organization).values({
			id: "org_l",
			name: "L",
			slug: "l",
			createdAt: new Date(),
		});
		await db
			.insert(project)
			.values({ id: "prj_l", organizationId: "org_l", name: "L", slug: "l" });
		await db.insert(environment).values({
			id: "env_l",
			projectId: "prj_l",
			name: "Production",
			slug: "production",
			kind: "production",
			isDefault: true,
		});
		await db.insert(service).values(
			["busy", "new", "skipped"].map((name) => ({
				id: `svc_${name}`,
				environmentId: "env_l",
				name,
				slug: name,
				kind: "application" as const,
				spec,
			})),
		);
		const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute));
		const row = (
			id: string,
			serviceId: string,
			status: "healthy" | "failed" | "skipped",
			minute: number,
		) => ({
			id,
			serviceId,
			status,
			trigger: "manual" as const,
			createdAt: at(minute),
		});
		await db
			.insert(deployment)
			.values([
				row("dep_newest", "svc_busy", "failed", 3),
				row("dep_old", "svc_busy", "healthy", 1),
				row("dep_skip", "svc_busy", "skipped", 4),
				row("dep_only_skip", "svc_skipped", "skipped", 1),
			]);
		const list = await listServices(db, eq(service.environmentId, "env_l"));
		expect(list.map((s) => [s.name, s.latestDeployment?.id ?? null])).toEqual([
			["busy", "dep_newest"],
			["new", null],
			["skipped", null],
		]);
	});
});
