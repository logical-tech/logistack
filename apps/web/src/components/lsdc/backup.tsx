import type { LsdcBackup, LsdcInstance } from "@logistack/contracts";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { HardDrive, Loader2, TriangleAlert } from "lucide-react";
import { type ReactNode, useRef, useState } from "react";
import {
	BackupKeyReveal,
	KeyFooter,
	useKeyGuard,
} from "@/components/backups/backup-key";
import { destinationKindOf } from "@/components/integration-kinds";
import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { ChoiceGroup } from "@/components/wizard/parts";
import {
	type BackupDestination,
	backupsApi,
	destinationsQuery,
} from "@/lib/api/backups";
import { lsdcApi, useLsdcMutation } from "@/lib/api/lsdc";
import { rulesQuery } from "@/lib/api/networking";
import { browserTimezone } from "@/lib/cron";
import { relativeTime } from "@/lib/format";
import { cn } from "@/lib/utils";

/** The choice for the disk of the server itself, null in the api. */
export const THIS_SERVER = "this-server";
const LATE_MS = 48 * 3_600_000;

/** The row's menu button, which outlives every state of its backup. */
export const lsdcActionsId = (instanceId: string) => `actions-${instanceId}`;

export const offsiteDestinations = (all: BackupDestination[] | undefined) =>
	(all ?? [])
		.filter((d) => d.offsite)
		.sort((a, b) => a.createdAt.localeCompare(b.createdAt));

export function Notice({ children }: { children: ReactNode }) {
	return (
		<div className="flex items-start gap-2 rounded-lg bg-warn/10 px-3 py-2.5 text-sm text-pretty text-warn-text">
			<TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
			<div>{children}</div>
		</div>
	);
}

export const isLate = (b: LsdcBackup) =>
	b.lastGoodAt !== null &&
	Date.now() - new Date(b.lastGoodAt).getTime() > LATE_MS;

function status(b: LsdcBackup): { text: string; tone: string } {
	const warn = "text-warn-text";
	if (!b.enabled) return { text: "Paused", tone: warn };
	if (b.lastStatus === "failed")
		return { text: "Last copy failed", tone: "text-bad-text" };
	if (!b.lastGoodAt) return { text: "First copy tonight", tone: "" };
	return {
		text: `Copied ${relativeTime(b.lastGoodAt)}`,
		tone: isLate(b) ? warn : "",
	};
}

/** How the nightly copy is doing and where it goes, linking to the service's backups. */
export function BackupCell({
	instance: i,
	onSetUp,
}: {
	instance: LsdcInstance;
	onSetUp: () => void;
}) {
	const b = i.backup;
	if (!b)
		return (
			<p className="text-xs">
				<span
					className={i.managed ? "text-warn-text" : "text-muted-foreground"}
				>
					No nightly backup
				</span>{" "}
				<button
					type="button"
					onClick={onSetUp}
					className="relative rounded-sm font-medium underline underline-offset-2 outline-none after:absolute after:-inset-x-2 after:-inset-y-2 focus-visible:ring-2 focus-visible:ring-ring"
				>
					Turn on
					<span className="sr-only"> for {i.customer ?? i.name}</span>
				</button>
			</p>
		);
	const { text, tone } = status(b);
	return (
		<Link
			to="/backups/$serviceId"
			params={{ serviceId: i.serviceId }}
			className="block rounded-sm text-xs text-muted-foreground outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
		>
			<span className={cn("tabular", tone)}>{text}</span>
			{" · "}
			{b.offsite ? (
				b.destinationName
			) : (
				<span className="text-warn-text">
					{b.thisServer
						? "only on this server"
						: `on ${b.destinationName}, inside your cluster`}
				</span>
			)}
		</Link>
	);
}

/** Says when no notification rule reports a failed copy; silent for those who may not read the rules. */
function NobodyIsTold() {
	const { data: rules } = useQuery(rulesQuery);
	if (
		!rules ||
		rules.some((r) => r.enabled && r.events.includes("backup.failed"))
	)
		return null;
	return (
		<Notice>
			Nobody is told when a copy fails.{" "}
			<Link
				to="/integrations/notifications"
				className="font-medium underline underline-offset-2"
			>
				Add a notification
			</Link>{" "}
			for failed backups.
		</Notice>
	);
}

/** Radio cards for where the nightly copies go; says so when they would stay on this server. */
export function BackupDestinationChoice({
	value,
	onChange,
	allowServer = true,
}: {
	value: string;
	onChange: (id: string) => void;
	allowServer?: boolean;
}) {
	const { data } = useQuery(destinationsQuery);
	if (!data)
		return (
			<p className="text-sm text-muted-foreground">Loading destinations…</p>
		);
	const offsite = offsiteDestinations(data);
	return (
		<div className="grid gap-3">
			<ChoiceGroup
				label="Where the copies go"
				columns={1}
				value={value}
				onChange={onChange}
				choices={[
					...offsite.map((d) => ({
						value: d.id,
						title: d.name,
						description: `${destinationKindOf(d).label} · encrypted · keeps 14 nights`,
						icon: destinationKindOf(d).icon,
					})),
					...(allowServer
						? [
								{
									value: THIS_SERVER,
									title: "Only this server",
									description:
										"On the server's own disk · not encrypted · keeps 3 nights",
									icon: HardDrive,
								},
							]
						: []),
				]}
			/>
			{value === THIS_SERVER && (
				<div className="t-reveal">
					<Notice>
						If this server is lost, these copies are lost with it. They only
						undo a mistake or a damaged database. They are not encrypted: anyone
						who can read the server's disk can read them.
					</Notice>
				</div>
			)}
			<Link
				to="/integrations/s3/new"
				className="justify-self-start text-sm text-muted-foreground hover:text-foreground hover:underline"
			>
				{offsite.length
					? "Add another destination"
					: "Add a destination outside this server"}
			</Link>
			<NobodyIsTold />
		</div>
	);
}

/** Turns the nightly copy of an existing instance on, or moves it off this server. */
export function BackupDialog({
	instance,
	onOpenChange,
}: {
	instance: LsdcInstance | null;
	onOpenChange: (open: boolean) => void;
}) {
	const [keyShown, setKeyShown] = useState(false);
	const guard = useKeyGuard(keyShown, (open) => {
		setKeyShown(false);
		onOpenChange(open);
	});
	const opener = useRef<string>(undefined);
	if (instance) opener.current = lsdcActionsId(instance.id);
	return (
		<Dialog open={instance !== null} onOpenChange={guard.onOpenChange}>
			<DialogContent
				className="sm:max-w-lg"
				onCloseAutoFocus={(e) => {
					// What opened it, a menu item or "Turn on", is gone by now.
					e.preventDefault();
					document.getElementById(opener.current ?? "")?.focus();
				}}
			>
				{instance && (
					<BackupForm
						key={instance.id}
						instance={instance}
						guard={guard}
						onKey={() => setKeyShown(true)}
					/>
				)}
			</DialogContent>
		</Dialog>
	);
}

function BackupForm({
	instance,
	guard,
	onKey,
}: {
	instance: LsdcInstance;
	guard: ReturnType<typeof useKeyGuard>;
	onKey: () => void;
}) {
	const onDone = guard.leave;
	const { data } = useQuery(destinationsQuery);
	const [picked, setPicked] = useState<string>();
	const [saved, setSaved] = useState<{
		id: string;
		s3DestinationId: string;
		key: string;
	}>();
	// The list refreshes under the open dialog: what it does was decided when it opened.
	const [moving] = useState(instance.backup);
	const first = offsiteDestinations(data)[0]?.id;
	const value = picked ?? first ?? (moving ? "" : THIS_SERVER);
	const save = useLsdcMutation(async () => {
		if (moving) {
			const p = await backupsApi.backups.updatePolicy(moving.policyId, {
				s3DestinationId: value,
				retention: { count: 14 },
				encrypt: true,
			});
			return { id: p.id, key: p.encryptionKey };
		}
		const r = await lsdcApi.backUp(instance.id, {
			destinationId: value === THIS_SERVER ? null : value,
			timezone: browserTimezone(),
		});
		return { id: r.instance.backup?.policyId ?? "", key: r.backupKey };
	});
	const name = instance.customer ?? instance.name;

	if (saved)
		return (
			<>
				<DialogHeader>
					<DialogTitle>Save the backup key</DialogTitle>
					<DialogDescription>
						{name} is copied every night from now on, encrypted with this key.
					</DialogDescription>
				</DialogHeader>
				<BackupKeyReveal policy={saved} encryptionKey={saved.key} />
				<KeyFooter guard={guard} onSaved={onDone} />
			</>
		);
	return (
		<>
			<DialogHeader>
				<DialogTitle>
					{moving ? `Copy ${name} off this server` : `Back up ${name}`}
				</DialogTitle>
				<DialogDescription className="text-pretty">
					{moving
						? "The next copies go to the destination you choose. Those already on this server stay there and can still be restored."
						: "A copy of its database and files every night, while it keeps running. Nothing in the instance changes."}
				</DialogDescription>
			</DialogHeader>
			<BackupDestinationChoice
				value={value}
				onChange={setPicked}
				allowServer={!moving}
			/>
			{save.error && (
				<p className="text-sm text-bad-text" role="alert">
					{save.error.message}
				</p>
			)}
			<DialogFooter>
				<Button
					type="button"
					variant="ghost"
					disabled={save.isPending}
					onClick={onDone}
				>
					Cancel
				</Button>
				<Button
					disabled={!data || !value || save.isPending}
					onClick={() =>
						save.mutate(undefined, {
							onSuccess: ({ id, key }) => {
								if (!key) return onDone();
								setSaved({ id, s3DestinationId: value, key });
								onKey();
							},
						})
					}
				>
					{save.isPending && <Loader2 className="animate-spin" />}
					{moving ? "Copy off this server" : "Turn on nightly backup"}
				</Button>
			</DialogFooter>
		</>
	);
}
