import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
	type Harness,
	hasDocker,
	owner,
	setupBody,
	startHarness,
} from "./harness.ts";

describe.skipIf(!hasDocker)("GET /databases/{id}/login", () => {
	let h: Harness;
	let cookie: string;
	let environmentId: string;
	const send = async (method: string, path: string, body?: unknown) => {
		const res = await h.call(method, path, { headers: { cookie }, body });
		expect(res.status, JSON.stringify(res.json)).toBeLessThan(300);
		return res.json;
	};
	const variable = (key: string, value: string, isSecret = false) => ({
		key,
		value,
		isSecret,
		isBuildTime: false,
	});
	const database = async (
		engine: string,
		variables: ReturnType<typeof variable>[],
	) => {
		const s = await send(
			"POST",
			`/api/environments/${environmentId}/services`,
			{
				name: `${engine} ${variables.length}`,
				spec: {
					kind: "database",
					engine,
					version: "17",
					credentialsRef: "env",
					resources: {},
				},
			},
		);
		await send("PUT", `/api/services/${s.id}/env-vars`, { variables });
		return send("GET", `/api/databases/${s.id}/login`);
	};

	beforeAll(async () => {
		h = await startHarness({ area: "dblogin", label: "dblogin" });
		await h.call("POST", "/api/setup", { body: setupBody });
		cookie = await h.signIn(owner.email, owner.password);
		const project = await send("POST", "/api/projects", { name: "Shop" });
		const [e] = await send("GET", `/api/projects/${project.id}/environments`);
		environmentId = e.id;
		await send("POST", "/api/env-vars", {
			scope: "project",
			scopeId: project.id,
			...variable("POSTGRES_USER", "everyone"),
		});
	}, 120_000);
	afterAll(() => h?.close());

	test("the service's own value wins over an inherited one, and no password leaves", async () => {
		expect(
			await database("postgres", [
				variable("POSTGRES_USER", "shop"),
				variable("POSTGRES_PASSWORD", "hunter2", true),
			]),
		).toEqual({
			user: "shop",
			database: "shop",
			passwordKey: "POSTGRES_PASSWORD",
		});
		expect(await database("postgres", [])).toEqual({
			user: "everyone",
			database: "everyone",
			passwordKey: "POSTGRES_PASSWORD",
		});
	});

	test("MariaDB set up with the MySQL names keeps them", async () => {
		expect(
			await database("mariadb", [
				variable("MYSQL_ROOT_PASSWORD", "hunter2", true),
				variable("MYSQL_DATABASE", "app"),
			]),
		).toEqual({
			user: "root",
			database: "app",
			passwordKey: "MYSQL_ROOT_PASSWORD",
		});
	});
});
