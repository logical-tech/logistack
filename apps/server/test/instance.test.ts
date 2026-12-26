import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	setSystemTime,
	test,
} from "bun:test";
import {
	incident,
	instanceSettings,
	instanceUpdate,
	maintenanceWindow,
	monitor,
	statusPage,
	user,
} from "@logistack/db";
import { eq } from "drizzle-orm";
import { signSponsorKey } from "../../../sponsors/src/key.ts";
import { resetStatusHosts } from "../src/status-pages.ts";
import { hasDocker, outside, startWorld, type World } from "./harness.ts";

describe.skipIf(!hasDocker)("the instance", () => {
	let w: World;
	beforeAll(async () => {
		w = await startWorld({ env: { LOGISTACK_VERSION: "1.4.0" } });
	}, 60_000);
	afterEach(() => void setSystemTime());
	afterAll(() => w?.close());

	test("the status offers the newest build of the chosen channel, asking GitHub once", async () => {
		// The check is cached per process, maybe by another file.
		setSystemTime(Date.now() + 2 * 3_600_000);
		let asked = 0;
		const release = (version: string, body = "- fix") => ({
			tag_name: `v${version}`,
			name: `v${version}`,
			body,
			html_url: `https://github.com/logical-tech/logistack/releases/tag/v${version}`,
			published_at: "2026-11-01T10:00:00Z",
			draft: false,
			prerelease: version.includes("-"),
		});
		outside.set("api.github.com", () => {
			asked++;
			return Response.json([
				release("1.6.1-nightly.9"),
				release("1.5.0", "## Breaking changes\n\n- drop v0\n\n## Fixes\n\n- x"),
				release("1.6.0"),
				release("1.6.1-beta.4"),
				release("1.3.0"),
			]);
		});
		const status = (query = "") =>
			w.ok("owner", "GET", `/instance/update${query}`);
		expect((await w.ok("viewer", "GET", "/version")).version).toBe("1.4.0");
		const first = await status();
		expect(first).toMatchObject({
			current: { version: "1.4.0" },
			latest: { version: "1.6.0" },
			updateAvailable: true,
			autoCheck: true,
			channel: "stable",
		});
		expect(
			first.changelog.map((e: Record<string, unknown>) => [
				e.version,
				e.breaking,
			]),
		).toEqual([
			["1.6.0", null],
			["1.5.0", "- drop v0"],
		]);
		await status();
		await status("?refresh=true");
		expect(asked).toBe(1);
		for (const [channel, version] of [
			["nightly", "1.6.1-nightly.9"],
			["beta", "1.6.1-beta.4"],
			["stable", "1.6.0"],
		] as const) {
			await w.ok("owner", "PUT", "/instance/update/channel", { channel });
			expect(await status()).toMatchObject({ channel, latest: { version } });
			// The release before this one reads the older column.
			const [row] = await w.db.select().from(instanceSettings);
			expect(row?.betaUpdates).toBe(channel !== "stable");
		}
		// The switch older clients still use.
		for (const enabled of [true, false]) {
			await w.ok("owner", "PUT", "/instance/update/beta", { enabled });
			expect((await status()).channel).toBe(enabled ? "beta" : "stable");
		}
		await w.ok("owner", "PUT", "/instance/update/auto-check", {
			enabled: false,
		});
		expect((await status()).autoCheck).toBe(false);
		outside.delete("api.github.com");
	});

	test("updates only move forward, to a release, one at a time", async () => {
		const update = (version: string) =>
			w.as("owner", "POST", "/instance/update", { version });
		for (const [version, status] of [
			["latest", 400],
			["1.5.0; reboot", 400],
			["1.4.0", 409],
			["1.3.9", 409],
		] as const)
			expect([version, (await update(version)).status]).toEqual([
				version,
				status,
			]);
		expect(await w.db.$count(instanceUpdate)).toBe(0);
		const both = await Promise.all([update("v1.5.0"), update("v1.5.0")]);
		expect(both.map((r) => r.status).sort()).toEqual([202, 409]);
		expect(await w.db.select().from(instanceUpdate)).toMatchObject([
			{
				fromVersion: "1.4.0",
				toVersion: "1.5.0",
				state: "queued",
				requestedBy: "user-owner",
			},
		]);
		const [row] = (
			await w.ok(
				"owner",
				"GET",
				"/audit-log?action=instance.upgrade&outcome=success",
			)
		).items;
		expect(row.diff).toEqual({ from: "1.4.0", to: "1.5.0" });
		expect((await update("1.6.0")).status).toBe(409);
		await w.db.update(instanceUpdate).set({ state: "failed" });
		expect((await update("1.6.0")).status).toBe(202);
	});

	test("instance admins are verified people, and there is always one", async () => {
		const add = (email: string) =>
			w.as("owner", "POST", "/instance/admins", { email });
		expect((await add("nobody@example.com")).status).toBe(404);
		await w.db
			.update(user)
			.set({ emailVerified: false })
			.where(eq(user.id, "user-viewer"));
		expect((await add("viewer@example.com")).status).toBe(409);
		expect((await add("Admin@example.com")).status).toBe(200);
		const remove = (who: "owner" | "admin", id: string) =>
			w.as(who, "DELETE", `/instance/admins/${id}`);
		const both = await Promise.all([
			remove("owner", "user-admin"),
			remove("admin", "user-owner"),
		]);
		expect(both.filter((r) => r.status === 200)).toHaveLength(1);
		const left = await w.db.select().from(user).where(eq(user.role, "admin"));
		expect(left).toHaveLength(1);
		const last = left[0]?.id === "user-owner" ? "owner" : "admin";
		expect((await remove(last, `user-${last}`)).status).toBe(409);
		await w.db
			.update(user)
			.set({ role: "admin" })
			.where(eq(user.id, "user-owner"));
	});

	test("only a sponsor key signed by the project counts", async () => {
		const pair = (await crypto.subtle.generateKey("Ed25519", true, [
			"sign",
			"verify",
		])) as CryptoKeyPair;
		const now = Math.floor(Date.now() / 1000);
		const forged = await signSponsorKey(
			{
				v: 1,
				sub: "sub_x",
				kind: "monthly",
				amount: 15,
				currency: "eur",
				iat: now,
				exp: now + 86_400,
			},
			Buffer.from(
				await crypto.subtle.exportKey("pkcs8", pair.privateKey),
			).toString("base64url"),
		);
		for (const [key, why] of [
			["not-a-key", "isn't a sponsor key"],
			[forged, "wasn't signed by LogiStack"],
		] as const) {
			const r = await w.as("owner", "PUT", "/instance/sponsor", { key });
			expect([r.status, r.json.error.message]).toEqual([
				400,
				expect.stringContaining(why),
			]);
		}
		// Nor does one that reached the database some other way.
		await w.db.update(instanceSettings).set({ sponsorKey: forged });
		expect((await w.ok("owner", "GET", "/instance/sponsor")).state).toBe(
			"none",
		);
	});

	describe("public status pages", () => {
		const get = (path: string, host = "ls.example.com", method = "GET") =>
			w.call(method, path, { headers: { host } });
		beforeAll(async () => {
			await w.db.insert(monitor).values(
				["listed", "private"].map((id) => ({
					id,
					organizationId: w.A,
					name: `${id} internal name`,
					kind: "http" as const,
					config: {
						kind: "http" as const,
						http: { url: `https://${id}.internal.example/health` },
					} as never,
					status: "up" as const,
				})),
			);
			await w.ok("owner", "POST", "/status-pages", {
				title: "Acme status",
				slug: "acme",
				hostname: "status.example.org",
				sections: [
					{
						name: "Shop",
						monitors: [{ monitorId: "listed", label: "Checkout" }],
					},
				],
			});
			const hour = 3_600_000;
			for (const [org, id] of [
				[w.A, "listed"],
				[w.A, "private"],
				[w.B, "listed"],
			] as const) {
				const own = org === w.A && id === "listed";
				const title = own ? "Card payments" : "private matter";
				await w.db.insert(incident).values({
					organizationId: org,
					title: `${title} fail`,
					status: "investigating",
					monitorIds: [id],
				});
				await w.db.insert(maintenanceWindow).values({
					organizationId: org,
					title: `${title} upgrade`,
					monitorIds: [id],
					startsAt: new Date(Date.now() - hour),
					endsAt: new Date(Date.now() + hour),
				});
			}
			resetStatusHosts();
		});

		test("show the listed monitors under their label and nothing else", async () => {
			for (const path of ["/status/acme", "/status/acme/summary.json"]) {
				const { status, text } = await get(path);
				expect(status).toBe(200);
				expect(text).toContain("Checkout");
				for (const secret of ["internal", "private", w.A])
					expect(text).not.toContain(secret);
			}
			expect((await get("/status/acme")).text).toContain(
				"Card payments upgrade",
			);
			const { monitors, incidents } = (await get("/status/acme/summary.json"))
				.json;
			expect(monitors).toMatchObject([{ id: "listed", name: "Checkout" }]);
			expect(incidents).toMatchObject([{ title: "Card payments fail" }]);
			expect((await get("/status/acme/badge/listed.svg")).status).toBe(200);
			const hidden = await get("/status/acme/badge/private.svg");
			const unknown = await get("/status/acme/badge/nope.svg");
			expect(hidden.status).toBe(404);
			expect(hidden.text).toBe(unknown.text);
		});

		test("a page's own hostname serves the page, never the API or the dashboard", async () => {
			const host = "status.example.org";
			for (const path of ["/", "/summary.json"])
				expect((await get(path, host)).text).toContain("Checkout");
			expect((await get("/badge/listed.svg", host)).status).toBe(200);
			for (const path of ["/api/version", "/api/auth/ok", "/login", "/mcp"])
				expect([path, (await get(path, host)).status]).toEqual([path, 404]);
			expect((await get("/api/setup", host, "POST")).status).toBe(405);
		});

		test("list monitors of the organization only, and disappear once unpublished", async () => {
			const foreign = await w.as("outsider", "POST", "/status-pages", {
				title: "Rival",
				slug: "rival",
				sections: [{ name: "", monitors: [{ monitorId: "listed" }] }],
			});
			expect(foreign.status).toBe(400);
			await w.db.update(statusPage).set({ published: false });
			resetStatusHosts();
			for (const path of ["", "/summary.json", "/badge/listed.svg"])
				expect((await get(`/status/acme${path}`)).status).toBe(404);
		});
	});
});
