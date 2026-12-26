import type { Db } from "@logistack/db";

/** In every text the seeder writes, so a leak shows in any response. Ids lack it: callers send those themselves. */
export const MARK = "leak";
export const seedId = (table: string) => `seeded-${table}`;

type Column = {
	t: string;
	c: string;
	type: string;
	nullable: boolean;
	defaulted: boolean;
	label: string | null;
	target: string | null;
};

const project = seedId("project");
/** What the generic rules below cannot guess: check constraints, polymorphic ids, meaningful JSON. */
const values: Record<string, unknown> = {
	"backup_policy.target": "volume",
	"database_access.kind": "public",
	"deployment.status": "healthy",
	"env_var.scope": "project",
	"env_var.scope_id": project,
	"env_var.secret_id": null,
	"environment.is_default": true,
	"environment.preview": null,
	"folder.parent_id": null,
	"git_provider.kind": "gitea",
	"invitation.role": "viewer",
	"invitation.status": "pending",
	"mount.kind": "config",
	"mount.volume_name": null,
	"organization_role.permission": '{"logistack":["read"]}',
	"role_grant.role": "developer",
	"role_grant.scope_kind": "project",
	"role_grant.scope_id": project,
	"invitation_grant.scope_kind": "project",
	"invitation_grant.scope_id": project,
	"schedule.target": { type: "host" },
	"secret.scope": "project",
	"secret.scope_id": project,
	"secret_key.status": "active",
	"service.spec": {
		kind: "application",
		source: { type: "image", image: `${MARK}/image:1` },
		build: { type: "image" },
		ports: [],
		replicas: 1,
		resources: {},
		placement: [],
	},
	"service.data_volume_id": null,
	"service_autoscale.max_replicas": 2,
	"work_attachment.comment_id": null,
	"work_comment.parent_id": null,
	"work_project.allow_share_links": true,
	"work_project.key": "LEAK",
	"work_share.view_id": null,
	"work_task.parent_id": null,
	"work_view.owner_id": null,
};
/** Rows the world already has, or that belong to the whole instance. */
const skip = new Set([
	"account",
	"instance_settings",
	"member",
	"monitoring_settings",
	"organization",
	"session",
	"user",
	"verification",
	"work_dependency",
]);

/** Inserts one row into every table, all belonging to organization `org`, found by reading the schema. */
export async function seedEveryTable(db: Db, org: string, userId: string) {
	const sql = db.$client;
	const columns = await sql.unsafe<Column[]>(`
		select c.relname t, a.attname c, ty.typname type, not a.attnotnull nullable,
			a.atthasdef defaulted, fc.relname target,
			(select enumlabel from pg_enum e where e.enumtypid = ty.oid order by enumsortorder limit 1) label
		from pg_class c
		join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
		join pg_type ty on ty.oid = a.atttypid
		left join pg_constraint k on k.conrelid = c.oid and k.contype = 'f' and k.conkey[1] = a.attnum
		left join pg_class fc on fc.oid = k.confrelid
		where c.relkind in ('r', 'p') and not c.relispartition and a.attgenerated = ''
			and c.relnamespace = 'public'::regnamespace
		order by c.relname, a.attnum`);
	const tables = Map.groupBy(columns, (c) => c.t);
	const keys = new Map<string, unknown>([
		["organization", org],
		["user", userId],
		["member", "member-admin"],
	]);
	// drizzle turned the driver's own JSON serializer off.
	const value = (c: Column) => {
		const v = raw(c);
		return c.type === "jsonb" && v !== null ? JSON.stringify(v) : v;
	};
	const raw = (c: Column): unknown => {
		const name = `${c.t}.${c.c}`;
		if (name in values) return values[name];
		if (c.target) return keys.get(c.target) ?? null;
		if (c.c === "organization_id") return org;
		if (c.c === "reference_id") return userId;
		if (c.type === "text")
			return c.c === "id" ? seedId(c.t) : `${MARK}-${c.t}-${c.c}`;
		if (c.nullable) return null;
		if (c.label) return c.label;
		if (c.type.startsWith("_")) return "{}";
		if (c.type === "jsonb") return {};
		if (c.type === "bool") return true;
		if (/^(int|float)/.test(c.type)) return 1;
		if (c.type === "bytea") return new Uint8Array(1);
		return new Date().toISOString();
	};
	const todo = new Set([...tables.keys()].filter((t) => !skip.has(t)));
	while (todo.size) {
		const can = (t: string, optional: boolean) =>
			tables
				.get(t)
				?.every(
					(c) =>
						!c.target ||
						c.target === t ||
						keys.has(c.target) ||
						(optional && c.nullable),
				);
		const all = [...todo].filter((t) => can(t, false));
		// Nothing left with every reference ready: a cycle through an optional one.
		const ready = all.length
			? all
			: [...todo].filter((t) => can(t, true)).slice(0, 1);
		if (!ready.length) throw new Error(`cannot seed ${[...todo].join(", ")}`);
		for (const t of ready) {
			const cols = (tables.get(t) ?? []).filter(
				(c) => `${t}.${c.c}` in values || !(c.defaulted && c.type !== "text"),
			);
			const row = Object.fromEntries(cols.map((c) => [c.c, value(c)]));
			await sql`insert into ${sql(t)} ${sql(row as Record<string, string>)}`.catch(
				(e: Error) => {
					throw new Error(`seed ${t}: ${e.message}`);
				},
			);
			keys.set(t, row.id ?? Object.values(row)[0]);
			todo.delete(t);
		}
	}
	return keys;
}
