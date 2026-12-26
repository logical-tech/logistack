import { deployment, project } from "@logistack/db";
import { getTableColumns } from "drizzle-orm";

// What the API answers with: the fields `Project` and `Deployment` declare in openapi.ts.
const { previewSettingsEncrypted: _p, ...projectColumns } =
	getTableColumns(project);
const { specSnapshotEncrypted: _d, ...deploymentColumns } =
	getTableColumns(deployment);

export { deploymentColumns, projectColumns };
