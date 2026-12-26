import { useQueries } from "@tanstack/react-query";
import { TriangleAlert } from "lucide-react";
import { serviceBackupsQuery } from "@/lib/api/backups";

/** For the dialogs that delete services: their backup policies go too, and with them the keys. */
export function LostKeysWarning({ serviceIds }: { serviceIds: string[] }) {
	const locked = useQueries({
		queries: serviceIds.map((id) => serviceBackupsQuery(id)),
		combine: (all) =>
			all.some((q) => q.data?.policies.some((p) => p.hasEncryptedBackup)),
	});
	if (!locked) return null;
	return (
		<div
			role="alert"
			className="flex items-start gap-3 rounded-lg bg-warn/10 px-3.5 py-3 text-sm"
		>
			<TriangleAlert
				className="mt-0.5 size-4 shrink-0 text-warn-text"
				aria-hidden
			/>
			<p className="text-pretty">
				<span className="font-medium">
					The key to its encrypted backups goes too.
				</span>{" "}
				<span className="text-muted-foreground">
					The backups stay at their destination, but only the key you saved when
					you turned encryption on will open them. Without it, restore what you
					need before you delete.
				</span>
			</p>
		</div>
	);
}
