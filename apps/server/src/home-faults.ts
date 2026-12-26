import { z } from "@hono/zod-openapi";
import type { Db } from "@logistack/db";
import { sql } from "drizzle-orm";
import type { ManagedCert } from "./certs.ts";
import { nextRuns } from "./cron.ts";

const DAY = 86_400_000;
/** The first threshold at which the worker announces `certificate.expiring` (apps/worker/src/certs.ts). */
const CERT_DAYS = 14;
/** How late a scheduled backup may start before it counts as missing. */
const BACKUP_GRACE = 3_600_000;

const Named = z.object({ id: z.string(), name: z.string() });

export const HomeFault = z
	.object({
		kind: z.enum([
			"deployment",
			"backup",
			"backup_missing",
			"restore_test",
			"schedule",
			"monitor",
			"domain",
			/** Issued and renewed by the proxy. */
			"certificate",
			"uploaded_certificate",
		]),
		/** Of the deployment, backup policy, schedule, monitor, domain or upload; a hostname for `certificate`. */
		id: z.string(),
		/** The schedule, monitor, hostname or certificate; the service for the other kinds. */
		name: z.string(),
		project: Named.nullable(),
		service: Named.nullable(),
		/** When it broke; for a certificate, when it expires or expired. */
		since: z.string(),
		error: z.string().nullable(),
	})
	.openapi("HomeFault");
export type HomeFault = z.infer<typeof HomeFault>;

type Row = {
	kind: HomeFault["kind"];
	id: string;
	name: string;
	project_id: string | null;
	project: string | null;
	service_id: string | null;
	service: string | null;
	since: string;
	error: string | null;
	cron: string | null;
	timezone: string | null;
};

const fault = (r: Row): HomeFault => ({
	kind: r.kind,
	id: r.id,
	name: r.name,
	project: r.project_id
		? { id: r.project_id, name: r.project as string }
		: null,
	service: r.service_id
		? { id: r.service_id, name: r.service as string }
		: null,
	since: new Date(r.since).toISOString(),
	error: r.error,
});

/** The organization's services outside archived projects. A stopped one serves no hostname. */
const services = (organizationId: string) => sql`
	select s.id as service_id, s.name as service, s.desired_state, p.id as project_id, p.name as project
	from project p
	join environment e on e.project_id = p.id
	join service s on s.environment_id = e.id
	where p.organization_id = ${organizationId} and p.archived_at is null`;

/**
 * What the database already knows is broken in the organization. Each row looks at the latest
 * finished run, so a run in progress does not hide a failure and a later success removes it.
 * `nulls last` matches the indexes, which drizzle creates that way.
 */
export async function homeFaults(
	db: Db,
	organizationId: string,
	now = new Date(),
): Promise<HomeFault[]> {
	const rows = await db.execute<Row>(sql`
		with svc as (${services(organizationId)})
		select 'deployment' as kind, d.id, svc.service as name, project_id, project, service_id, service,
			d.since, left(d.error, 300) as error, null as cron, null as timezone
		from svc cross join lateral (
			select id, status, error, coalesce(finished_at, started_at, created_at) as since
			from deployment
			where deployment.service_id = svc.service_id
				and status not in ('cancelled', 'superseded', 'skipped')
			order by created_at desc nulls last limit 1
		) d
		where d.status = 'failed'
			-- Swarm finished it after the time limit: every running task is this deployment.
			and not exists (select from service_status st
				where st.service_id = svc.service_id and st.observed = 'running'
					and not exists (select from jsonb_array_elements(st.tasks) t
						where t->>'state' = 'running' and t->>'deployment' is distinct from d.id))
		union all
		select case when r.status is distinct from 'failed' then 'backup_missing' when k.kind = 'verify' then 'restore_test' else 'backup' end,
			b.id, svc.service, project_id, project, service_id, service,
			case when r.status is distinct from 'failed' then greatest(b.updated_at, r.started_at) else (
				select min(coalesce(f.finished_at, f.started_at)) from backup_run f
				where f.policy_id = b.id and f.kind = k.kind and f.status = 'failed'
					and f.started_at > coalesce((
						select started_at from backup_run
						where policy_id = b.id and kind = k.kind and status = 'succeeded'
						order by started_at desc nulls last limit 1), '-infinity')
			) end,
			left(r.error, 300), b.cron, b.timezone
		from svc
		join backup_policy b using (service_id)
		cross join (values ('backup'::backup_run_kind), ('verify')) k(kind)
		left join lateral (
			select status, error, started_at from backup_run
			where policy_id = b.id and kind = k.kind and status in ('succeeded', 'failed')
			order by started_at desc nulls last limit 1
		) r on true
		where b.enabled
			and (k.kind = 'backup' or b.verify_cron is not null)
			and (r.status = 'failed' or (k.kind = 'backup' and not exists (
				select from backup_run
				where policy_id = b.id and kind = 'backup' and status = 'running'
					and started_at > now() - interval '1 day')))
		union all
		select 'schedule', s.id, s.name, p.id, p.name, null, null,
			coalesce(r.finished_at, r.started_at),
			left(coalesce(r.error, 'Exit code ' || r.exit_code), 300), null, null
		from schedule s
		left join project p on p.id = s.project_id
		cross join lateral (
			select status, error, exit_code, started_at, finished_at from schedule_run
			where schedule_id = s.id and status in ('succeeded', 'failed')
			order by started_at desc nulls last limit 1
		) r
		where s.organization_id = ${organizationId} and s.enabled and p.archived_at is null
			and r.status = 'failed'
		union all
		select 'monitor', m.id, m.name, null, null, null, null, m.status_changed_at,
			left(m.last_error, 300), null, null
		from monitor m
		where m.organization_id = ${organizationId} and m.enabled and m.status = 'down'
		union all
		select 'domain', d.id, d.hostname, project_id, project, service_id, service, d.updated_at,
			left(d.status_message, 300), null, null
		from svc join domain d using (service_id)
		where d.status = 'error' and svc.desired_state = 'running'
		union all
		select 'uploaded_certificate', c.id, c.name, null, null, null, null, c.not_after, null, null, null
		from certificate c
		where c.organization_id = ${organizationId}
			and c.not_after <= ${new Date(now.getTime() + CERT_DAYS * DAY).toISOString()}::timestamptz
			and exists (select from svc join domain d using (service_id)
				where svc.desired_state = 'running' and d.custom_certificate_id = c.id and d.https and d.cert = 'custom')`);
	return rows.flatMap((r) => {
		if (r.kind !== "backup_missing") return [fault(r)];
		const [due] = nextRuns(
			r.cron as string,
			r.timezone as string,
			1,
			new Date(r.since),
		);
		return due && Date.parse(due) + BACKUP_GRACE < now.getTime()
			? [fault({ ...r, since: due })]
			: [];
	});
}

/**
 * Automatic certificates the proxy should have renewed by now. It renews when a third of the
 * lifetime is left, so a short-lived certificate is not a problem merely for being short.
 */
const overdue = (c: ManagedCert, now: number) => {
	const end = Date.parse(c.notAfter);
	const left = end - now;
	return left <= CERT_DAYS * DAY && left < (end - Date.parse(c.notBefore)) / 3;
};

/** One fault per overdue certificate that a hostname of the organization still depends on. */
export async function certificateFaults(
	db: Db,
	organizationId: string,
	certs: ManagedCert[],
	now = Date.now(),
): Promise<HomeFault[]> {
	if (!certs.some((c) => overdue(c, now))) return [];
	const hosts = await db.execute<Row & { hostname: string }>(sql`
		with svc as (${services(organizationId)})
		select d.hostname, project_id, project, service_id, service
		from svc join domain d using (service_id)
		where d.https and d.cert = 'auto' and not d.tunnel and svc.desired_state = 'running'
		union all
		select hostname, null, null, null, null from status_page
		where organization_id = ${organizationId} and published and hostname is not null
		order by hostname`);
	const faults = new Map<ManagedCert, HomeFault>();
	for (const h of hosts) {
		const wildcard = h.hostname.replace(/^[^.]+/, "*");
		// Storage keeps the old file next to the renewed one: only the newest counts.
		const best = certs
			.filter((c) => c.names.includes(h.hostname) || c.names.includes(wildcard))
			.reduce<ManagedCert | undefined>(
				(a, c) => (a && a.notAfter >= c.notAfter ? a : c),
				undefined,
			);
		if (!best || !overdue(best, now) || faults.has(best)) continue;
		faults.set(
			best,
			fault({
				...h,
				kind: "certificate",
				id: h.hostname,
				name: best.names[0] ?? h.hostname,
				since: best.notAfter,
				error: null,
			}),
		);
	}
	return [...faults.values()];
}
