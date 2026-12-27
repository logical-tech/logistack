import type { RestoreHold } from "@logistack/contracts";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { TriangleAlert } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Button } from "@/components/ui/button";
import { api } from "@/lib/api";
import type { ServiceId } from "@/lib/api/types";

/** Why a restore keeps a service off, and the two ways out of it. Nothing while no restore does. */
export function RestoreHoldNotice({
	serviceId,
	name,
	hold,
}: {
	serviceId: string;
	name: string;
	hold: RestoreHold | null;
}) {
	const [starting, setStarting] = useState(false);
	const qc = useQueryClient();
	const start = useMutation({
		mutationFn: () => api.serviceOps.start(serviceId as ServiceId),
		onSuccess: () => {
			toast.success(`Starting ${name}`, {
				description: "LogiStack puts its data in order first.",
			});
			return Promise.all(
				["services", "backups", "lsdc"].map((key) =>
					qc.invalidateQueries({ queryKey: [key] }),
				),
			);
		},
		onError: (e) =>
			toast.error("Couldn't start", { description: (e as Error).message }),
	});
	if (!hold) return null;
	if (hold.running)
		return (
			<p
				role="status"
				className="rounded-lg bg-muted/60 px-3 py-2.5 text-sm text-pretty dark:bg-muted/40"
			>
				<span className="font-medium">{name} is off during a restore.</span> It
				starts when the restore ends. Deployments wait until then.
			</p>
		);
	return (
		<div
			role="alert"
			className="flex items-start gap-2 rounded-lg bg-bad/10 px-3 py-2.5 text-sm text-pretty"
		>
			<TriangleAlert
				className="mt-0.5 size-4 shrink-0 text-bad-text"
				aria-hidden
			/>
			<div className="grid min-w-0 gap-2">
				<p>
					<span className="font-medium text-bad-text">
						{name} is off: a restore did not finish.
					</span>{" "}
					Its volume still holds the data from before, or all of the restored
					data if that part was over. Backups of it are on hold, so no older
					copy is deleted.
				</p>
				{hold.error && (
					<p className="break-words text-muted-foreground">{hold.error}</p>
				)}
				<div className="flex flex-wrap gap-2">
					<Button size="sm" asChild>
						{hold.sourceRunId ? (
							<Link
								to="/backups/$serviceId/restore"
								params={{ serviceId }}
								search={{ run: hold.sourceRunId }}
							>
								Restore again
							</Link>
						) : (
							<Link to="/backups/$serviceId" params={{ serviceId }}>
								Choose another backup
							</Link>
						)}
					</Button>
					<Button size="sm" variant="outline" onClick={() => setStarting(true)}>
						Start with its current data
					</Button>
				</div>
			</div>
			<ConfirmDialog
				open={starting}
				onOpenChange={setStarting}
				title={`Start ${name} with its current data?`}
				description="LogiStack first finishes the restore if all the data had been written, and undoes it otherwise. The service then starts on one complete set of data, and the backup run says which."
				confirmLabel="Start"
				destructive={false}
				pending={start.isPending}
				onConfirm={() =>
					start.mutate(undefined, { onSuccess: () => setStarting(false) })
				}
			/>
		</div>
	);
}
