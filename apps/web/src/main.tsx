import "./styles/index.css";
import {
	MutationCache,
	QueryCache,
	QueryClient,
	QueryClientProvider,
} from "@tanstack/react-query";
import { createRouter, RouterProvider } from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { LoadError } from "@/components/load-error";
import { Toaster } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ApiError } from "./lib/api";
import { sessionEnded } from "./lib/session";
import { ENROL_PATH, isTwoFactorRequired } from "./lib/two-factor-gate";
import { routeTree } from "./routeTree.gen";

// The organization's two-factor deadline passed mid-session: every API call now fails the same way.
function onApiError(err: unknown) {
	void sessionEnded(queryClient, err).then(async (ended) => {
		if (!ended) return;
		await router.invalidate(); // the app shell sends them to sign in
		queryClient.removeQueries({ type: "inactive" }); // the next person must not see this one's data
	});
	if (!isTwoFactorRequired(err)) return;
	void queryClient.invalidateQueries({ queryKey: ["me"] });
	if (router.state.location.pathname !== ENROL_PATH)
		void router.navigate({ to: ENROL_PATH });
}

const queryClient = new QueryClient({
	queryCache: new QueryCache({ onError: onApiError }),
	mutationCache: new MutationCache({ onError: onApiError }),
	defaultOptions: {
		queries: {
			staleTime: 10_000,
			retry: (count, err) =>
				count < 1 &&
				!isTwoFactorRequired(err) &&
				!(err instanceof ApiError && err.status === 401),
			refetchOnWindowFocus: true,
		},
	},
});

const router = createRouter({
	routeTree,
	context: { queryClient },
	defaultPreload: "intent",
	defaultPreloadStaleTime: 0,
	scrollRestoration: true,
	defaultErrorComponent: LoadError,
});

declare module "@tanstack/react-router" {
	interface Register {
		router: typeof router;
	}
}

const root = document.getElementById("root");
if (!root) throw new Error("#root missing from index.html");

createRoot(root).render(
	<StrictMode>
		<QueryClientProvider client={queryClient}>
			<TooltipProvider delayDuration={400}>
				<RouterProvider router={router} />
				<Toaster position="bottom-right" />
			</TooltipProvider>
		</QueryClientProvider>
	</StrictMode>,
);
