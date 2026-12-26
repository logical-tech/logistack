import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { gunzipSync } from "node:zlib";
import { Deployment, Project } from "../src/openapi.ts";
import {
	type Harness,
	hasDocker,
	owner,
	setupBody,
	startHarness,
} from "./harness.ts";

describe.skipIf(!hasDocker)("JSON compression", () => {
	let h: Harness;
	let cookie: string;
	const get = (path: string, headers: Record<string, string> = {}) =>
		h.app.request(path, { headers: { cookie, ...headers } });
	const send = async (method: string, path: string, body: unknown) => {
		const res = await h.call(method, path, { headers: { cookie }, body });
		expect(res.status).toBeLessThan(300);
		return res.json;
	};
	const gzip = { "accept-encoding": "gzip" };

	beforeAll(async () => {
		h = await startHarness({ area: "gzip", label: "gzip" });
		await h.call("POST", "/api/setup", { body: setupBody });
		cookie = await h.signIn(owner.email, owner.password);
	}, 120_000);
	afterAll(() => h?.close());

	test("only a client that accepts gzip gets it, with the same body", async () => {
		const plain = await get("/api/templates");
		expect(plain.headers.get("content-encoding")).toBeNull();
		const zipped = await get("/api/templates", gzip);
		expect(zipped.headers.get("content-encoding")).toBe("gzip");
		expect(zipped.headers.get("vary")).toContain("Accept-Encoding");
		expect(gunzipSync(await zipped.arrayBuffer()).toString()).toBe(
			await plain.text(),
		);
	});

	test("large lists are compressed, answers that can hold a secret never are", async () => {
		const project = await send("POST", "/api/projects", { name: "Shop" });
		const [environment] = await send(
			"GET",
			`/api/projects/${project.id}/environments`,
			undefined,
		);
		await send("POST", "/api/env-vars", {
			scope: "project",
			scopeId: project.id,
			key: "GREETING",
			value: "x".repeat(4096),
			isSecret: false,
			isBuildTime: false,
		});
		const encodings = async (paths: string[]) =>
			Object.fromEntries(
				await Promise.all(
					paths.map(async (path) => {
						const res = await get(path, gzip);
						expect(res.status, path).toBe(200);
						return [path, res.headers.get("content-encoding")] as const;
					}),
				),
			);
		const lists = ["/api/projects", "/api/work/projects", "/api/openapi.json"];
		expect(await encodings(lists)).toEqual(
			Object.fromEntries(lists.map((p) => [p, "gzip"])),
		);
		const sensitive = [
			`/api/env-vars?scope=project&scopeId=${project.id}`,
			`/api/environments/${environment.id}/services`,
			`/api/environments/${environment.id}/manifest`,
			"/api/auth/get-session",
			"/api/me",
			`/api/secrets?scope=project&scopeId=${project.id}`,
			"/api/api-keys",
			"/api/ai/provider-keys",
			"/api/registries",
			"/api/audit-log",
		];
		expect(await encodings(sensitive)).toEqual(
			Object.fromEntries(sensitive.map((p) => [p, null])),
		);
		const created = await h.app.request("/api/ai/gateway-keys", {
			method: "POST",
			headers: {
				cookie,
				...gzip,
				origin: h.config.WEB_ORIGIN,
				"content-type": "application/json",
			},
			body: JSON.stringify({ name: "laptop" }),
		});
		expect(created.status).toBe(201);
		expect(created.headers.get("content-encoding")).toBeNull();
	});

	test("projects and deployments answer a fixed set of fields", async () => {
		const project = await send("POST", "/api/projects", { name: "Fields" });
		const fields = Object.keys(Project.shape).sort();
		expect(Object.keys(project).sort()).toEqual(fields);
		const list = await send("GET", "/api/projects", undefined);
		expect(Object.keys(list[0]).sort()).toEqual(
			[...fields, "environments", "services"].sort(),
		);
		const [environment] = await send(
			"GET",
			`/api/projects/${project.id}/environments`,
			undefined,
		);
		const service = await send(
			"POST",
			`/api/environments/${environment.id}/services`,
			{
				name: "Web",
				spec: {
					kind: "application",
					source: { type: "image", image: "nginx:1.27" },
					build: { type: "image" },
					ports: [],
					replicas: 1,
					resources: {},
					placement: [],
				},
			},
		);
		const deploy = `/api/services/${service.id}/deploy`;
		const queued = await send("POST", deploy, {});
		const [listed] = await send(
			"GET",
			`/api/services/${service.id}/deployments`,
			undefined,
		);
		const documented = [...Object.keys(Deployment.shape), "imageShell"].sort();
		expect(Object.keys(queued).sort()).toEqual(documented);
		expect(Object.keys(listed).sort()).toEqual(documented);
	});

	test("an event stream arrives as it is written, not compressed", async () => {
		const finish = Promise.withResolvers<void>();
		const event = (content: string) =>
			`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content } }] })}\n\n`;
		const upstream = Bun.serve({
			port: 0,
			fetch: (req) =>
				new URL(req.url).pathname.endsWith("/models")
					? Response.json({ data: [{ id: "slow" }] })
					: new Response(
							(async function* () {
								yield event("first");
								await finish.promise;
								yield `${event("last")}data: [DONE]\n\n`;
							})(),
							{ headers: { "content-type": "text/event-stream" } },
						),
		});
		try {
			await send("PATCH", "/api/instance/settings", {
				allowPrivateHosts: true,
			});
			await send("POST", "/api/ai/provider-keys", {
				provider: "custom",
				label: "Local",
				baseUrl: `http://127.0.0.1:${upstream.port}/v1`,
			});
			const { key } = await send("POST", "/api/ai/gateway-keys", {
				name: "stream",
			});
			await send("PUT", "/api/ai/settings", { gatewayEnabled: true });
			const res = await h.app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					...gzip,
					authorization: `Bearer ${key}`,
					"content-type": "application/json",
				},
				body: JSON.stringify({
					model: "custom/slow",
					stream: true,
					messages: [{ role: "user", content: "hi" }],
				}),
			});
			expect(res.headers.get("content-type")).toContain("text/event-stream");
			expect(res.headers.get("content-encoding")).toBeNull();
			const reader = (res.body as ReadableStream<Uint8Array>).getReader();
			const text = async () =>
				new TextDecoder().decode((await reader.read()).value);
			// The upstream is still holding the rest back.
			expect(await text()).toContain("first");
			finish.resolve();
			expect(await text()).toContain("last");
			await reader.cancel();
		} finally {
			finish.resolve();
			upstream.stop(true);
		}
	});
});
