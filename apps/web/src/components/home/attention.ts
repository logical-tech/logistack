import { type LinkProps, linkOptions } from "@tanstack/react-router";
import {
	CalendarClock,
	CircleAlert,
	DatabaseBackup,
	Fingerprint,
	Globe,
	HardDrive,
	type LucideIcon,
	Radar,
	ServerCrash,
	XCircle,
} from "lucide-react";
import type {
	ClusterNode,
	HomeFault,
	Overview,
	ProjectSummary,
} from "@/lib/api/types";
import { daysUntil, relativeTime } from "@/lib/format";
import { formatBytes, pct } from "@/lib/metrics";
import { SERVICE_STATUS, type Tone } from "@/lib/status";

export type Attention = {
	id: string;
	icon: LucideIcon;
	tone: Tone;
	title: string;
	detail: string;
	when?: string;
	/** Where the problem is explained, not just the project it is in. */
	link: LinkProps;
};

/** The share at which the usage bars turn red. */
const DISK_FULL = 85;

const place = (f: HomeFault) =>
	[f.project?.name, f.name].filter(Boolean).join(" / ");

const serviceParams = (f: HomeFault) => ({
	projectId: f.project?.id ?? "",
	serviceId: f.service?.id ?? "",
});

const backupsLink = (f: HomeFault) =>
	linkOptions({
		to: "/projects/$projectId/services/$serviceId/backups",
		params: serviceParams(f),
	});
const domainsLink = (f: HomeFault) =>
	linkOptions({
		to: "/projects/$projectId/services/$serviceId/domains",
		params: serviceParams(f),
	});

function certificate(f: HomeFault, detail: string, link: LinkProps) {
	const days = daysUntil(f.since);
	const expired = Date.parse(f.since) <= Date.now();
	return {
		icon: Fingerprint,
		tone: expired ? "bad" : "warn",
		title: expired
			? `${f.name} has an expired certificate`
			: `${f.name} expires in ${days} day${days === 1 ? "" : "s"}`,
		detail,
		when: new Date(f.since).toLocaleDateString("en", {
			month: "short",
			day: "numeric",
		}),
		link,
	} as const;
}

const FAULTS: Record<
	HomeFault["kind"],
	(f: HomeFault) => Omit<Attention, "id" | "tone" | "detail"> & {
		tone?: Tone;
		detail?: string;
	}
> = {
	deployment: (f) => ({
		icon: XCircle,
		title: `${place(f)} failed to deploy`,
		link: linkOptions({
			to: "/projects/$projectId/services/$serviceId/deployments",
			params: serviceParams(f),
			search: { d: f.id },
		}),
	}),
	backup: (f) => ({
		icon: DatabaseBackup,
		title: `Backup failed: ${place(f)}`,
		link: backupsLink(f),
	}),
	backup_missing: (f) => ({
		icon: DatabaseBackup,
		title: `No backup yet: ${place(f)}`,
		detail: "The first backup was due and never ran",
		link: backupsLink(f),
	}),
	restore_test: (f) => ({
		icon: DatabaseBackup,
		title: `Restore test failed: ${place(f)}`,
		link: backupsLink(f),
	}),
	schedule: (f) => ({
		icon: CalendarClock,
		title: `Schedule failed: ${place(f)}`,
		link: linkOptions({
			to: "/schedules/$scheduleId",
			params: { scheduleId: f.id },
		}),
	}),
	monitor: (f) => ({
		icon: Radar,
		title: `${f.name} is down`,
		link: linkOptions({
			to: "/monitoring/uptime/$monitorId",
			params: { monitorId: f.id },
		}),
	}),
	domain: (f) => ({
		icon: Globe,
		title: `${f.name} has a domain error`,
		link: domainsLink(f),
	}),
	certificate: (f) =>
		certificate(
			f,
			"Automatic renewal hasn't succeeded yet",
			f.service
				? domainsLink(f)
				: linkOptions({ to: "/settings/certificates" }),
		),
	uploaded_certificate: (f) =>
		certificate(
			f,
			"Uploaded certificate: upload a renewed one",
			linkOptions({ to: "/settings/certificates" }),
		),
};

/** What is broken now, the failures first, from whichever answers arrived. */
export function attentionItems(
	data: Overview | undefined,
	nodes: ClusterNode[] = [],
	projects: ProjectSummary[] = [],
): Attention[] {
	const faults = data?.faults ?? [];
	const items = faults.map(
		(f): Attention => ({
			id: `${f.kind}:${f.id}`,
			tone: "bad",
			detail: f.error ?? "No reason was recorded",
			when: relativeTime(f.since),
			...FAULTS[f.kind](f),
		}),
	);
	const explained = new Set(
		faults.flatMap((f) => (f.kind === "deployment" ? f.service?.id : [])),
	);
	const down = projects
		.flatMap((p) => p.services.map((s) => ({ ...s, project: p })))
		.filter(
			(s) =>
				(s.status === "failed" || s.status === "unhealthy") &&
				!explained.has(s.id),
		)
		.sort((a, b) => a.status.localeCompare(b.status));
	for (const s of down) {
		items.push({
			id: s.id,
			icon: CircleAlert,
			tone: SERVICE_STATUS[s.status].tone,
			title: `${s.project.name} / ${s.name} is ${s.status === "failed" ? "failing" : "unhealthy"}`,
			detail: "Fewer replicas are running than it asks for",
			link: linkOptions({
				to: "/projects/$projectId/services/$serviceId",
				params: { projectId: s.project.id, serviceId: s.id },
			}),
		});
	}
	for (const n of nodes) {
		const link = linkOptions({
			to: "/monitoring/nodes/$nodeId",
			params: { nodeId: n.id },
		});
		if (n.status === "down") {
			const seen = n.lastSeenAt ? relativeTime(n.lastSeenAt) : "never";
			items.push({
				id: n.id,
				icon: ServerCrash,
				tone: "bad",
				title: `${n.hostname} is not reporting`,
				detail: `${n.address} · last seen ${seen}`,
				when: seen,
				link,
			});
			continue;
		}
		const used = n.live && pct(n.live.diskUsed, n.live.diskTotal);
		if (!n.live || !used || used < DISK_FULL) continue;
		items.push({
			id: n.id,
			icon: HardDrive,
			tone: "warn",
			title: `${n.hostname}'s disk is ${Math.floor(used)}% full`,
			detail: `${formatBytes(n.live.diskTotal - n.live.diskUsed)} left of ${formatBytes(n.live.diskTotal)}`,
			when: "now",
			link,
		});
	}
	const rank = (i: Attention) => (i.tone === "bad" ? 0 : 1);
	return items.sort((a, b) => rank(a) - rank(b));
}

type Answer<T> = { data?: T; error: Error | null };

/** The checks nobody answered, and why. Until this is null, an empty list proves nothing. */
export function missingChecks(
	overview: Answer<Overview>,
	nodes: Answer<ClusterNode[]>,
	projects: Answer<ProjectSummary[]>,
): { what: string; why: string } | null {
	const missing: [what: string[], why: string][] = [];
	if (overview.error)
		missing.push([
			[
				"deployments",
				"backups",
				"schedules",
				"monitors",
				"domains",
				"certificates",
			],
			overview.error.message,
		]);
	else if (overview.data?.unchecked.includes("certificates"))
		missing.push([
			["automatic certificates"],
			"The worker hasn't reported on certificates in the last hour.",
		]);
	if (projects.error) missing.push([["services"], projects.error.message]);
	if (nodes.error) missing.push([["servers"], nodes.error.message]);
	const silent = (nodes.data ?? []).filter(
		(n) => (n.status === "ready" || n.status === "draining") && !n.live,
	);
	if (!nodes.error && silent.length)
		missing.push([
			[
				`disk space on ${silent.length > 1 ? `${silent.length} servers` : silent[0]?.hostname}`,
			],
			"No recent samples from the server's agent.",
		]);
	return missing.length
		? {
				what: new Intl.ListFormat("en").format(missing.flatMap(([w]) => w)),
				why: [...new Set(missing.map(([, why]) => why))].join(" "),
			}
		: null;
}
