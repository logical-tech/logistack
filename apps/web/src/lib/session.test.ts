import { afterEach, expect, spyOn, test } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { ApiError } from "./api";
import { auth } from "./auth";
import { sessionEnded, sessionQuery } from "./session";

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
