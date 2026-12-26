import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { decrypt } from "@logistack/core";
import {
	deployment,
	environment,
	mount,
	projectGitops,
	service,
} from "@logistack/db";
import { eq, inArray } from "drizzle-orm";
import { serviceEnvValues } from "../src/secret-refs.ts";
import { github } from "./github.ts";
import {
	hasDocker,
	imageSpec,
	startWorld,
	type Who,
	type World,
} from "./harness.ts";

describe.skipIf(!hasDocker)("manifests", () => {
	let w: World;
	let hub: Awaited<ReturnType<typeof github>>;
	beforeAll(async () => {
		w = await startWorld();
		hub = await github(w);
		await w.ok("owner", "POST", "/roles", {
			name: "writer",
			actions: ["read", "write"],
		});
		await w.setMemberRole("developer", "writer");
	}, 60_000);
	afterAll(() => w?.close());

	/** A project with services `web` (3 variables, one secret) and `old`, and its exported manifest. */
	const exported = async (name: string) => {
		const p = await w.project("owner", name);
		const web = await w.service("owner", p.env, "web");
		const old = await w.service("owner", p.env, "old");
		await w.ok("owner", "PUT", `/services/${web}/env-vars`, {
			variables: [
				{ key: "MODE", value: "a", isSecret: false, isBuildTime: false },
				{
					key: "HIDE",
					value: "top-secret",
					isSecret: true,
					isBuildTime: false,
				},
			],
		});
		const manifest = await w.ok("owner", "GET", `/projects/${p.id}/manifest`);
		return { ...p, web, old, manifest };
	};
	// biome-ignore lint/suspicious/noExplicitAny: a manifest under edit.
	const edited = (manifest: any, edit: (services: any[], env: any) => void) => {
		const copy = structuredClone(manifest);
		const env = copy.environments[0];
		edit(env.services, env);
		return copy;
	};
	const slugs = async (envId: string) =>
		(await w.db.select().from(service).where(eq(service.environmentId, envId)))
			.map((s) => s.slug)
			.sort();
	const replicas = async (id: string) => {
		const [s] = await w.db.select().from(service).where(eq(service.id, id));
		return s?.spec.kind === "application" ? s.spec.replicas : null;
	};
	// biome-ignore lint/suspicious/noExplicitAny: a manifest service.
	const named = (services: any[], slug: string) =>
		services.find((s) => s.slug === slug);

	test("an export carries no secret, applies back as nothing, and builds the same thing elsewhere", async () => {
		const p = await exported("Exported");
		expect(JSON.stringify(p.manifest)).not.toContain("top-secret");
		expect(JSON.stringify(p.manifest)).toContain("HIDE");
		const again = await w.ok("owner", "POST", `/projects/${p.id}/apply`, {
			manifest: p.manifest,
			prune: true,
		});
		expect(again.changes).toEqual([]);
		const fresh = await w.project("owner", "Fresh");
		const out = await w.ok("owner", "POST", `/projects/${fresh.id}/apply`, {
			manifest: p.manifest,
		});
		expect(out.warnings.join()).toContain("HIDE");
		expect(await slugs(fresh.env)).toEqual(["old", "web"]);
		const copy = await w.ok("owner", "GET", `/projects/${fresh.id}/manifest`);
		expect(named(copy.environments[0].services, "web").spec).toEqual(
			named(p.manifest.environments[0].services, "web").spec,
		);
	});

	test("a dry run says what would change and changes nothing; only prune deletes", async () => {
		const p = await exported("Planned");
		const manifest = edited(p.manifest, (services) => {
			named(services, "web").spec.replicas = 4;
			services.splice(services.indexOf(named(services, "old")), 1);
			services.push({
				...structuredClone(services[0]),
				slug: "new",
				name: "new",
			});
		});
		const apply = (body: object) =>
			w.ok("owner", "POST", `/projects/${p.id}/apply`, { manifest, ...body });
		const ops = (r: {
			changes: { op: string; resource: string; name: string }[];
		}) =>
			r.changes
				.filter((c) => c.resource === "service")
				.map((c) => `${c.op} ${c.name}`)
				.sort();
		const plan = await apply({ dryRun: true, prune: true });
		expect(plan.applied).toBe(false);
		expect(ops(plan)).toEqual(["create new", "delete old", "update web"]);
		expect([await slugs(p.env), await replicas(p.web)]).toEqual([
			["old", "web"],
			1,
		]);
		expect(ops(await apply({}))).toEqual(["create new", "update web"]);
		expect([await slugs(p.env), await replicas(p.web)]).toEqual([
			["new", "old", "web"],
			4,
		]);
		await apply({ prune: true });
		expect(await slugs(p.env)).toEqual(["new", "web"]);
	});

	test("variables, files and addresses follow the manifest, one by one", async () => {
		const p = await w.project("owner", "Detailed");
		const web = await w.service("owner", p.env, "web", imageSpec, {
			mounts: [{ kind: "config", target: "/etc/app.conf", content: "one" }],
		});
		await w.ok("owner", "PUT", `/services/${web}/env-vars`, {
			variables: ["GONE", "MODE"].map((key) => ({
				key,
				value: "a",
				isSecret: false,
				isBuildTime: false,
			})),
		});
		for (const hostname of ["kept.example.com", "gone.example.com"])
			await w.ok("owner", "POST", `/services/${web}/domains`, {
				hostname,
				port: 80,
				https: true,
				cert: "auto",
			});
		const now = await w.ok("owner", "GET", `/projects/${p.id}/manifest`);
		const manifest = edited(now, (services) => {
			const s = named(services, "web");
			s.mounts[0].content = "two";
			s.variables = [{ key: "MODE", value: "b" }];
			const kept = s.domains.find(
				(d: { hostname: string }) => d.hostname === "kept.example.com",
			);
			s.domains = [
				{ ...kept, port: 8080 },
				{ ...kept, hostname: "new.example.com" },
			];
		});
		const state = async () => {
			const domains = await w.ok("owner", "GET", `/services/${web}/domains`);
			const [file] = await w.db
				.select()
				.from(mount)
				.where(eq(mount.serviceId, web));
			return {
				domains: domains
					.map((d: { hostname: string; port: number }) => [d.hostname, d.port])
					.sort(),
				file: await decrypt(w.deps.masterKey, file?.contentEncrypted as string),
				env: await serviceEnvValues(w.deps, web, ["MODE", "GONE"]),
			};
		};
		const apply = (prune: boolean) =>
			w.ok("owner", "POST", `/projects/${p.id}/apply`, { manifest, prune });
		await apply(false);
		expect(await state()).toEqual({
			domains: [
				["gone.example.com", 80],
				["kept.example.com", 8080],
				["new.example.com", 80],
			],
			file: "two",
			env: { MODE: "b", GONE: "a" },
		});
		await apply(true);
		expect(await state()).toEqual({
			domains: [
				["kept.example.com", 8080],
				["new.example.com", 80],
			],
			file: "two",
			env: { MODE: "b" },
		});
	});

	test("an export for someone who may not read secrets leaves files empty, and applying it keeps them", async () => {
		const p = await w.project("owner", "Files");
		const web = await w.service("owner", p.env, "web", imageSpec, {
			mounts: [{ kind: "config", target: "/etc/app.conf", content: "one" }],
		});
		const file = async (who: Who, path: string) =>
			(await w.ok(who, "GET", path)).environments[0].services[0].mounts[0];
		const project = `/projects/${p.id}/manifest`;
		expect(await file("owner", project)).toMatchObject({ content: "one" });
		expect(await file("viewer", project)).toEqual({
			...{ kind: "config", target: "/etc/app.conf" },
		});
		for (const format of ["json", "yaml"])
			expect(
				(
					await w.as(
						"viewer",
						"GET",
						`/environments/${p.env}/manifest?format=${format}`,
					)
				).text,
			).not.toContain("one");

		const manifest = await w.ok("viewer", "GET", project);
		const apply = (id: string) =>
			w.as("owner", "POST", `/projects/${id}/apply`, { manifest, prune: true });
		expect((await apply(p.id)).json).toMatchObject({
			...{ changes: [], warnings: [] },
		});
		const files = await w.ok("owner", "GET", `/services/${web}/files`);
		expect(files.files[0].content).toBe("one");
		// A new service cannot start from a file nobody filled in.
		const fresh = await w.project("owner", "Elsewhere");
		const refused = await apply(fresh.id);
		expect(refused.status).toBe(400);
		expect(refused.text).toContain("/etc/app.conf");
		expect(await slugs(fresh.env)).toEqual([]);
	});

	test("backups carry over by the destination's name, and a name nobody knows stops the plan", async () => {
		const destination = await w.ok("owner", "POST", "/backup-destinations", {
			kind: "s3",
			name: "Offsite",
			settings: {
				endpoint: "https://s3.example.com",
				region: "auto",
				bucket: "backups",
				prefix: "",
				accessKeyId: "AKIA",
				forcePathStyle: true,
			},
			secrets: { secretAccessKey: "s3-secret-value" },
		});
		const p = await w.project("owner", "Kept");
		const db = await w.service("owner", p.env, "db", {
			kind: "database",
			engine: "postgres",
			version: "17",
			credentialsRef: "env",
			resources: {},
		});
		await w.ok("owner", "POST", `/services/${db}/backup-policies`, {
			target: "database",
			s3DestinationId: destination.id,
			cron: "0 3 * * *",
			encrypt: true,
		});
		const env = await w.ok("owner", "GET", `/environments/${p.env}/manifest`);
		expect(env.environment.services[0].backups).toMatchObject([
			{ destination: "Offsite", cron: "0 3 * * *" },
		]);
		const copy = await w.project("owner", "Kept copy");
		const apply = (manifest: unknown, dryRun = false) =>
			w.as("owner", "POST", `/environments/${copy.env}/apply`, {
				manifest,
				dryRun,
			});
		const lost = structuredClone(env);
		lost.environment.services[0].backups[0].destination = "nowhere";
		const refused = await apply(lost, true);
		expect(refused.status).toBe(400);
		expect(refused.text).toContain("nowhere");
		// The copy's backups get a key of their own, shown this once.
		const { backupKeys } = (await apply(env)).json;
		expect(backupKeys).toMatchObject([
			{ service: "db", key: expect.stringMatching(/^AGE-SECRET-KEY-1/) },
		]);
		expect((await apply(env)).json).toMatchObject({
			changes: [],
			backupKeys: [],
		});
		expect(
			(
				await w.as("owner", "POST", `/projects/${copy.id}/apply`, {
					manifest: env,
				})
			).status,
		).toBe(400);
	});

	test("a manifest gives no one more than their role: no deletes, no host access, no other project", async () => {
		const p = await exported("Limited");
		const other = await exported("Untouched");
		const apply = (manifest: unknown, prune = false) =>
			w.as("developer", "POST", `/projects/${p.id}/apply`, { manifest, prune });
		const without = edited(p.manifest, (s) => s.splice(0));
		expect((await apply(without, true)).text).toContain(
			"missing permission 'delete'",
		);
		const host = edited(p.manifest, (s) => {
			named(s, "web").spec.mounts = [
				{ kind: "bind", hostPath: "/srv/data", target: "/host" },
			];
		});
		expect((await apply(host)).text).toContain("missing permission 'admin'");
		const env = edited(p.manifest, (s) => s.splice(0));
		env.project.name = "Untouched";
		await apply(env);
		expect(await slugs(p.env)).toEqual(["old", "web"]);
		expect(await slugs(other.env)).toEqual(["old", "web"]);
	});

	test("a stack from git travels with its project, and goes when pruned", async () => {
		const [from, to] = [
			await w.project("owner", "Stacked"),
			await w.project("owner", "Restacked"),
		];
		hub.files.set(
			"main:compose.yaml",
			"services:\n  cache:\n    image: redis:7\n",
		);
		await w.ok("owner", "POST", `/environments/${from.env}/stacks/git`, {
			name: "site",
			git: {
				gitProviderId: hub.id,
				repository: "acme/stack",
				branch: "main",
				composePath: "compose.yaml",
			},
		});
		const manifest = await w.ok(
			"owner",
			"GET",
			`/projects/${from.id}/manifest`,
		);
		const apply = (m: unknown) =>
			w.ok("owner", "POST", `/projects/${to.id}/apply`, {
				manifest: m,
				prune: true,
			});
		await apply(manifest);
		expect(await slugs(to.env)).toEqual(["cache"]);
		expect((await apply(manifest)).changes).toEqual([]);
		await apply(
			edited(manifest, (services, env) => {
				services.splice(0);
				env.stacks = [];
			}),
		);
		expect(await slugs(to.env)).toEqual([]);
		expect(await slugs(from.env)).toEqual(["cache"]);
	});

	test("a project following a repository takes its pushes, and refuses hand edits when managed", async () => {
		const p = await exported("Followed");
		const path = "deploy/logistack.yaml";
		const source = {
			gitProviderId: hub.id,
			repository: "acme/infra",
			branch: "main",
			path,
		};
		const write = (ref: string, manifest: unknown) =>
			hub.files.set(`${ref}:${path}`, Bun.YAML.stringify(manifest, null, 2));
		const push = async (sha: string, manifest: unknown, modified = [path]) => {
			write(sha, manifest);
			return (await hub.push(sha, { repo: "acme/infra", modified })).json
				.gitops?.[0];
		};
		const link = (who: "owner" | "developer", extra: object) =>
			w.as(who, "PUT", `/projects/${p.id}/gitops`, { ...source, ...extra });
		write("main", p.manifest);
		const scaled = (n: number) =>
			edited(p.manifest, (s) => {
				named(s, "web").spec.replicas = n;
			});

		const check = (extra = {}) =>
			w.as("owner", "POST", `/projects/${p.id}/gitops/check`, {
				...source,
				...extra,
			});
		expect((await check()).json).toEqual({ changes: [], warnings: [] });
		expect((await check({ path: "nope.yaml" })).status).toBe(422);
		for (const path of ["/etc/logistack.yaml", "deploy/../../logistack.yaml"])
			expect((await check({ path })).status).toBe(400);
		expect((await link("developer", { prune: true })).status).toBe(403);
		expect((await link("owner", { autoApply: false })).status).toBe(200);
		expect(await push("c1", scaled(2))).toMatchObject({
			status: "planned",
			changes: 1,
			deployments: [],
		});
		expect(await replicas(p.web)).toBe(1);

		await link("owner", { managed: true });
		expect(await push("c2", scaled(3), ["README.md"])).toBeUndefined();
		expect(await replicas(p.web)).toBe(1);
		// Only what the push changed is deployed, not all that runs.
		await w.db
			.update(service)
			.set({ desiredState: "running" })
			.where(eq(service.environmentId, p.env));
		const applied = await push("c3", scaled(3));
		expect(applied).toMatchObject({ status: "applied", commitSha: "c3" });
		const deployed = await w.db
			.select({ service: deployment.serviceId })
			.from(deployment)
			.where(inArray(deployment.id, applied.deployments));
		expect(deployed).toEqual([{ service: p.web }]);
		expect(await replicas(p.web)).toBe(3);

		// A push reaches neither the host nor, when broken, anything at all.
		const host = edited(scaled(3), (s) => {
			named(s, "web").spec.capAdd = ["SYS_ADMIN"];
		});
		expect(await push("c4", host)).toMatchObject({
			status: "failed",
			error: expect.stringContaining("need an admin"),
		});
		const broken = { version: 1, kind: "project", project: {} };
		expect((await push("c5", broken)).status).toBe("failed");
		expect(await replicas(p.web)).toBe(3);
		const [row] = await w.db
			.select()
			.from(projectGitops)
			.where(eq(projectGitops.projectId, p.id));
		expect(row?.lastError?.commitSha).toBe("c5");

		const edits = [
			["PATCH", `/services/${p.web}`, { name: "Renamed" }],
			["PUT", `/services/${p.web}/env-vars`, { variables: [] }],
			["DELETE", `/services/${p.old}`],
			["PATCH", `/environments/${p.env}`, { name: "Renamed" }],
			["POST", `/projects/${p.id}/apply`, { manifest: p.manifest }],
		] as const;
		for (const [method, to, body] of edits)
			expect([to, (await w.as("owner", method, to, body)).status]).toEqual([
				to,
				409,
			]);
		// Secrets never live in the repository, and a deploy is not an edit.
		await w.ok("owner", "POST", "/secrets", {
			scope: "project",
			scopeId: p.id,
			key: "API_TOKEN",
			value: "t0ken",
		});
		expect(
			(await w.as("owner", "POST", `/services/${p.web}/deploy`)).status,
		).toBe(202);
		// By hand: what the branch says now, and the old error goes.
		expect(
			await w.ok("owner", "POST", `/projects/${p.id}/gitops/sync`),
		).toMatchObject({ status: "applied", changes: 1 });
		expect(await replicas(p.web)).toBe(1);
		expect(
			(await w.ok("owner", "GET", `/projects/${p.id}/gitops`)).lastError,
		).toBeNull();
		await w.ok("owner", "DELETE", `/projects/${p.id}/gitops`);
		expect(
			(await w.as("owner", "PATCH", `/services/${p.web}`, { name: "Renamed" }))
				.status,
		).toBe(200);
	});

	test("duplicating an environment starts from empty volumes and without the public addresses", async () => {
		const p = await exported("Twice");
		await w.ok("owner", "POST", `/services/${p.web}/domains`, {
			hostname: "twice.example.com",
			port: 80,
			https: true,
			cert: "auto",
		});
		const copy = await w.ok(
			"owner",
			"POST",
			`/environments/${p.env}/duplicate`,
			{ name: "Staging", kind: "staging", includeVariables: true },
		);
		const rows = await w.db
			.select()
			.from(service)
			.where(eq(service.environmentId, copy.environment.id));
		const web = rows.find((s) => s.slug === "web")?.id ?? "";
		expect(await w.ok("owner", "GET", `/services/${web}/domains`)).toEqual([]);
		expect(copy.warnings).toEqual([]);
		expect(await serviceEnvValues(w.deps, web, ["HIDE"])).toEqual({
			HIDE: "top-secret",
		});
		const taken = await w.as(
			"owner",
			"POST",
			`/environments/${p.env}/duplicate`,
			{
				name: "Staging",
				kind: "staging",
			},
		);
		expect(taken.status).toBe(409);
		const bare = await w.ok(
			"owner",
			"POST",
			`/environments/${p.env}/duplicate`,
			{ name: "Bare", kind: "custom", includeVariables: false },
		);
		const plain = await w.ok(
			"owner",
			"GET",
			`/environments/${bare.environment.id}/manifest`,
		);
		expect(named(plain.environment.services, "web").variables).toEqual([]);
		expect(
			await w.db.$count(environment, inArray(environment.projectId, [p.id])),
		).toBe(3);
	});
});
