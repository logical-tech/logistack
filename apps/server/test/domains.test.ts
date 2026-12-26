import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
	certificate,
	dnsProvider,
	domain,
	instanceSettings,
	statusPage,
} from "@logistack/db";
import { eq } from "drizzle-orm";
import { PROXY_SYNC_CHANNEL } from "../src/redis.ts";
import { hasDocker, startWorld, type Who, type World } from "./harness.ts";

const at = (hostname: string, extra: object = {}) => ({
	hostname,
	port: 80,
	https: true,
	cert: "auto",
	...extra,
});

describe.skipIf(!hasDocker)("domains", () => {
	let w: World;
	/** A service of the other organization. */
	let theirs: string;
	const syncs: string[] = [];
	const listener = () => new Bun.RedisClient(w.config.REDIS_URL);
	let sub: ReturnType<typeof listener>;
	beforeAll(async () => {
		w = await startWorld();
		const p = await w.project("outsider", "Theirs");
		theirs = await w.service("outsider", p.env, "Site");
		sub = listener();
		await sub.subscribe(PROXY_SYNC_CHANNEL, (reason) => syncs.push(reason));
	}, 60_000);
	afterAll(async () => {
		sub?.close();
		await w?.close();
	});

	const add = (who: Who, service: string, body: object) =>
		w.as(who, "POST", `/services/${service}/domains`, body);
	const added = async (service: string, body: object, who: Who = "owner") => {
		const r = await add(who, service, body);
		expect([r.status, r.text]).toEqual([201, expect.any(String)]);
		return r.json.id as string;
	};

	test("a hostname someone else answers on cannot be taken, when adding a domain or changing one", async () => {
		await added(theirs, at("shop.rival.com"), "outsider");
		await added(theirs, at("a.apps.rival.com"), "outsider");
		await w.db.insert(statusPage).values(
			(["live", "draft"] as const).map((slug) => ({
				organizationId: w.B,
				title: slug,
				slug,
				theme: { accent: "#000000", appearance: "auto" as const },
				hostname: `${slug}.status.com`,
				published: slug === "live",
			})),
		);
		const own = await added(w.web, at("mine.example.com"));
		const change = (body: object) =>
			w.as("owner", "PUT", `/domains/${own}`, body);
		for (const hostname of [
			"shop.rival.com",
			"ls.example.com",
			"live.status.com",
		]) {
			const body = at(hostname);
			expect([hostname, (await add("owner", w.web, body)).status]).toEqual([
				hostname,
				409,
			]);
			expect([hostname, (await change(body)).status]).toEqual([hostname, 409]);
		}
		// A page that is not public holds nothing.
		expect((await change(at("draft.status.com"))).status).toBe(200);
		// A wildcard would answer for names below it.
		await w.db.insert(dnsProvider).values({
			id: "dns-a",
			organizationId: w.A,
			name: "Zones",
			kind: "cloudflare",
			credentialsEncrypted: "sealed",
			zonesCache: [{ id: "z", name: "rival.com" }],
		});
		const wildcard = at("*.apps.rival.com", { dnsProviderId: "dns-a" });
		expect((await add("owner", w.web, wildcard)).status).toBe(409);
		expect(await w.db.$count(domain, eq(domain.serviceId, w.web))).toBe(1);
	});

	test("sharing a hostname inside the organization needs write on both services", async () => {
		await w.grant("guest", "developer", "project", w.shop.id);
		await added(w.api, at("shared.example.com"));
		const path = at("shared.example.com", { pathPrefix: "/shop" });
		expect((await add("guest", w.web, path)).status).toBe(403);
		expect((await add("owner", w.web, path)).status).toBe(201);
		// Its own hostname, on a second path, is nobody else's business.
		await added(w.web, at("own.example.com"), "guest");
		await added(w.web, at("own.example.com", { pathPrefix: "/api" }), "guest");
	});

	test("a provider or a certificate of another organization is not found", async () => {
		await w.db.insert(dnsProvider).values({
			id: "dns-b",
			organizationId: w.B,
			name: "Theirs",
			kind: "cloudflare",
			credentialsEncrypted: "sealed",
			zonesCache: [{ id: "z", name: "example.com" }],
		});
		await w.db.insert(certificate).values({
			id: "crt-b",
			organizationId: w.B,
			name: "Theirs",
			certPem: "pem",
			keyPemEncrypted: "sealed",
			sans: ["*.example.com"],
			notAfter: new Date(Date.now() + 86_400_000),
		});
		for (const extra of [
			{ dnsProviderId: "dns-b" },
			{ cert: "custom", customCertificateId: "crt-b" },
		])
			expect(
				(await add("owner", w.web, at("borrowed.example.com", extra))).status,
			).toBe(404);
		// Nor does anyone learn whether it is in use.
		const id = await added(theirs, at("in-use.rival.com"), "outsider");
		await w.db
			.update(domain)
			.set({ cert: "custom", customCertificateId: "crt-b" })
			.where(eq(domain.id, id));
		const remove = async (who: Who) =>
			(await w.as(who, "DELETE", "/certificates/crt-b")).status;
		expect([await remove("owner"), await remove("outsider")]).toEqual([
			404, 409,
		]);
		// A record is deleted with its domain, so it must come with its provider.
		expect(
			(await add("owner", w.web, at("r.example.com", { dnsRecordId: "rec" })))
				.status,
		).toBe(400);
	});

	test("a change replaces the whole routing, waits for the proxy again and tells it", async () => {
		syncs.length = 0;
		const id = await added(
			w.web,
			at("moved.example.com", { pathPrefix: "/old" }),
		);
		await w.db
			.update(domain)
			.set({ status: "error", statusMessage: "no certificate" })
			.where(eq(domain.id, id));
		expect(
			await w.ok("owner", "PUT", `/domains/${id}`, {
				...at("moved.example.com"),
				port: 8080,
			}),
		).toMatchObject({
			port: 8080,
			pathPrefix: null,
			status: "pending",
			statusMessage: null,
		});
		await w.ok("owner", "DELETE", `/domains/${id}`);
		expect(await w.db.$count(domain, eq(domain.id, id))).toBe(0);
		for (let i = 0; i < 50 && syncs.length < 3; i++) await Bun.sleep(10);
		expect(syncs).toEqual([
			"domain created",
			"domain updated",
			"domain deleted",
		]);
	});

	test("a generated hostname points at this server, under the instance's own wildcard when it has one", async () => {
		const generate = async () =>
			(
				await w.ok("owner", "POST", `/services/${w.web}/domains/generated`, {
					port: 80,
				})
			).hostname;
		const short = w.web.slice(-6);
		expect(await generate()).toBe(`web-${short}.203-0-113-7.sslip.io`);
		await w.db.update(instanceSettings).set({
			generatedDomainBase: "custom",
			customWildcard: "*.apps.example.com",
		});
		expect(await generate()).toBe(`web-${short}.apps.example.com`);
	});
});
