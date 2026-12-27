import { isIP } from "node:net";
import type { RouteConfig } from "@hono/zod-openapi";
import type { AuditOutcome } from "@logistack/contracts";
import type { Resource } from "@logistack/core";
import { auditLog, type Db } from "@logistack/db";
import type { Context, Hono, MiddlewareHandler } from "hono";
import { ACCESS_CHANNEL, cluster } from "./cluster.ts";
import type { Env } from "./env.ts";
import { log } from "./log.ts";

export type AuditAction = `${string}.${string}`;

// `config` holds a whole channel config (webhook URLs carry tokens), so it goes wholesale.
const SECRET_KEY =
	/password|secret|token|credential|private|authkey|apikey|api_key|accesskey|backupkey|encryptionkey|webhookurl|dsn|connectionstring|^uri$/i;
/** Whole documents and generic names: too much for the log, needed by whoever reads a result. */
const LOG_ONLY =
	/^headers$|^value$|^config$|^manifest$|^composeyaml$|^originalyaml$/i;
const TOKEN_IN_URL = /^work_(share_create|me_ical_token)$/;
/** `secretId`, `tokenPrefix`: about a secret, not the secret. */
const ABOUT_SECRET = /(id|ids|name|prefix|hint|at|kind|status|ref)$/i;

/** Fields that carry a secret in some mutations (`action`, or its MCP name) and are worth recording in others. */
const SECRET_FIELDS: Record<string, RegExp> = {
	key: /^(ai_provider|ai_gateway|api)_key|^instance.sponsor$|^database.rows_write$/,
	values: /^database.rows_write$/,
	document: /^database.document_write$/,
	member: /^database.key_write$/,
	inputs: /^template.deploy$/,
};
const secretField = (action: string, key: string) =>
	key === "content"
		? // A config file, except where it is the value of a DNS record.
			!action.includes("dns_record")
		: SECRET_FIELDS[key]?.test(action);

/** Replaces every value under a secret-looking key with "[redacted]", at any depth. */
export function redact(value: unknown, action = ""): unknown {
	if (Array.isArray(value)) return value.map((v) => redact(v, action));
	if (value && typeof value === "object")
		return Object.fromEntries(
			Object.entries(value).map(([k, v]) => [
				k,
				SECRET_KEY.test(k) || LOG_ONLY.test(k) || secretField(action, k)
					? "[redacted]"
					: redact(v, action),
			]),
		);
	return value;
}

/**
 * An operation's result as the Agent may keep it: the secrets the audit log hides are gone, while
 * ids, counts and flags stay for its next step.
 */
export function redactResult(
	value: unknown,
	action: string,
	secret = false,
): unknown {
	if (typeof value === "string") return secret ? "[redacted]" : value;
	if (Array.isArray(value))
		return value.map((v) => redactResult(v, action, secret));
	if (value && typeof value === "object") {
		const marked = "isSecret" in value && value.isSecret === true;
		return Object.fromEntries(
			Object.entries(value).map(([k, v]) => [
				k,
				redactResult(
					v,
					action,
					(SECRET_KEY.test(k) && !ABOUT_SECRET.test(k)) ||
						SECRET_FIELDS[k]?.test(action) ||
						(k === "url" && TOKEN_IN_URL.test(action)) ||
						(k === "key" && secret) ||
						(k === "value" && (marked || action === "secret_reveal")),
				),
			]),
		);
	}
	return value;
}

function ownId(resource: Resource | undefined, type: string) {
	if (!resource || resource.type !== type) return null;
	switch (type) {
		case "organization":
			return resource.organizationId;
		case "folder":
			return resource.folderIds?.at(-1) ?? null;
		case "project":
			return resource.projectId ?? null;
		case "environment":
			return resource.environmentId ?? null;
		case "service":
			return resource.serviceId ?? null;
		default:
			return null;
	}
}

/**
 * The client's address. A peer that is one of the trusted proxies (Caddy) passes it in
 * `X-Logistack-Client-Ip`, which Caddy overwrites; behind another trusted proxy, the last
 * X-Forwarded-For hop it appended. The leftmost X-Forwarded-For entry is the client's own claim.
 */
export function clientIp(c: Context<Env>): string | null {
	let peer: string | undefined;
	try {
		peer = c.env?.requestIP?.(c.req.raw)?.address;
	} catch {
		peer = undefined;
	}
	const valid = (ip: string | undefined) => (ip && isIP(ip) ? ip : undefined);
	const bare = peer?.replace(/^::ffff:/, "");
	// No socket at all is an in-process call (MCP replay, the Agent, tests), which names its own client.
	const inProcess = typeof c.env?.requestIP !== "function";
	const trusted =
		inProcess ||
		(bare !== undefined &&
			c.var.deps.config.TRUSTED_PROXY_PREFIXES.some((p) => bare.startsWith(p)));
	if (trusted) {
		const named =
			valid(c.req.header("x-logistack-client-ip")?.trim()) ??
			valid(c.req.header("x-forwarded-for")?.split(",").at(-1)?.trim());
		if (named) return named;
	}
	return valid(bare) ?? null;
}

async function requestInput(c: Context<Env>): Promise<unknown> {
	const valid = (c.req.valid as (t: string) => unknown)("json");
	if (valid !== undefined) return valid;
	if (!c.req.header("content-type")?.includes("json")) return undefined;
	return c.req.json().catch(() => undefined);
}

const auditHandlers = new WeakSet<object>();

/** Mutations that can change what an organization's actors may do; open sockets re-check on them. */
const ACCESS_ACTIONS = new Set<string>([
	"member.update",
	"member.delete",
	"grant.create",
	"grant.delete",
	"role.update",
	"role.delete",
	"api_key.rotate",
	"api_key.delete",
	"service_account.update",
	"service_account.delete",
	"organization.two_factor_update",
]);

const resourceIdOf = (c: Context<Env>, action: AuditAction) =>
	c.get("auditResourceId") ??
	// A create's permission resource is the parent, not the new row.
	(action.endsWith(".create")
		? null
		: ownId(c.get("resource"), action.slice(0, action.indexOf("."))));

function auditMiddleware(action: AuditAction): MiddlewareHandler<Env> {
	const mw: MiddlewareHandler<Env> = async (c, next) => {
		c.set("auditAction", action);
		await next();
		// Unauthenticated requests have no organization to file the row under.
		const actor = c.get("actor");
		if (!actor) return;
		const status = c.res.status;
		const outcome: AuditOutcome =
			status === 403 ? "denied" : status >= 400 ? "error" : "success";
		if (outcome === "success" && ACCESS_ACTIONS.has(action))
			await cluster(c.var.deps.config.REDIS_URL)
				.publish(ACCESS_CHANNEL, { organizationId: actor.organizationId })
				.catch((error: unknown) =>
					log("error", "access change broadcast failed", {
						error: String(error),
					}),
				);
		if (outcome === "success" && c.get("audited")) return;
		const diff = c.get("auditDiff") ?? { input: await requestInput(c) };
		// shortcut: about 125 mutations that write the database still skip `auditInTx` and are recorded here after they commit, so a failed insert loses their row (logged, not retried); convert them route by route once the parallel branches have landed (follow-up on the board).
		await recordAudit(c, {
			action,
			resourceId: resourceIdOf(c, action),
			diff,
			outcome,
		});
	};
	auditHandlers.add(mw);
	return mw;
}

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/**
 * Writes the request's success row inside the mutation's own transaction, so the change and
 * its audit commit or roll back together. Call it last in the transaction; `resourceId` names
 * a row the transaction created. A request that still fails afterwards gets its error row too.
 */
export async function auditInTx(
	c: Context<Env>,
	tx: Tx,
	o: { resourceId?: string; diff?: unknown } = {},
) {
	const action = c.get("auditAction");
	const actor = c.get("actor");
	if (!action) throw new Error("auditInTx outside a mutation() route");
	if (!actor) return;
	if (o.resourceId) c.set("auditResourceId", o.resourceId);
	if (o.diff !== undefined) c.set("auditDiff", o.diff);
	await tx.insert(auditLog).values(
		auditRow(c, {
			action,
			resourceId: resourceIdOf(c, action),
			diff: c.get("auditDiff") ?? { input: await requestInput(c) },
			outcome: "success",
		}),
	);
	c.set("audited", true);
}

/**
 * One audit row for the request's actor. `mutation()` calls it for every HTTP mutation;
 * long-lived sessions (a terminal's end) call it directly. Never throws.
 */
export async function recordAudit(
	c: Context<Env>,
	row: {
		action: AuditAction;
		resourceId: string | null;
		diff: unknown;
		outcome: AuditOutcome;
	},
) {
	if (!c.get("actor")) return;
	await c.var.deps.db
		.insert(auditLog)
		.values(auditRow(c, row))
		.catch((error: unknown) =>
			log("error", "audit insert failed", {
				requestId: c.get("requestId"),
				action: row.action,
				error: String(error),
			}),
		);
}

export function auditRow(
	c: Context<Env>,
	row: {
		action: AuditAction;
		resourceId: string | null;
		diff: unknown;
		outcome: AuditOutcome;
	},
) {
	const actor = c.get("actor") as NonNullable<Env["Variables"]["actor"]>;
	return {
		organizationId: actor.organizationId,
		actorKind: actor.kind,
		actorId: actor.id,
		action: row.action,
		resourceType: row.action.slice(0, row.action.indexOf(".")),
		resourceId: row.resourceId,
		diff: redact(row.diff, row.action) ?? null,
		ip: clientIp(c),
		userAgent: c.req.header("user-agent") ?? null,
		requestId: c.get("requestId"),
		outcome: row.outcome,
	};
}

/**
 * The only way to declare a mutating route: the audit middleware wraps the route's own
 * middleware (permission checks) and handler, so success, denial and failure are all recorded.
 */
export function mutation<R extends RouteConfig>(
	action: AuditAction,
	route: R,
): R {
	const own = route.middleware
		? Array.isArray(route.middleware)
			? route.middleware
			: [route.middleware]
		: [];
	return {
		// Published in the OpenAPI document; the MCP server names tools after it.
		"x-audit-action": action,
		...route,
		middleware: [auditMiddleware(action), ...own],
	};
}

const MUTATING = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/** Boot-time guard: every mutating `/api` route outside better-auth must come from `mutation()`. */
export function assertMutationsAudited(app: Hono<Env>) {
	const audited = new Set(
		app.routes
			.filter((r) => auditHandlers.has(r.handler))
			.map((r) => `${r.method} ${r.path}`),
	);
	const missing = app.routes
		.filter(
			(r) =>
				MUTATING.has(r.method) &&
				r.path.startsWith("/api/") &&
				!r.path.startsWith("/api/auth/") &&
				!audited.has(`${r.method} ${r.path}`),
		)
		.map((r) => `${r.method} ${r.path}`);
	if (missing.length > 0)
		throw new Error(
			`mutating routes without audit: ${[...new Set(missing)].join(", ")}`,
		);
}
