import { z } from "zod";
import { RunStatus } from "./enums.ts";
import { RestoreHold } from "./operations.ts";

/** Limits of a managed LSDC instance: CPU and RAM on the container, storage enforced by LSDC. */
export const LsdcLimits = z.object({
	/** Cores, fractional allowed. */
	cpu: z.number().min(0.1).max(64),
	ramMb: z.int().min(128).max(262_144),
	storageMb: z.int().min(64).max(10_000_000),
});
export type LsdcLimits = z.infer<typeof LsdcLimits>;

const Currency = z.string().regex(/^[A-Z]{3}$/, "a 3-letter currency code");

/** The nightly copy of an instance's data volume that LogiStack makes. */
export const LsdcBackup = z.object({
	policyId: z.string(),
	enabled: z.boolean(),
	destinationId: z.string(),
	destinationName: z.string(),
	/** False: the copies are lost together with this server. */
	offsite: z.boolean(),
	/** On the disk of the server LogiStack runs on; false with `offsite` false is another of its machines. */
	thisServer: z.boolean(),
	/** How the newest run ended; null before the first one. */
	lastStatus: RunStatus.nullable(),
	/** When the newest good copy that still exists was started. */
	lastGoodAt: z.string().nullable(),
});
export type LsdcBackup = z.infer<typeof LsdcBackup>;

/**
 * Where the nightly copies go: a backup destination, or null for this server's disk. Left out,
 * the oldest destination outside this server, and the disk when there is none.
 */
const BackupDestinationId = z.string().min(1).nullable().optional();
const BackupTimezone = z
	.string()
	.refine((timeZone) => {
		try {
			new Intl.DateTimeFormat("en", { timeZone });
			return true;
		} catch {
			return false;
		}
	}, "unknown time zone")
	.default("UTC");

export const LsdcBackupInput = z.object({
	destinationId: BackupDestinationId,
	/** The zone whose night the copy runs in. */
	timezone: BackupTimezone,
});
export type LsdcBackupInput = z.input<typeof LsdcBackupInput>;

export const LsdcInstance = z.object({
	/** The stack id: one stack per instance. */
	id: z.string(),
	serviceId: z.string(),
	name: z.string(),
	projectId: z.string(),
	projectName: z.string(),
	environmentId: z.string(),
	environmentName: z.string(),
	hostname: z.string().nullable(),
	desiredState: z.enum(["running", "stopped"]),
	customer: z.string().nullable(),
	priceCents: z.int().nullable(),
	currency: z.string(),
	/** Null fields are unlimited. */
	limits: z.object({
		cpu: z.number().nullable(),
		ramMb: z.int().nullable(),
		storageMb: z.int().nullable(),
	}),
	/** LSDC_ENV_TYPE=managed: the customer cannot update or download backups. */
	managed: z.boolean(),
	/** Null: LogiStack makes no copy of this instance. */
	backup: LsdcBackup.nullable(),
	/** A restore that keeps the instance off; null normally. */
	restore: RestoreHold.nullable(),
	createdAt: z.string(),
});
export type LsdcInstance = z.infer<typeof LsdcInstance>;

/** Read live from the instance's `GET /api/instance/usage` with its management key. */
export const LsdcUsage = z.discriminatedUnion("reachable", [
	z.object({
		reachable: z.literal(true),
		cpu: z.number().nullable(),
		ramMb: z.number().nullable(),
		storageMb: z.number(),
	}),
	z.object({ reachable: z.literal(false), reason: z.string() }),
]);
export type LsdcUsage = z.infer<typeof LsdcUsage>;

export const LsdcProvisionInput = z.object({
	customer: z.string().trim().min(1).max(100),
	/** Empty: a generated hostname. */
	domain: z.string().trim().max(253).default(""),
	/** Empty: the instance starts with its setup wizard. */
	adminEmail: z.union([z.email(), z.literal("")]).default(""),
	blueprintUrl: z
		.union([z.url({ protocol: /^https$/ }), z.literal("")])
		.default(""),
	limits: LsdcLimits,
	priceCents: z.int().min(0).nullable().default(null),
	currency: Currency.default("EUR"),
	backup: LsdcBackupInput.prefault({}),
});
export type LsdcProvisionInput = z.infer<typeof LsdcProvisionInput>;

export const LsdcProvisionResult = z.object({
	instance: LsdcInstance,
	/** Shown once: the first admin's generated password, when adminEmail was given. */
	adminPassword: z.string().nullable(),
	/** Shown once: the key that opens the copies sent outside this server. */
	backupKey: z.string().nullable(),
});
export type LsdcProvisionResult = z.infer<typeof LsdcProvisionResult>;

export const LsdcBackupResult = LsdcProvisionResult.pick({
	instance: true,
	backupKey: true,
});
export type LsdcBackupResult = z.infer<typeof LsdcBackupResult>;

export const LsdcInstanceUpdate = z
	.object({
		customer: z.string().trim().min(1).max(100).nullable(),
		priceCents: z.int().min(0).nullable(),
		currency: Currency,
		/** Changing limits redeploys the instance. */
		limits: LsdcLimits,
	})
	.partial();
export type LsdcInstanceUpdate = z.infer<typeof LsdcInstanceUpdate>;
