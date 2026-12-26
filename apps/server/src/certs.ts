import { z } from "zod";
import { parseJson } from "./events.ts";
import { CERTS_KEY, redisFor } from "./redis.ts";

/** Mirrors `CertSnapshot` in apps/worker/src/certs.ts, which writes it from Caddy's storage. */
const ManagedCert = z.object({
	names: z.array(z.string()),
	issuer: z.string(),
	notBefore: z.string(),
	notAfter: z.string(),
});
const CertSnapshot = z.object({ at: z.string(), certs: z.array(ManagedCert) });
export type ManagedCert = z.infer<typeof ManagedCert>;

/** The worker rewrites the snapshot at least every 15 minutes; an older one says it stopped. */
const SNAPSHOT_MAX_AGE = 3_600_000;

async function readSnapshot(redisUrl: string) {
	const raw = await redisFor(redisUrl)
		.get(CERTS_KEY)
		.catch(() => null);
	return CertSnapshot.safeParse(raw ? parseJson(raw) : undefined).data;
}

/** Certificates Caddy issued and stored; empty until the worker's first pass. */
export async function managedCertificates(
	redisUrl: string,
): Promise<ManagedCert[]> {
	return (await readSnapshot(redisUrl))?.certs ?? [];
}

/** The same list, or null when nobody has checked lately: no answer is not "no certificates". */
export async function checkedCertificates(
	redisUrl: string,
): Promise<ManagedCert[] | null> {
	const snapshot = await readSnapshot(redisUrl);
	return snapshot && Date.now() - Date.parse(snapshot.at) < SNAPSHOT_MAX_AGE
		? snapshot.certs
		: null;
}
