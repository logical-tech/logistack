import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { deployment, serviceStatus } from "@logistack/db";
import {
	type Harness,
	hasDocker,
	owner,
	setupBody,
	startHarness,
} from "./harness.ts";

describe.skipIf(!hasDocker)("what a service runs", () => {
	let h: Harness;
	let cookie: string;
	let serviceId: string;
	const call = (method: string, path: string, body?: unknown) =>
		h.call(method, path, { headers: { cookie }, body });

	beforeAll(async () => {
		h = await startHarness({ area: "runs", label: "runs" });
		await call("POST", "/api/setup", setupBody);
		cookie = await h.signIn(owner.email, owner.password);
		const project = (await call("POST", "/api/projects", { name: "Shop" }))
			.json;
		const [environment] = (
			await call("GET", `/api/projects/${project.id}/environments`)
		).json;
		serviceId = (
			await call("POST", `/api/environments/${environment.id}/services`, {
				name: "Web",
				spec: {
					kind: "application",
					source: { type: "image", image: "nginx:1.27" },
					build: { type: "image" },
					ports: [],
					replicas: 2,
					resources: {},
					placement: [],
				},
			})
		).json.id;
		const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute));
		await h.deps.db.insert(deployment).values([
			{
				id: "dep_before",
				serviceId,
				trigger: "manual",
				status: "healthy",
				imageRef: "registry.local/web:before",
				createdAt: at(1),
			},
			{
				id: "dep_late",
				serviceId,
				trigger: "manual",
				status: "failed",
				error: "timed out waiting for the rollout",
				imageRef: "registry.local/web:late",
				createdAt: at(2),
			},
		]);
	}, 120_000);
	afterAll(() => h?.close());

	const running = async (...deployments: (string | undefined)[]) => {
		const tasks = deployments.map((d, i) => ({
			id: `task${i}`,
			slot: i + 1,
			nodeId: null,
			state: "running",
			error: null,
			...(d && { deployment: d }),
		}));
		await h.deps.db
			.insert(serviceStatus)
			.values({ serviceId, observed: "running", tasks })
			.onConflictDoUpdate({ target: serviceStatus.serviceId, set: { tasks } });
		return (await call("GET", `/api/services/${serviceId}/overview`)).json
			.current.id;
	};

	test("a failed deployment counts only once every replica runs it", async () => {
		expect(await running("dep_before", "dep_before")).toBe("dep_before");
		expect(await running("dep_before", "dep_late")).toBe("dep_before");
		expect(await running("dep_late", "dep_late")).toBe("dep_late");
		// As stored by the release before this one.
		expect(await running(undefined, undefined)).toBe("dep_before");
	});

	test("restart keeps the version that runs", async () => {
		await running("dep_late", "dep_late");
		const { status, json } = await call(
			"POST",
			`/api/services/${serviceId}/restart`,
		);
		expect(status).toBe(202);
		expect(json.imageRef).toBe("registry.local/web:late");
	});
});
