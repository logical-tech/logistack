import type { BackupJob, RestoreHold } from "@logistack/contracts";
import { backupRun, type Db, service } from "@logistack/db";
import { and, eq, inArray, ne } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { Failure } from "./errors.ts";
import { runQueues } from "./run-queues.ts";

/** The restore that keeps each of these services off, by service id. */
export async function restoreHolds(
	db: Db,
	serviceIds: string[],
): Promise<Map<string, RestoreHold>> {
	if (!serviceIds.length) return new Map();
	const source = alias(backupRun, "source");
	const rows = await db
		.select({
			serviceId: service.id,
			run: backupRun,
			sourceId: source.id,
			sourcePruned: source.prunedAt,
		})
		.from(service)
		.innerJoin(backupRun, eq(backupRun.id, service.restoreRunId))
		.leftJoin(source, eq(source.id, backupRun.sourceRunId))
		.where(inArray(service.id, serviceIds));
	return new Map(
		rows.map((r) => [
			r.serviceId,
			{
				runId: r.run.id,
				running: r.run.status === "running",
				error: r.run.error,
				sourceRunId: r.sourcePruned ? null : r.sourceId,
			},
		]),
	);
}

/** The run id is the job id, so a job runs once however often it is queued. */
export const enqueueBackupRun = (
	redisUrl: string,
	job: BackupJob & { runId: string },
) =>
	runQueues(redisUrl).backup.add("run", job, {
		jobId: job.runId,
		attempts: 1,
		removeOnComplete: { count: 200 },
		removeOnFail: { count: 500 },
	});

/**
 * Starting a service that an interrupted restore keeps off: the worker first finishes or undoes
 * that restore, so the service comes up on one whole set of data. It needs no backup for that.
 */
export async function finishRestore(
	db: Db,
	redisUrl: string,
	serviceId: string,
) {
	const hold = (await restoreHolds(db, [serviceId])).get(serviceId);
	if (!hold) return;
	const [run] = await db
		.update(backupRun)
		.set({
			status: "running",
			error: null,
			finishedAt: null,
			startedAt: new Date(),
		})
		.where(and(eq(backupRun.id, hold.runId), ne(backupRun.status, "running")))
		.returning();
	if (!run)
		throw new Failure(
			"conflict",
			"a restore is writing this service's data; the service starts when it ends",
		);
	await (await runQueues(redisUrl).backup.getJob(run.id))?.remove();
	await enqueueBackupRun(redisUrl, {
		policyId: run.policyId,
		kind: "restore",
		runId: run.id,
		targetServiceId: serviceId,
		settleOnly: true,
	});
}
