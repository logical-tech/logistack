import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { connect } from "node:net";
import { egressPassword } from "@logistack/core/plugin-egress";
import { startEgressProxy } from "../src/egress-proxy.ts";

const KEY = "k".repeat(32);

// The only way out for plugins: what it lets through is the whole network policy.
describe("plugin egress proxy", () => {
	const reached: string[] = [];
	const upstream = Bun.serve({
		port: 0,
		fetch(req) {
			reached.push(req.headers.get("proxy-authorization") ?? "clean");
			return new Response(`hello ${req.headers.get("host")}`);
		},
	});
	let proxy: Awaited<ReturnType<typeof startEgressProxy>>;
	beforeAll(async () => {
		proxy = await startEgressProxy({
			...{ port: 0, hostname: "127.0.0.1", key: KEY },
			rules: {
				plg_a: ["127.0.0.1", "169.254.169.254", "rebind.example.test"],
				plg_b: ["*.example.test"],
			},
			lookup: async () => ["127.0.0.1"],
		});
	});
	afterAll(() => {
		proxy.stop();
		upstream.stop(true);
	});

	const login = async (id: string, password?: string) =>
		`Proxy-Authorization: Basic ${btoa(`${id}:${password ?? (await egressPassword(KEY, id))}`)}\r\n`;
	const send = (head: string) =>
		new Promise<string>((resolve, reject) => {
			let out = "";
			const s = connect(proxy.port, "127.0.0.1", () => s.write(head));
			s.on("data", (d) => {
				out += d;
				if (out.includes("200 Connection Established\r\n\r\n") && !sent) {
					sent = true;
					s.write("GET / HTTP/1.1\r\nHost: inner\r\nConnection: close\r\n\r\n");
				}
			});
			let sent = false;
			s.on("close", () => resolve(out));
			s.on("error", reject);
		});
	const local = `127.0.0.1:${upstream.port}`;
	const get = (target: string, auth: string) =>
		send(`GET http://${target}/ HTTP/1.1\r\nHost: ${target}\r\n${auth}\r\n`);
	const tunnel = (target: string, auth: string) =>
		send(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${auth}\r\n`);

	test("a declared host is reached both ways, without the plugin's credentials", async () => {
		const auth = await login("plg_a");
		expect(await get(local, auth)).toContain(`hello ${local}`);
		expect(await tunnel(local, auth)).toContain("hello inner");
		expect(reached).toEqual(["clean", "clean"]);
	});

	test("everything else is refused before a connection is made", async () => {
		reached.length = 0;
		const a = await login("plg_a");
		const cases: [string, string, string][] = [
			[local, "", "407"],
			[local, await login("plg_a", "guess"), "407"],
			[local, await login("plg_a", await egressPassword(KEY, "plg_b")), "407"],
			[local, await login("plg_unknown"), "407"],
			// Another install's rules, a name that resolves inside, and the metadata address.
			[local, await login("plg_b"), "403"],
			[`rebind.example.test:${upstream.port}`, a, "403"],
			["169.254.169.254:80", a, "403"],
			["other.example.test:80", a, "403"],
		];
		for (const [target, auth, status] of cases)
			for (const go of [get, tunnel])
				expect((await go(target, auth)).split(" ")[1]).toBe(status);
		expect(reached).toEqual([]);
	});
});
