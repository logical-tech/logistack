import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { ServiceSpec } from "@logistack/contracts";
import { eq } from "drizzle-orm";
import {
	auditLog,
	createDb,
	type Db,
	domain,
	environment,
	envVar,
	folder,
	organization,
	project,
	secret,
	secretKey,
	service,
} from "../src/index.ts";
import { hasDocker, testInfra } from "./infra.ts";

const spec: ServiceSpec = {
	kind: "application",
	source: { type: "image", image: "nginx:1.27" },
	build: { type: "image" },
	ports: [],
	replicas: 1,
	resources: {},
	placement: [],
};

const refusal = (p: PromiseLike<unknown>) =>
	Promise.resolve(p).then(
		() => "accepted",
		(e) => String(e.cause?.message ?? e.message),
	);

describe.skipIf(!hasDocker)("rules the database itself keeps", () => {
	let db: Db;
	beforeAll(async () => {
		db = createDb((await testInfra()).databaseUrl, { onnotice: () => {} });
		await db.insert(organization).values(
			["org_a", "org_b"].map((id) => ({
				id,
				name: id,
				slug: id,
				createdAt: new Date(),
			})),
		);
	}, 60_000);
	afterAll(() => db?.$client.end());

	const addFolder = async (
		organizationId: string,
		name: string,
		parentId?: string,
	) =>
		(
			await db
				.insert(folder)
				.values({ organizationId, name, slug: name, parentId })
				.returning()
		)[0]?.id as string;
	const addEnvironment = async () => {
		const slug = crypto.randomUUID();
		const [p] = await db
			.insert(project)
			.values({ organizationId: "org_a", name: "P", slug })
			.returning();
		const [e] = await db
			.insert(environment)
			.values({
				projectId: p?.id as string,
				name: "Prod",
				slug: "prod",
				kind: "production",
			})
			.returning();
		return { projectId: p?.id as string, environmentId: e?.id as string };
	};

	test("folders stay two levels deep inside one organization", async () => {
		const top = await addFolder("org_a", "top");
		const sub = await addFolder("org_a", "sub", top);
		const other = await addFolder("org_a", "other");
		expect(await refusal(addFolder("org_a", "deep", sub))).toContain(
			"depth exceeds 2",
		);
		expect(await refusal(addFolder("org_b", "stolen", top))).toContain(
			"different organizations",
		);
		expect(
			await refusal(
				db.update(folder).set({ parentId: other }).where(eq(folder.id, top)),
			),
		).toContain("has subfolders");
	});

	test("the audit log cannot be rewritten", async () => {
		await db.insert(auditLog).values({
			organizationId: "org_a",
			actorKind: "system",
			actorId: "reconciler",
			action: "service.create",
			resourceType: "service",
			outcome: "success",
		});
		expect(
			await refusal(db.update(auditLog).set({ outcome: "error" })),
		).toContain("append-only");
	});

	test("a service's spec is of the service's own kind", async () => {
		const { environmentId } = await addEnvironment();
		const add = (kind: "application" | "database") =>
			db
				.insert(service)
				.values({ environmentId, name: kind, slug: kind, kind, spec });
		expect(await refusal(add("application"))).toBe("accepted");
		expect(await refusal(add("database"))).toContain("service_spec_kind_check");
	});

	test("an address belongs to one service, and a path under it to one more", async () => {
		const { environmentId } = await addEnvironment();
		const services = await db
			.insert(service)
			.values(
				["a", "b"].map((slug) => ({
					environmentId,
					name: slug,
					slug,
					kind: "application" as const,
					spec,
				})),
			)
			.returning();
		const claim = (i: number, pathPrefix?: string) =>
			refusal(
				db.insert(domain).values({
					serviceId: services[i]?.id as string,
					hostname: "shop.example.com",
					port: 80,
					pathPrefix,
				}),
			);
		expect(await claim(0)).toBe("accepted");
		expect(await claim(1)).toContain("domain_route_unique");
		expect(await claim(1, "/api")).toBe("accepted");
		expect(await claim(0, "/api")).toContain("domain_route_unique");
	});

	test("a secret in use cannot be deleted, and an organization has one active key", async () => {
		const { projectId } = await addEnvironment();
		await db.insert(secret).values({
			id: "sec_1",
			organizationId: "org_a",
			scope: "organization",
			scopeId: "org_a",
			key: "TOKEN",
			currentVersion: 1,
		});
		await db.insert(envVar).values({
			scope: "project",
			scopeId: projectId,
			key: "TOKEN",
			valueEncrypted: "",
			isSecret: true,
			secretId: "sec_1",
		});
		const drop = () => refusal(db.delete(secret).where(eq(secret.id, "sec_1")));
		expect(await drop()).toContain("env_var_secret_id_secret_id_fk");
		await db.delete(project).where(eq(project.id, projectId));
		expect(await drop()).toBe("accepted");
		const key = (version: number, status: "active" | "retired") =>
			refusal(
				db.insert(secretKey).values({
					organizationId: "org_a",
					version,
					wrappedKey: "w",
					status,
				}),
			);
		expect(await key(1, "retired")).toBe("accepted");
		expect(await key(2, "active")).toBe("accepted");
		expect(await key(3, "active")).toContain("secret_key_one_active_idx");
	});

	test("a deleted project takes the variables of everything in it, and only those", async () => {
		const [gone, kept] = [await addEnvironment(), await addEnvironment()];
		await db.insert(envVar).values(
			[gone, kept]
				.flatMap((x) => [
					{ scope: "project" as const, scopeId: x.projectId },
					{ scope: "environment" as const, scopeId: x.environmentId },
				])
				.map((v) => ({
					...v,
					key: "TOKEN",
					valueEncrypted: "v1:x:y",
					isSecret: true,
				})),
		);
		await db.delete(project).where(eq(project.id, gone.projectId));
		const left = (await db.select().from(envVar)).map((v) => v.scopeId).sort();
		expect(left).toEqual([kept.projectId, kept.environmentId].sort());
	});
});
