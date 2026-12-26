import { expect, test } from "bun:test";
import {
	caddyDnsChallenge,
	type DnsKind,
	type DnsRecordType,
	dnsProviders,
	type Fetch,
	findZoneForHostname,
	instantiate,
	waitForPropagation,
} from "../src/index.ts";
import { fakeDns } from "./fake-dns.ts";

const seed = [
	"_sip._tcp.example.com SRV 1 5 5060 sip.example.com",
	"app.example.com A 1.1.1.1",
	"app.example.com A 2.2.2.2",
	'app.example.com TXT say "hi"',
	'example.com CAA 0 issue "ca.example"',
	"example.com MX 10 mail.example.com",
	"other.example.com A 3.3.3.3",
	"www.example.com CNAME app.example.com",
];

for (const kind of Object.keys(dnsProviders) as DnsKind[])
	test(`${kind}: an edit changes its own record set and nothing else`, async () => {
		const zone = fakeDns(kind);
		const { zoneId } = zone;
		const dns = instantiate(dnsProviders[kind], zone.config, zone);
		const list = async () =>
			(await dns.listRecords(zoneId))
				.map((r) => `${r.name} ${r.type} ${r.content}`)
				.sort();
		const ids = async (name: string, type: DnsRecordType) => [
			...new Set(
				(await dns.listRecords(zoneId, name))
					.filter((r) => r.type === type)
					.map((r) => r.id),
			),
		];
		const without = (...gone: string[]) =>
			seed.filter((s) => !gone.some((g) => s.startsWith(g)));
		expect(await list()).toEqual(seed);

		// Deleted and created again, every type is stored exactly as it was.
		const stored = zone.stored();
		for (const [name, type, value] of [
			["example.com", "MX", "10 mail.example.com"],
			["example.com", "CAA", '0 issue "ca.example"'],
			["www.example.com", "CNAME", "app.example.com"],
			["_sip._tcp.example.com", "SRV", "1 5 5060 sip.example.com"],
			["app.example.com", "TXT", 'say "hi"'],
		] as const) {
			for (const id of await ids(name, type))
				await dns.deleteRecord(zoneId, id);
			expect(await list()).toEqual(without(`${name} ${type}`));
			await dns.createRecord({ zoneId, name, type, ttl: 600, values: [value] });
			expect(zone.stored()).toEqual(stored);
		}

		await dns.upsertRecord({
			zoneId,
			name: "App.example.com.",
			type: "A",
			content: "9.9.9.9",
			ttl: 600,
		});
		expect(await list()).toEqual(
			[...without("app.example.com A"), "app.example.com A 9.9.9.9"].sort(),
		);

		const [other = ""] = await ids("other.example.com", "A");
		await dns.updateRecord(other, {
			zoneId,
			name: "moved.example.com",
			type: "A",
			ttl: 600,
			values: ["3.3.3.3"],
		});
		const [app = ""] = await ids("app.example.com", "A");
		await dns.deleteRecord(zoneId, app);
		await dns.deleteRecord(zoneId, app);
		expect(await list()).toEqual(
			[
				...without("app.example.com A", "other"),
				"moved.example.com A 3.3.3.3",
			].sort(),
		);

		const wrong = Object.fromEntries(
			Object.keys(zone.config).map((k) => [k, "sekret"]),
		);
		if (kind !== "route53") {
			const err = await instantiate(dnsProviders[kind], wrong, zone)
				.listRecords(zoneId)
				.catch((e) => e);
			expect(err.name).toBe("ProviderError");
			expect(err.message).not.toContain("sekret");
		}
	});

test("a record set with several values keeps all of them", async () => {
	for (const kind of ["hetzner", "route53", "digitalocean", "ovh"] as const) {
		const zone = fakeDns(kind);
		const dns = instantiate(dnsProviders[kind], zone.config, zone);
		const set = {
			zoneId: zone.zoneId,
			name: "app.example.com",
			type: "A" as const,
			ttl: 600,
			values: ["2.2.2.2", "3.3.3.3", "4.4.4.4"],
		};
		// An existing set is never taken over by a create.
		await expect(dns.createRecord(set)).rejects.toThrow();
		const [first] = await dns.listRecords(zone.zoneId, "app.example.com");
		await dns.updateRecord(first?.id ?? "", set);
		const now = await dns.listRecords(zone.zoneId, "app.example.com");
		expect(
			now
				.filter((r) => r.type === "A")
				.map((r) => r.content)
				.sort(),
		).toEqual(set.values);
		// Neither is it by a rename.
		const [other] = await dns.listRecords(zone.zoneId, "other.example.com");
		const stored = zone.stored();
		await expect(
			dns.updateRecord(other?.id ?? "", { ...set, values: ["3.3.3.3"] }),
		).rejects.toThrow();
		expect(zone.stored()).toEqual(stored);
	}
});

test("every zone of the account is offered, whatever page it is on", async () => {
	const second = (url: string) => /[?&]page=2\b|marker=n/.test(url);
	const domains = (n: number, name: string) =>
		Array.from({ length: n }, (_, i) => ({ domain: `${name}${i}.example` }));
	const pages: Partial<
		Record<DnsKind, (url: string, body: string) => unknown>
	> = {
		cloudflare: (url) => ({
			success: true,
			result: [
				second(url) ? { id: "2", name: "b.com" } : { id: "1", name: "a.com" },
			],
			result_info: { total_pages: 2 },
		}),
		hetzner: (url) => ({
			zones: [
				second(url) ? { id: 2, name: "b.com" } : { id: 1, name: "a.com" },
			],
			meta: { pagination: { next_page: second(url) ? null : 2 } },
		}),
		digitalocean: (url) => ({
			domains: [{ name: second(url) ? "b.com" : "a.com" }],
			links: second(url)
				? {}
				: { pages: { next: "https://api.digitalocean.com/v2/domains?page=2" } },
		}),
		porkbun: (_url, body) => ({
			status: "SUCCESS",
			domains:
				JSON.parse(body).start === "1000"
					? [{ domain: "b.com" }]
					: [{ domain: "a.com" }, ...domains(999, "x")],
		}),
		ovh: () => ["a.com", "b.com"],
	};
	const names = async (kind: DnsKind, fetch: Fetch) =>
		(
			await instantiate(dnsProviders[kind], fakeDns(kind).config, {
				fetch,
			}).listZones()
		).map((z) => z.name);
	for (const [kind, answer] of Object.entries(pages)) {
		const found = await names(kind as DnsKind, async (url, init) =>
			Response.json(answer(String(url), String(init?.body))),
		);
		expect([kind, found[0], found.at(-1)]).toEqual([kind, "a.com", "b.com"]);
	}
	expect(
		await names(
			"route53",
			async (url) =>
				new Response(
					second(String(url))
						? "<R><HostedZone><Id>/hostedzone/Z2</Id><Name>b.com.</Name></HostedZone><IsTruncated>false</IsTruncated></R>"
						: "<R><HostedZone><Id>/hostedzone/Z1</Id><Name>a.com.</Name></HostedZone><IsTruncated>true</IsTruncated><NextMarker>n</NextMarker></R>",
				),
		),
	).toEqual(["a.com", "b.com"]);
});

test("a hostname belongs to its closest zone", () => {
	const zones = ["example.com", "app.example.com", "ample.com"].map((name) => ({
		id: name,
		name,
	}));
	const zoneOf = (h: string) => findZoneForHostname(h, zones)?.id;
	expect(zoneOf("api.app.example.com")).toBe("app.example.com");
	expect(zoneOf("*.example.com")).toBe("example.com");
	expect(zoneOf("Example.COM.")).toBe("example.com");
	expect(zoneOf("xample.com")).toBeUndefined();
});

test("Caddy gets the field names its DNS modules read", () => {
	const challenge = (kind: DnsKind) =>
		caddyDnsChallenge(
			kind,
			dnsProviders[kind].configSchema.parse(fakeDns(kind).config) as never,
		);
	expect(challenge("cloudflare")).toEqual({
		name: "cloudflare",
		api_token: "tok",
	});
	expect(challenge("hetzner")).toEqual({ name: "hetzner", api_token: "tok" });
	expect(challenge("digitalocean")).toEqual({
		name: "digitalocean",
		auth_token: "tok",
	});
	expect(challenge("route53")).toEqual({
		name: "route53",
		access_key_id: "AK",
		secret_access_key: "SK",
		region: "us-east-1",
	});
	expect(challenge("ovh")).toEqual({
		name: "ovh",
		endpoint: "ovh-eu",
		application_key: "ak",
		application_secret: "as",
		consumer_key: "ck",
	});
	expect(challenge("porkbun")).toEqual({
		name: "porkbun",
		api_key: "pk",
		api_secret_key: "sk",
	});
});

test("propagation waits for every resolver, and gives up at the deadline", async () => {
	let clock = 0;
	const slept: number[] = [];
	const wait = (visibleAt: number) =>
		waitForPropagation(
			"_acme.example.com",
			{ type: "TXT", content: "tok" },
			undefined,
			{
				timeoutMs: 20_000,
				now: () => clock,
				sleep: async (ms) => {
					slept.push(ms);
					clock += ms;
				},
				fetch: async (url) =>
					Response.json({
						Answer:
							!url.startsWith("https://dns.google") || clock >= visibleAt
								? [{ type: 16, data: '"tok"' }]
								: [],
					}),
			},
		);
	await wait(5000);
	expect(slept).toEqual([2000, 4000]);
	await expect(wait(Number.POSITIVE_INFINITY)).rejects.toThrow(
		"waitForPropagation",
	);
});
