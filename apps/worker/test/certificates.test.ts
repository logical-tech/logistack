import { expect, test } from "bun:test";
import { compileProxy } from "@logistack/proxy";
import { openFile, sealFile } from "../src/caddy-storage.ts";
import { type CertSubject, expiryNotices } from "../src/certs.ts";
import type { DomainRow } from "../src/load.ts";
import {
	acmeProxyChallenge,
	dnsChallengeFor,
	domainRoute,
	withAcmeDirectory,
	withAutomatedNames,
	withInstanceWildcard,
} from "../src/proxy.ts";

const PRODUCTION = "https://acme-v02.api.letsencrypt.org/directory";
const STAGING = "https://acme-staging-v02.api.letsencrypt.org/directory";
const base = {
	settings: {
		adminListen: "10.0.0.2:2019",
		acmeEmail: "ops@example.com",
		storage: { redisUrl: "redis://redis:6379/0", keyPrefix: "caddy" },
	},
	dashboard: {
		hostname: "ls.example.com",
		upstream: { host: "api", port: 80 },
	},
};
const cloudflare = dnsChallengeFor("cloudflare", { apiToken: "t" });
/** Who issues each policy's certificates: `subjects: module directory dns-provider`. */
const issuers = (config: ReturnType<typeof compileProxy>) =>
	config.apps.tls.automation.policies.map((p) => {
		const each = p.issuers.map((i) => {
			const acme = i as {
				ca?: string;
				challenges?: { dns?: { provider: { name: string } } };
			};
			return [i.module, acme.ca, acme.challenges?.dns?.provider.name]
				.filter(Boolean)
				.join(" ");
		});
		return `${p.subjects?.join() ?? "any"}: ${each.join(", ")}`;
	});
const automated = (config: ReturnType<typeof compileProxy>) =>
	(config.apps.tls as { certificates?: { automate?: string[] } }).certificates
		?.automate ?? [];

test("stored DNS provider settings become the fields its Caddy module reads", () => {
	expect(cloudflare).toEqual({
		provider: "cloudflare",
		credentials: { api_token: "t" },
	});
	expect(
		dnsChallengeFor("route53", { accessKeyId: "a", secretAccessKey: "s" }),
	).toEqual({
		provider: "route53",
		credentials: {
			access_key_id: "a",
			secret_access_key: "s",
			region: "us-east-1",
		},
	});
	for (const kind of ["gandi", "plugin"])
		expect(() => dnsChallengeFor(kind, {})).toThrow("no DNS-01 support");
});

test("a plugin's DNS provider issues through the api, with its own password", () => {
	const route = domainRoute(
		{
			...{ id: "d1", hostname: "*.apps.example.com", port: 80 },
			...{ https: true, cert: "auto" },
		} as DomainRow,
		"ls-svc-1",
		{ dnsChallenge: acmeProxyChallenge("api:3000", "dns_1", "pw") },
	);
	if (!route.ok) throw new Error(route.error);
	const { policies } = compileProxy({ ...base, routes: [route.route] }).apps.tls
		.automation;
	expect(policies[0]?.subjects).toEqual(["*.apps.example.com"]);
	expect(policies[0]?.issuers).toEqual([
		expect.objectContaining({
			challenges: {
				dns: {
					provider: {
						name: "acmeproxy",
						endpoint: "http://api:3000/acme-proxy/dns_1",
						username: "dns_1",
						password: "pw",
					},
				},
			},
		}),
	]);
});

test("the instance wildcard is issued over DNS once; every other name keeps the default issuer", () => {
	const plain = compileProxy({ ...base, routes: [] });
	const config = withInstanceWildcard(plain, "*.srv.example.com", cloudflare);
	expect(automated(config)).toEqual(["*.srv.example.com"]);
	expect(issuers(config)[0]).toBe(
		`*.srv.example.com: acme ${PRODUCTION} cloudflare`,
	);
	expect(issuers(config).slice(1)).toEqual(issuers(plain));
	const twice = withInstanceWildcard(config, "*.srv.example.com", cloudflare);
	expect(issuers(twice)).toEqual(issuers(config));
	expect(automated(twice)).toEqual(automated(config));
	expect(
		issuers(withInstanceWildcard(plain, "*.home.test", "internal"))[0],
	).toBe("*.home.test: internal");
});

test("the instance's ACME directory applies to every certificate and keeps the DNS challenge", () => {
	const config = withInstanceWildcard(
		compileProxy({ ...base, routes: [] }),
		"*.srv.example.com",
		cloudflare,
	);
	expect(withAcmeDirectory(config, "letsencrypt")).toBe(config);
	const staging = issuers(withAcmeDirectory(config, "letsencrypt-staging"));
	expect(staging[0]).toBe(`*.srv.example.com: acme ${STAGING} cloudflare`);
	expect(staging.join()).not.toContain(PRODUCTION);
	for (const line of issuers(withAcmeDirectory(config, "internal")))
		expect(line).toEndWith(": internal");
});

test("a public database name gets a certificate unless the wildcard covers it", () => {
	const config = compileProxy({ ...base, routes: [] });
	const names = ["db.example.com", "pg.apps.example.com", "db.example.com"];
	expect(
		automated(withAutomatedNames(config, names, "*.apps.example.com")),
	).toEqual(["db.example.com"]);
	expect(automated(withAutomatedNames(config, names))).toEqual([
		"db.example.com",
		"pg.apps.example.com",
	]);
	expect(withAutomatedNames(config, [])).toBe(config);
});

test("certificates at rest open only with the key that sealed them", async () => {
	const key = "0123456789abcdef0123456789abcdef";
	const pem = new TextEncoder().encode("-----BEGIN EC PRIVATE KEY-----");
	const plain = await sealFile(pem, new Date());
	expect(plain).toMatchObject({ encryption: 0, size: pem.length });
	expect(await openFile(plain)).toEqual(pem);
	const sealed = await sealFile(pem, new Date(), key);
	expect(sealed).toMatchObject({ encryption: 1, size: pem.length });
	expect(await openFile(sealed, key)).toEqual(pem);
	await expect(openFile(sealed)).rejects.toThrow("encryption is off");
	await expect(openFile(sealed, "f".repeat(32))).rejects.toThrow();
	await expect(openFile({ ...plain, compression: 1 })).rejects.toThrow(
		"compressed",
	);
});

const now = new Date("2026-11-03T00:00:00Z");
const managed = (names: string[], daysLeft: number): CertSubject => ({
	source: "managed",
	cert: {
		...{ names, issuer: "R11", notBefore: now.toISOString() },
		notAfter: new Date(+now + daysLeft * 86_400_000 + 3_600_000).toISOString(),
	},
});
const on = (hostname: string, serviceId: string, organizationId = "a") => ({
	...{ id: hostname, hostname, serviceId, organizationId },
	...{ tls: "auto" as const, customCertificateId: null, projectId: "prj" },
});

test.each([
	[30, []],
	[15, []],
	[14, [14]],
	[8, [14]],
	[7, [7]],
	[3, [3]],
	[0, [3]],
	[-1, []],
])("a certificate with %i days left is announced at %p", (days, at) => {
	expect(
		expiryNotices(
			[managed(["a.example.com"], days)],
			[on("a.example.com", "s1")],
			now,
		).map((n) => n.payload.threshold as number),
	).toEqual(at);
});

test("a wildcard over many services is one notice for each organization it serves, and no other", () => {
	const notices = expiryNotices(
		[managed(["*.srv.example.com"], 5)],
		[
			on("a.srv.example.com", "s1"),
			on("b.srv.example.com", "s2"),
			on("c.srv.example.com", "s3", "b"),
			on("x.other.org", "s4", "c"),
			{ ...on("d.srv.example.com", "s5", "d"), tls: "none" as const },
		],
		now,
	);
	expect(
		notices.map((n) => [
			...[n.organizationId, n.payload.domains],
			...[n.payload.projectId, n.payload.serviceId],
		]),
	).toEqual([
		["a", 2, "prj", undefined],
		["b", 1, "prj", "s3"],
	]);
	expect(new Set(notices.map((n) => n.dedupeKey)).size).toBe(2);
});
