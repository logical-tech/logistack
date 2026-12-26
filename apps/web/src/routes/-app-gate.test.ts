import { expect, spyOn, test } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { isRedirect } from "@tanstack/react-router";
import { api } from "@/lib/api";
import { instanceStatusQuery } from "@/lib/api/instance";
import { auth } from "@/lib/auth";

// The layout's theme reads the window as it loads; nothing here draws it.
const globals = globalThis as { window?: unknown };
globals.window = {
	matchMedia: () => ({ matches: false, addEventListener() {} }),
	addEventListener() {},
};
const { Route } = await import("./_app");
delete globals.window;

/** Where opening `href` leads while the profile request never answers. */
async function open(setupCompleted: boolean) {
	const queryClient = new QueryClient();
	queryClient.setQueryData(instanceStatusQuery.queryKey, {
		setupCompleted,
	} as never);
	return Promise.race([
		Promise.resolve(
			Route.options.beforeLoad?.({
				context: { queryClient },
				location: { href: "/projects?q=a", pathname: "/projects" },
			} as never),
		).catch((e: unknown) => (isRedirect(e) ? e.options : e)),
		Bun.sleep(200).then(() => "still waiting"),
	]);
}

test("a visitor reaches sign-in or setup while the profile request is pending", async () => {
	const me = spyOn(api.access, "me").mockReturnValue(new Promise(() => {}));
	const session = spyOn(auth, "getSession").mockResolvedValue(null);
	try {
		expect(await open(true)).toMatchObject({
			to: "/sign-in",
			search: { redirect: "/projects?q=a" },
		});
		expect(await open(false)).toMatchObject({ to: "/setup" });
		expect(me).toHaveBeenCalledTimes(2);
	} finally {
		me.mockRestore();
		session.mockRestore();
	}
});
