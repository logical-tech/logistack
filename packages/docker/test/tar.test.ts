import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	buildTar,
	firstTarFile,
	readTar,
	safeRelativePath,
} from "../src/index.ts";

const bytes = (s: string) => new TextEncoder().encode(s);

async function* chunked(tar: Uint8Array, size: number) {
	for (let at = 0; at < tar.length; at += size)
		yield tar.subarray(at, at + size);
}

async function list(tar: Uint8Array) {
	const seen: { name: string; type: string; body: string }[] = [];
	for await (const e of readTar(chunked(tar, 7)))
		if ("header" in e)
			seen.push({ name: e.header.name, type: e.header.type, body: "" });
		else (seen.at(-1) as { body: string }).body += Buffer.from(e.data);
	return seen;
}

test("an upload cannot leave its folder", () => {
	expect(safeRelativePath("a//b/./c.html")).toBe("a/b/c.html");
	for (const bad of [
		"",
		".",
		"/etc/passwd",
		"../x",
		"a/../../x",
		"a\\b",
		"a\nb",
		"x".repeat(256),
	]) {
		expect(() => safeRelativePath(bad)).toThrow();
		expect(() => buildTar([{ path: bad, data: bytes("") }])).toThrow();
	}
	expect(() =>
		buildTar(["a", "./a"].map((path) => ({ path, data: bytes("") }))),
	).toThrow("twice");
});

test("the system tar extracts what we write, and we read what it writes", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ls-test-docker-tar-"));
	const tar = (...args: string[]) => {
		// Without COPYFILE_DISABLE the macOS tar adds `._` entries.
		const p = Bun.spawnSync(["tar", ...args], {
			env: { ...process.env, COPYFILE_DISABLE: "1" },
		});
		expect([p.exitCode, p.stderr.toString()]).toEqual([0, ""]);
		return new Uint8Array(p.stdout);
	};
	try {
		// Over 100 bytes the name splits into ustar's prefix; over 100 in one segment it needs PAX.
		const deep = `${"d".repeat(90)}/${"e".repeat(40)}/page.html`;
		const long = `${"n".repeat(120)}.txt`;
		const files = {
			"index.html": "<h1>hi</h1>",
			// Exactly one block: no padding follows it.
			"block.bin": "b".repeat(512),
			[deep]: "z".repeat(1500),
		};
		const written = buildTar(
			Object.entries(files).map(([path, s]) => ({ path, data: bytes(s) })),
		);
		await Bun.write(join(dir, "a.tar"), written);
		mkdirSync(join(dir, "out"));
		tar("-x", "-f", join(dir, "a.tar"), "-C", join(dir, "out"));
		for (const [path, s] of Object.entries(files))
			expect(readFileSync(join(dir, "out", path), "utf8")).toBe(s);
		expect((await list(written)).filter((e) => e.type === "file")).toEqual(
			Object.entries(files).map(([name, body]) => ({
				name,
				type: "file",
				body,
			})),
		);
		await Bun.write(join(dir, long), "pax!");
		expect(await list(tar("--format", "pax", "-c", "-C", dir, long))).toEqual([
			{ name: long, type: "file", body: "pax!" },
		]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a truncated archive is an error, and the first file is found past its folders", async () => {
	const tar = buildTar([{ path: "dynamic/acme.json", data: bytes("{}") }]);
	expect(Buffer.from(firstTarFile(tar) ?? []).toString()).toBe("{}");
	expect(firstTarFile(new Uint8Array(1024))).toBeUndefined();
	const big = buildTar([{ path: "f", data: new Uint8Array(2000) }]);
	await expect(list(big.subarray(0, 900))).rejects.toThrow("mid-entry");
});
