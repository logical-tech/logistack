import { expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { serviceBackupsQuery } from "@/lib/api/backups";
import { LostKeysWarning } from "./lost-keys-warning";

test("deleting warns only when some service in it has encrypted backups", () => {
	const qc = new QueryClient();
	const backups = (id: string, ...locked: boolean[]) =>
		qc.setQueryData(serviceBackupsQuery(id).queryKey, {
			policies: locked.map((hasEncryptedBackup) => ({ hasEncryptedBackup })),
			volumes: [],
			runs: [],
		} as never);
	backups("plain", false);
	backups("locked", false, true);
	const warning = (...ids: string[]) =>
		renderToStaticMarkup(
			<QueryClientProvider client={qc}>
				<LostKeysWarning serviceIds={ids} />
			</QueryClientProvider>,
		);
	expect(warning("plain", "unread")).toBe("");
	expect(warning("plain", "locked")).toContain("encrypted backups goes too");
});
