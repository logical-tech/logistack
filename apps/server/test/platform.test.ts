import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createRoute, z } from "@hono/zod-openapi";
import { deployment } from "@logistack/db";
import { eq } from "drizzle-orm";
import { createBus } from "../../worker/src/bus.ts";
import { assertMutationsAudited } from "../src/audit.ts";
import { router } from "../src/openapi.ts";
import { followDeploymentLog, type StreamMessage } from "../src/streams.ts";
import { hasDocker, startWorld, type Who, type World } from "./harness.ts";

describe.skipIf(!hasDocker)("the API as a whole", () => {
	let w: World;
	let dist: string;
	beforeAll(async () => {
		dist = await mkdtemp(`${tmpdir()}/ls-dist-`);
		await Bun.write(`${dist}/index.html`, "<title>shell</title>");
		await Bun.write(`${dist}/app.js`, "console.log(1)");
		w = await startWorld({ env: { WEB_DIST_DIR: dist } });
	}, 60_000);
	afterAll(async () => {
		await w?.close();
		await rm(dist, { recursive: true, force: true });
	});

	test("serves the dashboard for any page, never in place of an API answer", async () => {
		for (const path of ["/", "/projects/prj_x?env=1"])
			expect((await w.call("GET", path)).text).toContain("shell");
		expect((await w.call("GET", "/app.js")).text).toBe("console.log(1)");
		const missing = await w.call("GET", "/api/nope");
		expect([missing.status, missing.json.error.code]).toEqual([
			404,
			"not_found",
		]);
		expect((await w.call("GET", "/../package.json")).text).toContain("shell");
		for (const path of ["/", "/api/health"]) {
			const { headers } = await w.call("GET", path);
			expect(headers.get("x-content-type-options")).toBe("nosniff");
			expect(headers.get("x-frame-options")).toBe("SAMEORIGIN");
		}
	});

	test("describes itself, and answers for its database and Redis", async () => {
		expect((await w.call("GET", "/api/health")).json).toEqual({
			status: "ok",
			db: true,
			redis: true,
		});
		const doc = (await w.call("GET", "/api/openapi.json")).json;
		expect(doc.openapi).toBe("3.1.0");
		expect(doc.paths).toHaveProperty(["/api/services/{id}/deploy", "post"]);
		expect((await w.call("GET", "/api/docs")).status).toBe(200);
	});

	test("nothing unsafe is looked up on the way to a new service", async () => {
		const check = (repository: string) =>
			w.ok("owner", "POST", "/services/check-source", {
				type: "git",
				repository,
				branch: "main",
				path: "/",
			});
		for (const repository of [
			"file:///etc",
			"http://127.0.0.1:2019/x.git",
			"--upload-pack=touch /tmp/x",
		])
			expect(await check(repository)).toMatchObject({ ok: false });
	});

	test("does not start with a changing route that leaves no audit row", () => {
		const rogue = router().openapi(
			createRoute({
				method: "post",
				path: "/rogue",
				responses: {
					200: {
						description: "ok",
						content: { "application/json": { schema: z.object({}) } },
					},
				},
			}),
			(c) => c.json({}, 200),
		);
		expect(() =>
			assertMutationsAudited(router().route("/api", rogue) as never),
		).toThrow("POST /api/rogue");
		expect(() => assertMutationsAudited(w.app as never)).not.toThrow();
	});

	test("folders nest two levels deep, and one that holds something is not deleted", async () => {
		const create = async (name: string, parentId?: string) =>
			w.as("owner", "POST", "/folders", { name, parentId });
		const a = (await create("A")).json.id;
		const b = (await create("B", a)).json.id;
		const d = (await create("D")).json.id;
		expect((await create("C", b)).status).toBe(400);
		const move = (id: string, parentId: string | null) =>
			w.as("owner", "PATCH", `/folders/${id}`, { parentId });
		expect((await move(a, d)).status).toBe(400);
		expect((await move(b, b)).status).toBe(400);
		expect((await move(b, d)).status).toBe(200);
		const tree = await w.ok("viewer", "GET", "/folders");
		const under = (id: string) =>
			tree
				.find((f: { id: string }) => f.id === id)
				.children.map((f: { id: string }) => f.id);
		expect([under(a), under(d)]).toEqual([[], [b]]);
	});

	test("the audit log is read page by page and exported with the same filters, without formulas", async () => {
		await w.ok("owner", "POST", "/folders", { name: "=HYPERLINK(1)" });
		await w.call("POST", "/api/folders", {
			body: { name: "Seen" },
			headers: { ...w.headers.owner, "user-agent": "=cmd()" },
		});
		await w.as("viewer", "POST", "/folders", { name: "No" });
		const all = (await w.ok("owner", "GET", "/audit-log?limit=100")).items;
		const paged: string[] = [];
		let cursor = "";
		do {
			const p = await w.ok("owner", "GET", `/audit-log?limit=3${cursor}`);
			expect(p.items.length).toBeLessThanOrEqual(3);
			paged.push(...p.items.map((e: { id: string }) => e.id));
			cursor = p.nextCursor && `&cursor=${encodeURIComponent(p.nextCursor)}`;
		} while (cursor);
		expect(paged).toEqual(all.map((e: { id: string }) => e.id));

		const denied = "action=folder.create&outcome=denied";
		const list = (await w.ok("owner", "GET", `/audit-log?${denied}`)).items;
		const json = await w.ok(
			"owner",
			"GET",
			`/audit-log/export?format=json&${denied}`,
		);
		expect([list.length, json.length]).toEqual([1, 1]);
		expect(json[0]).toMatchObject({
			actorId: "user-viewer",
			outcome: "denied",
		});
		const csv = await w.as(
			"owner",
			"GET",
			"/audit-log/export?format=csv&action=folder.create",
		);
		expect(csv.headers.get("content-disposition")).toContain("attachment");
		expect(csv.text).toContain(`"'=cmd()"`);
		expect(csv.text).not.toContain(`"=cmd()"`);

		// Another organization's log holds its own rows only.
		await w.ok("outsider", "POST", "/folders", { name: "Theirs" });
		const theirs = await Promise.all(
			["", "/export?format=json", "/export?format=csv", "/facets"].map(
				async (path) =>
					(await w.as("outsider", "GET", `/audit-log${path}`)).text,
			),
		);
		expect(theirs[0]).toContain("Theirs");
		for (const text of theirs) {
			expect(text).toContain("user-outsider");
			expect(text).not.toContain("user-owner");
		}
	});

	test("a service's variables come from every level above it, the nearest one winning, secrets masked", async () => {
		const shared = (
			scope: string,
			scopeId: string,
			key: string,
			value: string,
		) =>
			w.ok("owner", "POST", "/env-vars", {
				scope,
				scopeId,
				key,
				value,
				isSecret: key === "DATABASE_URL",
				isBuildTime: false,
			});
		await shared("organization", w.A, "LOG_LEVEL", "info");
		await shared("environment", w.shop.env, "LOG_LEVEL", "warn");
		await shared("project", w.shop.id, "DATABASE_URL", "postgres://project");
		await shared("project", w.internal.id, "LOG_LEVEL", "elsewhere");
		await w.ok("owner", "PUT", `/services/${w.web}/env-vars`, {
			variables: [
				{ key: "PORT", value: "80", isSecret: false, isBuildTime: false },
				{ key: "DATABASE_URL", value: "x", isSecret: true, isBuildTime: false },
			],
		});
		const view = async (who: "owner" | "viewer") =>
			(await w.ok(who, "GET", `/services/${w.web}/env-vars`)).map(
				(v: Record<string, unknown>) =>
					[v.scope, v.key, v.value, v.overridden].join(" "),
			);
		expect((await view("viewer")).sort()).toEqual([
			"environment LOG_LEVEL warn false",
			"organization LOG_LEVEL info true",
			"project DATABASE_URL  true",
			"service DATABASE_URL  false",
			"service PORT 80 false",
		]);
		expect(await view("owner")).toContain(
			"project DATABASE_URL postgres://project true",
		);
	});

	test("a variable LogiStack sets itself cannot be spoofed", async () => {
		const spoof = {
			key: "LOGISTACK_URL",
			value: "https://spoofed.example.com",
			isSecret: false,
			isBuildTime: false,
		};
		for (const [method, path, body] of [
			["POST", "/env-vars", { scope: "project", scopeId: w.shop.id, ...spoof }],
			["PUT", `/services/${w.api}/env-vars`, { variables: [spoof] }],
		] as const)
			expect([path, (await w.as("owner", method, path, body)).status]).toEqual([
				path,
				422,
			]);
	});

	test("a deployment's log replays what is stored, then follows, without gaps or repeats, and ends with it", async () => {
		const { id } = await w.ok("owner", "POST", `/services/${w.api}/deploy`);
		const worker = await createBus(w.config.REDIS_URL);
		for (const n of [0, 1, 2]) await worker.publishLog(id, `line ${n}`);
		const got: StreamMessage[] = [];
		const stop = await followDeploymentLog(w.deps, id, "log", (m) =>
			got.push(m),
		);
		for (const n of [3, 4]) await worker.publishLog(id, `line ${n}`);
		worker.close();
		for (let i = 0; i < 200 && got.length < 5; i++) await Bun.sleep(10);
		stop();
		expect(got.map((m) => (m.type === "line" ? m.line : m.type))).toEqual(
			[0, 1, 2, 3, 4].map((n) => `line ${n}`),
		);
		await w.db
			.update(deployment)
			.set({ status: "failed" })
			.where(eq(deployment.id, id));
		const after: StreamMessage[] = [];
		await followDeploymentLog(w.deps, id, "log", (m) => after.push(m));
		expect(after.filter((m) => m.type === "line")).toHaveLength(5);
		expect(after.at(-1)).toMatchObject({ type: "end", reason: "failed" });
	});

	test("the organization's name and logo change together with an audit row that leaves the picture out", async () => {
		const patch = (body: object) =>
			w.as("admin", "PATCH", "/organization", body);
		const logo = "data:image/png;base64,iVBORw0KGgo=";
		expect((await patch({ name: "Acme Inc", logo })).json).toMatchObject({
			name: "Acme Inc",
			logo,
		});
		const [row] = (
			await w.ok("owner", "GET", "/audit-log?action=organization.update")
		).items;
		expect(row.diff).toMatchObject({ after: { name: "Acme Inc" } });
		expect(JSON.stringify(row)).not.toContain("base64");
		for (const bad of [
			`data:image/svg+xml;base64,${btoa("<svg/>")}`,
			`data:image/png;base64,${"A".repeat(200_000)}`,
			"https://tracker.example.com/pixel.png",
		])
			expect((await patch({ logo: bad })).status).toBe(400);
		expect((await patch({ logo: null })).json).toMatchObject({
			name: "Acme Inc",
			logo: null,
		});
		expect((await w.ok("outsider", "GET", "/organization")).name).toBe("Rival");
	});

	test("the dashboard shows each person the halves they can use", async () => {
		const surfaces = async (who: Who | Record<string, string>) =>
			(await w.ok(who, "GET", "/me")).surfaces;
		expect({
			owner: await surfaces("owner"),
			viewer: await surfaces("viewer"),
			guest: await surfaces("guest"),
			narrowed: await surfaces(
				await w.key("owner", [
					{ role: "guest", kind: "project", id: w.shop.id },
				]),
			),
		}).toEqual({
			owner: ["ops", "work"],
			viewer: ["ops", "work"],
			guest: ["work"],
			narrowed: ["work"],
		});
	});
});
