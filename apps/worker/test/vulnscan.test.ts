import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { encrypt } from "@logistack/core";
import {
	imageScan,
	imageVulnerability,
	registry,
	service,
	serviceImage,
} from "@logistack/db";
import { eq } from "drizzle-orm";
import { svcName } from "../src/load.ts";
import { processScanJob } from "../src/vulnscan.ts";
import {
	BUSYBOX,
	docker,
	hasSwarm,
	type TestWorker,
	testWorker,
	until,
	webApp,
} from "./harness.ts";

const DIGEST = `sha256:${"a".repeat(64)}`;

/** The scanner is a third-party image; here its container prints the report the test chose. */
describe.skipIf(!hasSwarm)("vulnerability scans", () => {
	let t: TestWorker;
	let mine: string;
	let theirs: string;
	let output: { ids: string[]; exit: number };
	type Container = Parameters<
		TestWorker["ctx"]["docker"]["containers"]["create"]
	>[1];
	const started: Container[] = [];
	const announced: string[] = [];

	const running = async (image: string, environmentId?: string) => {
		const serviceId = await t.addService(webApp(), {
			...(environmentId ? { environmentId } : {}),
		});
		docker(
			...["service", "create", "-d", "--name", svcName(t.ctx, serviceId)],
			...["--replicas", "0", "--no-resolve-image"],
			...["--label", "logistack.managed=true"],
			...["--label", `logistack.resource=${serviceId}`],
			...["--label", `logistack.test=${t.tag}`, image],
		);
		return serviceId;
	};
	const scan = async (
		job: Parameters<typeof processScanJob>[1],
		o: Partial<typeof output> = {},
	) => {
		output = { ids: [], exit: 0, ...o };
		started.length = 0;
		announced.length = 0;
		await processScanJob(t.ctx, job);
		// Events come back through Redis: this one marks the end of the scan's own.
		await t.ctx.bus.publish("service.status_changed", t.orgId, {
			type: "service",
			id: "end",
		});
		await until("the events", () => announced.includes("end"));
		return announced.slice(0, -1).sort();
	};
	const result = async (digest = DIGEST) => {
		const [row] = await t.db
			.select()
			.from(imageScan)
			.where(eq(imageScan.digest, digest));
		const found = await t.db
			.select()
			.from(imageVulnerability)
			.where(eq(imageVulnerability.digest, digest));
		return { ...row, found: found.map((f) => f.vulnerabilityId).sort() };
	};

	beforeAll(async () => {
		t = await testWorker("vul", { env: { LS_TRIVY_IMAGE: BUSYBOX } });
		const { containers } = t.ctx.docker;
		const { create } = containers;
		containers.create = (name, spec, ...rest) => {
			started.push(spec);
			const report = {
				Results: [
					{
						Vulnerabilities: output.ids.map((VulnerabilityID) => ({
							...{ VulnerabilityID, PkgName: "musl", Severity: "CRITICAL" },
						})),
					},
				],
			};
			const script = `echo '${JSON.stringify(report)}'; echo oops >&2; exit ${output.exit}`;
			return create(name, { ...spec, Cmd: ["sh", "-c", script] }, ...rest);
		};
		t.ctx.bus.onEvent((e) => {
			if (e.type === "image.vulnerable")
				announced.push(`${e.resource.id} ${e.payload.new}`);
			if (e.resource.id === "end") announced.push("end");
		});
		await t.db.insert(registry).values({
			...{ organizationId: t.orgId, kind: "generic", isDefault: true },
			...{ url: "https://registry.example.com", username: "puller" },
			passwordEncrypted: await encrypt(t.ctx.masterKey, "pull-secret"),
		});
		const other = await t.addOrg("Other");
		const image = `registry.example.com/app:1@${DIGEST}`;
		mine = await running(image);
		theirs = await running(image, other.envId);
	}, 60_000);
	afterAll(() => t?.stop(), 60_000);

	test("new critical findings are announced once, to every service running the image", async () => {
		expect(await scan({ all: true }, { ids: ["CVE-1"] })).toEqual(
			[`${mine} CVE-1`, `${theirs} CVE-1`].sort(),
		);
		expect(started).toHaveLength(1);
		expect(await result()).toMatchObject({
			...{ status: "succeeded", error: null, found: ["CVE-1"] },
			counts: { critical: 1 },
		});

		// A recent result is reused unless asked otherwise.
		expect(await scan({ serviceId: mine }, { ids: ["CVE-9"] })).toEqual([]);
		expect(started).toHaveLength(0);
		expect(
			await scan({ serviceId: mine, force: true }, { ids: ["CVE-1", "CVE-2"] }),
		).toEqual([`${mine} CVE-2`, `${theirs} CVE-2`].sort());

		// The credentials go by environment; only a local image gets the engine's socket.
		expect(started[0]?.Cmd?.join(" ")).toEndWith(
			`--image-src remote registry.example.com/app:1@${DIGEST}`,
		);
		expect(started[0]?.Env).toContain("TRIVY_PASSWORD=pull-secret");
		expect(JSON.stringify(started[0]?.Cmd)).not.toContain("pull-secret");
		expect(JSON.stringify(started[0]?.HostConfig)).not.toContain("docker.sock");
	}, 60_000);

	test("a failed scan is not a clean image: the findings stay, and it is tried again", async () => {
		await scan({ serviceId: mine, force: true }, { exit: 1 });
		const failed = await result();
		expect(failed).toMatchObject({
			status: "failed",
			found: ["CVE-1", "CVE-2"],
		});
		expect(failed.error).toContain("trivy exited 1: oops");
		await scan({ serviceId: mine });
		expect(await result()).toMatchObject({ status: "succeeded", found: [] });
		expect(
			docker("ps", "-aq", "--filter", `name=${t.prefix}ls-vulnscan-`),
		).toBe("");
	}, 60_000);

	test("an image never pushed is read from the engine; images nothing runs are forgotten", async () => {
		const tag = "busybox:1.37";
		const local = await running(tag);
		await scan({ serviceId: local });
		expect(started[0]?.Cmd?.join(" ")).toEndWith(`--image-src docker ${tag}`);
		expect(JSON.stringify(started[0]?.HostConfig)).toContain("docker.sock");
		const [used] = await t.db
			.select()
			.from(serviceImage)
			.where(eq(serviceImage.serviceId, local));
		expect((await result(used?.digest)).status).toBe("succeeded");

		docker("service", "rm", svcName(t.ctx, local));
		await t.db.delete(service).where(eq(service.id, local));
		await scan({ all: true });
		expect((await result(used?.digest)).status).toBeUndefined();
		expect((await result()).status).toBe("succeeded");
	}, 60_000);
});
