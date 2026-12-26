import { expect, test } from "bun:test";
import {
	authForImage,
	demux,
	jsonLines,
	managedFilters,
	managedLabels,
	registryAuthHeader,
	toDockerError,
} from "../src/index.ts";

/** `bytes` in `size`-byte chunks, so headers and bodies straddle reads. */
async function* chunked(bytes: Uint8Array, size: number) {
	for (let at = 0; at < bytes.length; at += size)
		yield bytes.subarray(at, at + size);
}

function frame(kind: number, text: string) {
	const head = Buffer.alloc(8);
	head[0] = kind;
	head.writeUInt32BE(Buffer.byteLength(text), 4);
	return Buffer.concat([head, Buffer.from(text)]);
}

async function read(bytes: Uint8Array, size: number) {
	const out: string[] = [];
	for await (const f of demux(chunked(bytes, size)))
		out.push(`${f.stream}:${Buffer.from(f.data)}`);
	return out;
}

test("output keeps its stream and its bytes however the engine splits it", async () => {
	const long = "x".repeat(3000);
	const wire = Buffer.concat([
		frame(1, "héllo\n"),
		frame(2, "oops\n"),
		frame(1, long),
	]);
	for (const size of [1, 7, wire.length])
		expect(await read(wire, size)).toEqual([
			"stdout:héllo\n",
			"stderr:oops\n",
			`stdout:${long}`,
		]);
	// A dump cut short must fail the backup, not become a shorter dump.
	await expect(read(wire.subarray(0, -1), 64)).rejects.toThrow("mid-frame");
	await expect(read(Buffer.from("plain tty output"), 64)).rejects.toThrow(
		"invalid multiplexed",
	);
});

test("JSON lines survive a split inside a character, and need no final newline", async () => {
	const lines = Buffer.from('{"a":1}\n\n{"b":"café"}\n{"c":3}');
	const out = [];
	for await (const v of jsonLines(chunked(lines, 1))) out.push(v);
	expect(out).toEqual([{ a: 1 }, { b: "café" }, { c: 3 }]);
});

test("registry credentials go only to their own registry", () => {
	const at = (serveraddress: string) => ({
		username: "u",
		password: "p",
		serveraddress,
	});
	const sent = (image: string, server: string) =>
		authForImage(image, at(server)) !== undefined;
	expect(sent("registry.example.com/org/app:1", "registry.example.com")).toBe(
		true,
	);
	expect(sent("localhost:5000/app:1", "http://localhost:5000")).toBe(true);
	for (const image of ["postgres:17", "bitnami/redis:7"]) {
		expect(sent(image, "https://index.docker.io/v1/")).toBe(true);
		expect(sent(image, "registry.example.com")).toBe(false);
	}
	expect(sent("ghcr.io/org/app:1", "registry.example.com")).toBe(false);
	expect(
		sent("registry.example.com.evil.io/app:1", "registry.example.com"),
	).toBe(false);
});

test("registry credentials are padded base64url, which every engine reads", () => {
	for (const password of ["p", "pa", "pas", "~~~???"]) {
		const auth = { username: "u", password, serveraddress: "r.example.com" };
		const header = registryAuthHeader(auth);
		expect(header).toMatch(/^([\w-]{4})*([\w-]{2}==|[\w-]{3}=)?$/);
		expect(JSON.parse(`${Buffer.from(header, "base64url")}`)).toEqual(auth);
	}
	expect(registryAuthHeader()).toBe("e30=");
});

test("cleanup selects only our own objects, and a race on a name is a conflict", () => {
	expect(managedFilters()).toEqual({ label: ["logistack.managed=true"] });
	const ref = { resource: "r1", kind: "service", org: "o1" } as const;
	expect(managedFilters(ref).label).toEqual(
		Object.entries(managedLabels(ref)).map(([k, v]) => `${k}=${v}`),
	);
	const conflict = (status: number, message: string) =>
		toDockerError(status, JSON.stringify({ message }), "POST", "/x").conflict;
	expect(conflict(409, "exists")).toBe(true);
	expect(
		conflict(500, "rpc error: name conflicts with an existing object"),
	).toBe(true);
	expect(conflict(500, "boom")).toBe(false);
});
