import { createPrivateKey, X509Certificate } from "node:crypto";
import type {
	AccessRule,
	DomainEdge,
	ServiceMaintenance,
} from "@logistack/contracts";
import { decrypt } from "@logistack/core";
import {
	certificate,
	databaseAccess,
	dnsProvider,
	domain,
	environment,
	instanceSettings,
	organization,
	project,
	registry,
	service,
	serviceBasicAuth,
	serviceMaintenance,
	statusPage,
} from "@logistack/db";
import type { Task } from "@logistack/docker";
import {
	caddyDnsChallenge,
	type DnsConfig,
	type DnsKind,
	dnsProviders,
	findZoneForHostname,
} from "@logistack/providers";
import {
	type Branding,
	CaddyAdmin,
	type CaddyConfig,
	compileProxy,
	type DnsChallenge,
	maintenancePage,
	type ProxyInput,
	type ProxyRoute,
	ProxySync,
	statusPageRoutes,
	unavailablePage,
} from "@logistack/proxy";
import { RedisClient } from "bun";
import { eq, inArray, isNotNull } from "drizzle-orm";
import { z } from "zod";
import { log } from "./bus.ts";
import { caddyStorageKey } from "./caddy-storage.ts";
import { covers, refreshCertSnapshot } from "./certs.ts";
import type { Ctx } from "./ctx.ts";
import {
	homeProxyCandidates,
	homeProxyDomainId,
	loadHomeProxy,
	recordCaRoot,
	recordHomeProxyStatus,
} from "./home-proxy.ts";
import type { DomainRow } from "./load.ts";
import { svcName } from "./load.ts";
import { localRegistryName, ZOT_PORT } from "./local-registry.ts";
import { enqueueProxySync, enqueueReconcile } from "./queues.ts";

const ADMIN_PORT = 2019;

/** Same channel as apps/server/src/redis.ts: the API asks for a sync after a domain change. */
export const PROXY_SYNC_CHANNEL = "ls:proxy:sync";
/** Same channel as apps/server/src/redis.ts: the API asks for a pass after a desired-state change. */
export const RECONCILE_CHANNEL = "ls:reconcile:request";

type TaskWithNetworks = Task & {
	NetworksAttachments?: {
		Network: { Spec: { Name: string } };
		Addresses: string[];
	}[];
};

/**
 * The Caddy tasks that can take a config, with their ls-control addresses; each gets its own config
 * (its admin listen). Swarm reports a task running only after its first health check, seconds after
 * Caddy is up, so a starting one counts as soon as its admin API answers.
 */
async function readyCaddys(ctx: Ctx) {
	const tasks = (await ctx.docker.tasks.list({
		service: [ctx.cfg.LS_CADDY_SERVICE],
		"desired-state": ["running"],
	})) as TaskWithNetworks[];
	const found = tasks
		.filter((t) => ["running", "starting"].includes(t.Status.State))
		.flatMap((t) =>
			(t.NetworksAttachments ?? [])
				.filter((a) => a.Network.Spec.Name === ctx.cfg.LS_CONTROL_NETWORK)
				.flatMap((a) =>
					a.Addresses.map((addr) => ({
						taskId: t.ID,
						state: t.Status.State,
						address: addr.split("/")[0] as string,
					})),
				),
		);
	const ready = await Promise.all(
		found.map(
			(c) =>
				c.state === "running" ||
				new CaddyAdmin(`http://${c.address}:${ADMIN_PORT}`, 1_000)
					.getConfig()
					.then(
						() => true,
						() => false,
					),
		),
	);
	return found.filter((_, i) => ready[i]);
}

/**
 * Asks for a sync as soon as a new Caddy task is up: it answers 404 until it has its routes. Polls,
 * because Docker's container events only cover this node and Caddy may run on others.
 */
export async function watchCaddy(ctx: Ctx, signal: AbortSignal) {
	let known = new Set<string>();
	for (; !signal.aborted; await Bun.sleep(1_000)) {
		try {
			const up = (await readyCaddys(ctx)).map((c) => c.taskId);
			if (up.some((id) => !known.has(id)))
				await enqueueProxySync(ctx.queues, "caddy task started");
			known = new Set(up);
		} catch {
			// Docker or Redis is away: the next round looks again.
		}
	}
}

type RouteOrError =
	| { ok: true; route: ProxyRoute }
	| { ok: false; error: string };

/** A DNS provider's stored config as the `dns` challenge its caddy-dns module reads. */
export function dnsChallengeFor(kind: string, config: unknown): DnsChallenge {
	if (!(kind in dnsProviders))
		throw new Error(`${kind} has no DNS-01 support yet`);
	const k = kind as DnsKind;
	const parsed = dnsProviders[k].configSchema.parse(config) as DnsConfig<
		typeof k
	>;
	const { name, ...credentials } = caddyDnsChallenge(k, parsed);
	return { provider: name, credentials } as DnsChallenge;
}

/**
 * A plugin DNS provider's challenge: Caddy's acmeproxy module calls the api on the control
 * network (`/acme-proxy/<id>/present|cleanup`, apps/server/src/acme-proxy.ts) with basic auth.
 */
export const acmeProxyChallenge = (
	apiUpstream: string,
	providerId: string,
	password: string,
): DnsChallenge => ({
	provider: "acmeproxy",
	credentials: {
		endpoint: `http://${apiUpstream}/acme-proxy/${providerId}`,
		username: providerId,
		password,
	},
});

/** Why Caddy would refuse this pair, or null. A bad upload must not fail every other route's /load. */
export function customCertProblem(certPem: string, keyPem: string) {
	try {
		const ok = new X509Certificate(certPem).checkPrivateKey(
			createPrivateKey(keyPem),
		);
		return ok ? null : "the private key does not match the certificate";
	} catch (e) {
		return `unreadable certificate: ${e instanceof Error ? e.message : String(e)}`;
	}
}

/** Pure: one domain row (with its decrypted cert or DNS challenge) to a Caddy route. */
export function domainRoute(
	d: DomainRow,
	upstreamHost: string,
	extra: {
		customCert?: { certPem: string; keyPem: string };
		dnsChallenge?: DnsChallenge;
	},
): RouteOrError {
	const base = {
		domainId: d.id,
		hostname: d.hostname,
		upstream: { host: upstreamHost, port: d.port },
		...(d.pathPrefix ? { pathPrefix: d.pathPrefix } : {}),
		...(d.redirectTo ? { redirectTo: `https://${d.redirectTo}` } : {}),
	};
	if (!d.https)
		return { ok: true, route: { ...base, https: false, cert: "none" } };
	if (d.cert === "custom") {
		if (!extra.customCert)
			return { ok: false, error: "custom certificate not found" };
		const problem = customCertProblem(
			extra.customCert.certPem,
			extra.customCert.keyPem,
		);
		if (problem) return { ok: false, error: problem };
		return {
			ok: true,
			route: {
				...base,
				https: true,
				cert: "custom",
				customCert: {
					id: d.customCertificateId as string,
					...extra.customCert,
				},
			},
		};
	}
	if (d.hostname.startsWith("*.") && !extra.dnsChallenge)
		return { ok: false, error: "a wildcard domain needs a DNS provider" };
	return {
		ok: true,
		route: {
			...base,
			https: true,
			cert: "auto",
			...(extra.dnsChallenge ? { dnsChallenge: extra.dnsChallenge } : {}),
		},
	};
}

/**
 * The domain's rules plus the service-wide basic auth. Both user lists pass the one basic
 * auth check (a browser sends one Authorization header); the domain's entry wins a shared name.
 */
export function routeAccess(
	rules: AccessRule[],
	serviceUsers: { username: string; hash: string }[] | null | undefined,
): AccessRule[] {
	if (!serviceUsers?.length) return rules;
	const own = rules.find((r) => r.type === "basic_auth")?.users ?? [];
	const users = [
		...own,
		...serviceUsers.filter((u) => !own.some((o) => o.username === u.username)),
	];
	return [
		...rules.filter((r) => r.type !== "basic_auth"),
		{ type: "basic_auth", users },
	];
}

/** A domain's edge rules and its service's maintenance mode as the compiler takes them. */
export function routeEdge(
	edge: Partial<DomainEdge>,
	maintenance: ServiceMaintenance | null | undefined,
	branding: Branding,
): Pick<ProxyRoute, "edge" | "maintenance"> {
	return {
		edge: {
			...(edge.rateLimit && { rateLimit: edge.rateLimit }),
			...(edge.block && { block: edge.block }),
			errorPage: edge.errorPage ?? unavailablePage(branding),
		},
		...(maintenance?.enabled && {
			maintenance: {
				allowCidrs: maintenance.allowCidrs,
				page: maintenancePage(branding, maintenance.message),
			},
		}),
	};
}

/**
 * Splits routes into those compileProxy accepts and those it throws on, by compiling each
 * alone. The API rejects such rows up front; this keeps one that slipped through (an old
 * row, a hand edit) from blocking the sync of every other domain.
 */
export function isolateRoutes(
	routes: ProxyRoute[],
	input: Omit<ProxyInput, "routes">,
): { routes: ProxyRoute[]; errors: Map<string, string> } {
	const ok: ProxyRoute[] = [];
	const errors = new Map<string, string>();
	for (const r of routes) {
		try {
			compileProxy({ ...input, routes: [r] });
			ok.push(r);
		} catch (e) {
			errors.set(r.domainId, e instanceof Error ? e.message : String(e));
		}
	}
	return { routes: ok, errors };
}

/**
 * Has Caddy manage one `*.base` certificate over DNS-01, or from its internal CA. Caddy then
 * serves every exact host under the base (generated domains, the dashboard) from it and issues
 * none of their own.
 */
export function withInstanceWildcard(
	config: CaddyConfig,
	wildcard: string,
	challenge: DnsChallenge | "internal",
): CaddyConfig {
	const tls = config.apps.tls as CaddyConfig["apps"]["tls"] & {
		certificates?: { automate?: string[] };
	};
	const policies = tls.automation.policies;
	const catchAll = policies.find((p) => !p.subjects);
	const taken = policies.some((p) => p.subjects?.includes(wildcard));
	return {
		...config,
		apps: {
			...config.apps,
			tls: {
				...tls,
				certificates: {
					...tls.certificates,
					automate: [
						...new Set([...(tls.certificates?.automate ?? []), wildcard]),
					],
				},
				automation: {
					policies: taken
						? policies
						: [
								{
									subjects: [wildcard],
									issuers:
										challenge === "internal"
											? [{ module: "internal" }]
											: (catchAll?.issuers ?? []).map((i) =>
													i.module === "acme"
														? {
																...i,
																challenges: {
																	dns: {
																		provider: {
																			name: challenge.provider,
																			...challenge.credentials,
																		},
																	},
																},
															}
														: i,
												),
								},
								...policies,
							],
				},
			},
		},
	} as CaddyConfig;
}

/**
 * Has Caddy obtain and renew certificates for names it routes nothing to: public database
 * hostnames, whose certificate the database serves itself (docs/plans/database-ops.md). A name
 * the instance wildcard covers needs none of its own.
 */
export function withAutomatedNames(
	config: CaddyConfig,
	names: string[],
	wildcard?: string,
): CaddyConfig {
	const tls = config.apps.tls as CaddyConfig["apps"]["tls"] & {
		certificates?: { automate?: string[] };
	};
	const have = new Set(tls.certificates?.automate ?? []);
	const add = [...new Set(names)]
		.filter((n) => !have.has(n) && !(wildcard && covers(wildcard, n)))
		.sort();
	if (!add.length) return config;
	return {
		...config,
		apps: {
			...config.apps,
			tls: {
				...tls,
				certificates: {
					...tls.certificates,
					automate: [...have, ...add],
				},
			},
		},
	} as CaddyConfig;
}

export const acmeDirectories = [
	"letsencrypt",
	"letsencrypt-staging",
	"zerossl",
	"internal",
] as const;
export type AcmeDirectory = (typeof acmeDirectories)[number];

const LE_PRODUCTION = "https://acme-v02.api.letsencrypt.org/directory";
const ACME_URLS: Partial<Record<AcmeDirectory, string>> = {
	"letsencrypt-staging":
		"https://acme-staging-v02.api.letsencrypt.org/directory",
	// Caddy fetches ZeroSSL's EAB credentials itself from the account email.
	zerossl: "https://acme.zerossl.com/v2/DV90",
};

/**
 * Points every Let's Encrypt issuer compileProxy emits at the instance's chosen directory
 * (`instance_settings.acme_directory`). `internal` is Caddy's own CA: air-gapped installs,
 * local trials and tests, where browsers will not trust the certificates.
 */
export function withAcmeDirectory(
	config: CaddyConfig,
	directory: AcmeDirectory,
): CaddyConfig {
	if (directory === "letsencrypt") return config;
	const policies = config.apps.tls.automation.policies.map((p) => ({
		...p,
		issuers:
			directory === "internal"
				? [{ module: "internal" as const }]
				: p.issuers.map((i) =>
						i.module === "acme" && (i.ca ?? LE_PRODUCTION) === LE_PRODUCTION
							? { ...i, ca: ACME_URLS[directory] }
							: i,
					),
	}));
	return {
		...config,
		apps: {
			...config.apps,
			tls: { ...config.apps.tls, automation: { policies } },
			...(directory === "internal" && {
				pki: { certificate_authorities: { local: { install_trust: false } } },
			}),
		},
	} as CaddyConfig;
}

const ZoneList = z.array(z.object({ id: z.string(), name: z.string() }));

/** Compiles one config per Caddy task and pushes it; records each domain's outcome on change. */
/** How a sync went: the Caddy instances reached and the push errors (also kept on the domains). */
export type SyncResult = {
	instances: number;
	failures: string[];
	/** Nothing to push: no dashboard hostname is configured yet. */
	skipped?: boolean;
};

export async function syncProxy(ctx: Ctx): Promise<SyncResult> {
	const [settings] = await ctx.db.select().from(instanceSettings);
	const dashboardHost =
		settings?.primaryDomain ??
		(settings?.publicUrl ? new URL(settings.publicUrl).hostname : undefined);
	if (!settings || !dashboardHost) {
		log("info", "proxy sync skipped: no dashboard hostname configured");
		return { instances: 0, failures: [], skipped: true };
	}
	const rows = await ctx.db
		.select({
			domain,
			organizationId: project.organizationId,
			projectId: project.id,
			basicAuth: serviceBasicAuth.users,
			maintenance: serviceMaintenance.settings,
			orgName: organization.name,
			orgLogo: organization.logo,
		})
		.from(domain)
		.innerJoin(service, eq(service.id, domain.serviceId))
		.leftJoin(serviceBasicAuth, eq(serviceBasicAuth.serviceId, service.id))
		.leftJoin(serviceMaintenance, eq(serviceMaintenance.serviceId, service.id))
		.innerJoin(environment, eq(environment.id, service.environmentId))
		.innerJoin(project, eq(project.id, environment.projectId))
		.innerJoin(organization, eq(organization.id, project.organizationId))
		.where(eq(service.desiredState, "running"));

	const certIds = rows.flatMap((r) => r.domain.customCertificateId ?? []);
	const certs = certIds.length
		? await ctx.db
				.select()
				.from(certificate)
				.where(inArray(certificate.id, certIds))
		: [];
	// Every provider: domains name theirs, and the instance wildcard is matched by zone.
	const providers = await ctx.db.select().from(dnsProvider);
	const open = (v: string) => decrypt(ctx.masterKey, v);
	const challenges = new Map<string, Promise<DnsChallenge>>();
	const challengeOf = (p: (typeof providers)[number]) => {
		let c = challenges.get(p.id);
		if (!c) {
			c =
				p.kind === "plugin"
					? p.acmeSecretEncrypted
						? open(p.acmeSecretEncrypted).then((secret) =>
								acmeProxyChallenge(ctx.cfg.LS_API_UPSTREAM, p.id, secret),
							)
						: Promise.reject(
								new Error("the plugin DNS provider has no DNS-01 secret"),
							)
					: open(p.credentialsEncrypted).then((s) =>
							dnsChallengeFor(p.kind, JSON.parse(s)),
						);
			challenges.set(p.id, c);
		}
		return c;
	};

	const candidates: ProxyRoute[] = [];
	const outcome = new Map<string, string | null>();
	for (const { domain: d, basicAuth, maintenance, orgName, orgLogo } of rows) {
		try {
			const c = certs.find((x) => x.id === d.customCertificateId);
			const p = providers.find((x) => x.id === d.dnsProviderId);
			const r = domainRoute(d, svcName(ctx, d.serviceId), {
				...(c
					? {
							customCert: {
								certPem: c.certPem,
								keyPem: await open(c.keyPemEncrypted),
							},
						}
					: {}),
				...(p && d.cert === "auto"
					? { dnsChallenge: await challengeOf(p) }
					: {}),
			});
			if (r.ok)
				candidates.push({
					...r.route,
					access: routeAccess(d.access, basicAuth),
					...routeEdge(d.edge, maintenance, { orgName, logo: orgLogo }),
					...(d.webAnalytics && { webAnalytics: true }),
				});
			else outcome.set(d.id, r.error);
		} catch (e) {
			outcome.set(d.id, e instanceof Error ? e.message : String(e));
		}
	}

	const [local] = settings.localRegistryEnabled
		? await ctx.db
				.select({ url: registry.url })
				.from(registry)
				.where(eq(registry.kind, "local"))
				.limit(1)
		: [];
	if (local)
		candidates.push({
			domainId: "local-registry",
			hostname: local.url,
			upstream: { host: localRegistryName(ctx), port: ZOT_PORT },
			https: true,
			cert: "auto",
		});
	// The setup wizard's `*.base` with a DNS provider: one wildcard certificate for the base.
	let wildcard: { hostname: string; challenge: DnsChallenge } | undefined;
	if (settings.customWildcard) {
		const p = providers.find((x) =>
			findZoneForHostname(
				settings.customWildcard as string,
				ZoneList.catch([]).parse(x.zonesCache),
			),
		);
		if (p)
			wildcard = await challengeOf(p).then(
				(challenge) => ({
					hostname: settings.customWildcard as string,
					challenge,
				}),
				(e: unknown) => {
					log("warn", "instance wildcard skipped", { error: String(e) });
					return undefined;
				},
			);
	}

	const dbHostnames = (
		await ctx.db
			.select({ hostname: databaseAccess.hostname })
			.from(databaseAccess)
			.where(isNotNull(databaseAccess.hostname))
	).flatMap((r) => (r.hostname ? [r.hostname] : []));
	// Status pages on their own hostname: served by the API, which routes them by Host.
	const [apiHost, apiPort] = ctx.cfg.LS_API_UPSTREAM.split(":");
	const apiUpstream = {
		host: apiHost as string,
		port: Number(apiPort ?? 3000),
	};
	candidates.push(
		...statusPageRoutes(
			await ctx.db
				.select({
					id: statusPage.id,
					hostname: statusPage.hostname,
					published: statusPage.published,
				})
				.from(statusPage),
			apiUpstream,
		),
	);

	// The local proxy: LAN names under its zone, one wildcard certificate for all of them.
	const lanProxy = await loadHomeProxy(ctx);
	let localWildcard: string | undefined;
	let localIssuer: DnsChallenge | "internal" = "internal";
	let localError: string | null = null;
	if (lanProxy) {
		const { zone, tls } = lanProxy.proxy;
		try {
			if (tls === "acme") {
				const p = providers.find((x) =>
					findZoneForHostname(zone, ZoneList.catch([]).parse(x.zonesCache)),
				);
				if (!p) throw new Error(`no connected DNS provider holds ${zone}`);
				localIssuer = await challengeOf(p);
			}
			candidates.push(
				...homeProxyCandidates(
					lanProxy.proxy,
					lanProxy.routes,
					localIssuer === "internal" ? undefined : localIssuer,
				),
			);
			localWildcard = `*.${zone}`;
		} catch (e) {
			localError = e instanceof Error ? e.message : String(e);
		}
	}

	const addresses = (await readyCaddys(ctx)).map((c) => c.address).sort();
	if (!addresses.length) {
		log("warn", "proxy sync: no running Caddy task", {
			service: ctx.cfg.LS_CADDY_SERVICE,
		});
		return { instances: 0, failures: [] };
	}
	const encryptionKey = await caddyStorageKey(ctx);
	const common = (ip: string): Omit<ProxyInput, "routes"> => ({
		settings: {
			adminListen: `${ip}:${ADMIN_PORT}`,
			acmeEmail: settings.letsencryptEmail ?? "",
			storage: {
				redisUrl: ctx.cfg.REDIS_URL,
				keyPrefix: "caddy",
				...(encryptionKey && { encryptionKey }),
			},
		},
		dashboard: {
			hostname: dashboardHost,
			upstream: apiUpstream,
		},
	});
	const isolated = isolateRoutes(candidates, common(addresses[0] as string));
	for (const [id, error] of isolated.errors) outcome.set(id, error);
	const routes = isolated.routes;

	const failures: string[] = [];
	for (const ip of addresses) {
		let config = compileProxy({ ...common(ip), routes });
		if (wildcard)
			config = withInstanceWildcard(
				config,
				wildcard.hostname,
				wildcard.challenge,
			);
		if (localWildcard)
			config = withInstanceWildcard(config, localWildcard, localIssuer);
		config = withAutomatedNames(config, dbHostnames, wildcard?.hostname);
		config = withAcmeDirectory(
			config,
			z
				.enum(acmeDirectories)
				.catch("letsencrypt")
				.parse(settings.acmeDirectory),
		);
		const [result] = await new ProxySync([`http://${ip}:${ADMIN_PORT}`]).push(
			config,
		);
		if (result && !result.ok) failures.push(result.error.message);
	}
	for (const r of routes) outcome.set(r.domainId, failures[0] ?? null);
	if (lanProxy) {
		const skipped = lanProxy.routes.flatMap((r) => {
			const e = isolated.errors.get(homeProxyDomainId(r.id));
			return e ? [`${r.name}: ${e}`] : [];
		});
		await recordHomeProxyStatus(
			ctx,
			lanProxy.proxy,
			localError ?? failures[0] ?? (skipped.join("; ") || null),
		);
		if (!failures.length)
			await recordCaRoot(
				ctx,
				lanProxy.proxy,
				`http://${addresses[0]}:${ADMIN_PORT}`,
			);
	}

	for (const { domain: d, organizationId, projectId } of rows) {
		const error = outcome.get(d.id) ?? null;
		const status = error ? "error" : "active";
		if (d.status === status && d.statusMessage === error) continue;
		await ctx.db
			.update(domain)
			.set({ status, statusMessage: error })
			.where(eq(domain.id, d.id));
		await ctx.bus.publish(
			error ? "domain.error" : "domain.active",
			organizationId,
			{ type: "domain", id: d.id },
			{
				hostname: d.hostname,
				serviceId: d.serviceId,
				projectId,
				...(error ? { error } : {}),
			},
		);
	}
	await refreshCertSnapshot(ctx).catch((e: unknown) =>
		log("warn", "certificate snapshot failed", { error: String(e) }),
	);
	log("info", "proxy synced", {
		instances: addresses.length,
		routes: routes.length,
		skipped: isolated.errors.size,
		failed: failures.length,
	});
	return { instances: addresses.length, failures };
}

/** Enqueues a proxy sync or a reconcile pass whenever the API asks on their channels. Returns the closer. */
export async function listenForSyncRequests(ctx: Ctx): Promise<() => void> {
	const sub = new RedisClient(ctx.cfg.REDIS_URL);
	await sub.subscribe(PROXY_SYNC_CHANNEL, (reason: string) => {
		enqueueProxySync(ctx.queues, `api: ${reason}`).catch((e: unknown) =>
			log("warn", "proxy sync enqueue failed", { error: String(e) }),
		);
	});
	await sub.subscribe(RECONCILE_CHANNEL, (reason: string) => {
		enqueueReconcile(ctx.queues, `api: ${reason}`).catch((e: unknown) =>
			log("warn", "reconcile enqueue failed", { error: String(e) }),
		);
	});
	return () => sub.close();
}
