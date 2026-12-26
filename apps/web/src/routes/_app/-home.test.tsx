import { expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterContextProvider,
} from "@tanstack/react-router";
import { renderToStaticMarkup } from "react-dom/server";
import { nodesQuery } from "@/lib/api/monitoring";
import { overviewQuery } from "@/lib/api/overview";
import { projectsQuery } from "@/lib/api/projects";
import type { Overview } from "@/lib/api/types";
import { Route } from "./index";

const Home = Route.options.component as () => React.ReactNode;

function home(unchecked: Overview["unchecked"]) {
	const client = new QueryClient();
	client.setQueryData(nodesQuery.queryKey, []);
	client.setQueryData(projectsQuery.queryKey, []);
	client.setQueryData(overviewQuery.queryKey, {
		projectCount: 0,
		servicesByStatus: {
			running: 0,
			starting: 0,
			unhealthy: 0,
			failed: 0,
			stopped: 0,
			unknown: 0,
		},
		recentDeployments: [],
		faults: [],
		unchecked,
	} as unknown as Overview);
	return renderToStaticMarkup(
		<QueryClientProvider client={client}>
			<RouterContextProvider
				router={createRouter({
					routeTree: createRootRoute(),
					history: createMemoryHistory(),
				})}
			>
				<Home />
			</RouterContextProvider>
		</QueryClientProvider>,
	);
}

test("Home says all is well only when every check answered", () => {
	expect(home([])).toContain("Nothing needs you right now");
	const partial = home(["certificates"]);
	expect(partial).not.toContain("Nothing needs you right now");
	expect(partial).toContain("Not checked: automatic certificates");
});
