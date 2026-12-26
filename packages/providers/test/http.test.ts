import { describe, expect, test } from "bun:test";
import { guardedFetch, Http, ProviderError, signV4 } from "../src/index.ts";

describe("SigV4 against the AWS signing test suite", () => {
	// Vectors from awslabs/aws-c-auth tests/aws-signing-test-suite/v4.
	const opts = {
		credentials: {
			accessKeyId: "AKIDEXAMPLE",
			secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
		},
		region: "us-east-1",
		service: "service",
		now: new Date("2015-08-30T12:36:00Z"),
	};
	const auth = (signedHeaders: string, signature: string) =>
		`AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=${signedHeaders}, Signature=${signature}`;

	test("get-vanilla", async () => {
		const h = await signV4(
			{ method: "GET", url: "https://example.amazonaws.com/" },
			opts,
		);
		expect(h["x-amz-date"]).toBe("20150830T123600Z");
		expect(h.authorization).toBe(
			auth(
				"host;x-amz-date",
				"5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31",
			),
		);
	});

	test("get-vanilla-query-order-key-case", async () => {
		const h = await signV4(
			{
				method: "GET",
				url: "https://example.amazonaws.com/?Param2=value2&Param1=value1",
			},
			opts,
		);
		expect(h.authorization).toBe(
			auth(
				"host;x-amz-date",
				"b97d918cfa904a5beff61c982a1b6f458b799221646efd99d3219ec94cdf2500",
			),
		);
	});

	test("get-vanilla-query-unreserved", async () => {
		const u =
			"-._~0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
		const h = await signV4(
			{ method: "GET", url: `https://example.amazonaws.com/?${u}=${u}` },
			opts,
		);
		expect(h.authorization).toBe(
			auth(
				"host;x-amz-date",
				"9c3e54bfcdf0b19771a7f523ee5669cdf59bc7cc0884027167c21bb143a40197",
			),
		);
	});

	test("post-x-www-form-urlencoded", async () => {
		const h = await signV4(
			{
				method: "POST",
				url: "https://example.amazonaws.com/",
				headers: {
					"Content-Type": "application/x-www-form-urlencoded",
					"Content-Length": "13",
					"x-amz-content-sha256":
						"9095672bbd1f56dfc5b65f3e153adc8731a4a654192329106275f4c7b24d0b6e",
				},
				body: "Param1=value1",
			},
			opts,
		);
		expect(h.authorization).toBe(
			auth(
				"content-length;content-type;host;x-amz-content-sha256;x-amz-date",
				"d3875051da38690788ef43de4db0d8f280229d82040bfac253562e56c3f20e0b",
			),
		);
	});
});

test("an S3 upload is signed over its declared payload hash", async () => {
	// The PUT example of "Signature Calculations for the Authorization Header" in the S3 docs.
	const h = await signV4(
		{
			method: "PUT",
			url: "https://examplebucket.s3.amazonaws.com/test%24file.text",
			headers: {
				date: "Fri, 24 May 2013 00:00:00 GMT",
				"x-amz-storage-class": "REDUCED_REDUNDANCY",
				"x-amz-content-sha256":
					"44ce7dd67c959e0d3524ffac1771dfbba87d2b6b4b4e99e42034a8b803f8b072",
			},
		},
		{
			credentials: {
				accessKeyId: "AKIAIOSFODNN7EXAMPLE",
				secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
			},
			region: "us-east-1",
			service: "s3",
			now: new Date("2013-05-24T00:00:00Z"),
		},
	);
	expect(h.authorization).toContain(
		"Signature=98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd",
	);
});

test("a guarded request never follows a redirect to an address nobody checked", async () => {
	let reached = false;
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch(req) {
			if (new URL(req.url).pathname === "/start")
				return Response.redirect("/internal", 302);
			reached = true;
			return new Response("secret");
		},
	});
	try {
		const res = await guardedFetch(
			`http://127.0.0.1:${server.port}/start`,
			{},
			{ allowPrivateHosts: true },
			undefined,
			true,
		);
		expect(res.status).toBe(302);
		expect(reached).toBe(false);
	} finally {
		await server.stop(true);
	}
});

describe("Http", () => {
	test("timeouts become ProviderError", async () => {
		const http = new Http("x", {
			timeoutMs: 20,
			fetch: (_u, init) =>
				new Promise((_, reject) =>
					init?.signal?.addEventListener("abort", () =>
						reject(init.signal?.reason),
					),
				),
		});
		const err = await http.request("op", "https://example.com").catch((e) => e);
		expect(err).toBeInstanceOf(ProviderError);
		expect(err.message).toBe("x op: timed out after 20ms");
	});
	test("non-2xx carries status and body, never the URL", async () => {
		const http = new Http("telegram", {
			fetch: async () => new Response("bad chat", { status: 400 }),
		});
		const err = await http
			.request("send", "https://api.telegram.org/botSECRET/sendMessage")
			.catch((e) => e);
		expect(err).toMatchObject({
			provider: "telegram",
			op: "send",
			status: 400,
		});
		expect(err.message).not.toContain("SECRET");
	});
});
