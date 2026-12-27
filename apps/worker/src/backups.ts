import {
	type BackupJob,
	backupRunChannel,
	type DatabaseEngine,
	LIVE_CHANNEL,
	type LiveMessage,
} from "@logistack/contracts";
import {
	DUMP_EXTENSION,
	databaseImage,
	decrypt,
	dockerName,
	dumpScript,
	isTerminal,
	newId,
	restoreScript,
} from "@logistack/core";
import {
	adoptedVolume,
	backupPolicy,
	backupRun,
	deployment,
	environment,
	mount,
	node,
	project,
	service,
	stack,
} from "@logistack/db";
import {
	LABEL_KIND,
	LABEL_MANAGED,
	LABEL_ORG,
	LABEL_RESOURCE,
	type Mount,
	type ServiceSpec,
} from "@logistack/docker";
import {
	type BackupDestination,
	selectForDeletion,
} from "@logistack/providers";
import { Decrypter, Encrypter, identityToRecipient } from "age-encryption";
import {
	and,
	desc,
	eq,
	inArray,
	isNotNull,
	isNull,
	lt,
	sql,
} from "drizzle-orm";
import { upsertService } from "./apply.ts";
import {
	judgeSanity,
	LSDC_CAPABILITIES,
	lsdcBackupScript,
	NOTE,
	RESTORE_DIR,
	readyScript,
	sanityScript,
	VERIFY_DATA_DIR,
	VERIFY_ENV,
	VOLUME_EXTENSION,
	verifyRestoreScript,
	volumeBackupScript,
	volumeCheckScript,
	volumeRestoreScript,
	volumeSettleScript,
} from "./backup-scripts.ts";
import { holdLock, log } from "./bus.ts";
import type { Ctx } from "./ctx.ts";
import { svcName } from "./load.ts";
import { feed, STDIN_WINDOW_BYTES, tail } from "./node-runner.ts";
import { openDestination as open } from "./open-destination.ts";
import { enqueueDeploy, enqueueReconcile } from "./queues.ts";

// Backups, verify restores and restores. Every byte goes node -> agent -> bridge -> this
// process -> the destination (or back), hashed on the way; nothing touches the control plane's disk.

const JOB_TIMEOUT_S = 6 * 3600;
/** Dump bytes the agent may run ahead of the upload; S3 pulls in 16 MiB parts. */
const ACK_WINDOW_BYTES = 8 * 1024 * 1024;
/** Objects written encrypted end in `.age`; restore decides by the key, not the policy's current setting. */
const AGE_SUFFIX = ".age";
/** `<run id>:<replicas to go back to>`. */
const PAUSE_KEY = (serviceId: string) => `ls:backup:paused:${serviceId}`;
/** Held by a deployment, and by a backup or restore that pauses the service. Taken after the volume's lock. */
export const serviceLock = (serviceId: string) =>
	`ls:lock:service:${serviceId}`;

type Policy = typeof backupPolicy.$inferSelect;
type Run = typeof backupRun.$inferSelect;
type ServiceRow = typeof service.$inferSelect;

const body = (id: string) => id.slice(id.indexOf("_") + 1);
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));
export async function publishLive(ctx: Ctx, msg: LiveMessage) {
	await ctx.bus.redis.publish(LIVE_CHANNEL, JSON.stringify(msg));
}

/** Publishes at most every 500 ms, plus the final call. */
function progress(ctx: Ctx, runId: string, total: number | null) {
	let last = 0;
	return (phase: string, bytes: number, done = false) => {
		const now = Date.now();
		if (!done && now - last < 500) return;
		last = now;
		void publishLive(ctx, {
			kind: "progress",
			channel: backupRunChannel(runId),
			phase,
			bytes,
			total,
			done,
		}).catch(() => {});
	};
}

/** The policy's destination; a local one uploads through a helper service on its node. */
export function openDestination(
	ctx: Ctx,
	id: string,
	run?: { runId: string; orgId: string },
): Promise<BackupDestination> {
	return open(
		ctx,
		id,
		run &&
			((o, fn) =>
				withHelper(
					ctx,
					{
						runId: run.runId,
						orgId: run.orgId,
						kind: "dst",
						nodeId: o.swarmNodeId,
						image: ctx.cfg.LS_BACKUP_TOOLS_IMAGE,
						command: ["sleep", String(JOB_TIMEOUT_S)],
						mounts: [
							o.type === "bind"
								? { Type: "bind", Source: o.source, Target: o.target }
								: {
										Type: "volume",
										Source: o.source,
										Target: o.target,
										VolumeOptions: {
											Labels: labels(ctx, run.orgId, id, "backup-destination"),
										},
									},
						],
					},
					fn,
				)),
	);
}

/** The service's oldest running task and its node; Swarm marks a task running only once healthy. */
export async function locateTask(
	ctx: Ctx,
	serviceId: string,
): Promise<{ nodeId: string; taskId: string } | undefined> {
	const tasks = await ctx.docker.tasks
		.list({ service: [svcName(ctx, serviceId)], "desired-state": ["running"] })
		.catch(() => []);
	const t = tasks
		.filter((t) => t.Status.State === "running" && t.NodeID)
		.sort((a, b) => (a.CreatedAt < b.CreatedAt ? -1 : 1))[0];
	return t?.NodeID ? { nodeId: t.NodeID, taskId: t.ID } : undefined;
}

/** `created`: the service was made for this restore, so a failed deployment ends the wait. */
async function waitForTask(
	ctx: Ctx,
	serviceId: string,
	timeoutMs: number,
	created: boolean,
) {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const t = await locateTask(ctx, serviceId);
		if (t) return t;
		if (created) {
			const [d] = await ctx.db
				.select({ status: deployment.status, error: deployment.error })
				.from(deployment)
				.where(eq(deployment.serviceId, serviceId))
				.orderBy(desc(deployment.createdAt))
				.limit(1);
			if (d && d.status !== "healthy" && isTerminal(d.status))
				throw new Error(
					`the new database was not deployed: ${d.error ?? d.status}`,
				);
		}
		if (Date.now() > deadline)
			throw new Error(
				`service ${serviceId} has no running task after ${timeoutMs / 1000}s`,
			);
		await Bun.sleep(1000);
	}
}

/** Where the volume's data lives: the running task's node, else the node the service is pinned to. */
async function volumeNode(ctx: Ctx, svc: ServiceRow): Promise<string> {
	const t = await locateTask(ctx, svc.id);
	if (t) return t.nodeId;
	const live = await ctx.docker.services
		.inspect(svcName(ctx, svc.id))
		.catch(() => undefined);
	const pinned = live?.Spec.TaskTemplate.Placement?.Constraints?.find((c) =>
		c.startsWith("node.id=="),
	);
	if (pinned) return pinned.slice("node.id==".length);
	if (svc.nodeId) {
		const [n] = await ctx.db
			.select({ swarm: node.swarmNodeId })
			.from(node)
			.where(eq(node.id, svc.nodeId));
		if (n) return n.swarm;
	}
	throw new Error("cannot tell which node holds the volume");
}

/** Docker name of the volume a policy reads: a mount's, or a database's data directory. */
/** The Docker volume of an owner (mount or service id): the adopted one, else the one we name. */
async function volumeDockerName(ctx: Ctx, volumeOwnerId: string) {
	const [adopted] = await ctx.db
		.select({ name: adoptedVolume.volumeName })
		.from(adoptedVolume)
		.where(eq(adoptedVolume.ownerId, volumeOwnerId));
	return (
		adopted?.name ??
		`${ctx.cfg.LS_NAME_PREFIX}${dockerName("vol", volumeOwnerId)}`
	);
}

/** Whether a policy's volume is the data of an LSDC instance, whose SQLite needs `lsdcBackupScript`. */
async function isLsdcData(ctx: Ctx, svc: ServiceRow, volumeOwnerId: string) {
	if (!svc.stackId) return false;
	const [row] = await ctx.db
		.select({ id: mount.id })
		.from(mount)
		.innerJoin(stack, eq(stack.id, svc.stackId))
		.where(
			and(
				eq(mount.id, volumeOwnerId),
				eq(mount.target, "/data"),
				eq(stack.templateId, "lsdc"),
			),
		);
	return row !== undefined;
}

function labels(ctx: Ctx, orgId: string, resource: string, kind: string) {
	return {
		[LABEL_MANAGED]: "true",
		[LABEL_RESOURCE]: resource,
		[LABEL_KIND]: kind,
		[LABEL_ORG]: orgId,
		...ctx.cfg.LS_SCOPE_LABELS,
	};
}

async function waitForLock(ctx: Ctx, key: string) {
	const release = await holdLock(ctx.bus.redis, key, JOB_TIMEOUT_S * 1000);
	if (!release)
		throw new Error(
			"another backup, restore or deployment did not finish in time; nothing was changed",
		);
	return release;
}

/** The restore that keeps this service at zero replicas. */
export async function restoreHold(ctx: Ctx, serviceId: string) {
	const [row] = await ctx.db
		.select({
			runId: service.restoreRunId,
			status: backupRun.status,
			volumeName: backupPolicy.volumeName,
		})
		.from(service)
		.leftJoin(backupRun, eq(backupRun.id, service.restoreRunId))
		.leftJoin(backupPolicy, eq(backupPolicy.id, backupRun.policyId))
		.where(and(eq(service.id, serviceId), isNotNull(service.restoreRunId)));
	return row;
}

const setHold = (ctx: Ctx, serviceId: string, runId: string | null) =>
	ctx.db
		.update(service)
		.set({ restoreRunId: runId })
		.where(eq(service.id, serviceId));

/**
 * Scales the service to zero for `fn`, keeping deployments and the reconciler off it, then back,
 * unless a restore left it on hold.
 */
async function paused<T>(
	ctx: Ctx,
	svc: ServiceRow,
	runId: string,
	fn: () => Promise<T>,
): Promise<T> {
	const release = await waitForLock(ctx, serviceLock(svc.id));
	const name = svcName(ctx, svc.id);
	const key = PAUSE_KEY(svc.id);
	const scale = async (n: number) => {
		const live = await ctx.docker.services.inspect(name);
		await upsertService(ctx, undefined, live.Spec, (current) => ({
			...current.Spec,
			Mode: { Replicated: { Replicas: n } },
		}));
	};
	try {
		const live = await ctx.docker.services.inspect(name).catch(() => undefined);
		const mode = live?.Spec.Mode;
		const now =
			mode && "Replicated" in mode ? (mode.Replicated.Replicas ?? 1) : 0;
		// Our own key: the worker died in an earlier attempt and the service is still at zero.
		const [owner, before] = ((await ctx.bus.redis.get(key)) ?? "").split(":");
		const replicas = owner === runId ? Number(before) : now;
		await ctx.bus.redis.send("SET", [
			key,
			`${runId}:${replicas}`,
			"PX",
			String(JOB_TIMEOUT_S * 1000),
		]);
		try {
			if (now) await scale(0);
			if (live) await stopped(ctx, name, live.Spec);
			return await fn();
		} finally {
			// Unreadable counts as held: a service that stays off loses nothing.
			const held = await restoreHold(ctx, svc.id).catch(() => true);
			if (replicas && !held)
				await scale(replicas).catch((e) =>
					log("error", "could not scale the service back after a backup", {
						serviceId: svc.id,
						error: errMsg(e),
					}),
				);
			await ctx.bus.redis.del(key);
		}
	} finally {
		await release();
		// A deployment that came meanwhile, and a service that was already off when we started.
		await enqueueDeploy(ctx.queues, svc.id).catch(() => {});
		await enqueueReconcile(ctx.queues, "backup or restore ended").catch(
			() => {},
		);
	}
}

/** Waits until no container of the service is left: one that still writes would spoil the data. */
async function stopped(ctx: Ctx, name: string, spec: ServiceSpec) {
	const grace =
		(spec.TaskTemplate.ContainerSpec?.StopGracePeriod ?? 1e10) / 1e6;
	const deadline = Date.now() + grace + 60_000;
	for (;;) {
		const tasks = await ctx.docker.tasks.list({ service: [name] });
		if (!tasks.some((t) => ["starting", "running"].includes(t.Status.State)))
			return;
		if (Date.now() > deadline)
			throw new Error("the service did not stop in time; nothing was changed");
		await Bun.sleep(500);
	}
}

/** Services a backup or restore paused; the reconciler leaves their replica count alone. */
export async function pausedServices(
	ctx: Ctx,
	ids: string[],
): Promise<Set<string>> {
	if (!ids.length) return new Set();
	const vals = (await ctx.bus.redis.send("MGET", ids.map(PAUSE_KEY))) as (
		| string
		| null
	)[];
	const held = await ctx.db
		.select({ id: service.id })
		.from(service)
		.where(and(inArray(service.id, ids), isNotNull(service.restoreRunId)));
	return new Set([...ids.filter((_, i) => vals[i]), ...held.map((s) => s.id)]);
}

/**
 * A one-off Swarm service pinned to `nodeId`, for work that needs stdin streamed into a
 * container the agent can exec into: a verify database, or a volume restore.
 */
export async function withHelper<T>(
	ctx: Ctx,
	o: {
		runId: string;
		orgId: string;
		kind: string;
		nodeId: string;
		image: string;
		env?: string[];
		mounts: Mount[];
		command?: string[];
	},
	/** `signal` aborts when the container stops; see `unlessStopped`. */
	fn: (swarmServiceId: string, signal: AbortSignal) => Promise<T>,
): Promise<T> {
	const name = `${ctx.cfg.LS_NAME_PREFIX}ls-${o.kind}-${body(o.runId)}`;
	const l = labels(ctx, o.orgId, o.runId, o.kind);
	// Left by an attempt whose worker died.
	await removeHelper(ctx, name);
	const { ID } = await ctx.docker.services.create({
		Name: name,
		Labels: l,
		TaskTemplate: {
			ContainerSpec: {
				Image: o.image,
				Labels: l,
				Env: o.env ?? [],
				Mounts: o.mounts,
				// `sleep` ignores SIGTERM, and there is nothing to finish.
				StopGracePeriod: 1e9,
				...(o.command ? { Command: o.command } : {}),
			},
			Placement: { Constraints: [`node.id==${o.nodeId}`] },
			RestartPolicy: { Condition: "none" },
		},
		Mode: { Replicated: { Replicas: 1 } },
	});
	try {
		const deadline = Date.now() + 180_000;
		for (;;) {
			const tasks = await ctx.docker.tasks.list({ service: [ID] });
			if (tasks.some((t) => t.Status.State === "running")) break;
			const dead = tasks.find((t) =>
				["failed", "rejected", "complete", "shutdown"].includes(t.Status.State),
			);
			if (dead)
				throw new Error(
					`${o.kind} container did not start: ${dead.Status.Err ?? dead.Status.Message}`,
				);
			if (Date.now() > deadline)
				throw new Error(`${o.kind} container not running after 180s`);
			await Bun.sleep(500);
		}
		const ac = new AbortController();
		const watch = setInterval(async () => {
			const tasks = await ctx.docker.tasks
				.list({ service: [ID] })
				.catch(() => undefined);
			if (tasks && !tasks.some((t) => t.Status.State === "running"))
				ac.abort(
					new Error("The container doing the work stopped before it was done"),
				);
		}, 3_000);
		const result = await fn(ID, ac.signal).finally(() => clearInterval(watch));
		await ctx.docker.services.remove(ID).catch(() => {});
		return result;
	} catch (e) {
		// What failed may still be writing: wait for its container.
		await removeHelper(ctx, ID).catch(() => {});
		throw e;
	}
}

/** Removes a helper and waits for its container: two must never write to one volume. */
async function removeHelper(ctx: Ctx, nameOrId: string) {
	const old = await ctx.docker.services
		.inspect(nameOrId)
		.catch(() => undefined);
	if (!old) return;
	await ctx.docker.services.remove(old.ID);
	for (const deadline = Date.now() + 60_000; ; await Bun.sleep(500)) {
		const tasks = await ctx.docker.tasks.list();
		if (
			!tasks.some((t) => t.ServiceID === old.ID && t.Status.State === "running")
		)
			return;
		if (Date.now() > deadline)
			throw new Error("the container of an earlier attempt did not stop");
	}
}

/** Runs a short script in a container and returns stdout; throws with stderr on a non-zero exit. */
export async function script(
	ctx: Ctx,
	nodeId: string,
	target:
		| { kind: "task"; taskId: string }
		| { kind: "service"; serviceId: string },
	text: string,
	timeoutSec = 300,
): Promise<string> {
	const job = ctx.nodes.runJob(nodeId, {
		kind: "exec",
		target,
		cmd: ["sh"],
		script: text,
		timeoutSec,
	});
	let out = "";
	let err = "";
	const dec = new TextDecoder();
	for await (const c of job)
		if (c.stream === "stdout") out += dec.decode(c.data, { stream: true });
		else err += dec.decode(c.data, { stream: true });
	const r = await job.result;
	if (r.exitCode !== 0)
		throw new Error(
			`exit ${r.exitCode}: ${tail(err.trim() || out.trim(), 600) || "no output"}`,
		);
	return out;
}

type Loaded = {
	policy: Policy;
	svc: ServiceRow;
	orgId: string;
};

async function load(ctx: Ctx, policyId: string): Promise<Loaded | undefined> {
	const [row] = await ctx.db
		.select({
			policy: backupPolicy,
			svc: service,
			orgId: project.organizationId,
		})
		.from(backupPolicy)
		.innerJoin(service, eq(service.id, backupPolicy.serviceId))
		.innerJoin(environment, eq(environment.id, service.environmentId))
		.innerJoin(project, eq(project.id, environment.projectId))
		.where(eq(backupPolicy.id, policyId));
	return row;
}

const engineOf = (svc: ServiceRow): DatabaseEngine => {
	if (svc.spec.kind !== "database")
		throw new Error(`service ${svc.id} is not a database`);
	return svc.spec.engine;
};
const engineImage = (svc: ServiceRow) => {
	if (svc.spec.kind !== "database") throw new Error("not a database");
	return databaseImage(svc.spec.engine, svc.spec.version);
};

/** The policy's age identity (`AGE-SECRET-KEY-1…`), or undefined when it backs up in plaintext. */
async function backupIdentity(ctx: Ctx, policy: Policy) {
	return policy.encryptionKeyEncrypted
		? decrypt(ctx.masterKey, policy.encryptionKeyEncrypted)
		: undefined;
}

/** A backup's bytes from its destination, decrypted when it is an age file. */
async function readBackup(
	ctx: Ctx,
	policy: Policy,
	dest: BackupDestination,
	objectKey: string,
): Promise<ReadableStream<Uint8Array>> {
	const body = dest.download(objectKey);
	if (!objectKey.endsWith(AGE_SUFFIX)) return body;
	const identity = await backupIdentity(ctx, policy);
	if (!identity) {
		await body.cancel();
		throw new Error("this backup is encrypted but its policy has no key");
	}
	const d = new Decrypter();
	d.addIdentity(identity);
	try {
		return await d.decrypt(body);
	} catch (e) {
		if (/no identity matched/.test(errMsg(e)))
			throw new Error(
				"this backup was encrypted with another key: the one its policy has now does not open it. Nothing was changed.",
			);
		throw e;
	}
}

/** Reads the whole stored object and fails when it is not the one the backup wrote. */
async function checkStored(
	dest: BackupDestination,
	src: Run & { objectKey: string },
	onBytes: (n: number) => void,
) {
	const hash = new Bun.CryptoHasher("sha256");
	let bytes = 0;
	for await (const chunk of dest.download(src.objectKey)) {
		hash.update(chunk);
		bytes += chunk.byteLength;
		onBytes(bytes);
	}
	if (src.checksum && src.checksum !== `sha256:${hash.digest("hex")}`)
		throw new Error(
			"the stored backup is damaged: its checksum does not match. Nothing was changed.",
		);
}

function stamp(d: Date) {
	return d.toISOString().replace(/[:.]/g, "-");
}

/** Dumps or archives, streaming into a multipart upload; returns size and checksum. */
async function backup(ctx: Ctx, l: Loaded, run: Run) {
	const { policy, svc } = l;
	if (policy.target === "volume" && svc.restoreRunId)
		throw new Error(
			"a restore of this service did not finish, so its data was not copied and the older backups are kept. Restore again or start the service first.",
		);
	const dest = await openDestination(ctx, policy.s3DestinationId, {
		runId: run.id,
		orgId: l.orgId,
	});
	const isVolume = policy.target === "volume";
	const ext = isVolume ? VOLUME_EXTENSION : DUMP_EXTENSION[engineOf(svc)];
	const identity = await backupIdentity(ctx, policy);
	const key = `backups/${policy.id}/${stamp(run.startedAt)}-${run.id}.${ext}${identity ? AGE_SUFFIX : ""}`;
	const tick = progress(ctx, run.id, null);

	const start = async () => {
		if (!isVolume) {
			const t = await locateTask(ctx, svc.id);
			if (!t) throw new Error("the database has no running task to dump");
			return ctx.nodes.runJob(t.nodeId, {
				kind: "exec",
				target: { kind: "task", taskId: t.taskId },
				cmd: ["sh"],
				script: dumpScript(engineOf(svc)),
				timeoutSec: JOB_TIMEOUT_S,
				outputLimitBytes: Number.MAX_SAFE_INTEGER,
				ackWindowBytes: ACK_WINDOW_BYTES,
			});
		}
		const nodeId = await volumeNode(ctx, svc);
		const lsdc = await isLsdcData(ctx, svc, policy.volumeName ?? "");
		return ctx.nodes.runJob(nodeId, {
			kind: "container",
			image: ctx.cfg.LS_BACKUP_TOOLS_IMAGE,
			containerName: `${ctx.cfg.LS_NAME_PREFIX}ls-bkp-${body(run.id)}`,
			labels: labels(ctx, l.orgId, run.id, "backup"),
			mounts: [
				{
					type: "volume",
					source: await volumeDockerName(ctx, policy.volumeName ?? ""),
					target: "/data",
					// Reading a database in WAL mode takes locks in its -shm file.
					readOnly: !lsdc,
				},
			],
			script: lsdc ? lsdcBackupScript : volumeBackupScript,
			...(lsdc ? { capabilities: LSDC_CAPABILITIES } : {}),
			timeoutSec: JOB_TIMEOUT_S,
			outputLimitBytes: Number.MAX_SAFE_INTEGER,
			ackWindowBytes: ACK_WINDOW_BYTES,
		});
	};

	const go = async () => {
		const job = await start();
		let dumped = 0;
		let stderr = "";
		const dec = new TextDecoder();
		const it = job[Symbol.asyncIterator]();
		const dump = new ReadableStream<Uint8Array>({
			async pull(c) {
				for (;;) {
					const { value, done } = await it.next();
					if (done) return c.close();
					if (value.stream === "stderr") {
						stderr = tail(stderr + dec.decode(value.data, { stream: true }));
						continue;
					}
					dumped += value.data.byteLength;
					tick("uploading", dumped);
					c.enqueue(value.data);
					return;
				}
			},
			async cancel() {
				await it.return?.();
			},
		});
		let sealed: ReadableStream<Uint8Array> = dump;
		if (identity) {
			const e = new Encrypter();
			e.addRecipient(await identityToRecipient(identity));
			sealed = await e.encrypt(dump);
		}
		// Size and checksum describe the stored object, ciphertext when encrypted.
		const hash = new Bun.CryptoHasher("sha256");
		let size = 0;
		const stored = sealed.pipeThrough(
			new TransformStream<Uint8Array, Uint8Array>({
				transform(chunk, c) {
					hash.update(chunk);
					size += chunk.byteLength;
					c.enqueue(chunk);
				},
			}),
		);
		try {
			await dest.upload(key, stored, {
				contentType: "application/octet-stream",
			});
			const r = await job.result;
			if (r.exitCode !== 0)
				throw new Error(
					`dump exited with ${r.exitCode}: ${stderr.trim() || "no output on stderr"}`,
				);
			if (dumped === 0) throw new Error("the dump was empty");
		} catch (e) {
			await dest.delete(key).catch(() => {});
			throw e;
		}
		tick("done", size, true);
		const note = stderr
			.split("\n")
			.find((line) => line.startsWith(NOTE))
			?.slice(NOTE.length);
		return { key, size, checksum: `sha256:${hash.digest("hex")}`, dest, note };
	};
	return isVolume && policy.pauseService ? paused(ctx, svc, run.id, go) : go();
}

/** Deletes what the policy no longer keeps under its own prefix; returns the deleted keys. */
export async function applyRetention(
	ctx: Ctx,
	policy: Policy,
	dest: BackupDestination,
	now = new Date(),
): Promise<string[]> {
	const objects = await dest.list(`backups/${policy.id}/`);
	const doomed = selectForDeletion(objects, policy.retention, now);
	for (const o of doomed) {
		await dest.delete(o.key);
		await ctx.db
			.update(backupRun)
			.set({ prunedAt: now })
			.where(
				and(eq(backupRun.policyId, policy.id), eq(backupRun.objectKey, o.key)),
			);
	}
	return doomed.map((o) => o.key);
}

async function sourceRun(ctx: Ctx, policyId: string, id?: string) {
	const [r] = await ctx.db
		.select()
		.from(backupRun)
		.where(
			id
				? eq(backupRun.id, id)
				: and(
						eq(backupRun.policyId, policyId),
						eq(backupRun.kind, "backup"),
						eq(backupRun.status, "succeeded"),
						isNull(backupRun.prunedAt),
					),
		)
		.orderBy(desc(backupRun.startedAt))
		.limit(1);
	if (!r?.objectKey || r.prunedAt)
		throw new Error(
			"no backup to read: none succeeded yet, or retention deleted it",
		);
	return r as Run & { objectKey: string };
}

/** Restores the newest backup into a throwaway database on the service's node and queries it. */
async function verify(ctx: Ctx, l: Loaded, run: Run, sourceId?: string) {
	const { svc, policy } = l;
	const engine = engineOf(svc);
	const src = await sourceRun(ctx, policy.id, sourceId);
	await ctx.db
		.update(backupRun)
		.set({ sourceRunId: src.id })
		.where(eq(backupRun.id, run.id));
	const dest = await openDestination(
		ctx,
		src.s3DestinationId ?? policy.s3DestinationId,
	);
	const nodeId =
		(await locateTask(ctx, svc.id))?.nodeId ?? (await volumeNode(ctx, svc));
	const tick = progress(ctx, run.id, src.sizeBytes);
	return withHelper(
		ctx,
		{
			runId: run.id,
			orgId: l.orgId,
			kind: "vfy",
			nodeId,
			image: engineImage(svc),
			env: VERIFY_ENV[engine],
			mounts: [{ Type: "tmpfs", Target: VERIFY_DATA_DIR[engine] }],
		},
		async (helperId, signal) => {
			const target = { kind: "service" as const, serviceId: helperId };
			tick("starting", 0, true);
			await script(ctx, nodeId, target, readyScript(engine), 200);
			const exec = ctx.nodes.exec(
				nodeId,
				{ target, cmd: ["sh", "-c", verifyRestoreScript(engine)], stdin: true },
				{
					timeoutMs: JOB_TIMEOUT_S * 1000,
					stdinWindowBytes: STDIN_WINDOW_BYTES,
					signal,
				},
			);
			await unlessStopped(
				signal,
				feed(exec, await readBackup(ctx, policy, dest, src.objectKey), (b) =>
					tick("restoring", b),
				),
			);
			const sanity = judgeSanity(
				engine,
				await script(ctx, nodeId, target, sanityScript(engine)),
			);
			if (!sanity.ok) throw new Error(sanity.detail);
			tick("done", src.sizeBytes ?? 0, true);
			return sanity.detail;
		},
	);
}

async function restore(ctx: Ctx, l: Loaded, run: Run, job: BackupJob) {
	const { policy } = l;
	const targetId = job.targetServiceId ?? policy.serviceId;
	const [target] = await ctx.db
		.select()
		.from(service)
		.where(eq(service.id, targetId));
	if (!target) throw new Error("the target service is gone");
	if (job.settleOnly) return restoreVolume(ctx, l, run, job, target);
	const src = await sourceRun(ctx, policy.id, job.sourceRunId);
	if (policy.target === "volume")
		return restoreVolume(ctx, l, run, job, target, src);

	const dest = await openDestination(
		ctx,
		src.s3DestinationId ?? policy.s3DestinationId,
	);
	const tick = progress(ctx, run.id, src.sizeBytes);
	await checkStored(dest, src, (b) => tick("checking", b));
	tick("waiting for the database", 0, true);
	const t = await waitForTask(
		ctx,
		target.id,
		10 * 60_000,
		target.id !== policy.serviceId,
	);
	const engine = engineOf(target);
	await script(
		ctx,
		t.nodeId,
		{ kind: "task", taskId: t.taskId },
		readyScript(engine),
		200,
	);
	const exec = ctx.nodes.exec(
		t.nodeId,
		{
			target: { kind: "task", taskId: t.taskId },
			cmd: ["sh", "-c", restoreScript(engine)],
			stdin: true,
		},
		{ timeoutMs: JOB_TIMEOUT_S * 1000, stdinWindowBytes: STDIN_WINDOW_BYTES },
	);
	await feed(exec, await readBackup(ctx, policy, dest, src.objectKey), (b) =>
		tick("restoring", b),
	);
	tick("done", src.sizeBytes ?? 0, true);
	return `Restored into ${target.name}`;
}

/**
 * Into a fresh volume, or over the service's own. Over its own, the archive is unpacked beside the
 * data and swapped in at the end, and `service.restoreRunId` keeps the service off from before the
 * first write until the volume holds one whole set of data, through crashes of this worker too.
 */
async function restoreVolume(
	ctx: Ctx,
	l: Loaded,
	run: Run,
	job: BackupJob,
	target: ServiceRow,
	src?: Run & { objectKey: string },
) {
	const { policy } = l;
	const tick = progress(ctx, run.id, src?.sizeBytes ?? null);
	const held = await restoreHold(ctx, target.id);
	if (
		!job.newVolume &&
		held?.volumeName &&
		held.volumeName !== policy.volumeName
	)
		throw new Error(
			`a restore of another volume of ${target.name} did not finish; restore that one again or start the service first`,
		);
	const nodeId = await volumeNode(ctx, target);
	const volume = job.newVolume
		? `${ctx.cfg.LS_NAME_PREFIX}ls-vol-${body(run.id)}`
		: await volumeDockerName(ctx, policy.volumeName ?? "");
	type Helper = {
		sh: (text: string) => Promise<string>;
		pipe: (cmd: string, phase: string) => Promise<void>;
	};
	const inHelper = <T>(fn: (h: Helper) => Promise<T>) =>
		withHelper(
			ctx,
			{
				runId: run.id,
				orgId: l.orgId,
				kind: "rst",
				nodeId,
				image: ctx.cfg.LS_BACKUP_TOOLS_IMAGE,
				command: ["sleep", String(JOB_TIMEOUT_S)],
				mounts: [
					{
						Type: "volume",
						Source: volume,
						Target: "/data",
						VolumeOptions: {
							Labels: labels(
								ctx,
								l.orgId,
								job.newVolume ? run.id : (policy.volumeName ?? ""),
								"volume",
							),
						},
					},
				],
			},
			(serviceId, signal) => {
				const target = { kind: "service" as const, serviceId };
				return fn({
					sh: (text) =>
						unlessStopped(signal, script(ctx, nodeId, target, text, 3600)),
					pipe: async (cmd, phase) => {
						if (!src) throw new Error("no backup to read");
						const dest = await openDestination(
							ctx,
							src.s3DestinationId ?? policy.s3DestinationId,
						);
						const archive = await readBackup(ctx, policy, dest, src.objectKey);
						const exec = ctx.nodes.exec(
							nodeId,
							{ target, cmd: ["sh", "-c", cmd], stdin: true },
							{
								timeoutMs: JOB_TIMEOUT_S * 1000,
								stdinWindowBytes: STDIN_WINDOW_BYTES,
								signal,
							},
						);
						await unlessStopped(
							signal,
							feed(exec, archive, (b) => tick(phase, b)),
						);
					},
				});
			},
		);

	// A new volume has no writer to race and nothing to lose.
	if (job.newVolume) {
		await inHelper((h) => h.pipe(volumeRestoreScript, "restoring"));
		tick("done", src?.sizeBytes ?? 0, true);
		return `Restored into volume ${volume}`;
	}

	/** Finishes or undoes an interrupted swap and lifts the hold; tells whose data the volume has. */
	const settle = async ({ sh }: Helper) => {
		const state = (await sh(volumeSettleScript)).trim();
		await setHold(ctx, target.id, null);
		if (state === "old") await sh(`rm -rf ${RESTORE_DIR}`);
		return state;
	};
	const staysOff = (e: unknown, why?: unknown) =>
		new Error(
			`${why ? `${errMsg(why)}. ` : ""}${target.name} stays off: the restore stopped halfway and the server could not finish or undo it (${errMsg(e)}). The data from before was not deleted. Restore again, or start the service, once the server answers.`,
		);

	await inHelper(async (h) => {
		const check = () => h.pipe(volumeCheckScript, "checking");
		// While the service still runs: a damaged backup or a full disk costs no downtime.
		if (!held) await check();
		tick("waiting for the service to stop", 0, true);
		await paused(ctx, target, run.id, async () => {
			if (held) {
				const state = await settle(h).catch((e) => {
					throw staysOff(e);
				});
				// An earlier attempt of this same run had already swapped everything in.
				if (state === "new" && (job.settleOnly || held.runId === run.id))
					return;
				if (job.settleOnly)
					throw new Error(
						`The restore was undone: ${target.name} has the data from before it.`,
					);
				await check();
			}
			// Before the hold: held without this folder means that the swap was over.
			await h.sh(`mkdir -p ${RESTORE_DIR}`).catch((e) => {
				throw new Error(`${errMsg(e)}. Nothing was changed.`);
			});
			try {
				await setHold(ctx, target.id, run.id);
				await h.pipe(volumeRestoreScript, "restoring");
				await setHold(ctx, target.id, null);
			} catch (e) {
				// A fresh helper: the old one may be dead, or still writing.
				const state = await inHelper(settle).catch((x) => {
					throw staysOff(x, e);
				});
				if (state === "old")
					throw new Error(
						`${errMsg(e)}. ${target.name} has the data from before the restore.`,
					);
			}
		});
	});
	tick("done", src?.sizeBytes ?? 0, true);
	return `Restored ${target.name}'s volume`;
}

/** `work`, or the reason its helper stopped: Docker may leave an exec's stream open then. */
async function unlessStopped<T>(signal: AbortSignal, work: Promise<T>) {
	try {
		return await Promise.race([
			work,
			new Promise<never>((_, reject) =>
				signal.addEventListener("abort", () => reject(signal.reason)),
			),
		]);
	} catch (e) {
		if (/no running container/.test(errMsg(e)))
			throw new Error(
				"The container doing the work stopped before it was done",
			);
		throw signal.aborted ? signal.reason : e;
	}
}

/**
 * Runs whose job is gone: BullMQ runs one again after its worker died, but only once. The run
 * fails, and a service that a restore holds stays off until someone restores again or starts it.
 */
export async function failLostRuns(ctx: Ctx) {
	const rows = await ctx.db
		.select({
			run: backupRun,
			orgId: project.organizationId,
			svc: { id: service.id, name: service.name, hold: service.restoreRunId },
		})
		.from(backupRun)
		.innerJoin(backupPolicy, eq(backupPolicy.id, backupRun.policyId))
		.innerJoin(
			service,
			eq(
				service.id,
				sql`coalesce(${backupRun.targetServiceId}, ${backupPolicy.serviceId})`,
			),
		)
		.innerJoin(environment, eq(environment.id, service.environmentId))
		.innerJoin(project, eq(project.id, environment.projectId))
		.where(
			and(
				eq(backupRun.status, "running"),
				lt(backupRun.startedAt, new Date(Date.now() - 60_000)),
			),
		);
	if (!rows.length) return;
	// By the run in its data: the job of a scheduled run has an id of its own.
	const jobs = await ctx.queues.backup.getJobs([
		"active",
		"waiting",
		"delayed",
		"prioritized",
	]);
	const alive = new Set(jobs.map((j) => j?.data.runId));
	for (const { run, orgId, svc } of rows) {
		if (alive.has(run.id)) continue;
		const error = `The ${run.kind} stopped twice because the worker stopped.${svc.hold === run.id ? ` ${svc.name} stays off, because its volume may hold both the data from before and part of the restored data. Restore again, or start the service: both finish or undo this restore first.` : ""}`;
		await ctx.db
			.update(backupRun)
			.set({ status: "failed", error, finishedAt: new Date() })
			.where(and(eq(backupRun.id, run.id), eq(backupRun.status, "running")));
		const key = PAUSE_KEY(svc.id);
		if ((await ctx.bus.redis.get(key))?.startsWith(`${run.id}:`))
			await ctx.bus.redis.del(key);
		await ctx.bus.publish(
			"backup.failed",
			orgId,
			{ type: "backup_run", id: run.id },
			{
				serviceId: svc.id,
				serviceName: svc.name,
				policyId: run.policyId,
				kind: run.kind,
				error,
			},
		);
	}
}

/** The row for this job: the api's (run now, restore) or a new one for a scheduler tick. */
async function claimRow(ctx: Ctx, job: BackupJob): Promise<Run> {
	if (job.runId) {
		const [r] = await ctx.db
			.select()
			.from(backupRun)
			.where(eq(backupRun.id, job.runId));
		if (r) return r;
	}
	const [r] = await ctx.db
		.insert(backupRun)
		.values({
			id: job.runId ?? newId("bkr"),
			policyId: job.policyId,
			kind: job.kind,
			sourceRunId: job.sourceRunId ?? null,
			targetServiceId: job.targetServiceId ?? null,
		})
		.onConflictDoNothing()
		.returning();
	if (r) return r;
	const [again] = await ctx.db
		.select()
		.from(backupRun)
		.where(eq(backupRun.id, job.runId ?? ""));
	if (!again) throw new Error("backup run row vanished");
	return again;
}

/** BullMQ processor for the `backup` queue. Never throws: the outcome lives on the run row. */
export async function processBackupJob(
	ctx: Ctx,
	job: BackupJob,
	updateData?: (d: BackupJob) => Promise<void>,
): Promise<Run | undefined> {
	let l = await load(ctx, job.policyId);
	if (!l) return;
	if (!job.runId && !l.policy.enabled) return;
	if (!job.runId) {
		job = { ...job, runId: newId("bkr") };
		// A stalled job that runs again then finds its row instead of starting a second one.
		await updateData?.(job);
	}
	let run = await claimRow(ctx, job);
	if (run.status !== "running") return run;
	// One job at a time per volume, and per policy for dumps: retention must see every finished run.
	const lock =
		l.policy.target === "volume"
			? `volume:${await volumeDockerName(ctx, l.policy.volumeName ?? "")}`
			: job.kind === "backup" && l.policy.id;
	const release = lock
		? await waitForLock(ctx, `ls:lock:backup:${lock}`).catch(() => undefined)
		: async () => {};
	try {
		// The wait can be long: read again what it may have changed.
		l = await load(ctx, job.policyId);
		run = await claimRow(ctx, job);
		if (!l || run.status !== "running") return run;
		return await processRun(ctx, l, run, job, release !== undefined);
	} finally {
		await release?.();
	}
}

async function processRun(
	ctx: Ctx,
	l: Loaded,
	run: Run,
	job: BackupJob,
	locked: boolean,
): Promise<Run | undefined> {
	const started = Date.now();
	let patch: Partial<Run>;
	let written: { dest: BackupDestination; key: string } | undefined;
	try {
		if (!locked)
			throw new Error(
				"another backup or restore of this data did not finish in time; nothing was changed",
			);
		if (job.kind === "backup") {
			const { key, size, checksum, dest, note } = await backup(ctx, l, run);
			written = { dest, key };
			patch = {
				status: "succeeded",
				objectKey: key,
				s3DestinationId: l.policy.s3DestinationId,
				sizeBytes: size,
				checksum,
			};
			const pruned = await applyRetention(ctx, l.policy, dest).catch((e) => {
				log("warn", "retention failed", {
					policyId: l.policy.id,
					error: errMsg(e),
				});
				return [];
			});
			const kept =
				pruned.length &&
				`Retention deleted ${pruned.length} older backup${pruned.length === 1 ? "" : "s"}`;
			patch.detail = [note, kept].filter(Boolean).join(". ") || null;
		} else if (job.kind === "verify") {
			patch = {
				status: "succeeded",
				detail: await verify(ctx, l, run, job.sourceRunId),
			};
		} else {
			patch = { status: "succeeded", detail: await restore(ctx, l, run, job) };
		}
	} catch (e) {
		patch = { status: "failed", error: tail(errMsg(e), 4000) };
		void publishLive(ctx, {
			kind: "progress",
			channel: backupRunChannel(run.id),
			phase: "failed",
			bytes: 0,
			total: null,
			done: true,
		}).catch(() => {});
	}
	const [done] = await ctx.db
		.update(backupRun)
		.set({ ...patch, finishedAt: new Date() })
		.where(eq(backupRun.id, run.id))
		.returning();
	// The service was deleted meanwhile, and its rows with it: nothing would ever remove this object.
	if (!done) await written?.dest.delete(written.key).catch(() => {});
	await ctx.bus
		.publish(
			patch.status === "succeeded" ? "backup.succeeded" : "backup.failed",
			l.orgId,
			{ type: "backup_run", id: run.id },
			{
				serviceId: l.svc.id,
				serviceName: l.svc.name,
				policyId: l.policy.id,
				kind: job.kind,
				sizeBytes: patch.sizeBytes ?? null,
				error: patch.error ?? null,
				durationMs: Date.now() - started,
			},
		)
		.catch(() => {});
	log(
		patch.status === "succeeded" ? "info" : "warn",
		`backup ${job.kind} ${patch.status}`,
		{
			runId: run.id,
			policyId: l.policy.id,
			error: patch.error,
		},
	);
	return done;
}
