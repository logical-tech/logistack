import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { X509Certificate } from "node:crypto";
import { connect as tlsConnect } from "node:tls";
import { encrypt } from "@logistack/core";
import {
	certificate,
	dnsProvider,
	domain,
	homeProxy,
	homeProxyRoute,
	instanceSettings,
	registry,
	service,
} from "@logistack/db";
import type { CaddyConfig } from "@logistack/proxy";
import { eq, inArray } from "drizzle-orm";
import { planAcmeImport, storeInCaddy } from "../src/acme-import.ts";
import { checkCertificates, readCaddyCerts } from "../src/certs.ts";
import { svcName } from "../src/load.ts";
import { localRegistryName } from "../src/local-registry.ts";
import { syncProxy, watchCaddy } from "../src/proxy.ts";
import {
	BUSYBOX,
	docker,
	hasDocker,
	id,
	type TestWorker,
	testWorker,
	until,
	webApp,
} from "./harness.ts";

const fixture = (name: string) =>
	Bun.file(`${import.meta.dir}/fixtures/${name}`).text();

describe.skipIf(!hasDocker)("proxy", () => {
	let t: TestWorker;
	let web: string;
	let ports: { admin: number; https: number };
	let pushed: CaddyConfig | undefined;
	let sabotage = false;
	const task = { ID: "caddy-1", state: "running", up: true };
	let admin: ReturnType<typeof Bun.serve>;
	const events: string[] = [];

	beforeAll(async () => {
		t = await testWorker("prx");
		const { prefix, tag } = t;
		const label = ["--label", `logistack.test=${tag}`];
		web = await t.addService(webApp());
		docker("network", "create", ...label, `${prefix}net`);
		const run = (name: string, ...args: string[]) =>
			docker(
				...["run", "-d", "--rm", "--name", `${prefix}${name}`, ...label],
				...["--network", `${prefix}net`, ...args],
			);
		run(
			"web",
			...["--network-alias", svcName(t.ctx, web), BUSYBOX, "sh", "-c"],
			"echo served > /tmp/index.html; exec httpd -f -p 8080 -h /tmp",
		);
		run(
			"caddy",
			...["-p", "127.0.0.1::2019", "-p", "127.0.0.1::443"],
			...["-e", "CADDY_ADMIN=0.0.0.0:2019", "caddy:2.11.7-alpine"],
			...["caddy", "run"],
		);
		const port = (p: number) =>
			Number(docker("port", `${prefix}caddy`, `${p}`).split(":").at(-1));
		ports = { admin: port(2019), https: port(443) };

		// Swarm's view of the Caddy task, and its admin address: a real Caddy behind it, minus the
		// Redis storage module only our own image has.
		t.ctx.docker.tasks.list = async () =>
			[
				{
					ID: task.ID,
					Status: { State: task.state },
					NetworksAttachments: [
						{
							Network: { Spec: { Name: t.ctx.cfg.LS_CONTROL_NETWORK } },
							Addresses: ["127.0.0.1/24"],
						},
					],
				},
			] as never;
		admin = Bun.serve({
			...{ hostname: "127.0.0.1", port: 2019 },
			async fetch(req) {
				if (!task.up) return new Response("booting", { status: 503 });
				const path = new URL(req.url).pathname;
				const to = `http://127.0.0.1:${ports.admin}${path}`;
				if (path !== "/load") return fetch(to);
				const config = (await req.json()) as CaddyConfig;
				pushed = structuredClone(config);
				const { storage: _, ...rest } = config as CaddyConfig & {
					storage: unknown;
				};
				return fetch(to, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						...rest,
						admin: { ...config.admin, listen: "0.0.0.0:2019" },
						...(sabotage && { apps: { ...config.apps, nonsense: {} } }),
					}),
				});
			},
		});
		await until("caddy", () =>
			fetch(`http://127.0.0.1:${ports.admin}/config/`).then(
				(r) => r.ok,
				() => false,
			),
		);
		const publish = t.ctx.bus.publish;
		t.ctx.bus.publish = async (type, org, resource, payload) => {
			events.push(`${type} ${payload?.hostname}`);
			return publish(type, org, resource, payload);
		};
	}, 90_000);
	afterAll(() => {
		admin?.stop(true);
		return t?.stop();
	}, 60_000);

	const addDomain = async (
		hostname: string,
		more: Partial<typeof domain.$inferInsert> = {},
	) =>
		id(
			await t.db
				.insert(domain)
				.values({ serviceId: web, hostname, port: 8080, ...more })
				.returning(),
		);
	const statusOf = async (domainId: string) =>
		(await t.db.select().from(domain).where(eq(domain.id, domainId)))[0];
	/** GET over TLS with the hostname's SNI; the status code, body and certificate serial. */
	const get = (hostname: string) =>
		new Promise<{ status: string; body: string; serial: string }>(
			(resolve, reject) => {
				let out = "";
				const s = tlsConnect(
					{
						...{ host: "127.0.0.1", port: ports.https },
						...{ servername: hostname, rejectUnauthorized: false },
					},
					() => {
						serial = s.getPeerCertificate().serialNumber;
						s.write(
							`GET / HTTP/1.1\r\nHost: ${hostname}\r\nConnection: close\r\n\r\n`,
						);
					},
				);
				let serial = "";
				s.on("data", (d) => {
					out += d;
				});
				s.on("end", () => {
					const [head = "", body = ""] = out.split("\r\n\r\n");
					resolve({ status: head.split(" ")[1] ?? "", body, serial });
				});
				s.on("error", reject);
			},
		);
	const serves = (hostname: string) =>
		until(`${hostname} over TLS`, () =>
			get(hostname).then(
				(r) => r.status === "200" && r,
				() => false,
			),
		);

	test("without a dashboard hostname nothing is pushed", async () => {
		await t.db.insert(instanceSettings).values({ acmeDirectory: "internal" });
		expect(await syncProxy(t.ctx)).toMatchObject({ skipped: true });
		expect(pushed).toBeUndefined();
		await t.db
			.update(instanceSettings)
			.set({ publicUrl: "https://panel.example.test" });
	});

	test("domains are served with their certificates, and a bad row only fails itself", async () => {
		const pem = await fixture("custom-cert.pem");
		const cert = async (name: string, key: string) =>
			id(
				await t.db
					.insert(certificate)
					.values({
						...{ organizationId: t.orgId, name, certPem: pem, sans: [] },
						keyPemEncrypted: await encrypt(t.ctx.masterKey, await fixture(key)),
						notAfter: new Date("2035-01-01"),
					})
					.returning(),
			);
		const custom = { cert: "custom" as const };
		const good = await addDomain("app.example.test");
		const own = await addDomain("own.example.test", {
			...{ ...custom, customCertificateId: await cert("a", "custom-key.pem") },
		});
		const mismatched = await addDomain("bad.example.test", {
			...{ ...custom, customCertificateId: await cert("b", "other-key.pem") },
		});
		const wildcard = await addDomain("*.example.test");

		expect(await syncProxy(t.ctx)).toEqual({ instances: 1, failures: [] });

		expect(await serves("app.example.test")).toMatchObject({
			body: expect.stringContaining("served"),
		});
		expect(await statusOf(good)).toMatchObject({ status: "active" });
		expect(await statusOf(own)).toMatchObject({ status: "active" });
		const loaded = JSON.stringify(pushed?.apps.tls);
		expect(loaded).toContain(JSON.stringify(pem));
		expect(loaded).not.toContain(
			JSON.stringify(await fixture("other-key.pem")),
		);
		expect(await statusOf(mismatched)).toMatchObject({
			status: "error",
			statusMessage: expect.stringContaining("does not match"),
		});
		expect(await statusOf(wildcard)).toMatchObject({
			status: "error",
			statusMessage: expect.stringContaining("DNS provider"),
		});
	});

	test("a config Caddy refuses leaves the old one serving and is announced once", async () => {
		const app = (await t.db.select().from(domain)).find(
			(d) => d.hostname === "app.example.test",
		)?.id as string;
		events.length = 0;
		sabotage = true;
		const added = await addDomain("new.example.test");
		const refused = await syncProxy(t.ctx);
		expect(refused.failures).toHaveLength(1);
		expect(await statusOf(app)).toMatchObject({ status: "error" });
		expect((await get("app.example.test")).status).toBe("200");
		await syncProxy(t.ctx);
		const mine = () => events.filter((e) => e.endsWith(" app.example.test"));
		expect(mine()).toEqual(["domain.error app.example.test"]);

		sabotage = false;
		await syncProxy(t.ctx);
		expect(mine()[1]).toBe("domain.active app.example.test");
		expect(await statusOf(added)).toMatchObject({ status: "active" });
		await serves("new.example.test");
	});

	test("a new Caddy gets its routes once it answers, before Swarm calls it running", async () => {
		const asked = () => t.ctx.queues.proxy.getJobCounts("waiting");
		const stop = new AbortController();
		const watching = watchCaddy(t.ctx, stop.signal);
		await until("the first Caddy", async () => (await asked()).waiting === 1);
		Object.assign(task, { ID: "caddy-2", state: "starting", up: false });
		events.length = 0;
		// Not up yet: nothing to push to, and no domain is called broken for it.
		expect(await syncProxy(t.ctx)).toEqual({ instances: 0, failures: [] });
		await Bun.sleep(1_500);
		expect((await asked()).waiting).toBe(1);
		task.up = true;
		await until("the new Caddy", async () => (await asked()).waiting === 2);
		expect(await syncProxy(t.ctx)).toEqual({ instances: 1, failures: [] });
		expect(events).toEqual([]);
		await Bun.sleep(1_500);
		expect((await asked()).waiting).toBe(2);
		stop.abort();
		await watching;
		task.state = "running";
	});

	test("a stopped service's domain is taken off the proxy", async () => {
		await t.db.update(service).set({ desiredState: "stopped" });
		await syncProxy(t.ctx);
		expect(JSON.stringify(pushed)).not.toContain("app.example.test");
		expect(JSON.stringify(pushed)).toContain("panel.example.test");
		await t.db.update(service).set({ desiredState: "running" });
	});

	test("a DNS provider that cannot prove a name fails that name only; the local registry is served", async () => {
		const provider = async (
			values: Partial<typeof dnsProvider.$inferInsert>,
			credentials: object,
		) =>
			id(
				await t.db
					.insert(dnsProvider)
					.values({
						...{ organizationId: t.orgId, name: "dns", kind: "cloudflare" },
						credentialsEncrypted: await encrypt(
							t.ctx.masterKey,
							JSON.stringify(credentials),
						),
						...values,
					} as typeof dnsProvider.$inferInsert)
					.returning(),
			);
		const withoutSecret = await provider({ kind: "plugin", name: "p" }, {});
		const cloudflare = await provider(
			{ zonesCache: [{ id: "z", name: "example.test" }] },
			{ apiToken: "cf-token" },
		);
		const failing = await addDomain("*.plugin.example.test", {
			dnsProviderId: withoutSecret,
		});
		await t.db.insert(registry).values({
			...{ organizationId: t.orgId, kind: "local" },
			url: "registry.example.test",
		});
		await t.db.update(instanceSettings).set({ localRegistryEnabled: false });
		await syncProxy(t.ctx);
		expect(await statusOf(failing)).toMatchObject({
			...{ status: "error", statusMessage: expect.stringContaining("DNS-01") },
		});
		expect(JSON.stringify(pushed)).toContain("app.example.test");
		expect(JSON.stringify(pushed)).not.toContain("registry.example.test");

		const wild = await addDomain("*.cf.example.test", {
			dnsProviderId: cloudflare,
		});
		await t.db.update(instanceSettings).set({
			...{ localRegistryEnabled: true, customWildcard: "*.apps.example.test" },
			acmeDirectory: "letsencrypt-staging",
		});
		// The stock Caddy here has no Cloudflare module and refuses it: what was sent is what counts.
		await syncProxy(t.ctx);
		const sent = JSON.stringify(pushed);
		expect(sent).toContain("registry.example.test");
		expect(sent).toContain(`"dial":"${localRegistryName(t.ctx)}:5000"`);
		const policies = JSON.stringify(pushed?.apps.tls.automation.policies);
		for (const name of ["*.cf.example.test", "*.apps.example.test"])
			expect(policies).toContain(name);
		expect(policies).toContain("cf-token");
		expect(policies).toContain("acme-staging");

		await t.db.update(instanceSettings).set({
			...{ localRegistryEnabled: false, customWildcard: null },
			acmeDirectory: "internal",
		});
		await t.db.delete(domain).where(inArray(domain.id, [failing, wild]));
		expect((await syncProxy(t.ctx)).failures).toEqual([]);
	});

	test("home proxy names answer private addresses only", async () => {
		await t.db.insert(homeProxy).values({ zone: "home.test", tls: "internal" });
		await t.db
			.insert(homeProxyRoute)
			.values({ name: "nas", upstream: "192.168.1.10:5000" });
		expect((await syncProxy(t.ctx)).failures).toEqual([]);
		type Route = {
			match?: { host?: string[] }[];
			handle?: { routes?: unknown[] }[];
		};
		const all = Object.values(
			(
				(pushed as CaddyConfig).apps.http as unknown as {
					servers: Record<string, { routes: Route[] }>;
				}
			).servers,
		).flatMap((s) => s.routes);
		const nas = all.filter((r) =>
			r.match?.some((m) => m.host?.includes("nas.home.test")),
		);
		expect(nas.length).toBeGreaterThan(0);
		const guarded = JSON.stringify(nas);
		expect(guarded).toContain("192.168.0.0/16");
		expect(guarded).toContain('"status_code":403');
		expect(guarded).not.toContain("0.0.0.0/0");
		await t.db.delete(homeProxy);
	});

	test("Traefik's certificates are imported for the moved hostnames only, and never over Caddy's own", async () => {
		const now = new Date("2027-06-01T00:00:00Z");
		const plan = planAcmeImport(
			await fixture("acme.json"),
			[
				...["App.Example.Test", "old.example.test", "a.example.test"],
				...["x.wild.example.test", "bad.example.test", "none.example.test"],
			],
			now,
		);
		expect(plan.imports.map((i) => i.hostname)).toEqual(["app.example.test"]);
		// Two are stored for that name; the one that lasts wins.
		expect(plan.imports[0]?.notAfter.slice(0, 4)).toBe("2036");
		expect(
			Object.fromEntries(plan.skipped.map((s) => [s.hostname, s.reason])),
		).toEqual({
			"old.example.test": "expired or not yet valid",
			"a.example.test": "only in a wildcard or multi-name certificate",
			"x.wild.example.test": "only in a wildcard or multi-name certificate",
			"bad.example.test": "no certificate in acme.json",
			"none.example.test": "no certificate in acme.json",
		});

		const { redis } = t.ctx.bus;
		const key = "0123456789abcdef0123456789abcdef";
		expect(await storeInCaddy(redis, plan, now, "caddy-a", key)).toEqual([
			"app.example.test",
		]);
		expect(await storeInCaddy(redis, plan, now, "caddy-a", key)).toEqual([]);
		const [stored] = await readCaddyCerts(redis, "caddy-a", key);
		expect(stored).toMatchObject({
			names: ["app.example.test"],
			notAfter: plan.imports[0]?.notAfter,
		});
		const file = plan.imports[0]?.files[0];
		expect(file?.value).toContain("PRIVATE KEY");
		const raw = (await redis.get(`caddy-a/${file?.key}`)) ?? "";
		expect(atob(JSON.parse(raw).value)).not.toContain("PRIVATE KEY");
		expect(await readCaddyCerts(redis, "caddy-a")).toEqual([]);
	});

	test("an expiring certificate is announced at 14, 7 and 3 days, once each", async () => {
		const pem = await fixture("custom-cert.pem");
		const end = Date.parse(new X509Certificate(pem).validTo);
		await t.db.delete(domain);
		await t.db.delete(certificate);
		await t.db.insert(certificate).values({
			...{ organizationId: t.orgId, name: "shop", certPem: pem, sans: [] },
			...{ keyPemEncrypted: "", notAfter: new Date(end) },
		});
		const announced: unknown[] = [];
		t.ctx.bus.publish = async (type, _org, _resource, payload) => {
			announced.push([type, payload?.daysLeft]);
		};
		for (const days of [20, 13, 12, 6, 6, 2, 1, -1])
			await checkCertificates(
				t.ctx,
				new Date(end - days * 86_400_000 - 3_600_000 * (days < 0 ? -1 : 1)),
			);
		expect(announced).toEqual([
			["certificate.expiring", 13],
			["certificate.expiring", 6],
			["certificate.expiring", 2],
		]);
	});
});
