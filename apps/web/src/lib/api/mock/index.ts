import { type ApiAdapter, ApiError } from "../adapter";
import type {
	Deployment,
	DeploymentListItem,
	ObservedStatus,
	ProjectSummary,
	Service,
} from "../types";
import { mockAccess } from "./access";
import { registerMockMounts } from "./files";
import { createMockDb } from "./fixtures";
import { monitoringAdapter } from "./monitoring";
import { networkingMock } from "./networking";
import { secretsStore } from "./secrets";
import { serviceOpsMock } from "./service-ops";
import { ssoMock } from "./sso";
import { stacksMock } from "./stacks";
import { templatesMock } from "./templates";
import { usageMock } from "./usage";
import { variablesStore } from "./variables";
import { workMock } from "./work";

const db = createMockDb();
const variables = variablesStore(db);
const secrets = secretsStore(db);
/** Services archiving stopped; unarchive starts exactly these. */
const archivedServices = new Set<string>();

/** The storage mock reads services and projects from the same in-memory world. */
export { db as mockDb };

/** Realistic, jittered latency so loading states are seen in dev. */
function delay<T>(value: T, ms = 220 + Math.random() * 380): Promise<T> {
	return new Promise((resolve) =>
		setTimeout(() => resolve(structuredClone(value)), ms),
	);
}

const rid = (prefix: string) =>
	`${prefix}_${Math.random().toString(36).slice(2, 10)}`;

const slugify = (name: string) =>
	name
		.toLowerCase()
		.normalize("NFKD")
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-|-$/g, "") || "untitled";

function contextOf(serviceId: Service["id"]) {
	const service = db.services.find((s) => s.id === serviceId);
	const env = db.environments.find((e) => e.id === service?.environmentId);
	const project = db.projects.find((p) => p.id === env?.projectId);
	if (!service || !env || !project) {
		throw new Error(`mock: dangling service ${serviceId}`);
	}
	return { service, env, project };
}

function listItem(d: Deployment): DeploymentListItem {
	const { service, env, project } = contextOf(d.serviceId);
	return {
		...d,
		service: { id: service.id, name: service.name },
		project: { id: project.id, name: project.name },
		environment: { id: env.id, name: env.name },
	};
}

function summarize(projectId: ProjectSummary["id"]): ProjectSummary {
	const project = db.projects.find((p) => p.id === projectId);
	if (!project) throw new Error(`mock: unknown project ${projectId}`);
	const envs = db.environments.filter((e) => e.projectId === projectId);
	const envIds = new Set(envs.map((e) => e.id));
	return {
		...project,
		environments: envs.map(({ id, name, kind, color }) => ({
			id,
			name,
			kind,
			color,
		})),
		services: db.services
			.filter((s) => envIds.has(s.environmentId))
			.map((s) => ({
				id: s.id,
				name: s.name,
				status: s.status.observed,
				environmentId: s.environmentId,
			})),
	};
}

export const mockAdapter: ApiAdapter = {
	...monitoringAdapter,
	metrics: { ...monitoringAdapter.metrics, ...usageMock(db) },
	access: mockAccess,
	instance: {
		status: () =>
			delay(
				{
					setupCompleted: db.setupCompleted,
					hasUsers: db.setupCompleted,
					setupTokenRequired: false,
					publicIp: db.publicIp,
					// Behind NAT, so the wizard offers records at the LAN address.
					lanAddress: "192.168.1.39",
					publicUrl: db.setupCompleted ? "https://logistack.example.com" : null,
					authProviders: { github: true, google: false },
				},
				120,
			),
		checkDns: (hostname, _token, expected = db.publicIp) => {
			const generated = /\.(sslip|nip)\.io$/.test(hostname);
			const ok =
				generated || !/(^|\.)example\.(com|org)$|\.invalid$/.test(hostname);
			return delay(
				{
					hostname,
					expected,
					resolved: ok ? [expected] : [],
					ok,
				},
				900,
			);
		},
		completeSetup: (input) => {
			db.setupCompleted = true;
			const target =
				input.instance.reachFrom === "lan" ? "192.168.1.39" : db.publicIp;
			const url = input.instance.publicUrl;
			const hostname = new URL(url).hostname;
			const base = input.instance.customWildcard?.slice(2);
			return delay(
				{
					userId: "usr_mock",
					organizationId: "org_mock",
					dnsRecords:
						base && input.instance.dnsProvider
							? [`*.${base}`, base].map((name) => ({
									name,
									type: "A" as const,
									content: target,
									error: null,
								}))
							: [],
					dashboard: { url, hostname, resolvesTo: [target] },
					publicIp: db.publicIp,
				},
				1200,
			);
		},
		version: () => delay({ version: "0.1.0", commit: "98edb6e" }, 120),
	},
	overview: {
		get: () => {
			const servicesByStatus: Record<ObservedStatus, number> = {
				running: 0,
				starting: 0,
				unhealthy: 0,
				stopped: 0,
				failed: 0,
				unknown: 0,
			};
			for (const s of db.services) servicesByStatus[s.status.observed] += 1;
			const recent = [...db.deployments]
				.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
				.slice(0, 8)
				.map(listItem);
			return delay({
				projectCount: db.projects.length,
				servicesByStatus,
				recentDeployments: recent,
				faults: [
					...db.services.flatMap((s) => {
						const d = s.latestDeployment;
						if (d?.status !== "failed") return [];
						const { service, project } = contextOf(s.id);
						return {
							kind: "deployment" as const,
							id: d.id,
							name: service.name,
							service: { id: service.id, name: service.name },
							project: { id: project.id, name: project.name },
							since: d.finishedAt ?? d.createdAt,
							error: d.error,
						};
					}),
					...db.faults,
				],
				unchecked: [],
			});
		},
	},
	folders: {
		list: () => delay(db.folders),
		create: ({ name, parentId }) => {
			const parent = db.folders.find((f) => f.id === parentId);
			if (parentId && !parent) {
				return Promise.reject(new ApiError(404, "Parent folder not found"));
			}
			if (parent?.parentId) {
				return Promise.reject(
					new ApiError(422, "Folders can be nested two levels deep at most."),
				);
			}
			const at = new Date().toISOString();
			const folder = {
				id: rid("fld"),
				organizationId: "org_logical",
				parentId: parentId ?? null,
				name,
				slug: slugify(name),
				position: db.folders.filter((f) => f.parentId === parentId).length,
				createdAt: at,
				updatedAt: at,
			};
			db.folders.push(folder);
			return delay(folder, 400);
		},
	},
	projects: {
		list: ({ archived = false } = {}) =>
			delay(
				db.projects
					.filter((p) => !!p.archivedAt === archived)
					.map((p) => summarize(p.id)),
			),
		get: (id) => {
			const project = db.projects.find((p) => p.id === id);
			if (!project)
				return Promise.reject(new ApiError(404, "Project not found"));
			return delay({
				...project,
				environments: db.environments.filter((e) => e.projectId === id),
			});
		},
		create: ({ name, description, folderId }) => {
			const id = rid("prj");
			const at = new Date().toISOString();
			const project = {
				id,
				organizationId: "org_logical",
				folderId: folderId ?? null,
				name,
				slug: slugify(name),
				description: description ?? null,
				archivedAt: null,
				createdAt: at,
				updatedAt: at,
			};
			db.projects.push(project);
			db.environments.push({
				id: `env_${id.slice(4)}_production`,
				projectId: id,
				name: "Production",
				slug: "production",
				kind: "production",
				isDefault: true,
				color: null,
				preview: null,
				createdAt: at,
				updatedAt: at,
			});
			return delay(project, 500);
		},
		setArchived: (id, archived) => {
			const project = db.projects.find((p) => p.id === id);
			if (!project)
				return Promise.reject(new ApiError(404, "Project not found"));
			const envIds = new Set(
				db.environments.filter((e) => e.projectId === id).map((e) => e.id),
			);
			for (const s of db.services.filter((s) => envIds.has(s.environmentId)))
				if (archived && s.desiredState === "running") {
					s.desiredState = "stopped";
					s.status.observed = "stopped";
					archivedServices.add(s.id);
				} else if (!archived && archivedServices.delete(s.id)) {
					s.desiredState = "running";
					s.status.observed = "running";
				}
			project.archivedAt = archived
				? (project.archivedAt ?? new Date().toISOString())
				: null;
			return delay(project, 400);
		},
		updateEnvironment: (id, input) => {
			const env = db.environments.find((e) => e.id === id);
			if (!env)
				return Promise.reject(new ApiError(404, "Environment not found"));
			if (input.isDefault)
				for (const e of db.environments)
					if (e.projectId === env.projectId) e.isDefault = false;
			Object.assign(env, input);
			return delay(env, 300);
		},
		createEnvironment: (projectId, { name, slug, kind, color }) => {
			const at = new Date().toISOString();
			const env = {
				id: rid("env"),
				projectId,
				name,
				slug: slug ?? slugify(name),
				kind,
				isDefault: false,
				color: color ?? null,
				preview: null,
				createdAt: at,
				updatedAt: at,
			};
			db.environments.push(env);
			return delay(env, 400);
		},
		duplicateEnvironment: (
			id,
			{ name, slug, kind, color, includeVariables = true },
		) => {
			const source = db.environments.find((e) => e.id === id);
			if (!source)
				return Promise.reject(new ApiError(404, "Environment not found"));
			const newSlug = slug ?? slugify(name);
			if (
				db.environments.some(
					(e) => e.projectId === source.projectId && e.slug === newSlug,
				)
			)
				return Promise.reject(
					new ApiError(409, `An environment named ${newSlug} already exists`),
				);
			const at = new Date().toISOString();
			const env = {
				...source,
				id: rid("env"),
				name,
				slug: newSlug,
				kind,
				isDefault: false,
				color: color ?? null,
				preview: null,
				createdAt: at,
				updatedAt: at,
			};
			db.environments.push(env);
			const copies = db.services
				.filter((s) => s.environmentId === id)
				.map((s) => ({
					...structuredClone(s),
					id: `svc_${env.id.slice(4)}_${s.slug}`,
					environmentId: env.id,
					domains: [],
					desiredState: s.desiredState,
					status: {
						...s.status,
						observed: "stopped" as const,
						replicasRunning: 0,
					},
					latestDeployment: null,
					createdAt: at,
					updatedAt: at,
				}));
			db.services.push(...copies);
			variables.set(
				"environment",
				env.id,
				includeVariables
					? variables.get("environment", id).map((v) => ({
							...v,
							id: rid("env"),
							scopeId: env.id,
						}))
					: [],
			);
			return delay(
				{
					environment: env,
					changes: copies.map((s) => ({
						op: "create" as const,
						resource: "service" as const,
						environment: env.slug,
						name: s.slug,
						changes: [],
					})),
					warnings: [],
				},
				900,
			);
		},
	},
	services: {
		listByEnvironment: (environmentId) =>
			delay(db.services.filter((s) => s.environmentId === environmentId)),
		create: ({
			environmentId,
			name,
			spec,
			domain,
			extraDomains = [],
			mounts,
			importedFrom,
		}) => {
			const id = rid("svc");
			const at = new Date().toISOString();
			const deployment: Deployment = {
				id: rid("dep"),
				serviceId: id,
				status: "queued",
				trigger: "manual",
				commitSha: null,
				commitMessage: null,
				gitRef: null,
				imageRef: null,
				platforms: null,
				startedAt: null,
				finishedAt: null,
				error: null,
				reason: null,
				logPath: null,
				supersededBy: null,
				warning: null,
				createdAt: at,
				updatedAt: at,
			};
			const service: Service = {
				id,
				environmentId,
				name,
				slug: slugify(name),
				kind: spec.kind,
				spec,
				desiredState: "running",
				status: {
					observed: "starting",
					replicasRunning: 0,
					replicasDesired: spec.kind === "application" ? spec.replicas : 1,
					observedAt: at,
				},
				latestDeployment: deployment,
				domains: (domain ? [domain, ...extraDomains] : extraDomains).map(
					(d, i) =>
						d.kind === "custom"
							? d.hostname
							: `${slugify(name)}${i ? `-${i}` : ""}-${id.slice(-6)}.${db.publicIp.replaceAll(".", "-")}.sslip.io`,
				),
				nodeId: null,
				createdBy: null,
				icon: null,
				importedFrom: importedFrom ?? null,
				stackId: null,
				createdAt: at,
				updatedAt: at,
			};
			if (mounts) registerMockMounts(id, mounts);
			db.services.push(service);
			db.deployments.push(deployment);
			return delay(service, 700);
		},
		checkSource: (source) => {
			if (source.type === "image") {
				const ok =
					/^[a-z0-9][\w./-]*(:[\w.-]+)?(@sha256:[a-f0-9]{64})?$/i.test(
						source.image,
					) && !source.image.includes("notfound");
				return delay(
					ok
						? {
								ok,
								message: "Image found",
								detail:
									"Manifest for linux/amd64 and linux/arm64 · 48.2 MB compressed",
							}
						: {
								ok,
								message: "Image not found",
								detail: `The registry returned 404 for ${source.image}. Check the name and tag, or add registry credentials.`,
							},
					1100,
				);
			}
			const privateRepo = /private|secret/.test(source.repository);
			return delay(
				privateRepo
					? {
							ok: false,
							message: "No access to this repository",
							detail:
								"Connect a Git provider that can read it under Integrations → Git providers, then test again.",
						}
					: {
							ok: true,
							message: `Branch ${source.branch} found`,
							detail: "Latest commit 8f3c2a1 · Dockerfile detected at the root",
						},
				1100,
			);
		},
	},
	networking: networkingMock,
	secrets: secrets.api,
	serviceOps: serviceOpsMock(db, variables, secrets),
	sso: ssoMock,
	stacks: stacksMock(db),
	templates: templatesMock(db),
	variables: variables.api,
	work: workMock,
};
