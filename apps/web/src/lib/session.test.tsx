import { afterEach, expect, spyOn, test } from "bun:test";
import {
	QueryClient,
	QueryClientProvider,
	QueryObserver,
} from "@tanstack/react-query";
import {
	createRootRoute,
	createRouter,
	RouterContextProvider,
} from "@tanstack/react-router";
import { renderToStaticMarkup } from "react-dom/server";
import { ApiError } from "./api";
import { auth } from "./auth";
import { sessionEnded, sessionQuery, useSignOut } from "./session";

const user = { id: "usr_1", name: "Olivia", email: "olivia@example.com" };
const getSession = spyOn(auth, "getSession");
afterEach(() => getSession.mockReset());

test("a session is asked for once, its absence every time", async () => {
	const qc = new QueryClient();
	getSession.mockResolvedValue(null);
	expect(await qc.fetchQuery(sessionQuery)).toBeNull();
	getSession.mockResolvedValue(user);
	expect(await qc.fetchQuery(sessionQuery)).toEqual(user);
	expect(await qc.fetchQuery(sessionQuery)).toEqual(user);
	expect(getSession).toHaveBeenCalledTimes(2);
});

test("a 401 asks the server again, and only a missing session ends it", async () => {
	const qc = new QueryClient();
	const unauthorized = new ApiError(401, "Unauthorized");
	// Nobody signed in, as on a public page: nothing to check.
	expect(await sessionEnded(qc, unauthorized)).toBe(false);
	expect(getSession).not.toHaveBeenCalled();

	getSession.mockResolvedValue(user);
	await qc.fetchQuery(sessionQuery);
	expect(await sessionEnded(qc, new ApiError(403, "Forbidden"))).toBe(false);
	expect(getSession).toHaveBeenCalledTimes(1);
	expect(await sessionEnded(qc, unauthorized)).toBe(false);

	getSession.mockResolvedValue(null);
	expect(await sessionEnded(qc, unauthorized)).toBe(true);
	expect(getSession).toHaveBeenCalledTimes(3);
});

let leave: ReturnType<typeof useSignOut>;
function SignOutProbe() {
	leave = useSignOut();
	return null;
}

test("signing out forgets this person's data and keeps what the sign-in page loads", async () => {
	const signOut = spyOn(auth, "signOut").mockResolvedValue();
	const qc = new QueryClient();
	let answerMe = (_: unknown) => {};
	let answerSso = (_: unknown) => {};
	const sso = new QueryObserver(qc, {
		queryKey: ["sso", "status"],
		queryFn: () => new Promise((resolve) => (answerSso = resolve)),
	});
	const router = createRouter({ routeTree: createRootRoute() });
	// Stands in for the sign-in page opening and asking for its own data.
	const navigate = spyOn(router, "navigate").mockImplementation(async () => {
		sso.subscribe(() => {});
	});
	renderToStaticMarkup(
		<QueryClientProvider client={qc}>
			<RouterContextProvider router={router}>
				<SignOutProbe />
			</RouterContextProvider>
		</QueryClientProvider>,
	);
	qc.setQueryData(sessionQuery.queryKey, user);
	qc.setQueryData(["projects"], ["secret"]);
	const me = qc
		.fetchQuery({
			queryKey: ["me"],
			queryFn: () => new Promise((resolve) => (answerMe = resolve)),
		})
		.catch(() => {});

	await leave();
	answerMe({ role: "owner" });
	answerSso({ configured: true });
	await me;
	await Bun.sleep(0);

	expect(signOut).toHaveBeenCalledTimes(1);
	expect(navigate.mock.calls[0]?.[0]).toMatchObject({ to: "/sign-in" });
	const left = qc.getQueryCache().getAll();
	expect(left.map((q) => q.queryKey)).toEqual([["sso", "status"]]);
	expect(sso.getCurrentResult().data).toEqual({ configured: true });
	signOut.mockRestore();
	sso.destroy();
});
