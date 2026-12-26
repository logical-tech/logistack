import { type DnsKind, type Fetch, ovhSignature } from "../src/index.ts";

/** One provider's zone `example.com` in the shape its API stores and returns it. */
type Row = Record<string, unknown> & { id: string };
type Request = {
	method: string;
	/** Path segments after the API's base. */
	path: string[];
	query: URLSearchParams;
	body: Record<string, unknown>;
	raw: string;
	headers: Headers;
	url: string;
};
type Fake = {
	config: Record<string, string>;
	zoneId: string;
	base: string;
	seed: Record<string, unknown>[];
	answer(req: Request, zone: { rows: Row[] }): unknown;
};

const PAGE = 3;
const refuse = (status: number, why: string) => new Response(why, { status });
const page = <T>(all: T[], n: number) => ({
	rows: all.slice((n - 1) * PAGE, n * PAGE),
	next: n * PAGE < all.length ? n + 1 : null,
});
const add = (zone: { rows: Row[] }, row: Record<string, unknown>) => {
	const id = String(1 + Math.max(0, ...zone.rows.map((r) => Number(r.id))));
	const added = { ...row, id };
	zone.rows.push(added);
	return added;
};
const drop = (zone: { rows: Row[] }, id?: string) => {
	const before = zone.rows.length;
	zone.rows = zone.rows.filter((r) => String(r.id) !== id);
	return before > zone.rows.length ? {} : refuse(404, "no such record");
};
const put = (zone: { rows: Row[] }, id = "", row: object, keep = {}) => {
	const i = zone.rows.findIndex((r) => String(r.id) === id);
	if (i < 0) return refuse(404, "no such record");
	const old = zone.rows[i] as Row;
	zone.rows[i] = { ...keep, ...old, ...row, id: old.id };
	return zone.rows[i];
};

const xml = (s: string) =>
	s
		.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`)
		.replaceAll("&#34;", "&quot;");
const unxml = (s: string) => s.replaceAll("&quot;", '"');
const field = (s: string, name: string) =>
	[...s.matchAll(new RegExp(`<${name}>(.*?)</${name}>`, "gs"))].map((m) =>
		String(m[1]),
	);

const bearer = (req: Request) =>
	req.headers.get("authorization") === "Bearer tok"
		? null
		: refuse(401, "bad token");

const fakes: Record<DnsKind, Fake> = {
	cloudflare: {
		config: { apiToken: "tok" },
		zoneId: "z1",
		base: "https://api.cloudflare.com/client/v4/zones/z1/dns_records",
		seed: [
			{
				type: "A",
				name: "app.example.com",
				content: "1.1.1.1",
				proxied: false,
			},
			{
				type: "A",
				name: "app.example.com",
				content: "2.2.2.2",
				proxied: false,
			},
			{ type: "TXT", name: "app.example.com", content: 'say "hi"' },
			{
				type: "A",
				name: "other.example.com",
				content: "3.3.3.3",
				proxied: false,
			},
			{
				type: "MX",
				name: "example.com",
				content: "mail.example.com",
				priority: 10,
			},
			{
				type: "CNAME",
				name: "www.example.com",
				content: "app.example.com",
				proxied: false,
			},
			{
				type: "SRV",
				name: "_sip._tcp.example.com",
				data: { priority: 1, weight: 5, port: 5060, target: "sip.example.com" },
			},
			{
				type: "CAA",
				name: "example.com",
				data: { flags: 0, tag: "issue", value: "ca.example" },
			},
		],
		answer({ method, path: [id], query, body, ...req }, zone) {
			const denied = bearer(req as Request);
			if (denied) return denied;
			if (method === "POST") return { result: add(zone, body) };
			if (method === "PUT") {
				const { ttl: _, ...rest } = body;
				const saved = put(zone, id, { ...rest, ttl: body.ttl });
				return saved instanceof Response ? saved : { result: saved };
			}
			if (method === "DELETE") return drop(zone, id);
			const found = zone.rows.filter(
				(r) =>
					[null, r.name].includes(query.get("name") as null) &&
					[null, r.type].includes(query.get("type") as null),
			);
			return {
				result: page(found, Number(query.get("page"))).rows,
				result_info: { total_pages: Math.ceil(found.length / PAGE) },
			};
		},
	},
	hetzner: {
		config: { apiToken: "tok" },
		zoneId: "42",
		base: "https://api.hetzner.cloud/v1/zones/42",
		seed: [
			{
				name: "app",
				type: "A",
				records: [{ value: "1.1.1.1" }, { value: "2.2.2.2" }],
			},
			{ name: "app", type: "TXT", records: [{ value: '"say \\"hi\\""' }] },
			{ name: "other", type: "A", records: [{ value: "3.3.3.3" }] },
			{ name: "@", type: "MX", records: [{ value: "10 mail.example.com." }] },
			{ name: "www", type: "CNAME", records: [{ value: "app.example.com." }] },
			{
				name: "_sip._tcp",
				type: "SRV",
				records: [{ value: "1 5 5060 sip.example.com." }],
			},
			{ name: "@", type: "CAA", records: [{ value: '0 issue "ca.example"' }] },
		],
		answer({ method, path, query, body, ...req }, zone) {
			const denied = bearer(req as Request);
			if (denied) return denied;
			const [rrsets, name, type, , action] = path;
			if (!rrsets) return { zone: { name: "example.com", ttl: 3600 } };
			const at = (n: unknown, t: unknown) =>
				zone.rows.find((r) => r.name === n && r.type === t);
			if (!name) {
				if (method === "POST")
					return at(body.name, body.type)
						? refuse(409, "rrset exists")
						: add(zone, body);
				const all = zone.rows.filter((r) =>
					[null, r.name].includes(query.get("name") as null),
				);
				const { rows, next } = page(all, Number(query.get("page")));
				return { rrsets: rows, meta: { pagination: { next_page: next } } };
			}
			const set = at(name, type);
			if (!set) return refuse(404, "no such rrset");
			if (method === "DELETE") return drop(zone, set.id);
			if (action) return put(zone, set.id, body);
			return { rrset: set };
		},
	},
	route53: {
		config: { accessKeyId: "AK", secretAccessKey: "SK" },
		zoneId: "Z1",
		base: "https://route53.amazonaws.com/2013-04-01/hostedzone/Z1/rrset",
		seed: [
			{ name: "app.example.com.", type: "A", values: ["1.1.1.1", "2.2.2.2"] },
			{ name: "app.example.com.", type: "TXT", values: ['"say \\"hi\\""'] },
			{ name: "example.com.", type: "CAA", values: ['0 issue "ca.example"'] },
			{ name: "example.com.", type: "MX", values: ["10 mail.example.com"] },
			{ name: "other.example.com.", type: "A", values: ["3.3.3.3"] },
			{
				name: "_sip._tcp.example.com.",
				type: "SRV",
				values: ["1 5 5060 sip.example.com"],
			},
			{ name: "www.example.com.", type: "CNAME", values: ["app.example.com"] },
		],
		answer({ method, query, raw, headers }, zone) {
			if (!headers.get("authorization")?.startsWith("AWS4-HMAC-SHA256 "))
				return refuse(403, "unsigned");
			if (method === "GET") {
				// Route 53 pages by the next set's name and type, in the zone's own order.
				const all = zone.rows.toSorted((a, b) =>
					`${a.name} ${a.type}` < `${b.name} ${b.type}` ? -1 : 1,
				);
				const from = all.findIndex(
					(r) =>
						String(r.name) >= (query.get("name") ?? "") &&
						(!query.get("type") || r.type === query.get("type")),
				);
				const rest = from < 0 ? [] : all.slice(from);
				const next = rest[PAGE];
				return new Response(
					`<R>${rest
						.slice(0, PAGE)
						.map(
							(r) =>
								`<ResourceRecordSet><Name>${r.name}</Name><Type>${r.type}</Type><TTL>${r.ttl}</TTL><ResourceRecords>${(r.values as string[]).map((v) => `<ResourceRecord><Value>${xml(v)}</Value></ResourceRecord>`).join("")}</ResourceRecords></ResourceRecordSet>`,
						)
						.join("")}<IsTruncated>${Boolean(next)}</IsTruncated>${
						next
							? `<NextRecordName>${next.name}</NextRecordName><NextRecordType>${next.type}</NextRecordType>`
							: ""
					}</R>`,
				);
			}
			const rows = [...zone.rows];
			for (const change of field(raw, "Change")) {
				const [name] = field(change, "Name");
				const [type] = field(change, "Type");
				const set = {
					name,
					type,
					ttl: Number(field(change, "TTL")[0]),
					values: field(change, "Value").map(unxml),
				};
				const i = rows.findIndex((r) => r.name === name && r.type === type);
				const [action] = field(change, "Action");
				const { id, ...old } = rows[i] ?? { id: "" };
				if (action === "CREATE" && id) return refuse(400, "set exists");
				// A DELETE must repeat the set exactly.
				if (action === "DELETE" && !Bun.deepEquals(old, set))
					return refuse(400, "values do not match");
				if (id) rows.splice(i, 1);
				if (action !== "DELETE")
					rows.push({ ...set, id: id || crypto.randomUUID() });
			}
			zone.rows = rows;
			return new Response("<ChangeInfo/>");
		},
	},
	digitalocean: {
		config: { apiToken: "tok" },
		zoneId: "example.com",
		base: "https://api.digitalocean.com/v2/domains/example.com/records",
		seed: [
			{ type: "A", name: "app", data: "1.1.1.1" },
			{ type: "A", name: "app", data: "2.2.2.2" },
			{ type: "TXT", name: "app", data: 'say "hi"' },
			{ type: "A", name: "other", data: "3.3.3.3" },
			{ type: "MX", name: "@", data: "mail.example.com.", priority: 10 },
			{ type: "CNAME", name: "www", data: "app.example.com." },
			{
				type: "SRV",
				name: "_sip._tcp",
				data: "sip.example.com.",
				priority: 1,
				weight: 5,
				port: 5060,
			},
			{ type: "CAA", name: "@", data: "ca.example", flags: 0, tag: "issue" },
		],
		answer({ method, path: [id], query, body, url, ...req }, zone) {
			const denied = bearer(req as Request);
			if (denied) return denied;
			if (method === "POST") return add(zone, body);
			if (method === "PUT") return put(zone, id, body);
			if (method === "DELETE") return drop(zone, id);
			const name = query.get("name")?.replace(/\.?example\.com$/, "") || "@";
			const found = zone.rows.filter(
				(r) =>
					!query.get("name") ||
					(r.name === name && r.type === query.get("type")),
			);
			const { rows, next } = page(found, Number(query.get("page") ?? 1));
			const link = new URL(url);
			link.searchParams.set("page", String(next));
			return {
				domain_records: rows,
				links: next ? { pages: { next: link.href } } : {},
			};
		},
	},
	ovh: {
		config: {
			applicationKey: "ak",
			applicationSecret: "as",
			consumerKey: "ck",
		},
		zoneId: "example.com",
		base: "https://eu.api.ovh.com/1.0",
		seed: [
			{ fieldType: "A", subDomain: "app", target: "1.1.1.1" },
			{ fieldType: "A", subDomain: "app", target: "2.2.2.2" },
			{ fieldType: "TXT", subDomain: "app", target: 'say "hi"' },
			{ fieldType: "A", subDomain: "other", target: "3.3.3.3" },
			{ fieldType: "MX", subDomain: "", target: "10 mail.example.com." },
			{ fieldType: "CNAME", subDomain: "www", target: "app.example.com." },
			{
				fieldType: "SRV",
				subDomain: "_sip._tcp",
				target: "1 5 5060 sip.example.com.",
			},
			{ fieldType: "CAA", subDomain: "", target: '0 issue "ca.example"' },
		],
		async answer({ method, path, query, body, raw, headers, url }, zone) {
			const clock = Math.floor(Date.now() / 1000) + 1000;
			if (path[0] === "auth") return clock;
			const timestamp = Number(headers.get("x-ovh-timestamp"));
			const signature = await ovhSignature({
				applicationSecret: "as",
				consumerKey: "ck",
				method,
				url,
				body: raw,
				timestamp,
			});
			if (
				Math.abs(timestamp - clock) > 5 ||
				headers.get("x-ovh-signature") !== signature
			)
				return refuse(403, "bad signature");
			const id = path[4];
			const staged = zone as { rows: Row[]; draft?: Row[] };
			staged.draft ??= [...zone.rows];
			const draft = { rows: staged.draft };
			// Changes reach the zone only on a refresh.
			if (path[3] === "refresh") {
				zone.rows = [...draft.rows];
				return null;
			}
			let out: unknown;
			if (method === "POST") out = add(draft, body);
			else if (method === "PUT") out = put(draft, id, body);
			else if (method === "DELETE") out = drop(draft, id);
			else if (id) out = draft.rows.find((r) => r.id === id);
			else
				out = draft.rows
					.filter(
						(r) =>
							[null, r.fieldType].includes(query.get("fieldType") as null) &&
							[null, r.subDomain].includes(query.get("subDomain") as null),
					)
					.map((r) => Number(r.id));
			staged.draft = draft.rows;
			return out;
		},
	},
	porkbun: {
		config: { apiKey: "pk", secretApiKey: "sk" },
		zoneId: "example.com",
		base: "https://api.porkbun.com/api/json/v3/dns",
		seed: [
			{ type: "A", name: "app.example.com", content: "1.1.1.1" },
			{ type: "A", name: "app.example.com", content: "2.2.2.2" },
			{ type: "TXT", name: "app.example.com", content: 'say "hi"' },
			{ type: "A", name: "other.example.com", content: "3.3.3.3" },
			{
				type: "MX",
				name: "example.com",
				content: "mail.example.com",
				prio: "10",
			},
			{ type: "CNAME", name: "www.example.com", content: "app.example.com" },
			{
				type: "SRV",
				name: "_sip._tcp.example.com",
				content: "5 5060 sip.example.com",
				prio: "1",
			},
			{ type: "CAA", name: "example.com", content: '0 issue "ca.example"' },
		],
		answer({ path: [action, , id], body }, zone) {
			const { apikey, secretapikey, ...sent } = body;
			if (apikey !== "pk" || secretapikey !== "sk")
				return { status: "ERROR", message: "Invalid API key." };
			const row = {
				...sent,
				name: [sent.name, "example.com"].filter(Boolean).join("."),
				ttl: Number(sent.ttl),
			};
			let out: unknown;
			if (action === "retrieve")
				return {
					status: "SUCCESS",
					records: zone.rows.map((r) => ({ ...r, ttl: String(r.ttl) })),
				};
			if (action === "create") out = add(zone, row);
			else if (action === "edit") out = put(zone, id, row);
			else out = drop(zone, id);
			return out instanceof Response ? out : { status: "SUCCESS" };
		},
	},
};

export function fakeDns(kind: DnsKind) {
	const fake = fakes[kind];
	const zone: { rows: Row[] } = { rows: [] };
	for (const row of fake.seed) add(zone, { ttl: 600, ...row });
	const fetch: Fetch = async (url, init = {}) => {
		if (!url.startsWith(fake.base))
			throw new Error(`unexpected call to ${url}`);
		const u = new URL(url);
		const raw = String(init.body ?? "");
		const answer = await fake.answer(
			{
				method: init.method ?? "GET",
				path: u.pathname
					.slice(new URL(fake.base).pathname.length)
					.split("/")
					.filter(Boolean)
					.map(decodeURIComponent),
				query: u.searchParams,
				body: raw.startsWith("{") ? JSON.parse(raw) : {},
				raw,
				headers: new Headers(init.headers),
				url,
			},
			zone,
		);
		return answer instanceof Response ? answer : Response.json(answer);
	};
	return {
		...fake,
		fetch,
		/** The zone as the provider stores it, ids and order aside. */
		stored: () =>
			zone.rows
				.map(({ id: _, ...row }) =>
					JSON.stringify(row, Object.keys(row).sort().concat(DEEP)),
				)
				.sort(),
	};
}
const DEEP = ["value", "priority", "weight", "port", "target", "flags", "tag"];
