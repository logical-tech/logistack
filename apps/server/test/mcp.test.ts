import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { auditLog, project, service } from "@logistack/db";
import { and, eq } from "drizzle-orm";
import { hasDocker, startWorld, type World } from "./harness.ts";

type Tool = {
	description: string;
	name: string;
	annotations: { destructiveHint: boolean };
	inputSchema: { required?: string[] };
};

describe.skipIf(!hasDocker)("MCP", () => {
	let w: World;
	beforeAll(async () => {
		w = await startWorld();
	}, 60_000);
	afterAll(() => w?.close());

	const rpc = async (
		headers: Record<string, string>,
		method: string,
		params: object = {},
	) =>
		w.call("POST", "/mcp", {
			headers: { accept: "application/json, text/event-stream", ...headers },
			body: { jsonrpc: "2.0", id: 1, method, params },
		});
	const bearer = (key: Record<string, string>) => ({
		authorization: `Bearer ${key["x-api-key"]}`,
	});
	const tool = async (
		headers: Record<string, string>,
		name: string,
		args: object,
	) => {
		const { json } = await rpc(headers, "tools/call", {
			name,
			arguments: args,
		});
		return {
			refused: json.result.isError as boolean,
			text: json.result.content[0].text as string,
		};
	};

	test("only an API key opens it; the dashboard's cookie does not", async () => {
		for (const headers of [
			{},
			w.headers.owner,
			{ authorization: "Bearer lsk_made-up" },
		])
			expect((await rpc(headers, "tools/list")).status).toBe(401);
	});

	test("tools act with the key's rights, under its name in the audit log", async () => {
		const reader = bearer(
			await w.key("owner", [
				{ role: "viewer", kind: "project", id: w.shop.id },
			]),
		);
		expect(
			(await tool(reader, "get_projects_by_id", { id: w.shop.id })).refused,
		).toBe(false);
		expect(
			(await tool(reader, "get_projects_by_id", { id: w.internal.id })).refused,
		).toBe(true);
		const stop = await tool(reader, "service_stop", {
			id: w.web,
			confirm: true,
		});
		expect(stop.text).toContain("missing permission");
		const other = bearer(await w.key("outsider"));
		expect(
			(await tool(other, "get_services_by_id", { id: w.web })).text,
		).toContain("not_found");
		// A path parameter cannot climb to another route.
		expect(
			(await tool(reader, "get_services_by_id", { id: "../projects" })).refused,
		).toBe(true);
		const [row] = await w.db
			.select()
			.from(auditLog)
			.where(
				and(
					eq(auditLog.action, "service.stop"),
					eq(auditLog.outcome, "denied"),
				),
			);
		expect(row?.actorKind).toBe("apikey");
	});

	test("arguments reach the route as they would over REST, from the caller's own address", async () => {
		const mine = {
			...bearer(await w.key("owner")),
			"x-forwarded-for": "198.51.100.9",
		};
		const made = await tool(mine, "project_create", {
			body: { name: "By tool" },
		});
		const { id } = JSON.parse(made.text);
		await tool(mine, "project_create", { body: { name: "Another" } });
		const { text } = await tool(mine, "get_audit_log", {
			action: "project.create",
			// Models fill in what they do not use.
			outcome: null,
			resourceId: id,
		});
		expect(JSON.parse(text).items).toMatchObject([
			{ resourceId: id, ip: "198.51.100.9" },
		]);
		const { tools } = (await rpc(mine, "tools/list")).json.result as {
			tools: Tool[];
		};
		expect(
			tools.find((t) => t.name === "project_create")?.inputSchema.required,
		).toEqual(["body"]);
		// A tool that takes no arguments sends none.
		expect(
			(await tool(mine, "project_archive", { id, confirm: true })).refused,
		).toBe(false);
	});

	test("whatever deletes or stops asks for confirm first", async () => {
		const mine = bearer(await w.key("owner"));
		const { tools } = (await rpc(mine, "tools/list")).json.result as {
			tools: Tool[];
		};
		expect(tools.length).toBeGreaterThan(300);
		const guarded = tools.filter((t) => t.annotations.destructiveHint);
		const names = new Set(guarded.map((t) => t.name));
		for (const name of [
			"project_delete",
			"service_delete",
			"service_stop",
			"member_delete",
			"backup_policy_delete",
			"database_drop",
			"storage_object_delete",
			"database_restore",
			"backup_run_restore",
			"deployment_rollback",
		])
			expect(names).toContain(name);
		// An agent has only the description to go by when it asks its user.
		for (const kind of ["service", "stack", "environment", "project"])
			expect(
				guarded.find((t) => t.name === `${kind}_delete`)?.description,
			).toContain("backups can no longer be restored");
		const ran: string[] = [];
		for (const t of guarded) {
			const args = Object.fromEntries(
				(t.inputSchema.required ?? []).map((k) => [k, w.web]),
			);
			const { text } = await tool(mine, t.name, { ...args, confirm: "true" });
			if (!text.includes("was not run")) ran.push(t.name);
		}
		expect(ran).toEqual([]);
		const target = await w.project("owner", "Going");
		await tool(mine, "project_delete", { id: target.id });
		expect(await w.db.$count(project, eq(project.id, target.id))).toBe(1);
		await tool(mine, "project_delete", { id: target.id, confirm: true });
		expect(await w.db.$count(project, eq(project.id, target.id))).toBe(0);
		expect(await w.db.$count(service, eq(service.id, w.web))).toBe(1);
	}, 30_000);
});
