import { generateKeyPairSync } from "node:crypto";
import { encrypt } from "@logistack/core";
import { gitProvider } from "@logistack/db";
import { hmacSha256 } from "@logistack/providers";
import { outside, type World } from "./harness.ts";

/** A connected GitHub App of organization A and the GitHub behind it: `files` by `<ref>:<path>`. */
export async function github(w: World) {
	const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
	const [row] = await w.db
		.insert(gitProvider)
		.values({
			organizationId: w.A,
			kind: "github",
			name: "GitHub",
			configEncrypted: await encrypt(
				w.deps.masterKey,
				JSON.stringify({
					appId: "1",
					privateKey: privateKey.export({ type: "pkcs8", format: "pem" }),
					webhookSecret: "hook-secret",
					installationId: "2",
				}),
			),
		})
		.returning();
	const id = row?.id ?? "";
	const files = new Map<string, string>();
	const comments: { method: string; path: string; body: string }[] = [];
	outside.set("api.github.com", async (req) => {
		const url = new URL(req.url);
		if (url.pathname.endsWith("/access_tokens"))
			return Response.json({
				token: "ghs_test",
				expires_at: new Date(Date.now() + 3_600_000).toISOString(),
			});
		const path = url.pathname.split("/contents/")[1];
		if (path) {
			const file = files.get(`${url.searchParams.get("ref")}:${path}`);
			return new Response(file ?? "Not Found", { status: file ? 200 : 404 });
		}
		comments.push({
			method: req.method,
			path: url.pathname,
			body: await req.text(),
		});
		return Response.json({ id: 100 });
	});
	const send = async (
		event: string,
		payload: unknown,
		{ secret = "hook-secret", sent = payload, to = id } = {},
	) =>
		w.call("POST", `/api/webhooks/git/${to}`, {
			body: sent,
			headers: {
				"x-github-event": event,
				"x-hub-signature-256": `sha256=${(await hmacSha256(secret, JSON.stringify(payload))).toHex()}`,
			},
		});
	const pushed = (
		sha: string,
		{
			branch = "main",
			repo = "acme/shop",
			modified = ["src/a.ts"],
			message = "feat: x",
		} = {},
	) => ({
		ref: `refs/heads/${branch}`,
		after: sha,
		repository: { full_name: repo },
		head_commit: { id: sha, message },
		commits: [{ modified }],
	});
	return {
		id,
		files,
		comments,
		send,
		pushed,
		push: (sha: string, o?: Parameters<typeof pushed>[1]) =>
			send("push", pushed(sha, o)),
		pull: (number: number, action: string, sha: string, head = "acme/shop") =>
			send("pull_request", {
				action,
				number,
				repository: { full_name: "acme/shop" },
				pull_request: {
					title: `Feature ${number}`,
					html_url: `https://github.com/acme/shop/pull/${number}`,
					user: { login: "dev" },
					head: { ref: `feature-${number}`, sha, repo: { full_name: head } },
					base: { ref: "main" },
				},
			}),
	};
}

export const gitSpec = (
	gitProviderId: string,
	source: { branch?: string; repository?: string } = {},
) => ({
	kind: "application",
	source: {
		type: "git",
		gitProviderId,
		repository: "acme/shop",
		branch: "main",
		path: "/",
		...source,
	},
	build: { type: "dockerfile", dockerfilePath: "Dockerfile", context: "." },
	ports: [],
	replicas: 1,
	resources: {},
	placement: [],
});
