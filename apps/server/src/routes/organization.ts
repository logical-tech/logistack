import { createRoute, z } from "@hono/zod-openapi";
import {
	OrganizationUpdate,
	observedStates,
	ResourceProfiles,
	TwoFactorPolicy,
	twoFactorAccessKinds,
} from "@logistack/contracts";
import { type Grant, roleAllows } from "@logistack/core";
import {
	type Db,
	deployment,
	environment,
	organization,
	project,
	service,
	serviceStatus,
} from "@logistack/db";
import { and, count, desc, eq, ne, sql } from "drizzle-orm";
import { currentActor, requireActor } from "../actor.ts";
import { auditInTx, mutation } from "../audit.ts";
import { checkedCertificates } from "../certs.ts";
import { deploymentColumns } from "../columns.ts";
import { certificateFaults, HomeFault, homeFaults } from "../home-faults.ts";
import {
	body,
	Deployment,
	errors,
	json,
	router,
	security,
} from "../openapi.ts";
import {
	readResourceProfiles,
	writeResourceProfiles,
} from "../resource-profiles.ts";
import { inOrganization, requirePermission } from "../scope.ts";
import { readTwoFactorPolicy, writeTwoFactorPolicy } from "../two-factor.ts";

const TwoFactorSetting = TwoFactorPolicy.extend({
	/** When the requirement was switched on; the grace period of existing members counts from it. */
	enabledAt: z.string().nullable(),
}).openapi("TwoFactorSetting");

const settingJson = (p: Awaited<ReturnType<typeof readTwoFactorPolicy>>) => ({
	...p,
	enabledAt: p.enabledAt?.toISOString() ?? null,
});

const Named = z.object({ id: z.string(), name: z.string() });

const OrganizationProfile = z
	.object({
		id: z.string(),
		name: z.string(),
		slug: z.string(),
		logo: z.string().nullable(),
	})
	.openapi("OrganizationProfile");

async function readProfile(db: Db, id: string) {
	const [row] = await db
		.select({
			id: organization.id,
			name: organization.name,
			slug: organization.slug,
			logo: organization.logo,
		})
		.from(organization)
		.where(eq(organization.id, id));
	if (!row) throw new Error(`organization ${id} not found`);
	return row;
}

/** A surface needs the action on some grant, and on some key scope when the key is scoped. */
function surfacesOf(grants: Grant[], keyScopes: Grant[] | undefined) {
	const has = (action: "read" | "read:work") =>
		grants.some((g) => roleAllows(g.role, action)) &&
		(!keyScopes || keyScopes.some((g) => roleAllows(g.role, action)));
	return (["ops", "work"] as const).filter((s) =>
		has(s === "ops" ? "read" : "read:work"),
	);
}

const roleName = (g: Grant) =>
	typeof g.role === "string" ? g.role : g.role.id;

export const organizationRoutes = router()
	.openapi(
		createRoute({
			method: "get",
			path: "/me",
			tags: ["identity"],
			security,
			summary: "The authenticated actor",
			responses: {
				200: json(
					z.object({
						kind: z.string(),
						id: z.string(),
						userId: z.string(),
						organizationId: z.string(),
						/** Organization-wide roles. */
						roles: z.array(z.string()),
						/** Every grant, organization-wide and scoped. */
						grants: z.array(
							z.object({
								role: z.string(),
								scope: z.object({ kind: z.string(), id: z.string() }),
							}),
						),
						/** Set while the organization requires a second factor this person has not added. */
						twoFactor: z
							.object({
								kind: z.enum(twoFactorAccessKinds),
								deadline: z.string(),
							})
							.nullable(),
						/** May change the instance itself: updates, nodes, instance settings. */
						instanceAdmin: z.boolean(),
						/** Shells the actor may use: `ops` with `read` somewhere, `work` with `read:work` somewhere. */
						surfaces: z.array(z.enum(["ops", "work"])),
						/** Set when the credential is a scoped API key: it may act only within these. */
						keyScopes: z
							.array(
								z.object({
									role: z.string(),
									scope: z.object({ kind: z.string(), id: z.string() }),
								}),
							)
							.nullable(),
					}),
					"Actor",
				),
				...errors,
			},
		}),
		(c) => {
			const {
				grants,
				keyScopes,
				keyId: _,
				twoFactor,
				instanceAdmin,
				...actor
			} = currentActor(c);
			const bindings = (gs: Grant[]) =>
				gs.map((g) => ({ role: roleName(g), scope: g.scope }));
			return c.json(
				{
					...actor,
					instanceAdmin: instanceAdmin ?? false,
					roles: grants
						.filter((g) => g.scope.kind === "organization")
						.map(roleName),
					grants: bindings(grants),
					surfaces: surfacesOf(grants, keyScopes),
					keyScopes: keyScopes ? bindings(keyScopes) : null,
					twoFactor:
						twoFactor && twoFactor.kind !== "allow"
							? {
									kind: twoFactor.kind,
									deadline: twoFactor.deadline.toISOString(),
								}
							: null,
				},
				200,
			);
		},
	)
	.openapi(
		createRoute({
			method: "get",
			path: "/organization",
			tags: ["identity"],
			security,
			summary: "The active organization's name and logo",
			middleware: [requirePermission("read", inOrganization)],
			responses: { 200: json(OrganizationProfile, "Organization"), ...errors },
		}),
		async (c) =>
			c.json(
				await readProfile(c.var.deps.db, requireActor(c).organizationId),
				200,
			),
	)
	.openapi(
		mutation(
			"organization.update",
			createRoute({
				method: "patch",
				path: "/organization",
				tags: ["identity"],
				security,
				summary: "Rename the organization or change its logo",
				description:
					"`logo` is a PNG, WebP or JPEG data URL of at most 128 KB; `null` removes it. Members see the logo in the sidebar and as the browser tab icon.",
				middleware: [requirePermission("admin", inOrganization)],
				request: body(OrganizationUpdate),
				responses: { 200: json(OrganizationProfile, "Saved"), ...errors },
			}),
		),
		async (c) => {
			const { db } = c.var.deps;
			const orgId = requireActor(c).organizationId;
			const patch = c.req.valid("json");
			const before = await readProfile(db, orgId);
			if (Object.keys(patch).length > 0)
				await db
					.update(organization)
					.set(patch)
					.where(eq(organization.id, orgId));
			const after = await readProfile(db, orgId);
			// The image itself stays out of the audit log; whether it changed is enough.
			const summary = (p: typeof before) => ({
				name: p.name,
				logo: p.logo ? `${p.logo.length} chars` : null,
			});
			c.set("auditDiff", { before: summary(before), after: summary(after) });
			return c.json(after, 200);
		},
	)
	.openapi(
		createRoute({
			method: "get",
			path: "/organization/two-factor",
			tags: ["identity"],
			security,
			summary: "The organization's two-factor requirement",
			middleware: [requirePermission("read", inOrganization)],
			responses: { 200: json(TwoFactorSetting, "Setting"), ...errors },
		}),
		async (c) =>
			c.json(
				settingJson(
					await readTwoFactorPolicy(
						c.var.deps.db,
						requireActor(c).organizationId,
					),
				),
				200,
			),
	)
	.openapi(
		mutation(
			"organization.two_factor_update",
			createRoute({
				method: "put",
				path: "/organization/two-factor",
				tags: ["identity"],
				security,
				summary: "Require two-factor authentication for every member",
				description:
					"Members without an authenticator app or a passkey are prompted to add one, and lose access once `graceDays` have passed since the requirement was switched on or since they joined, whichever is later. API keys and service accounts are exempt.",
				middleware: [requirePermission("admin", inOrganization)],
				request: body(TwoFactorPolicy),
				responses: { 200: json(TwoFactorSetting, "Saved"), ...errors },
			}),
		),
		async (c) => {
			const after = await c.var.deps.db.transaction(async (tx) => {
				const { before, after } = await writeTwoFactorPolicy(
					tx,
					requireActor(c).organizationId,
					c.req.valid("json"),
				);
				await auditInTx(c, tx, {
					diff: { before: settingJson(before), after: settingJson(after) },
				});
				return after;
			});
			return c.json(settingJson(after), 200);
		},
	)
	.openapi(
		createRoute({
			method: "get",
			path: "/organization/resource-profiles",
			tags: ["identity"],
			security,
			summary: "Named CPU and memory sizes for services",
			description:
				"Profiles that service creation and settings offer, and the default copied into a new service that sets no limits. An organization that never saved its own list gets the seeded Nano, Small, Medium and Large.",
			middleware: [requirePermission("read", inOrganization)],
			responses: { 200: json(ResourceProfiles, "Profiles"), ...errors },
		}),
		async (c) =>
			c.json(
				await readResourceProfiles(
					c.var.deps.db,
					requireActor(c).organizationId,
				),
				200,
			),
	)
	.openapi(
		mutation(
			"organization.resource_profiles_update",
			createRoute({
				method: "put",
				path: "/organization/resource-profiles",
				tags: ["identity"],
				security,
				summary: "Replace the organization's resource profiles and default",
				description:
					"Services copy a profile's limits when they pick it, so editing or removing a profile never changes an existing service. `defaultProfile` must name one of `profiles`, or be null for no default.",
				middleware: [requirePermission("admin", inOrganization)],
				request: body(ResourceProfiles),
				responses: { 200: json(ResourceProfiles, "Saved"), ...errors },
			}),
		),
		async (c) => {
			const { db } = c.var.deps;
			const orgId = requireActor(c).organizationId;
			const after = c.req.valid("json");
			const before = await readResourceProfiles(db, orgId);
			await writeResourceProfiles(db, orgId, after);
			c.set("auditDiff", { before, after });
			return c.json(after, 200);
		},
	)
	.openapi(
		createRoute({
			method: "get",
			path: "/home/summary",
			tags: ["home"],
			security,
			summary: "Counts by status, recent deployments and what is broken",
			middleware: [requirePermission("read", inOrganization)],
			responses: {
				200: json(
					z.object({
						projects: z.int(),
						services: z.record(z.enum(observedStates), z.int()),
						recentDeployments: z.array(
							Deployment.extend({
								service: Named,
								environment: Named,
								project: Named,
							}),
						),
						faults: z.array(HomeFault),
						/** Checks with no recent answer: `faults` says nothing about them. */
						unchecked: z.array(z.enum(["certificates"])),
					}),
					"Summary",
				),
				...errors,
			},
		}),
		async (c) => {
			const { db, config } = c.var.deps;
			const orgId = requireActor(c).organizationId;
			const observed = sql<
				(typeof observedStates)[number]
			>`coalesce(${serviceStatus.observed}, 'unknown')`;
			const [projects, byStatus, recentDeployments, faults, certs] =
				await Promise.all([
					db.$count(project, eq(project.organizationId, orgId)),
					db
						.select({ status: observed, n: count() })
						.from(service)
						.innerJoin(environment, eq(environment.id, service.environmentId))
						.innerJoin(project, eq(project.id, environment.projectId))
						.leftJoin(serviceStatus, eq(serviceStatus.serviceId, service.id))
						.where(eq(project.organizationId, orgId))
						.groupBy(observed),
					db
						.select({
							deployment: deploymentColumns,
							service: { id: service.id, name: service.name },
							environment: { id: environment.id, name: environment.name },
							project: { id: project.id, name: project.name },
						})
						.from(deployment)
						.innerJoin(service, eq(service.id, deployment.serviceId))
						.innerJoin(environment, eq(environment.id, service.environmentId))
						.innerJoin(project, eq(project.id, environment.projectId))
						.where(
							and(
								eq(project.organizationId, orgId),
								ne(deployment.status, "skipped"),
							),
						)
						.orderBy(desc(deployment.createdAt))
						.limit(10),
					homeFaults(db, orgId),
					checkedCertificates(config.REDIS_URL).then(
						(all) => all && certificateFaults(db, orgId, all),
					),
				]);
			const services = Object.fromEntries(
				observedStates.map((s) => [s, 0]),
			) as Record<(typeof observedStates)[number], number>;
			for (const r of byStatus) services[r.status] = r.n;
			return c.json(
				{
					projects,
					services,
					recentDeployments: recentDeployments.map(
						({ deployment: d, ...names }) => ({ ...d, ...names }),
					),
					faults: [...faults, ...(certs ?? [])],
					unchecked: certs ? [] : ["certificates" as const],
				},
				200,
			);
		},
	);
