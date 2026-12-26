import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	instantiate,
	rcloneDestination,
	s3Destination,
	storageClient,
} from "../src/index.ts";

const text = (s: ReadableStream<Uint8Array>) => new Response(s).text();
const stream = (...chunks: (string | Uint8Array)[]) =>
	new ReadableStream<Uint8Array>({
		start(c) {
			for (const x of chunks)
				c.enqueue(typeof x === "string" ? new TextEncoder().encode(x) : x);
			c.close();
		},
	});

let dir: string;
beforeAll(async () => {
	dir = await mkdtemp(join(tmpdir(), "ls-test-providers-"));
});
afterAll(() => rm(dir, { recursive: true }));

test("a backup through rclone comes back whole, under the key it was given", async () => {
	const remote = (password: string) =>
		rcloneDestination(
			{
				kind: "sftp",
				settings: { host: dir, port: 22, user: "u", path: "vault/" },
				secrets: { password },
			},
			{ binary: join(import.meta.dir, "fixtures/rclone.sh") },
		);
	const dest = remote("hunter2");
	expect(await dest.list("backups/")).toEqual([]);
	await dest.upload("backups/p1/a.dump", stream("one", "two"));
	await dest.upload("backups/p1/b.dump", stream("b"));
	for (const prefix of ["backups/p1/", "backups/p1"])
		expect((await dest.list(prefix)).map((o) => o.key).sort()).toEqual([
			"backups/p1/a.dump",
			"backups/p1/b.dump",
		]);
	expect(await text(dest.download("backups/p1/a.dump"))).toBe("onetwo");
	await dest.delete("backups/p1/a.dump");
	expect(await dest.list("backups/p1/")).toHaveLength(1);
	await expect(text(dest.download("backups/p1/a.dump"))).rejects.toThrow();
	await expect(
		remote("wrong").upload("backups/p1/c.dump", stream("c")),
	).rejects.toThrow("auth failed");
	await dest.probe();
});

test("a multipart backup keeps every byte, and a failed completion is a failed backup", async () => {
	const parts: Uint8Array[] = [];
	let aborted = 0;
	let answer = "<CompleteMultipartUploadResult/>";
	const dest = instantiate(
		s3Destination,
		{
			endpoint: "https://s3.example.com",
			bucket: "vault",
			accessKeyId: "AK",
			secretAccessKey: "SK",
		},
		{
			fetch: async (input, init) => {
				const url = new URL(input);
				if (url.searchParams.has("uploads"))
					return new Response("<UploadId>u1</UploadId>");
				if (init?.method === "PUT") {
					const n = Number(url.searchParams.get("partNumber"));
					parts[n - 1] = (init.body as Uint8Array).slice();
					return new Response(null, { headers: { etag: `"${n}"` } });
				}
				if (init?.method === "DELETE") aborted++;
				return new Response(answer);
			},
		},
	);
	// Chunks that never line up with the 16 MiB parts.
	const chunk = new Uint8Array(5 * 1024 * 1024 + 7).map((_, i) => i % 251);
	const body = () => stream(...Array<Uint8Array>(7).fill(chunk));
	const digest = (all: Uint8Array[]) => {
		const h = new Bun.CryptoHasher("sha256");
		for (const p of all) h.update(p);
		return h.digest("hex");
	};
	await dest.upload("big.dump", body());
	expect(parts).toHaveLength(3);
	expect(digest(parts)).toBe(digest(Array(7).fill(chunk)));
	expect(aborted).toBe(0);
	// S3 may answer 200 and put the failure in the body.
	answer = "<Error><Code>InternalError</Code><Message>retry</Message></Error>";
	await expect(dest.upload("big.dump", body())).rejects.toThrow(
		"InternalError: retry",
	);
	expect(aborted).toBe(1);
});

test("backups are listed over every page, relative to the destination's folder", async () => {
	const seen: URL[] = [];
	const dest = instantiate(
		s3Destination,
		{
			endpoint: "https://minio.example.com",
			bucket: "vault",
			prefix: "ls",
			accessKeyId: "AK",
			secretAccessKey: "SK",
			forcePathStyle: true,
		},
		{
			fetch: async (input) => {
				const url = new URL(input);
				seen.push(url);
				if (url.searchParams.get("prefix") === "ls/denied")
					return new Response(
						"<Error><Code>AccessDenied</Code><Message>no</Message></Error>",
						{ status: 403 },
					);
				const next = url.searchParams.get("continuation-token");
				return new Response(
					`<R><Contents><Key>ls/${next ? "b" : "a &amp; c"}</Key><Size>3</Size><LastModified>2026-01-01T00:00:00Z</LastModified></Contents><IsTruncated>${!next}</IsTruncated><NextContinuationToken>t+1</NextContinuationToken></R>`,
				);
			},
		},
	);
	expect(await dest.list()).toEqual([
		{ key: "a & c", size: 3, lastModified: new Date("2026-01-01") },
		{ key: "b", size: 3, lastModified: new Date("2026-01-01") },
	]);
	expect(seen[1]?.searchParams.get("continuation-token")).toBe("t+1");
	expect(seen[0]?.pathname).toBe("/vault/");
	await expect(dest.list("denied")).rejects.toThrow("AccessDenied: no");
});

test("deleting a folder takes its subfolders, and a read-only key cannot write", async () => {
	const keys = new Set(["docs/a", "docs/sub/b", "docs/sub/c", "docs2/d"]);
	const grants: { permissions: object }[] = [];
	const server = Bun.serve({
		port: 0,
		async fetch(req) {
			const url = new URL(req.url);
			if (url.pathname.startsWith("/v2/")) {
				if (url.pathname.endsWith("AllowBucketKey"))
					grants.push((await req.json()) as (typeof grants)[number]);
				return Response.json({ id: "b1", accessKeyId: "GK1" });
			}
			if (req.method === "POST") {
				for (const [, key = ""] of (await req.text()).matchAll(
					/<Key>(.*?)<\/Key>/g,
				))
					keys.delete(key);
				return new Response("<DeleteResult/>");
			}
			// One key a page, folders rolled up when a delimiter is asked for.
			const prefix = url.searchParams.get("prefix") ?? "";
			const found = [...keys].filter(
				(k) =>
					k.startsWith(prefix) &&
					!(
						url.searchParams.has("delimiter") &&
						k.slice(prefix.length).includes("/")
					),
			);
			const from = Number(url.searchParams.get("continuation-token") ?? 0);
			const more = from + 1 < found.length;
			return new Response(
				`<R>${found[from] ? `<Contents><Key>${found[from]}</Key></Contents>` : ""}<IsTruncated>${more}</IsTruncated>${more ? `<NextContinuationToken>${from + 1}</NextContinuationToken>` : ""}</R>`,
			);
		},
	});
	try {
		const endpoint = server.url.href;
		const client = storageClient({
			engine: "garage",
			endpoint,
			region: "us-east-1",
			accessKeyId: "AK",
			secretAccessKey: "SK",
			admin: { endpoint, token: "t" },
		});
		await client.deleteObjects("files", ["docs/"]);
		expect([...keys]).toEqual(["docs2/d"]);
		for (const access of ["read", "readwrite"] as const)
			await client.createKey({
				name: access,
				buckets: ["files"],
				access,
				policy: {},
				generated: { accessKeyId: "", secretAccessKey: "" },
			});
		expect(grants.map((g) => g.permissions)).toEqual([
			{ read: true, write: false, owner: false },
			{ read: true, write: true, owner: false },
		]);
	} finally {
		await server.stop(true);
	}
});
