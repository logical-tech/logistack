import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { encrypt } from "@logistack/core";
import {
	deployment,
	monitoringSettings,
	node,
	registry,
	registryRetention,
} from "@logistack/db";
import { BlockedHostError, pinnedFetch } from "@logistack/providers";
import { eq } from "drizzle-orm";
import { runCleanup } from "../src/cleanup.ts";
import { pruneImages, registryApi } from "../src/retention.ts";
import {
	hasDocker,
	id,
	type TestWorker,
	testWorker,
	webApp,
} from "./harness.ts";

describe.skipIf(!hasDocker)("registry retention", () => {
	let t: TestWorker;
	/** `repository` to tag to digest, as a distribution registry holds them. */
	const images: Record<string, Record<string, string>> = {};
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch(req) {
			const authorization = req.headers.get("authorization");
			if (new URL(req.url).pathname === "/token")
				return Response.json({
					token: authorization === `Basic ${btoa("u:p")}` ? "tok" : "bad",
				});
			if (authorization !== "Bearer tok")
				return new Response(null, {
					status: 401,
					headers: {
						"www-authenticate": `Bearer realm="http://${host}/token",service="r"`,
					},
				});
			const m = /^\/v2\/(.+)\/(tags|manifests)\/(.+)$/.exec(
				new URL(req.url).pathname,
			);
			const tags = images[m?.[1] ?? ""] ?? {};
			const ref = m?.[3] ?? "";
			if (m?.[2] === "tags") return Response.json({ tags: Object.keys(tags) });
			if (req.method === "HEAD")
				return new Response(null, {
					headers: { "docker-content-digest": tags[ref] ?? "" },
				});
			for (const [tag, digest] of Object.entries(tags))
				if (digest === ref) delete tags[tag];
			return new Response(null, { status: 202 });
		},
	});
	const host: string = `127.0.0.1:${server.port}`;

	beforeAll(async () => {
		t = await testWorker("ret");
	}, 60_000);
	afterAll(async () => {
		server.stop(true);
		await t?.stop();
	});

	test("deletes images past the limit, never the one that runs or one it cannot explain", async () => {
		const registryId = id(
			await t.db
				.insert(registry)
				.values({
					...{ organizationId: t.orgId, kind: "local" },
					...{ url: `http://${host}`, username: "u" },
					passwordEncrypted: await encrypt(t.ctx.masterKey, "p"),
				} as typeof registry.$inferInsert)
				.returning(),
		);
		await t.db.insert(registryRetention).values({ registryId, keepTags: 2 });
		const other = await t.addOrg("Other");

		const push = async (
			repo: string,
			environmentId: string,
			statuses: ("healthy" | "failed")[],
		) => {
			const serviceId = await t.addService(webApp(), { environmentId });
			const tags: string[] = [];
			for (const [i, status] of statuses.entries()) {
				const at = new Date(Date.now() - (statuses.length - i) * 60_000);
				const values = { serviceId, status, createdAt: at, trigger: "api" };
				const tag = id(
					await t.db
						.insert(deployment)
						.values(values as typeof deployment.$inferInsert)
						.returning(),
				);
				await t.db
					.update(deployment)
					.set({ imageRef: `${host}/${repo}:${tag}` })
					.where(eq(deployment.id, tag));
				images[repo] = { ...images[repo], [tag]: `sha256:${tag}` };
				tags.push(tag);
			}
			return tags;
		};
		const web = await push("acme/web", t.envId, [
			...(["healthy", "healthy", "healthy", "failed", "failed"] as const),
		]);
		const theirs = await push("other/web", other.envId, [
			...(["healthy", "healthy", "healthy"] as const),
		]);
		const repo = images["acme/web"] ?? {};
		repo.manual = "sha256:manual";
		// The first build is byte for byte the image that runs now.
		repo[web[0] ?? ""] = repo[web[2] ?? ""] ?? "";

		expect((await pruneImages(t.ctx)).deleted).toEqual([
			`${host}/acme/web:${web[1]}`,
		]);
		expect(Object.keys(repo).sort()).toEqual(
			[web[0], web[2], web[3], web[4], "manual"].sort() as string[],
		);
		expect(Object.keys(images["other/web"] ?? {})).toEqual(theirs);

		// With no setting of its own a registry keeps ten.
		await t.db.delete(registryRetention);
		const many = await push("acme/many", t.envId, Array(12).fill("healthy"));
		await pruneImages(t.ctx);
		expect(Object.keys(images["acme/many"] ?? {})).toEqual(many.slice(2));
	});

	test("the scheduled cleanup asks every ready node for what is configured, and survives a failing one", async () => {
		await t.db.insert(node).values(
			["good", "bad", "down"].map((name) => ({
				...{ organizationId: t.orgId, swarmNodeId: name, hostname: name },
				...{ address: "203.0.113.9", role: "worker" as const },
				status: name === "down" ? ("down" as const) : ("ready" as const),
			})),
		);
		await t.db
			.insert(monitoringSettings)
			.values({ cleanupTargets: ["images"], cleanupUntilHours: 48 });
		const asked: [string, object][] = [];
		// Never the real agent: its prune covers the whole machine.
		const nodes = {
			...t.ctx.nodes,
			disk: async (name: string, request: object) => {
				asked.push([name, request]);
				if (name === "bad") throw new Error("offline");
				return { report: [{ reclaimedBytes: 5 }, { reclaimedBytes: 7 }] };
			},
		} as unknown as TestWorker["ctx"]["nodes"];
		await runCleanup({ ...t.ctx, nodes });
		const request = { op: "prune", targets: ["images"], untilHours: 48 };
		expect(asked.sort()).toEqual([
			["bad", request],
			["good", request],
		]);
		const [saved] = await t.db.select().from(monitoringSettings);
		expect(
			saved?.lastCleanup?.nodes
				.map((n) => [n.hostname, n.reclaimedBytes, n.error])
				.sort(),
		).toEqual([
			["bad", 0, "offline"],
			["good", 12, null],
		]);
	});
});

describe("a registry address chosen by a user", () => {
	const creds = { username: "u", password: "p" };

	test("a private one is refused before connecting", async () => {
		const api = registryApi(
			"https://127.0.0.1:5000/v2",
			creds,
			pinnedFetch({ allowPrivateHosts: false }),
		);
		await expect(api("/x/tags/list", {}, "s")).rejects.toBeInstanceOf(
			BlockedHostError,
		);
	});

	test("its token service cannot be the control network, even with private hosts allowed", async () => {
		const guarded = pinnedFetch({ allowPrivateHosts: true });
		const realm = "https://10.247.0.4:2019/config/";
		const api = registryApi("https://reg.example/v2", creds, (url, init) =>
			url.startsWith("https://reg.example/")
				? Promise.resolve(
						new Response(null, {
							status: 401,
							headers: { "www-authenticate": `Bearer realm="${realm}"` },
						}),
					)
				: guarded(url, init),
		);
		await expect(api("/x/tags/list", {}, "s")).rejects.toThrow(
			"control network",
		);
	});
});
