import {
	type QueryClient,
	queryOptions,
	useQueryClient,
} from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { ApiError } from "./api";
import { auth } from "./auth";

/**
 * Who is signed in, for the app shell's redirect only: the server checks every request itself.
 * Kept for a minute because the router asks on every navigation and every hovered link.
 */
export const sessionQuery = queryOptions({
	queryKey: ["session"],
	queryFn: () => auth.getSession(),
	staleTime: (query) => (query.state.data ? 60_000 : 0),
});

/** After an API call answered 401: asks the server whether the session on record is over. */
export async function sessionEnded(queryClient: QueryClient, err: unknown) {
	if (!(err instanceof ApiError) || err.status !== 401) return false;
	if (!queryClient.getQueryData(sessionQuery.queryKey)) return false;
	return !(await queryClient.fetchQuery({ ...sessionQuery, staleTime: 0 }));
}

/** Signs out, opens the sign-in page and forgets everything loaded for this person. */
export function useSignOut() {
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	return async (redirect?: string) => {
		await auth.signOut();
		await navigate({ to: "/sign-in", search: { redirect } });
		// Only what the sign-in page does not use: it is loading its own data by now.
		queryClient.removeQueries({ type: "inactive" });
	};
}
