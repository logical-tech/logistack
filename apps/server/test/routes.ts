import type { Harness } from "./harness.ts";
import { MARK } from "./seed.ts";

type Schema = {
	$ref?: string;
	const?: unknown;
	enum?: unknown[];
	type?: string | string[];
	format?: string;
	pattern?: string;
	minLength?: number;
	minimum?: number;
	exclusiveMinimum?: number;
	minItems?: number;
	items?: Schema;
	properties?: Record<string, Schema>;
	required?: string[];
	allOf?: Schema[];
	anyOf?: Schema[];
	oneOf?: Schema[];
};
type Doc = {
	paths: Record<
		string,
		Record<
			string,
			{
				parameters?: {
					name: string;
					in: string;
					required?: boolean;
					schema: Schema;
				}[];
				requestBody?: { content?: Record<string, { schema?: Schema }> };
			}
		>
	>;
	components: { schemas: Record<string, Schema> };
};
export type Route = {
	/** `GET /projects/:id`, without the /api prefix. */
	name: string;
	method: string;
	/** Under /api, with every parameter naming a seeded row. */
	path: string;
	hasParam: boolean;
	body?: unknown;
};

/** Where a rule between fields rules the generated body out. */
const bodies: Record<string, object> = {
	"POST /work/projects/:id/shares": { viewId: undefined },
};
const fixed: Record<string, string> = { emoji: "👍", key: "LEAK-1" };

/** Collections and parameters whose table is not simply their singular. */
const tableOf: Record<string, string> = {
	admins: "user",
	"api-keys": "apikey",
	plugins: "plugin_install",
	"backup-destinations": "s3_destination",
	budgets: "user",
	conversations: "ai_agent_conversation",
	databases: "service",
	databaseServiceId: "service",
	channelId: "notification_channel",
	checklist: "work_checklist_item",
	destinationId: "s3_destination",
	devices: "network_device",
	forwards: "database_access",
	"gateway-keys": "ai_gateway_key",
	grants: "role_grant",
	indexes: "plugin_index",
	instances: "lsdc_instance",
	joins: "node_join",
	ownerId: "user",
	parentId: "folder",
	people: "network_person",
	providerId: "git_provider",
	"provider-keys": "ai_provider_key",
	publications: "tailscale_publication",
	repositories: "registry",
	routes: "home_proxy_route",
	runs: "patch_run",
	scopeId: "project",
	"service-accounts": "user",
	storage: "service",
	time: "work_time_entry",
	upgrades: "database_upgrade",
	accessId: "database_access",
	keyId: "storage_access_key",
	assigneeId: "user",
};

/** Every route of the running app, with real ids in the path and a schema-valid body. */
export async function routesOf(h: Harness, ids: Map<string, unknown>) {
	const doc = (await h.call("GET", "/api/openapi.json")).json as Doc;
	const idFor = (name: string) => {
		const plain = name
			.replace(/Ids?$/, "")
			.replace(/([A-Z])/g, "_$1")
			.replaceAll("-", "_")
			.toLowerCase();
		const singular = plain
			.replace(/ies$/, "y~")
			.replace(/(ch|sh|us)es$/, "$1~")
			.replace(/s$/, "")
			.replace("~", "");
		for (const t of [
			tableOf[name],
			plain,
			singular,
			`work_${singular}`,
			`work_${plain}`,
		])
			if (t && ids.has(t)) return String(ids.get(t));
		return undefined;
	};
	const sample = (s: Schema, name = "", depth = 0): unknown => {
		if (s.$ref)
			return depth > 12
				? {}
				: sample(
						doc.components.schemas[
							s.$ref.split("/").at(-1) as string
						] as Schema,
						name,
						depth + 1,
					);
		if ("const" in s) return s.const;
		if (s.enum)
			return s.enum.includes("project") && s.enum.includes("environment")
				? "project"
				: s.enum[0];
		const pick = (s.anyOf ?? s.oneOf)?.find((x) => x.type !== "null");
		if (pick && !s.properties) return sample(pick, name, depth);
		if (s.allOf)
			return Object.assign({}, ...s.allOf.map((x) => sample(x, name, depth)));
		const type = Array.isArray(s.type) ? s.type[0] : s.type;
		if (type === "object" || s.properties) {
			const required = new Set(s.required ?? []);
			const chosen = Object.entries(s.properties ?? {}).filter(
				([k], _, all) =>
					required.has(k) ||
					/Ids?$/.test(k) ||
					(!required.size && k === all[0]?.[0]),
			);
			return {
				...Object.fromEntries(
					chosen.map(([k, v]) => [k, sample(v, k, depth + 1)]),
				),
				...(pick ? (sample(pick, name, depth) as object) : {}),
			};
		}
		if (type === "array")
			return s.minItems || /Ids$/.test(name)
				? [sample(s.items ?? {}, name, depth + 1)]
				: [];
		if (type === "boolean") return true;
		if (type === "integer" || type === "number")
			return Math.max(1, s.minimum ?? 1, (s.exclusiveMinimum ?? 0) + 1);
		if (type === "string") return text(s, name);
		return "x";
	};
	const text = (s: Schema, name: string) => {
		if (/(Id|Ids|^id|^ids)$/.test(name)) {
			// A bare `id` is the target of a `{ kind, id }` scope.
			const id = idFor(name === "id" ? "project" : name);
			if (id) return id;
		}
		const byFormat: Record<string, string> = {
			email: "someone@example.com",
			uri: "https://example.com",
			"date-time": new Date().toISOString(),
			date: "2026-01-02",
			ipv4: "203.0.113.9",
		};
		if (s.format && byFormat[s.format]) return byFormat[s.format];
		const candidates = [
			"probe-1",
			"probe",
			"PROBE",
			"example.com",
			"203.0.113.9",
			"* * * * *",
			"#aabbcc",
			"/probe",
			"https://example.com",
			"acme/repo",
			"probe:1",
			"12:00",
			"1",
			"a".repeat(64),
			"2026-01-02",
		];
		const re = s.pattern ? new RegExp(s.pattern, "u") : undefined;
		return (
			candidates.find(
				(c) => (!re || re.test(c)) && c.length >= (s.minLength ?? 0),
			) ?? "probe".padEnd(s.minLength ?? 5, "x")
		);
	};
	const names = new Set(
		h.app.routes
			.filter(
				(r) =>
					r.method !== "ALL" &&
					r.path.startsWith("/api/") &&
					!r.path.includes("*"),
			)
			.map((r) => `${r.method} ${r.path.slice(4)}`),
	);
	return [...names].map((name): Route => {
		const [method, pattern] = name.split(" ") as [string, string];
		const parts = pattern.split("/");
		const path = parts
			.map((p, i) => {
				if (!p.startsWith(":")) return p;
				const param = p.slice(1).replace(/\{.*/, "");
				const id =
					param === "id"
						? idFor(parts[i - 1] as string)
						: (idFor(param) ?? idFor(parts[i - 1] as string));
				return encodeURIComponent(fixed[param] ?? id ?? `${MARK}-${param}`);
			})
			.join("/");
		const op =
			doc.paths[`/api${pattern.replace(/:(\w+)(\{[^}]*\})?/g, "{$1}")}`]?.[
				method.toLowerCase()
			];
		const query = (op?.parameters ?? [])
			.filter(
				(p) => p.in === "query" && (p.required || /[a-z]Id$/.test(p.name)),
			)
			.map(
				(p) =>
					`${p.name}=${encodeURIComponent(String(sample(p.schema, p.name)))}`,
			)
			.join("&");
		const schema = op?.requestBody?.content?.["application/json"]?.schema;
		return {
			name,
			method,
			path: query ? `${path}?${query}` : path,
			hasParam: pattern.includes(":"),
			...(schema && {
				body: { ...(sample(schema) as object), ...bodies[name] },
			}),
		};
	});
}
