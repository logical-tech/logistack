import { expect, test } from "bun:test";
import {
	checkSponsorKey,
	dataKeyAad,
	decrypt,
	deriveCaddyStorageKey,
	encrypt,
	importMasterKey,
	loadMasterKeys,
	newWrappedDataKey,
	readPluginDetail,
	readPluginIndex,
	rewrapDataKey,
	seal,
	secretValueAad,
	unseal,
	unwrapDataKey,
	verifyIndexResponse,
} from "../src/index.ts";

const k1 = Buffer.alloc(32, 1).toString("base64");
const k2 = Buffer.alloc(32, 2).toString("base64");
const V1 = "v1:VmmxokMGupbocU7S:pxW8yg2txSnxR3NkyIrhndjQFIDlvTbluQ==";
const V2 = "v2:AQnyl2+eN2P7GxDz:OdinkWUoQDQSNFkdpQ4MDXG5tTDt6qRkLg==";
const CADDY = "49eedf38025a34ff7a9f967a41355b24";
/** How many of the attempts were refused. */
const refused = async (...attempts: Promise<unknown>[]) =>
	(await Promise.allSettled(attempts)).filter((r) => r.status === "rejected")
		.length;
const flip = (payload: string, part: number) => {
	const parts = payload.split(":");
	const bytes = Buffer.from(parts[part] as string, "base64");
	bytes[0] = (bytes[0] as number) ^ 1;
	parts[part] = bytes.toString("base64");
	return parts.join(":");
};

test("values open with the right key only and never when altered", async () => {
	const key = await importMasterKey(k1);
	for (const value of ["", "pässwörd 🔑"]) {
		const sealed = await encrypt(key, value);
		expect(sealed).toStartWith("v1:");
		expect(await decrypt(key, sealed)).toBe(value);
	}
	const sealed = await encrypt(key, "same");
	expect(await encrypt(key, "same")).not.toBe(sealed);
	const other = await importMasterKey(k2);
	const attempts = [
		decrypt(other, sealed),
		decrypt(key, flip(sealed, 1)),
		decrypt(key, flip(sealed, 2)),
		decrypt(key, sealed.replace("v1", "v2")),
		decrypt(key, `${sealed}:x`),
		importMasterKey(btoa("short")),
	];
	expect(await refused(...attempts)).toBe(attempts.length);
});

test("values stored before today still open: the formats are fixed", async () => {
	const { masterKey, secretsKek } = await loadMasterKeys(k1);
	expect(await decrypt(masterKey, V1)).toBe("old value");
	expect(await unseal(secretsKek, "aad", V2)).toBe("old value");
	expect(await deriveCaddyStorageKey(k1)).toBe(CADDY);
	expect(secretValueAad("org", "sec", 3)).toBe("secret_version:org:sec:3");
	expect(dataKeyAad("org", 2)).toBe("secret_key:org:2");
});

test("a managed secret opens only in its own organization, row and version", async () => {
	const { secretsKek } = await loadMasterKeys(k1);
	const wrapped = await newWrappedDataKey(secretsKek, "org", 1);
	const key = await unwrapDataKey(secretsKek, "org", 1, wrapped);
	const aad = secretValueAad("org", "sec_a", 1);
	const sealed = await seal(key, aad, "hunter2");
	expect(await unseal(key, aad, sealed)).toBe("hunter2");
	expect(
		await refused(
			unwrapDataKey(secretsKek, "evil", 1, wrapped),
			unwrapDataKey(secretsKek, "org", 2, wrapped),
			unseal(key, secretValueAad("org", "sec_b", 1), sealed),
			unseal(key, secretValueAad("org", "sec_a", 2), sealed),
			unseal(key, secretValueAad("evil", "sec_a", 1), sealed),
			unseal(key, aad, flip(sealed, 2)),
		),
	).toBe(6);
});

test("during a key rotation old values open, afterwards only rewritten ones do", async () => {
	const old = await loadMasterKeys(k1);
	const value = await encrypt(old.masterKey, "v");
	const wrapped = await newWrappedDataKey(old.secretsKek, "org", 1);
	const sealed = await seal(
		await unwrapDataKey(old.secretsKek, "org", 1, wrapped),
		"row",
		"s",
	);
	const rotating = await loadMasterKeys(k2, k1);
	const done = await loadMasterKeys(k2);
	expect(await decrypt(rotating.masterKey, value)).toBe("v");
	expect(
		await unseal(
			await unwrapDataKey(rotating.secretsKek, "org", 1, wrapped),
			"row",
			sealed,
		),
	).toBe("s");
	expect(
		await refused(
			decrypt(done.masterKey, value),
			unwrapDataKey(done.secretsKek, "org", 1, wrapped),
		),
	).toBe(2);
	const moved = await rewrapDataKey(
		old.secretsKek,
		done.secretsKek,
		"org",
		1,
		wrapped,
	);
	const key = await unwrapDataKey(done.secretsKek, "org", 1, moved);
	expect(await unseal(key, "row", sealed)).toBe("s");
});

const signer = async () => {
	const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
		"sign",
		"verify",
	])) as unknown as CryptoKeyPair;
	const id = Buffer.from(
		await crypto.subtle.exportKey("raw", pair.publicKey),
	).toString("base64url");
	const sign = async (text: string) =>
		Buffer.from(
			await crypto.subtle.sign(
				"Ed25519",
				pair.privateKey,
				new TextEncoder().encode(text),
			),
		).toString("base64url");
	return { id, sign };
};

test("a sponsor key counts only when a trusted key signed it, and it expires", async () => {
	const ours = await signer();
	const theirs = await signer();
	const make = async (by: typeof ours, amount = 15) => {
		const claims = {
			v: 1,
			sub: "s",
			kind: "once",
			amount,
			currency: "eur",
			iat: 1,
			exp: 100,
		};
		const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
		return { payload, signature: await by.sign(payload) };
	};
	const good = await make(ours);
	const check = (k: { payload: string; signature: string }, now = 0) =>
		checkSponsorKey(`lss_${k.payload}.${k.signature}`, now, [ours.id]);
	expect(await check(good)).toMatchObject({ ok: true, expired: false });
	expect(await check(good, 99_999)).toMatchObject({ expired: false });
	expect(await check(good, 100_000)).toMatchObject({ ok: true, expired: true });
	const rejected = { ok: false, reason: "signature" };
	expect(await check(await make(theirs))).toMatchObject(rejected);
	expect(
		await check({ ...good, payload: (await make(ours, 99)).payload }),
	).toMatchObject(rejected);
});

test("a plugin index answer counts only when signed by a trusted key and about that plugin", async () => {
	const ours = await signer();
	const theirs = await signer();
	const payload = JSON.stringify({ plugins: [] });
	const body = async (by: typeof ours) => ({
		keyId: by.id,
		payload,
		signature: await by.sign(payload),
	});
	const good = await body(ours);
	expect(await verifyIndexResponse(good, [ours.id])).toMatchObject({
		ok: true,
	});
	expect(await verifyIndexResponse(await body(theirs), [ours.id])).toEqual({
		ok: false,
		reason: "unknown_key",
	});
	expect(
		await verifyIndexResponse({ ...good, payload: `${payload} ` }, [ours.id]),
	).toEqual({ ok: false, reason: "signature" });
	const plugin = {
		id: "acme.uptime",
		publisher: "acme",
		installs: 0,
		versions: [],
	};
	const detail = { v: 1, kind: "plugin", issuedAt: "2026-01-01", plugin };
	expect(readPluginDetail(detail, "acme.uptime")).not.toBeNull();
	expect(readPluginDetail(detail, "acme.other")).toBeNull();
	const index = { v: 1, kind: "index", issuedAt: "2026-01-01" };
	expect(
		readPluginIndex({ ...index, plugins: [plugin, { id: "Not An Id" }] }),
	).toMatchObject({ plugins: [], skipped: 2 });
	expect(readPluginIndex(detail)).toBeNull();
});
