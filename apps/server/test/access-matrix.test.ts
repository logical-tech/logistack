import {
	afterAll,
	beforeAll,
	describe,
	expect,
	setDefaultTimeout,
	test,
} from "bun:test";
import {
	LIVE_CHANNEL,
	type PermissionAction,
	permissionActions,
} from "@logistack/contracts";
import {
	auditLog,
	member,
	organization,
	organizationRole,
} from "@logistack/db";
import { RedisClient } from "bun";
import { eq } from "drizzle-orm";
import { publishWork } from "../src/work/context.ts";
import { websocket } from "../src/ws.ts";
import {
	hasDocker,
	outside,
	startWorld,
	type Who,
	type World,
} from "./harness.ts";
import { type Route, routesOf } from "./routes.ts";
import { MARK, seedEveryTable, seedId } from "./seed.ts";

// Each test walks the whole route table.
setDefaultTimeout(60_000);

/**
 * Who may call each route, checked against the running app's own route table. A route missing here
 * must need `read` (GET) or `admin` (anything else): opening a new one wider means listing it.
 * Listed twice: it needs both. `any` has no organization-wide check and filters per row instead.
 */
const needs = {
	any: `
		GET /work/templates, GET /work/tasks/by-key/:key,
		GET /openapi.json, GET /docs, POST /work/attachments, GET /work/me/inbox,
		POST /work/me/inbox/read, GET|PUT /work/me/prefs, POST /work/me/ical-token,
		POST /work/me/timer/stop, GET /work/me/timer, GET /work/time/report, GET /work/workload,
		GET /version, GET /health, GET /setup/status, POST /setup, GET /manifest/schema.json,
		GET /domains, GET /integrations/schemas, GET /me, GET /usage, GET /network-map,
		GET /sso/status, GET /storage, GET /storage/shared/:token,
		GET /plugins/self, GET /work/projects, POST /work/tasks/bulk, GET /work/search,
		GET /work/me/tasks,
	`,
	read: `
		POST /environments/:id/duplicate, POST /services/:id/dns-propagation, POST /api-keys,
		POST /api-keys/:id/rotate, DELETE /api-keys/:id, POST /git-providers/:id/test,
		POST /git-providers/:id/check, POST /schedules, DELETE /databases/:id/query/:runId,
		PUT|DELETE /plugins/:id/storage/:key,
	`,
	"read:secrets": `
		POST /secrets/:id/reveal, GET /registries/:id/credentials, GET /storage/:id/credentials,
		POST /storage/:id/keys, GET /services/:id/game/credentials,
		GET /databases/:id/tables/:schema/:table/rows,
		GET /databases/:id/collections/:database/:collection/documents, GET /databases/:id/dump,
		GET /databases/:id/keys, GET /databases/:id/keys/value,
	`,
	write: `
		POST /folders, PATCH /folders/:id, POST /projects, PATCH /projects/:id,
		POST /projects/:id/environments, PATCH /environments/:id, POST /environments/:id/services,
		POST /services/check-source, PATCH /services/:id, POST /environments/:id/stacks,
		POST /environments/:id/stacks/git, POST /stacks/:id/sync, POST /stacks/:id/compose/preview,
		PUT /stacks/:id/compose, POST /projects/:id/apply, POST /environments/:id/apply,
		POST /environments/:id/duplicate, POST /projects/:id/gitops/check,
		PUT|DELETE /projects/:id/gitops, POST /projects/:id/gitops/sync, POST /env-vars,
		PATCH|DELETE /env-vars/:id, POST /secrets, PATCH /secrets/:id, POST /secrets/:id/rollback,
		POST /services/:id/domains, POST /services/:id/domains/generated, PUT|DELETE /domains/:id,
		PUT /domains/:id/access, POST /domains/:id/access/forward-auth-test, PUT /domains/:id/edge,
		PUT /services/:id/maintenance, POST /services/:id/dns-records,
		POST /domains/:id/origin-certificate/test, POST /domains/:id/origin-certificate,
		PUT /services/:id/thresholds, PUT /domains/:id/web-analytics, PUT /services/:id/autoscale,
		POST /services/:id/autoscale/fixes/:fixId,
		POST /services/:id/autoscale/fixes/add_healthcheck/probe, PUT /services/:id/env-vars,
		POST /git-providers/:id/webhooks, PUT /services/:id/watch-paths,
		PUT /services/:id/git-trigger, PUT /services/:id/basic-auth,
		POST /services/:id/backup-policies, PATCH|DELETE /backup-policies/:id,
		POST /backup-runs/:id/restore, PATCH|DELETE /schedules/:id,
		POST /templates/community/refresh, POST /environments/:id/templates/:templateId,
		PUT /services/:id/files/:mountId, PUT /services/:id/volumes/:mountId/upload,
		DELETE /services/:id/volumes/:mountId/files, POST /storage/:id/buckets,
		PATCH /storage/:id/buckets/:bucket, PUT /storage/:id/buckets/:bucket/upload,
		POST /storage/:id/buckets/:bucket/folder, POST /storage/:id/buckets/:bucket/delete,
		POST /storage/:id/buckets/:bucket/copy, POST /storage/:id/buckets/:bucket/share,
		POST /storage/:id/keys, DELETE /storage/:id/keys/:keyId,
		POST /storage/:id/backup-destination, POST /services/:id/game/endpoints,
		POST /game-endpoints/:id/sync, DELETE /game-endpoints/:id, POST /environments/:id/lsdc,
		PATCH /lsdc/instances/:id, POST /lsdc/instances/:id/backup, POST /databases/:id/tables/:schema/:table/rows,
		POST /databases/:id/collections/:database/:collection/documents, POST /databases/:id/query,
		POST /databases/:id/databases, POST /databases/:id/keys, POST /databases/:id/command,
		POST /monitors/test, POST /monitors, PATCH /monitors/:id, POST /monitors/:id/push-token,
		POST /incidents, POST /incidents/:id/updates, POST /maintenance-windows,
		POST /status-pages, PATCH /status-pages/:id, POST /plugins/:id/tools/:name,
		POST /work/imports,
	`,
	deploy: `
		POST /projects/:id/archive, POST /projects/:id/unarchive, POST /services/:id/deploy,
		POST /environments/:id/stacks, POST /environments/:id/stacks/git, POST /stacks/:id/sync,
		PUT /stacks/:id/compose, POST /services/:id/autoscale/fixes/:fixId,
		POST /services/:id/vulnerabilities/scan, POST /services/:id/restart,
		POST /services/:id/stop, POST /services/:id/start, POST /deployments/:id/rollback,
		POST /deployments/:id/cancel, POST /backup-policies/:id/run, POST /schedules/:id/run,
		POST /environments/:id/templates/:templateId, PUT /services/:id/files/:mountId,
		POST /environments/:id/lsdc,
	`,
	delete: `
		DELETE /folders/:id, DELETE /projects/:id, DELETE /environments/:id, DELETE /services/:id,
		DELETE /stacks/:id, DELETE /secrets/:id, DELETE /storage/:id/buckets/:bucket,
		DELETE /monitors/:id, DELETE /incidents/:id, DELETE /maintenance-windows/:id,
		DELETE /status-pages/:id, POST /plugins/:id/tools/:name/destructive,
	`,
	admin: `
		GET /dns-providers/:id/zones, POST /domains/:id/origin-certificate/test,
		POST /domains/:id/origin-certificate, GET /audit-log, GET /audit-log/export,
		GET /audit-log/facets, GET /invitations, POST /api-keys, GET /sso/providers,
		GET /sso/discovery, GET /sso/service-provider, GET /git-providers/github/callback,
		GET /git-providers/github/setup, GET /dns-providers/:id/cloudflare-accounts,
		POST /storage/:id/backup-destination, GET /ai/provider-keys, GET /ai/budgets,
	`,
	exec: `
		POST /services/:id/exec, GET /services/:id/container-files,
		GET /services/:id/container-files/content, GET /services/:id/container-files/download,
		PUT /services/:id/container-files/upload, POST /services/:id/game/command,
		POST /services/:id/game/admin-key,
	`,
	ai: `
		POST /work/tasks/:id/ai/summarise, POST /work/tasks/:id/ai/subtasks,
		POST /work/tasks/:id/ai/description, GET /ai/settings, GET /ai/capacity, GET /ai/models,
		GET|POST /ai/gateway-keys, DELETE /ai/gateway-keys/:id, GET /ai/usage,
		GET|POST /ai/agent/conversations, GET|PATCH|DELETE /ai/agent/conversations/:id,
		POST /ai/agent/conversations/:id/messages, POST /ai/agent/conversations/:id/approvals,
		POST /ai/agent/conversations/:id/stop,
	`,
	plugins: `
		POST /plugins/inspect, POST /plugins, POST /plugins/indexes/:id/refresh,
		GET /plugins/marketplace, PATCH|DELETE /plugins/:id, POST /plugins/:id/test,
		GET /plugins/:id/updates, POST /plugins/:id/update, POST /plugins/:id/rollback,
	`,
	"read:work": `
		GET /work/tasks/:id/comments, GET /work/attachments/:id, GET /work/tasks/:id/time,
		POST /work/templates, GET|PATCH|DELETE /work/templates/:id,
		POST /work/templates/:id/instantiate, POST /work/tasks/:id/ai/summarise,
		GET /work/projects/:id, GET /work/projects/:id/health, GET /work/projects/:id/summary,
		GET /work/projects/:id/people, GET /work/projects/:id/statuses,
		GET /work/projects/:id/lists, GET /work/projects/:id/fields, GET /work/projects/:id/tags,
		GET /work/projects/:id/views, GET|POST /work/tasks, 
		GET /work/tasks/:id, POST /work/tasks/:id/shift-preview, GET /work/tasks/:id/checklist,
		GET /work/tasks/:id/activity,
	`,
	"comment:work": `
		POST /work/tasks/:id/comments, PATCH|DELETE /work/comments/:id,
		PUT|DELETE /work/comments/:id/reactions/:emoji, DELETE /work/attachments/:id,
	`,
	work: `
		POST /work/comments/:id/resolve, POST /work/comments/:id/unresolve,
		POST /work/tasks/:id/timer/start, POST /work/tasks/:id/time,
		POST /work/templates/:id/instantiate, POST /work/tasks/:id/ai/subtasks,
		POST /work/tasks/:id/ai/description, POST /work/projects/:id/tags,
		POST /work/projects/:id/views, PATCH /work/tasks/:id, POST /work/tasks/:id/move,
		POST /work/tasks/:id/move-project, POST /work/tasks/:id/duplicate,
		POST /work/tasks/:id/archive, POST /work/tasks/:id/restore,
		PUT|DELETE /work/tasks/:id/assignees/:userId, PUT|DELETE /work/tasks/:id/watchers/:userId,
		PUT|DELETE /work/tasks/:id/tags/:tagId, PUT|DELETE /work/tasks/:id/fields/:fieldId,
		POST /work/tasks/:id/dependencies, DELETE /work/tasks/:id/dependencies/:blockedById,
		POST /work/tasks/:id/checklist, PATCH|DELETE /work/checklist/:id,
		POST /work/checklist/:id/convert, GET|POST /work/projects/:id/shares, DELETE /work/shares/:id,
	`,
	"work:admin": `
		GET|PUT /work/attachment-settings, POST /work/attachment-settings/migrate,
		PATCH|DELETE /work/time/:id, POST /work/templates, PATCH|DELETE /work/templates/:id,
		PATCH /work/projects/:id/settings, GET /work/projects/:id/services,
		POST /work/projects/:id/statuses, PATCH|DELETE /work/statuses/:id,
		PATCH /work/projects/:id/statuses/order, POST /work/projects/:id/lists,
		PATCH|DELETE /work/lists/:id, POST /work/lists/:id/archive, POST /work/lists/:id/restore,
		PATCH /work/projects/:id/lists/order, POST /work/projects/:id/fields,
		PATCH|DELETE /work/fields/:id, PATCH /work/projects/:id/fields/order,
		PATCH|DELETE /work/tags/:id, PATCH|DELETE /work/views/:id,
		PATCH /work/projects/:id/views/order, DELETE /work/tasks/:id, GET|POST /work/imports,
		GET /work/imports/:id, POST /work/imports/:id/dry-run, POST /work/imports/:id/run,
		POST /work/imports/:id/cancel, POST /work/imports/clickup/test,
		POST /work/imports/clickup/tree, POST /work/imports/clickup/inspect,
		POST /work/imports/csv/upload, DELETE /work/shares/:id,
		POST /work/projects/:id/guests,
	`,
} as const;

/** The server every organization shares: being an organization's owner is not enough. */
const instanceOnly = [
	/^\w+ \/(network\/(dns|proxy|people|devices)|migrations|migration-items|instance\/(mail|admins))/,
	/^(POST|PUT|PATCH|DELETE) \/(nodes|patching|instance|tailscale|build-platforms|certificates\/issuer|registries\/local|plugins\/policy)/,
	/^(POST|DELETE) \/plugins\/indexes(\/:id)?$/,
	/^GET \/nodes\/:id\/host-dirs$/,
];
/** What every organization of the instance may read about it. */
const instanceWide = new Set([
	"GET /instance/update",
	"GET /plugins/indexes",
	"GET /plugins/marketplace",
]);
/** Only filter by the id, or echo it. */
const idless = new Set([
	"GET /projects",
	"GET /sso/service-provider",
	"GET /games/port",
]);
/** Answer 204 whether or not the row was theirs; the row comparison is what counts. */
const silent = new Set([
	"DELETE /incidents/:id",
	"DELETE /maintenance-windows/:id",
]);
/** Reached without a session: a signature, a sealed token, first-run setup, or static documents. */
const anonymous = new Set([
	"GET /openapi.json",
	"GET /docs",
	"GET /health",
	"GET /setup/status",
	"GET /sso/status",
	"GET /manifest/schema.json",
	"GET /integrations/schemas",
	"POST /setup",
	"GET /storage/shared/:token",
]);

/** Actions on the whole server or organization, and a few whose row does not name what they touched. */
const nameless = new Set(
	`
		ai_settings.update, backup_destination.test, build_platforms.check,
		build_platforms.emulation, certificate.issuer, dns_record.check, domain.forward_auth_test,
		env_var.replace, game_endpoint.delete, git_provider.test, home_proxy.test, incident.delete,
		incident.update, instance.mail_delete, instance.mail_update, instance.sponsor_remove,
		instance.update, maintenance.delete, monitor.delete, monitor.test, monitor.update,
		monitoring.update, plugin.policy_update, registry.test, s3_destination.test,
		service.check_source, setup.dns_check, status_page.delete, status_page.update,
		tailscale.disable, work_comment.resolve, work_comment.unresolve, work_import.cancel,
		work_import.dry_run, work_inbox.read, work_prefs.ical_token, work_prefs.update,
		work_reaction.add, work_settings.migrate_attachments, work_template.delete,
		work_template.update, work_time.delete, work_time.update,
	`
		.split(",")
		.map((s) => s.trim()),
);

const listed = new Map<string, string[]>();
for (const [action, text] of Object.entries(needs))
	for (const item of text.split(",").map((s) => s.trim())) {
		if (!item) continue;
		const [methods = "", path] = item.split(" ");
		for (const m of methods.split("|")) {
			const name = `${m} ${path}`;
			listed.set(name, [...(listed.get(name) ?? []), action]);
		}
	}
const required = ({ name, method }: Route) =>
	listed.get(name) ??
	(instanceOnly.some((r) => r.test(name))
		? ["instance"]
		: [method === "GET" ? "read" : "admin"]);

/** Only take the caller's own ClickUp token, and retry a dead network for seconds. */
const ownToken = (r: Route) => r.name.includes("/imports/clickup/");

/** Every action but `action` and the ones that imply it. */
const allBut = (action: string) =>
	permissionActions.filter(
		(a) =>
			a !== action &&
			!(action === "read:work" && ["comment:work", "work"].includes(a)) &&
			!(action === "comment:work" && a === "work"),
	);

describe.skipIf(!hasDocker)("access to every route", () => {
	let w: World;
	let routes: Route[];
	/** Headers of a member, and of an owner's key, whose only role holds these actions. */
	const holding = new Map<string, Record<string, string>[]>();

	const role = async (name: string, actions: readonly PermissionAction[]) => {
		await w.db.insert(organizationRole).values({
			id: `role-${name}`,
			organizationId: w.A,
			role: name,
			permission: JSON.stringify({ logistack: actions }),
		});
	};
	const walk = async (
		list: Route[],
		who: Record<string, string>,
		visit: (r: Route, res: Awaited<ReturnType<World["as"]>>) => string | false,
	) => {
		const wrong: string[] = [];
		for (const r of list) {
			const res = await w.as(who, r.method, r.path, r.body);
			const problem = visit(r, res);
			if (problem)
				wrong.push(
					`${r.name}: ${problem} (${res.status} ${res.text.slice(0, 200)})`,
				);
		}
		return wrong;
	};

	beforeAll(async () => {
		outside.set("cloudflare-dns.com", () => Response.json({ Answer: [] }));
		w = await startWorld();
		const ids = await seedEveryTable(w.db, w.A, "user-admin");
		routes = (await routesOf(w, ids)).filter(
			// Mounted by better-auth and the agent gateway, or signed by a Git host: tested on their own.
			(r) => !/^\w+ \/(auth|agent|webhooks)\//.test(r.name),
		);
		await w.db
			.update(member)
			.set({ role: "nothing" })
			.where(eq(member.id, "member-viewer"));
		for (const [i, action] of permissionActions.entries()) {
			await role(`without-${i}`, allBut(action));
			holding.set(action, [
				{ cookie: await w.person(`without-${i}`, w.A, `without-${i}`) },
				await w.key("owner", [
					{ role: `without-${i}`, kind: "organization", id: w.A },
				]),
			]);
		}
		holding.set("instance", [
			w.headers.admin,
			await w.key("owner", [{ role: "owner", kind: "organization", id: w.A }]),
		]);
	}, 60_000);
	afterAll(() => w?.close());

	test("the table names real routes only", () => {
		const real = new Set(routes.map((r) => r.name));
		expect(routes.length).toBeGreaterThan(500);
		expect([...listed.keys()].filter((n) => !real.has(n))).toEqual([]);
	});

	test("without a session every route but the public ones is a 401", async () => {
		const wrong = await walk(
			routes.filter((r) => !anonymous.has(r.name)),
			{},
			// Multipart and refined bodies are validated before the handler asks who is calling.
			(_, res) => ![401, 400].includes(res.status) && "answers a stranger",
		);
		expect(wrong).toEqual([]);
	});

	test("a page on another site cannot use the owner's cookie on any changing route", async () => {
		const wrong = await walk(
			routes.filter((r) => r.method !== "GET"),
			{ ...w.headers.owner, origin: "https://tenant.example.net" },
			(_, res) =>
				!(res.status === 403 && res.text.includes("cross-site")) &&
				"accepts it",
		);
		expect(wrong).toEqual([]);
	});

	test("a member locked out by the two-factor rule reaches nothing but their own profile", async () => {
		const setPolicy = (twoFactor?: object) =>
			w.db
				.update(organization)
				.set({ metadata: JSON.stringify({ twoFactor }) })
				.where(eq(organization.id, w.A));
		await setPolicy({
			mode: "required",
			graceDays: 7,
			trustIdpMfa: false,
			enabledAt: new Date(0),
		});
		await w.db.update(member).set({ createdAt: new Date(0) });
		const wrong = await walk(
			routes.filter((r) => !anonymous.has(r.name) && r.name !== "GET /me"),
			w.headers.owner,
			(_, res) =>
				res.status !== 400 &&
				res.json?.error?.code !== "two_factor_required" &&
				"answers",
		);
		await setPolicy();
		expect(wrong).toEqual([]);
	});

	test("lacking just the action a route needs is a 403, for members and for narrowed keys", async () => {
		const wrong: string[] = [];
		for (const [action, headers] of holding)
			for (const who of headers)
				wrong.push(
					...(await walk(
						routes.filter((r) => required(r).includes(action)),
						who,
						(_, res) =>
							(res.status !== 403 ||
								!(
									res.text.includes(
										action === "instance" ? "instance admin" : `'${action}'`,
									) || res.text.includes("signed-in members only")
								)) &&
							`expected a 403 for '${action}'`,
					)),
				);
		expect(wrong).toEqual([]);
	}, 60_000);

	test("a member with no grant here sees nothing of it in any list", async () => {
		const lists = routes.filter(
			(r) => r.method === "GET" && required(r).includes("any"),
		);
		expect(lists.length).toBeGreaterThan(15);
		for (const who of [w.headers.viewer, w.headers.guest])
			expect(
				await walk(lists, who, (_, res) => res.text.includes(MARK) && "leaks"),
			).toEqual([]);
	});

	test("full rights on one project open no other", async () => {
		await role("everything", permissionActions);
		const neighbour = { cookie: await w.person("neighbour", w.A, "guest") };
		await w.ok("owner", "POST", "/grants", {
			userId: "user-neighbour",
			role: "everything",
			scope: { kind: "project", id: w.shop.id },
		});
		const wrong = await walk(
			routes.filter((r) => !required(r).includes("any") && !ownToken(r)),
			neighbour,
			// Imports belong to the organization: whoever runs Work somewhere lists their own.
			(r, res) =>
				(res.text.includes(MARK) ||
					!(
						res.status === 403 ||
						(r.name.includes("/work/imports") &&
							r.name !== "POST /work/imports")
					)) &&
				"reaches another project",
		);
		expect(wrong).toEqual([]);
	});

	test("a live socket carries nothing its member could not read over HTTP", async () => {
		const server = Bun.serve({ port: 0, fetch: w.app.fetch, websocket });
		/** Subscribes to every channel; returns those granted and all messages after that. */
		const open = async (who: Who, channels: string[]) => {
			const seen: Record<string, unknown>[] = [];
			const ws = new WebSocket(`ws://localhost:${server.port}/ws`, {
				headers: { ...w.headers[who], origin: w.config.WEB_ORIGIN },
			} as never);
			ws.onmessage = (e) => seen.push(JSON.parse(String(e.data)));
			await new Promise((done) => {
				ws.onopen = done;
			});
			for (const channel of channels)
				ws.send(JSON.stringify({ type: "subscribe", channel }));
			// A granted channel may carry messages before the last reply is in.
			const replies = () =>
				seen.filter((m) => m.type === "subscribed" || m.type === "error");
			for (let i = 0; i < 300 && replies().length < channels.length; i++)
				await Bun.sleep(10);
			const granted = seen
				.splice(0)
				.filter((m) => m.type === "subscribed")
				.map((m) => m.channel);
			return { granted, seen };
		};
		const kinds = {
			org: w.A,
			service: "seeded-service",
			deployment: "seeded-deployment",
			"deployment-log": "seeded-deployment",
			"node-join": "seeded-node_join",
			"backup-run": "seeded-backup_run",
			"schedule-run": "seeded-schedule_run",
			"instance-update": "seeded-instance_update",
			"ai-agent": "seeded-ai_agent_conversation",
		};
		const channels = Object.entries(kinds).map(([k, id]) => `${k}:${id}`);
		channels.push(`org:${w.A}:metrics`);
		try {
			const admin = await open("admin", channels);
			expect(admin.granted.sort()).toEqual([...channels].sort());
			// Only its member follows a conversation with the agent.
			const owner = await open("owner", channels);
			expect(channels.filter((c) => !owner.granted.includes(c))).toEqual([
				"ai-agent:seeded-ai_agent_conversation",
			]);
			// What runs on the instance is no organization's.
			const outsider = await open("outsider", channels);
			expect(outsider.granted).toEqual([
				"instance-update:seeded-instance_update",
			]);
			const viewer = await open("viewer", channels);
			expect(viewer.granted).toEqual([]);
			const guest = await open("guest", channels);
			expect(guest.granted).toEqual([]);

			// Progress of an update, sent by the updater to whoever asked for it.
			const redis = new RedisClient(w.config.REDIS_URL);
			const channel = `instance-update:${kinds["instance-update"]}`;
			const frame = { kind: "update", channel, state: "running", steps: {} };
			await redis.publish(LIVE_CHANNEL, JSON.stringify(frame));
			redis.close();
			// A finished deployment's log says it ended, whenever it gets there.
			const data = () => owner.seen.filter((m) => m.type === "data");
			for (let i = 0; i < 300 && !data().length; i++) await Bun.sleep(10);
			expect(data()).toEqual([{ type: "data", channel, data: frame }]);

			const work = (id: string, projectId: string, userId?: string) =>
				publishWork(w.deps, {
					organizationId: w.A,
					projectId,
					entity: "task",
					action: "updated",
					id,
					...(userId && { userId }),
				} as never);
			work("internal", w.internal.id);
			work("for-owner", w.shop.id, "user-owner");
			work("shop", w.shop.id);
			for (const who of [admin, owner, guest])
				for (let i = 0; i < 300 && who.seen.at(-1)?.id !== "shop"; i++)
					await Bun.sleep(10);
			const got = (who: typeof admin) =>
				who.seen.filter((m) => m.type === "work").map((m) => m.id);
			expect({
				admin: got(admin),
				owner: got(owner),
				guest: got(guest),
				viewer: got(viewer),
				outsider: got(outsider),
			}).toEqual({
				admin: ["internal", "shop"],
				owner: ["internal", "for-owner", "shop"],
				guest: ["shop"],
				viewer: [],
				outsider: [],
			});
			expect(viewer.seen).toEqual([]);
		} finally {
			server.stop(true);
		}
	});

	test("an id that names nothing is refused, never taken for something else and never a crash", async () => {
		const wrong = await walk(
			routes
				.filter((r) => r.path.includes(seedId("")))
				.map((r) => ({
					...r,
					path: r.path.replace(/seeded-\w+/g, "missing"),
				})),
			w.headers.owner,
			(r, res) =>
				!silent.has(r.name) &&
				!idless.has(r.name) &&
				![400, 404, 409].includes(res.status) &&
				"answers",
		);
		expect(wrong).toEqual([]);
	});

	test("another organization's owner reads and changes nothing", async () => {
		// With rows of their own: a lookup that forgets the id would hand them those.
		const own = await w.project("outsider", "Theirs");
		await w.service("outsider", own.env, "Theirs");
		const dump = async () => {
			const tables = await w.db.$client<{ t: string }[]>`
				select relname t from pg_class where relkind in ('r', 'p') and not relispartition
				and relnamespace = 'public'::regnamespace`;
			const rows = new Set<string>();
			for (const { t } of tables)
				if (!["session", "audit_log"].includes(t))
					for (const r of await w.db.$client<{ j: string }[]>`
						select to_jsonb(x)::text j from ${w.db.$client(t)} x`)
						rows.add(`${t} ${r.j}`);
			return rows;
		};
		const before = await dump();
		const wrong = await walk(
			routes.filter((r) => !ownToken(r)),
			w.headers.outsider,
			(r, res) => {
				if (res.text.includes(MARK) && !instanceWide.has(r.name))
					return "leaks";
				if (res.status >= 500) return "crashes";
				return (
					r.hasParam &&
					!required(r).includes("any") &&
					!silent.has(r.name) &&
					![403, 404, 409].includes(res.status) &&
					"reaches the other organization"
				);
			},
		);
		expect(wrong).toEqual([]);
		const after = await dump();
		// Their own organization changed, and a refresh stamps the shared plugin index.
		const theirs = (r: string) =>
			r.includes(w.B) || r.startsWith("plugin_index ");
		expect([...before].filter((r) => !after.has(r) && !theirs(r))).toEqual([]);
		expect(
			[...after].filter(
				(r) => !before.has(r) && r.includes(seedId("")) && !theirs(r),
			),
		).toEqual([]);
	}, 60_000);

	test("every change that succeeds leaves one audit row, saying what and which", async () => {
		const wrong: string[] = [];
		let done = 0;
		const deletesLast = (r: Route) => Number(r.method === "DELETE");
		for (const r of routes
			.filter((r) => r.method !== "GET" && !ownToken(r))
			.sort(
				(a, b) =>
					deletesLast(a) - deletesLast(b) || b.name.length - a.name.length,
			)) {
			const res = await w.as("owner", r.method, r.path, r.body);
			if (res.status >= 300) continue;
			done++;
			const rows = await w.db
				.select()
				.from(auditLog)
				.where(
					eq(auditLog.requestId, res.headers.get("x-request-id") as string),
				);
			const [row] = rows;
			// Tasks and the project's Work setup keep their own activity history instead.
			if (!row && r.name.includes("/work/") && !/share|guest/.test(r.name))
				continue;
			// Name an id the caller is not told.
			const elsewhere = new Set(["role.create", "work_time.timer_stop"]);
			// Named in the request or the answer, or the one row of its kind.
			const known = (id?: string | null) =>
				!!id &&
				(id === w.A ||
					id.startsWith(seedId("")) ||
					`${r.path} ${res.text}`.includes(id));
			if (
				rows.length !== 1 ||
				row?.outcome !== "success" ||
				row.actorId !== "user-owner" ||
				(!nameless.has(row.action) &&
					!elsewhere.has(row.action) &&
					!known(row.resourceId))
			)
				wrong.push(
					`${r.name}: ${JSON.stringify(rows.map((x) => [x.action, x.outcome, x.resourceId]))}`,
				);
		}
		expect(wrong).toEqual([]);
		expect(done).toBeGreaterThan(140);
	}, 60_000);
});
