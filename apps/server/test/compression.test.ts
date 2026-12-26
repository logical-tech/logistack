import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { gunzipSync } from "node:zlib";
import { type Harness, hasDocker, startHarness } from "./harness.ts";

describe.skipIf(!hasDocker)("JSON compression", () => {
	let h: Harness;
	beforeAll(async () => {
		h = await startHarness({ area: "gzip", label: "gzip" });
	}, 120_000);
	afterAll(() => h?.close());

	test("only a client that accepts gzip gets it, with the same body", async () => {
		const get = (headers: Record<string, string>) =>
			h.app.request("/api/setup/status", { headers });
		const plain = await get({});
		expect(plain.headers.get("content-encoding")).toBeNull();
		const zipped = await get({ "accept-encoding": "gzip" });
		expect(zipped.headers.get("content-encoding")).toBe("gzip");
		expect(zipped.headers.get("vary")).toContain("Accept-Encoding");
		expect(gunzipSync(await zipped.arrayBuffer()).toString()).toBe(
			await plain.text(),
		);
	});
});
