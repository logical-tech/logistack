import { createFileRoute } from "@tanstack/react-router";
import { ViewHost } from "@/components/work/view-host";
import { viewSearch } from "@/components/work/view-search";

export const Route = createFileRoute(
	"/_app/work/projects/$projectId/v/$viewId",
)({
	validateSearch: viewSearch,
	component: () => {
		const { projectId, viewId } = Route.useParams();
		return <ViewHost projectId={projectId} viewId={viewId} base="work" />;
	},
});
