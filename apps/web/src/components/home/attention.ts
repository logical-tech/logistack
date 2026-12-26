import { type LinkProps, linkOptions } from "@tanstack/react-router";
import {
	CircleAlert,
	DatabaseBackup,
	Fingerprint,
	type LucideIcon,
	ServerCrash,
	XCircle,
} from "lucide-react";
import type { ClusterNode, Overview, ProjectSummary } from "@/lib/api/types";
import { daysUntil, relativeTime } from "@/lib/format";
import { DEPLOYMENT_STATUS, SERVICE_STATUS, type Tone } from "@/lib/status";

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

/** Each service's last deployment that ran to an end or still runs, when that one failed. */
function failedDeployments(recent: Overview["recentDeployments"]) {
	const seen = new Set<string>();
	return recent.filter((d) => {
		const { tone, live } = DEPLOYMENT_STATUS[d.status];
		if ((tone === "idle" && !live) || seen.has(d.service.id)) return false;
		seen.add(d.service.id);
		return d.status === "failed";
	});
}

/** What is broken now, worst first; a problem that was since fixed is left out. */
export function attentionItems(
	data: Overview,
	nodes: ClusterNode[],
	projects: ProjectSummary[],
): Attention[] {
	const items: Attention[] = [];
	const failed = failedDeployments(data.recentDeployments);
	for (const d of failed) {
		items.push({
			id: d.id,
			icon: XCircle,
			tone: "bad",
			title: `${d.project.name} / ${d.service.name} failed to deploy`,
			detail: d.error ?? "Deployment failed",
			when: relativeTime(d.finishedAt ?? d.startedAt ?? d.createdAt),
			link: linkOptions({
				to: "/projects/$projectId/services/$serviceId/deployments",
				params: { projectId: d.project.id, serviceId: d.service.id },
				search: { d: d.id },
			}),
		});
	}
	const explained = new Set<string>(failed.map((d) => d.service.id));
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
	for (const b of data.failedBackups) {
		items.push({
			id: b.id,
			icon: DatabaseBackup,
			tone: "bad",
			title: `${b.kind === "verify" ? "Restore test" : "Backup"} failed: ${b.project.name} / ${b.service.name}`,
			detail: b.error ?? "",
			when: relativeTime(b.finishedAt ?? b.startedAt),
			link: linkOptions({
				to: "/projects/$projectId/services/$serviceId/backups",
				params: { projectId: b.project.id, serviceId: b.service.id },
			}),
		});
	}
	for (const n of nodes) {
		if (n.status !== "down") continue;
		const seen = n.lastSeenAt ? relativeTime(n.lastSeenAt) : "never";
		items.push({
			id: n.id,
			icon: ServerCrash,
			tone: "bad",
			title: `${n.hostname} is not reporting`,
			detail: `${n.address} · last seen ${seen}`,
			when: seen,
			link: linkOptions({
				to: "/monitoring/nodes/$nodeId",
				params: { nodeId: n.id },
			}),
		});
	}
	for (const c of data.expiringCertificates) {
		const days = daysUntil(c.notAfter);
		if (days > 30) continue;
		items.push({
			id: c.id,
			icon: Fingerprint,
			tone: days <= 7 ? "warn" : "idle",
			title: `${c.name} expires in ${days} day${days === 1 ? "" : "s"}`,
			detail:
				c.source === "letsencrypt"
					? "Let's Encrypt renewal hasn't succeeded yet"
					: "Custom certificate: upload a renewed one",
			when: new Date(c.notAfter).toLocaleDateString("en", {
				month: "short",
				day: "numeric",
			}),
			link: linkOptions({ to: "/settings/certificates" }),
		});
	}
	return items;
}
