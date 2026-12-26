// The reconciler's and the autoscaler's queries on a real Postgres and Redis, with a fake Docker.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import {
	createDb,
	type Db,
	deployment,
	environment,
	organization,
	project,
	service,
} from "@logistack/db";
import { DockerError } from "@logistack/docker";
import { eq } from "drizzle-orm";
import { type Bus, createBus } from "../src/bus.ts";
import { loadConfig } from "../src/config.ts";
import type { Ctx } from "../src/ctx.ts";
import { deployingServices } from "../src/deploy.ts";
import { envNetworkName, svcName } from "../src/load.ts";
import { reconcilePass } from "../src/reconcile.ts";
import { hasDocker, startMonInfra } from "./monitoring-harness.ts";

describe.skipIf(!hasDocker)("reconcile and autoscale queries", () => {
	let infra: Awaited<ReturnType<typeof startMonInfra>>;
	let db: Db;
	let bus: Bus;
	let ctx: Ctx;
	const networks = new Set<string>();
	const checked: string[] = [];
	const broken = new Set<string>();
	let onTasks: (serviceName: string) => unknown = () => {};
	let onUpdate: (serviceName: string) => void = () => {};

	const specs = new Map<string, object>();
	const docker = {
		services: {
			inspect: async (name: string) => ({
				ID: name,
				Version: { Index: 1 },
				Spec: specs.get(name) ?? {
					Name: name,
					Mode: { Replicated: { Replicas: 1 } },
					TaskTemplate: { ContainerSpec: {} },
				},
			}),
			update: async (name: string, _version: unknown, spec: object) => {
				onUpdate(name);
				specs.set(name, spec);
				return {};
			},
		},
		networks: {
			inspect: async (name: string) => {
				if (name.includes("-env-")) checked.push(name);
				if (broken.has(name)) throw new Error("network unreachable");
				if (!networks.has(name))
					throw new DockerError(404, "not found", "GET", "/networks");
				return { Id: name, Name: name };
			},
			create: async ({ Name }: { Name: string }) => {
				networks.add(Name);
				return { Id: Name };
			},
		},
		tasks: {
			list: async ({ service: [name] }: { service: [string] }) => {
				await onTasks(name);
				return [];
			},
		},
	};

	/** An environment with services that have each had one healthy deployment. */
	async function seed(slug: string, services: number) {
		const [p] = await db
			.insert(project)
			.values({ organizationId: "org_pass", name: slug, slug })
			.returning();
		const [e] = await db
			.insert(environment)
			.values({
				projectId: p?.id as string,
				name: "Production",
				slug: "production",
				kind: "production",
				isDefault: true,
			})
			.returning();
		const environmentId = e?.id as string;
		const rows = await db
			.insert(service)
			.values(
				Array.from({ length: services }, (_, i) => ({
					environmentId,
					name: `s${i}`,
					slug: `s${i}`,
					kind: "application" as const,
					spec: {
						kind: "application" as const,
						source: { type: "image" as const, image: "nginx:1.27" },
						build: { type: "image" as const },
						ports: [],
						replicas: 1,
						resources: {},
						placement: [],
					},
				})),
			)
			.returning();
		const ids = rows.map((r) => r.id);
		await db.insert(deployment).values(
			ids.map((serviceId) => ({
				serviceId,
				status: "healthy" as const,
				trigger: "manual" as const,
			})),
		);
		return { environmentId, ids, network: envNetworkName(ctx, environmentId) };
	}

	beforeAll(async () => {
		infra = await startMonInfra();
		db = createDb(infra.databaseUrl);
		bus = await createBus(infra.redisUrl);
		const cfg = loadConfig({
			DATABASE_URL: infra.databaseUrl,
			REDIS_URL: infra.redisUrl,
			LOGISTACK_MASTER_KEY: "unused",
			LS_WORK_DIR: tmpdir(),
		});
		ctx = {
			cfg,
			db,
			bus,
			docker,
			queues: { deploy: { add: async () => {} } },
		} as unknown as Ctx;
		await db.insert(organization).values({
			id: "org_pass",
			name: "Pass",
			slug: "pass",
			createdAt: new Date(),
		});
	}, 120_000);
	afterAll(async () => {
		bus?.close();
		await db?.$client.end();
		await infra?.stop();
	});

	test("a pass checks each environment's network once and restores one removed meanwhile", async () => {
		const a = await seed("a", 3);
		const b = await seed("b", 1);
		// The first pass adds the missing labels; from then on there is nothing to repair.
		await reconcilePass(ctx);
		checked.length = 0;
		let left = a.ids.length;
		onTasks = (name) => {
			if (!a.ids.some((id) => svcName(ctx, id) === name)) return;
			// By hand, while the environment's last service is being reconciled.
			if (--left === 0) networks.delete(a.network);
		};
		expect(await reconcilePass(ctx)).toBe(true);
		expect(checked.filter((n) => n === b.network)).toHaveLength(1);
		expect(networks.has(a.network)).toBe(true);
	});

	test("an environment deleted during the pass does not get its network back", async () => {
		const gone = await seed("gone", 1);
		await reconcilePass(ctx);
		networks.delete(gone.network);
		onTasks = async (name) => {
			if (name === svcName(ctx, gone.ids[0] as string))
				await db
					.delete(environment)
					.where(eq(environment.id, gone.environmentId));
		};
		await reconcilePass(ctx);
		expect(networks.has(gone.network)).toBe(false);
	});

	test("a service is repaired only once its environment's network is back", async () => {
		const { ids, network } = await seed("repair", 1);
		const name = svcName(ctx, ids[0] as string);
		let networkThere: boolean | undefined;
		onUpdate = (updated) => {
			if (updated === name) networkThere = networks.has(network);
		};
		// Never reconciled before, so its labels are missing.
		await reconcilePass(ctx);
		expect(networkThere).toBe(true);
	});

	test("a network that cannot be checked does not stop the others", async () => {
		const envs = [
			await seed("n1", 1),
			await seed("n2", 1),
			await seed("n3", 1),
		];
		await reconcilePass(ctx);
		for (const e of envs) networks.delete(e.network);
		// Whichever comes first fails, so at least one good network is checked after it.
		checked.length = 0;
		await reconcilePass(ctx);
		const order = [...new Set(checked)].filter((n) =>
			envs.some((e) => e.network === n),
		);
		for (const e of envs) networks.delete(e.network);
		broken.add(order[0] as string);
		expect(await reconcilePass(ctx)).toBe(true);
		expect(networks.has(order[1] as string)).toBe(true);
		expect(networks.has(order[2] as string)).toBe(true);
		broken.clear();
	});

	test("only a deployment in flight owns a service", async () => {
		const { ids } = await seed("flight", 3);
		const [idle, queued, foreign] = ids as [string, string, string];
		await db.insert(deployment).values([
			{ serviceId: idle, status: "failed", trigger: "manual" },
			{ serviceId: queued, status: "queued", trigger: "manual" },
			{ serviceId: foreign, status: "deploying", trigger: "manual" },
		]);
		expect(await deployingServices(db, [idle, queued])).toEqual(
			new Set([queued]),
		);
		expect(await deployingServices(db, [])).toEqual(new Set());
	});
});
