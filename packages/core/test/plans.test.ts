import { expect, test } from "bun:test";
import {
	ManifestEnvironment,
	ProjectManifest,
	Template,
} from "@logistack/contracts";
import {
	diffSpecs,
	diffStack,
	generateInput,
	patchSpec,
	planEnvironment,
	planProject,
	planTemplate,
	previewEnvironment,
	previewHostname,
	previewUrls,
	serviceVariables,
	specSnapshot,
	type TemplateServicePlan,
} from "../src/index.ts";
import { appSpec, database, input } from "./fixtures.ts";

const backup = {
	target: "database",
	destination: "s3",
	cron: "0 3 * * *",
	retention: { count: 7 },
	encrypt: true,
};
const git = (branch: string) => ({
	type: "git",
	repository: "acme/shop",
	branch,
	path: ".",
});
const https = { https: true, cert: "auto" };
const web = {
	name: "web",
	slug: "web",
	spec: appSpec({
		source: git("main") as never,
		build: { type: "dockerfile", dockerfilePath: "Dockerfile", context: "." },
	}),
	variables: [
		{ key: "API_KEY", value: "k-secret", secret: true },
		{ key: "MODE", value: "live", buildTime: true },
	],
	domains: [
		{
			...https,
			hostname: "old.example.com",
			port: 80,
			redirectTo: "shop.example.com",
		},
		{ ...https, hostname: "shop.example.com", port: 3000 },
	],
};
const db = {
	name: "db",
	slug: "db",
	spec: database("postgres"),
	variables: [{ key: "POSTGRES_PASSWORD", value: "pg-secret", secret: true }],
	backups: [backup],
};
const environment = (over: object = {}) =>
	ManifestEnvironment.parse({
		name: "Production",
		slug: "production",
		kind: "production",
		variables: [{ key: "STRIPE_KEY", value: "sk_live", secret: true }],
		services: [web, db],
		...over,
	});
const steps = (plan: ReturnType<typeof planEnvironment>) =>
	plan.steps.map((s) => `${s.op} ${s.resource} ${s.name}`);

test("applying an environment's own export changes nothing", () => {
	const have = environment();
	expect(planEnvironment(have, have, true)).toEqual({
		steps: [],
		warnings: [],
	});
	const project = ProjectManifest.parse({
		version: 1,
		kind: "project",
		project: { name: "Shop" },
		environments: [have],
	});
	expect(planProject(project, project, true)).toEqual({
		steps: [],
		warnings: [],
	});
});

test("a manifest creates what services rely on before the services", () => {
	expect(steps(planEnvironment(undefined, environment(), false))).toEqual([
		"create variable STRIPE_KEY",
		"create service web",
		"create service db",
		"create domain old.example.com",
		"create domain shop.example.com",
		"create backup database s3 0 3 * * *",
	]);
});

test("a project creates every environment before any service in them", () => {
	const project = (environments: ManifestEnvironment[]) =>
		ProjectManifest.parse({
			version: 1,
			kind: "project",
			project: { name: "Shop" },
			environments,
		});
	const want = project([
		environment(),
		environment({ name: "Staging", slug: "staging" }),
	]);
	const kinds = planProject(project([]), want, false).steps.map(
		(s) => s.resource,
	);
	expect([...new Set(kinds)]).toEqual([
		"environment",
		"variable",
		"service",
		"domain",
		"backup",
	]);
	expect(kinds).toEqual(
		[...kinds].sort((x, y) => kinds.indexOf(x) - kinds.indexOf(y)),
	);
});

test("a manifest deletes only when asked to prune", () => {
	const have = environment();
	const want = environment({
		variables: [],
		services: [{ ...web, domains: [] }],
	});
	expect(steps(planEnvironment(have, want, false))).toEqual([]);
	expect(steps(planEnvironment(have, want, true))).toEqual([
		"delete variable STRIPE_KEY",
		"delete service db",
		"delete domain old.example.com",
		"delete domain shop.example.com",
	]);
	const kept = serviceVariables(have.services[0]?.variables ?? [], [], false);
	expect(kept.body.map((v) => v.key)).toEqual(["API_KEY", "MODE"]);
});

test("a secret without a value keeps the stored one, and a missing one is asked for", () => {
	const blank = (...keys: string[]) => ({
		variables: keys.map((key) => ({ key, secret: true })),
		services: [],
	});
	const have = environment({ services: [] });
	expect(planEnvironment(have, environment(blank("STRIPE_KEY")), true)).toEqual(
		{
			steps: [],
			warnings: [],
		},
	);
	const plan = planEnvironment(
		have,
		environment(blank("STRIPE_KEY", "NEW")),
		true,
	);
	expect(plan.steps).toEqual([]);
	expect(plan.warnings).toEqual([expect.stringContaining("NEW has no value")]);
});

test("a plan describes a changed secret without its values, and backups stay encrypted", () => {
	const want = environment({
		variables: [{ key: "STRIPE_KEY", value: "sk_new", secret: true }],
		services: [web, { ...db, backups: [{ ...backup, encrypt: false }] }],
	});
	const plan = planEnvironment(environment(), want, true);
	expect(plan.steps.map((s) => s.changes)).toEqual([["value changed"]]);
	expect(JSON.stringify(plan.steps.map((s) => s.changes))).not.toContain("sk_");
	expect(plan.warnings).toEqual([expect.stringContaining("stays encrypted")]);
});

test("a pending diff names a changed secret but never shows it", () => {
	const snap = (value: string, spec = appSpec(), snapshotValue?: string) =>
		specSnapshot(input({ spec, env: { API_KEY: value, MODE: value } }), {
			API_KEY: { isSecret: true, snapshotValue },
			MODE: { isSecret: false },
		});
	expect(diffSpecs(snap("one"), snap("one"))).toEqual([]);
	const spec = appSpec({ replicas: 3, resources: { cpu: 1, memoryMb: 256 } });
	const diff = diffSpecs(snap("one"), snap("two", spec));
	expect(diff).toContainEqual({
		area: "env",
		op: "changed",
		key: "API_KEY",
		secret: true,
	});
	expect(diff).toContainEqual({
		area: "env",
		op: "changed",
		key: "MODE",
		secret: false,
		before: "one",
		after: "two",
	});
	expect(diff).toContainEqual({ area: "replicas", before: 2, after: 3 });
	expect(diff.length).toBe(4);
	// No longer secret: what it was stays hidden all the same.
	const plain = specSnapshot(input({ env: { API_KEY: "public" } }), {
		API_KEY: { isSecret: false },
	});
	for (const d of [
		diffSpecs(snap("one"), plain),
		diffSpecs(plain, snap("one")),
	])
		expect(
			JSON.stringify(d.filter((c) => "key" in c && c.key === "API_KEY")),
		).not.toContain('"one"');
	// A value from an external store is recorded by its stand-in.
	expect(JSON.stringify(snap("vault-value", appSpec(), "v7").spec)).toContain(
		"API_KEY=v7",
	);
});

test("a preview shares no data, no production domain, and only followed services change branch", () => {
	const preview = (over: object = {}) =>
		previewEnvironment(environment(), {
			number: 42,
			headBranch: "feat/x",
			follow: ["web"],
			variables: [{ key: "STRIPE_KEY", value: "sk_test", secret: true }],
			domainPattern: "{service}-{number}.preview.example.com",
			...over,
		});
	const { environment: env, generated } = preview();
	expect(env).toMatchObject({ slug: "pr-42", kind: "preview" });
	expect(env.variables.map((v) => v.value)).toEqual(["sk_test"]);
	expect(env.services.flatMap((s) => s.backups)).toEqual([]);
	expect(env.services.flatMap((s) => s.domains.map((d) => d.hostname))).toEqual(
		["web-42.preview.example.com"],
	);
	expect(generated).toEqual([]);
	const branch = (e: typeof env) => {
		const spec = e.services[0]?.spec;
		return spec?.kind === "application" && spec.source.type === "git"
			? spec.source.branch
			: undefined;
	};
	expect(branch(env)).toBe("feat/x");
	expect(branch(preview({ follow: [] }).environment)).toBe("main");
	expect(preview({ domainPattern: null }).generated).toEqual([
		{ service: "web", port: 3000 },
	]);
	const host = (pattern: string) =>
		previewHostname(pattern, { number: 1, service: "web", wildcard: null });
	expect(host("{service}.{wildcard}")).toBeNull();
	expect(host("*.example.com")).toBeNull();
	expect(host("bad host/{number}")).toBeNull();
});

test("a preview links to its followed service, not to a redirect or a wildcard", () => {
	const service = (slug: string, ...domains: object[]) =>
		({ slug, domains }) as never;
	expect(
		previewUrls(
			[
				service("api", { hostname: "api.example.com" }),
				service(
					"web",
					{ hostname: "old.example.com", redirectTo: "web.example.com" },
					{ hostname: "*.example.com" },
					{ hostname: "gen.sslip.io", isGenerated: true },
					{ hostname: "web.example.com" },
				),
			],
			["web"],
		).primaryUrl,
	).toBe("https://web.example.com");
});

const plan = (
	name: string,
	over: Partial<TemplateServicePlan> = {},
): TemplateServicePlan => ({
	name,
	spec: appSpec({ source: { type: "image", image: "nginx:1" }, resources: {} }),
	env: [],
	mounts: [],
	dependsOn: [],
	...over,
});

test("a compose edit touches only what the compose itself changed", () => {
	const live = new Map(
		["web", "old", "same"].map((n) => [n, { kind: "application" as const }]),
	);
	const secret = (value: string) => [{ key: "TOKEN", value, isSecret: true }];
	const before = [
		plan("web", { env: secret("t-one") }),
		plan("old"),
		plan("same"),
	];
	const next = plan("web", {
		env: secret("t-two"),
		spec: appSpec({
			source: { type: "image", image: "nginx:2" },
			resources: {},
		}),
	});
	const deltas = diffStack(before, [next, plan("same"), plan("new")], live);
	expect(deltas.map((d) => `${d.op} ${d.name}`)).toEqual([
		"update web",
		"create new",
		"remove old",
	]);
	expect(deltas[0]?.changes).toEqual([
		"image nginx:1 → nginx:2",
		"env TOKEN changed",
	]);
	const update = deltas[0];
	if (update?.op !== "update") throw new Error("expected an update");
	const vars = (web: string, db: string) => [
		{ key: "WEB", value: web, isSecret: false },
		{ key: "DB", value: db, isSecret: false },
	];
	const [only] = diffStack(
		[plan("web", { env: vars("1", "x") })],
		[plan("web", { env: vars("2", "x") })],
		live,
	);
	// Rewriting DB too would undo an edit made to it since.
	expect(only).toMatchObject({ env: { set: [{ key: "WEB", value: "2" }] } });
	// Someone set limits and replicas by hand since: they survive.
	const edited = appSpec({ replicas: 5, resources: { cpu: 2 } });
	expect(patchSpec(edited, update.spec)).toMatchObject({
		replicas: 5,
		resources: { cpu: 2 },
		source: { image: "nginx:2" },
	});
	expect(() =>
		diffStack([], [plan("web")], new Map([["web", { kind: "database" }]])),
	).toThrow("give it a new name");
});

test("a template's generated values have the length and alphabet they promise", () => {
	const of = (i: object) =>
		generateInput({ key: "a", label: "a", ...i } as never) ?? "";
	expect(of({ type: "password", length: 40 })).toMatch(/^[A-Za-z0-9]{40}$/);
	expect(of({ type: "secret", length: 64, charset: "hex" })).toMatch(
		/^[0-9a-f]{64}$/,
	);
	expect(of({ type: "username" })).toMatch(/^[a-z]{12}$/);
	expect(atob(of({ type: "base64", bytes: 48 }))).toHaveLength(48);
	expect(of({ type: "password", length: 40 })).not.toBe(
		of({ type: "password", length: 40 }),
	);
	expect(
		generateInput({ key: "a", label: "a", type: "domain", role: "primary" }),
	).toBeUndefined();
});

// biome-ignore-start lint/suspicious/noTemplateCurlyInString: template expressions
test("a template marks every value built from a generated secret as secret", () => {
	const template = Template.parse({
		schema: 1,
		id: "demo",
		tags: [],
		source: { kind: "logistack", path: "own/demo", license: "MIT" },
		name: "Demo",
		description: "d",
		category: "other",
		version: "1",
		website: "https://example.com",
		inputs: [
			{ key: "dbPassword", label: "p", type: "password" },
			{ key: "host", label: "h", type: "domain", role: "primary" },
		],
		services: [
			{
				name: "web",
				kind: "application",
				image: "demo:1",
				ports: [{ target: 80, protocol: "tcp" }],
				public: { domain: "host", port: 80 },
				dependsOn: ["db"],
				volumes: [{ name: "uploads", target: "/up" }],
				files: [
					{
						target: "/run/pw",
						content: "p=${{ inputs.dbPassword }}",
						secret: true,
					},
				],
				env: {
					URL: "postgres://app:${{ inputs.dbPassword }}@${{ services.db.host }}/app",
					HOST: "${{ inputs.host }}",
				},
			},
			{
				name: "db",
				kind: "database",
				engine: "postgres",
				version: "17",
				volumes: [{ name: "data", target: "/var/lib/postgresql/data" }],
				env: {},
			},
		],
	});
	const values = { dbPassword: "pw", host: "demo.example.com" };
	const [first, second] = planTemplate(template, values);
	expect(first?.name).toBe("db");
	expect(second?.env).toEqual([
		{ key: "URL", value: "postgres://app:pw@db/app", isSecret: true },
		{ key: "HOST", value: "demo.example.com", isSecret: false },
	]);
	expect(second?.domain).toEqual({ hostname: "demo.example.com", port: 80 });
	// The database's own volume is not declared twice; the app keeps its data and its file.
	expect(first?.mounts).toEqual([]);
	expect(second?.mounts).toEqual([
		{ kind: "volume", target: "/up", volumeName: "uploads", readOnly: false },
		{ kind: "secret", target: "/run/pw", content: "p=pw", readOnly: true },
	]);
	expect(() => planTemplate(template, { host: "x" })).toThrow("dbPassword");
});
// biome-ignore-end lint/suspicious/noTemplateCurlyInString: template expressions
