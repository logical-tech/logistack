import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ApplicationSpec } from "@logistack/contracts";
import { encrypt, isTerminal, loadMasterKeys } from "@logistack/core";
import {
	createDb,
	deployment,
	environment,
	envVar,
	organization,
	project,
	service,
} from "@logistack/db";
import {
	createDockerClient,
	type DockerClient,
	type ServiceSpec,
} from "@logistack/docker";
import { eq } from "drizzle-orm";
import {
	docker,
	hasDocker,
	testInfra,
} from "../../../packages/db/test/infra.ts";
import { locateTask } from "../src/backups.ts";
import { createBus, setLogLevel } from "../src/bus.ts";
import { loadConfig } from "../src/config.ts";
import type { Ctx } from "../src/ctx.ts";
import { processService } from "../src/deploy.ts";
import { startWorker } from "../src/index.ts";
import { svcName } from "../src/load.ts";
import { createNodeRunner } from "../src/node-runner.ts";
import { createQueues, redisConnection } from "../src/queues.ts";
import { guardDockerObjects, removeDockerObjects } from "./cleanup.ts";

export { docker, hasDocker };
export const hasSwarm =
	hasDocker &&
	docker("info", "--format", "{{.Swarm.LocalNodeState}}") === "active";

/** Swarm pulls a plain tag again at every deploy, but never a digest this machine already has. */
export function pinned(image: string): string {
	if (!hasDocker) return image;
	const p = Bun.spawnSync(
		["docker", "image", "inspect", image, "--format", "{{json .RepoDigests}}"],
		{ stderr: "ignore" },
	);
	const digests: string[] = p.exitCode ? [] : JSON.parse(`${p.stdout}`);
	const own = digests.find((d) => d.startsWith(`${image.split(":")[0]}@`));
	return own ? `${image}@${own.split("@")[1]}` : image;
}
/** The same for a database's `version`. */
export const pinnedVersion = (engine: string, version: string) =>
	pinned(`${engine}:${version}`).slice(engine.length + 1);

export const BUSYBOX = pinned("busybox:1.37");
export const newMasterKey = () =>
	crypto.getRandomValues(new Uint8Array(32)).toBase64();
export const id = <T extends { id: string }>(rows: T[]) => {
	if (!rows[0]) throw new Error("no row");
	return rows[0].id;
};

export async function until<T>(
	what: string,
	probe: () => Promise<T> | T,
	timeoutMs = 30_000,
): Promise<Exclude<T, false | null | undefined>> {
	for (const deadline = Date.now() + timeoutMs; ; await Bun.sleep(100)) {
		const v = await probe();
		if (v) return v as Exclude<T, false | null | undefined>;
		if (Date.now() > deadline) throw new Error(`timed out: ${what}`);
	}
}

/** Production waits 30 s before it calls a rollout good; no setting shortens it. */
function shortTimings(client: DockerClient) {
	const short = (spec: ServiceSpec): ServiceSpec => {
		const s = structuredClone(spec);
		const c = s.TaskTemplate.ContainerSpec;
		c.StopGracePeriod = 3e9;
		if (c.Healthcheck?.Interval)
			Object.assign(c.Healthcheck, {
				Interval: 5e8,
				StartPeriod: 2e9,
				StartInterval: 2e8,
			});
		// With checks this frequent, the restart inside a database's first start needs more retries.
		if (c.Healthcheck && s.Labels?.["logistack.kind"] === "db")
			c.Healthcheck.Retries = 60;
		if (s.UpdateConfig) s.UpdateConfig.Monitor = 15e8;
		if (s.RollbackConfig) s.RollbackConfig.Monitor = 5e8;
		if (s.TaskTemplate.RestartPolicy?.Delay)
			s.TaskTemplate.RestartPolicy.Delay = 5e8;
		return s;
	};
	const { create, update } = client.services;
	client.services.create = (spec, ...rest) => create(short(spec), ...rest);
	client.services.update = (i, v, spec, ...rest) =>
		update(i, v, short(spec), ...rest);
}

type Options = {
	env?: Record<string, string>;
	/** Runs the whole worker process; otherwise tests call the processors on `ctx` themselves. */
	start?: boolean;
	/** Creates the control and ingress overlays deployments need. */
	swarm?: boolean;
};

export type TestWorker = Awaited<ReturnType<typeof testWorker>>;

/** A worker on its own database, Redis and Docker name prefix, with one organization in it. */
export async function testWorker(area: string, o: Options = {}) {
	const tag = `${area}${crypto.randomUUID().slice(0, 4)}`;
	const prefix = `ls-test-${tag}-`;
	const workDir = mkdtempSync(join(tmpdir(), prefix));
	const infra = await testInfra();
	const cfg = loadConfig({
		DATABASE_URL: infra.databaseUrl,
		REDIS_URL: infra.redisUrl,
		LOGISTACK_MASTER_KEY: newMasterKey(),
		LS_WORK_DIR: workDir,
		LS_CONTROL_NETWORK: `${prefix}control`,
		LS_BUILD_NETWORK: `${prefix}control`,
		LS_INGRESS_NETWORK: `${prefix}ingress`,
		LS_STORAGE_NETWORK: `${prefix}control`,
		LS_GAME_NETWORK: `${prefix}control`,
		LS_CADDY_SERVICE: `${prefix}caddy`,
		LS_STACK_NAME: `${prefix}stack`,
		LS_NAME_PREFIX: prefix,
		LS_SCOPE_LABELS: JSON.stringify({ "logistack.test": tag }),
		LS_ALLOW_LOCAL_GIT: "true",
		LS_DEPLOY_TIMEOUT_MS: "60000",
		LS_RECONCILE_INTERVAL_MS: "0",
		LS_METRICS_INTERVAL_MS: "0",
		// A deployment queues a scan, and the real scanner downloads its database.
		LS_TRIVY_IMAGE: BUSYBOX,
		LS_HOST_JOB_IMAGE: BUSYBOX,
		LS_BACKUP_TOOLS_IMAGE: pinned("alpine:3.22"),
		LS_BUILDKIT_IMAGE: pinned("moby/buildkit:v0.34.1-rootless"),
		LS_NODE_SYNC_INTERVAL_MS: "0",
		LOG_LEVEL: "silent",
		...o.env,
	});
	setLogLevel("silent");
	if (hasDocker) guardDockerObjects(prefix);
	if (o.swarm)
		for (const net of ["control", "ingress"])
			docker(
				...["network", "create", "-d", "overlay", "--attachable"],
				...["--label", `logistack.test=${tag}`, `${prefix}${net}`],
			);

	let ctx: Ctx;
	let stopWorker: () => Promise<void>;
	if (o.start) {
		const w = await startWorker(cfg);
		ctx = w.ctx;
		stopWorker = w.stop;
	} else {
		ctx = {
			cfg,
			db: createDb(cfg.DATABASE_URL, { onnotice: () => {} }),
			docker: createDockerClient({ socketPath: cfg.DOCKER_SOCKET }),
			bus: await createBus(cfg.REDIS_URL),
			...(await loadMasterKeys(
				cfg.LOGISTACK_MASTER_KEY,
				cfg.LOGISTACK_MASTER_KEY_PREVIOUS,
			)),
			queues: createQueues(redisConnection(cfg.REDIS_URL)),
			nodes: await createNodeRunner(cfg.REDIS_URL),
		};
		stopWorker = async () => {
			await Promise.all(Object.values(ctx.queues).map((q) => q.close()));
			ctx.bus.close();
			ctx.nodes.close();
			await ctx.db.$client.end();
		};
	}
	shortTimings(ctx.docker);
	const { db } = ctx;

	const addOrg = async (name: string) => {
		const orgId = `org_${name.toLowerCase()}${tag}`;
		await db
			.insert(organization)
			.values({ id: orgId, name, slug: orgId, createdAt: new Date() });
		const projectId = id(
			await db
				.insert(project)
				.values({ organizationId: orgId, name: "Shop", slug: "shop" })
				.returning(),
		);
		const envId = id(
			await db
				.insert(environment)
				.values({
					projectId,
					name: "Production",
					slug: "production",
					kind: "production",
					isDefault: true,
				})
				.returning(),
		);
		return { orgId, projectId, envId };
	};
	const home = await addOrg("Acme");

	const t = {
		ctx,
		db,
		tag,
		prefix,
		workDir,
		...home,
		addOrg,
		async addService(
			spec: typeof service.$inferInsert.spec,
			more: Partial<typeof service.$inferInsert> = {},
		) {
			const name = more.name ?? `svc-${crypto.randomUUID().slice(0, 6)}`;
			return id(
				await db
					.insert(service)
					.values({
						environmentId: home.envId,
						name,
						slug: name,
						kind: spec.kind,
						spec,
						...more,
					})
					.returning(),
			);
		},
		setSpec: (serviceId: string, spec: typeof service.$inferInsert.spec) =>
			db.update(service).set({ spec }).where(eq(service.id, serviceId)),
		async setEnv(
			serviceId: string,
			key: string,
			value: string,
			flags: { isSecret?: boolean; isBuildTime?: boolean } = {},
		) {
			const valueEncrypted = await encrypt(ctx.masterKey, value);
			await db
				.insert(envVar)
				.values({
					scope: "service",
					scopeId: serviceId,
					key,
					valueEncrypted,
					...flags,
				})
				.onConflictDoUpdate({
					target: [envVar.scope, envVar.scopeId, envVar.key],
					set: { valueEncrypted },
				});
		},
		/** Queues a deployment as the api does: the row, then the event. */
		async queue(
			serviceId: string,
			values: Partial<typeof deployment.$inferInsert> = {},
		) {
			const deploymentId = id(
				await db
					.insert(deployment)
					.values({ serviceId, trigger: "api", ...values })
					.returning(),
			);
			if (o.start)
				await ctx.bus.publish(
					"deployment.queued",
					home.orgId,
					{ type: "deployment", id: deploymentId },
					{ serviceId },
				);
			return deploymentId;
		},
		row: async (deploymentId: string) => {
			const [d] = await db
				.select()
				.from(deployment)
				.where(eq(deployment.id, deploymentId));
			if (!d) throw new Error("deployment vanished");
			return d;
		},
		async finished(deploymentId: string) {
			const d = await until(
				`deployment ${deploymentId}`,
				async () => {
					const row = await t.row(deploymentId);
					return isTerminal(row.status) && row;
				},
				90_000,
			);
			return { ...d, log: d.logPath ? await Bun.file(d.logPath).text() : "" };
		},
		async deploy(
			serviceId: string,
			values?: Partial<typeof deployment.$inferInsert>,
		) {
			const deploymentId = await t.queue(serviceId, values);
			if (!o.start) await processService(ctx, serviceId);
			return t.finished(deploymentId);
		},
		live: (serviceId: string) =>
			ctx.docker.services.inspect(svcName(ctx, serviceId)),
		async stop() {
			await stopWorker();
			if (hasDocker) removeDockerObjects(prefix);
			// Containers leave files of root's in it, which a test run on Linux may not remove.
			if (o.swarm && hasDocker)
				docker(
					...["run", "--rm", "-v", `${workDir}:/w`, BUSYBOX],
					...["find", "/w", "-mindepth", "1", "-delete"],
				);
			rmSync(workDir, { recursive: true, force: true });
		},
	};
	return t;
}

/** The real api and a real agent for this Swarm node, for what the worker runs inside containers. */
export async function startAgent(t: TestWorker) {
	const { cfg } = t.ctx;
	const [{ loadConfig: serverConfig }, { startServer }, serverLog] =
		await Promise.all([
			import("../../server/src/config.ts"),
			import("../../server/src/index.ts"),
			import("../../server/src/log.ts"),
		]);
	serverLog.setLogLevel("silent");
	const enrollment = "e".repeat(64);
	const api = await startServer(
		serverConfig({
			DATABASE_URL: cfg.DATABASE_URL,
			REDIS_URL: cfg.REDIS_URL,
			LOGISTACK_MASTER_KEY: cfg.LOGISTACK_MASTER_KEY,
			BETTER_AUTH_SECRET: newMasterKey(),
			BETTER_AUTH_URL: "http://localhost:3000",
			WEB_ORIGIN: "http://localhost:5173",
			PUBLIC_IP: "203.0.113.7",
			LOG_LEVEL: "silent",
			PORT: "0",
			WEB_DIST_DIR: join(t.workDir, "no-web"),
			LOGISTACK_AGENT_TOKEN: enrollment,
		}),
	);
	const nodeId = docker("info", "--format", "{{.Swarm.NodeID}}");
	const agent = Bun.spawn(
		["bun", join(import.meta.dir, "../../agent/src/index.ts")],
		{
			env: {
				...process.env,
				LOGISTACK_API_URL: `http://127.0.0.1:${api.server.port}`,
				LOGISTACK_AGENT_TOKEN: enrollment,
				LOGISTACK_AGENT_TOKEN_PATH: join(t.workDir, "node-token"),
				LOGISTACK_NODE_ID: nodeId,
				LOGISTACK_NODE_HOSTNAME: "test-node",
				LOGISTACK_AGENT_METRICS_PORT: "0",
			},
			stdout: "ignore",
			stderr: "ignore",
		},
	);
	const stop = async () => {
		agent.kill();
		await agent.exited;
		await api.stop();
	};
	try {
		await until("the agent", () =>
			api.agents.connected().some((n) => n.nodeId === nodeId),
		);
	} catch (e) {
		await stop();
		throw e;
	}
	return { api, nodeId, stop };
}

export const containerOf = async (t: TestWorker, serviceId: string) => {
	const task = await until("a running task", () =>
		locateTask(t.ctx, serviceId),
	);
	return docker(
		...["ps", "-q", "--filter"],
		`label=com.docker.swarm.task.id=${task.taskId}`,
	);
};

export async function psql(t: TestWorker, serviceId: string, query: string) {
	const argv = ["psql", "-U", "postgres", "-tAc", query];
	const p = Bun.spawn(
		["docker", "exec", await containerOf(t, serviceId), ...argv],
		{ stderr: "inherit" },
	);
	return (await new Response(p.stdout).text()).trim();
}

export async function addPostgres(t: TestWorker, version: string) {
	const serviceId = await t.addService({
		...{ kind: "database", engine: "postgres" },
		version: pinnedVersion("postgres", version),
		...{ credentialsRef: "test", resources: {} },
	});
	await t.setEnv(serviceId, "POSTGRES_PASSWORD", "pg-secret", {
		isSecret: true,
	});
	const d = await t.deploy(serviceId);
	if (d.status !== "healthy") throw new Error(`postgres: ${d.error}`);
	return serviceId;
}

/** A page server that needs no build and stops at once. */
export const webApp = (o: Partial<ApplicationSpec> = {}): ApplicationSpec => ({
	kind: "application",
	source: { type: "image", image: BUSYBOX },
	build: { type: "image" },
	ports: [],
	replicas: 1,
	resources: {},
	command: ["sh", "-c", "exec httpd -f -p 8080 -h /tmp"],
	placement: [],
	...o,
});
