import { expect, test } from "bun:test";
import {
	AgentMessage,
	BuildConfig,
	DomainInput,
	defaultServiceIcon,
	dnsRecordSetIssues,
	dnsValueIssues,
	domainKey,
	drainHealth,
	EnvVarInput,
	formatDnsValue,
	formatSecretReference,
	gameRecords,
	Hostname,
	MAX_CHUNK_BYTES,
	MAX_FRAME_BYTES,
	OrganizationLogo,
	PluginGateSettings,
	PreviewSettings,
	parseDnsValue,
	parseFrame,
	parseHomeProxyUpstream,
	parseSecretReference,
	playerAddress,
	SecretInput,
	ServerMessage,
	ServiceIcon,
	ServiceSpec,
	StackGitSource,
	secretInputTypes,
	secretReferenceIssue,
	secretReferenceTail,
	TemplateApplication,
} from "../src/index.ts";

const app = {
	kind: "application",
	source: { type: "image", image: "nginx:1.27" },
	build: { type: "image" },
	ports: [{ target: 80, protocol: "tcp" }],
	replicas: 1,
	resources: {},
	placement: [],
};
const accepts = (over: object) =>
	ServiceSpec.safeParse({ ...app, ...over }).success;

test("an application cannot reach the host without an admin's confirmation", () => {
	const bind = (hostPath: string, extra = {}) =>
		accepts({
			mounts: [{ kind: "bind", hostPath, target: "/data", ...extra }],
		});
	for (const path of [
		"/",
		"/etc",
		"/etc/ssl",
		"/proc/1",
		"/sys",
		"/root/.ssh",
		"/var",
		"/var/run",
		"/var/run/docker.sock",
		"/run/docker.sock",
	]) {
		expect([path, bind(path)]).toEqual([path, false]);
		expect(bind(path, { allowSensitiveHostPath: true })).toBe(true);
	}
	for (const path of [
		"home/x",
		"/home/../etc",
		"/home/./x",
		"/home//x",
		"/home/x/",
		"",
	])
		expect([path, bind(path, { allowSensitiveHostPath: true })]).toEqual([
			path,
			false,
		]);
	for (const path of ["/home/gaming", "/etcetera", "/var/lib/x"])
		expect([path, bind(path)]).toEqual([path, true]);
	expect(accepts({ user: "845:845", capDrop: ["ALL"] })).toBe(true);
	for (const user of ["root", "845:", ":845", "1:2:3"])
		expect([user, accepts({ user })]).toEqual([user, false]);
	expect(accepts({ restart: "unless-stopped" })).toBe(false);
	expect(accepts({ capAdd: ["CAP_NET_ADMIN"] })).toBe(false);
	expect(accepts({ command: "npm start; rm -rf /" })).toBe(false);
	const git = { type: "git", repository: "r", branch: "main", path: "/" };
	const dockerfile = {
		type: "dockerfile",
		dockerfilePath: "Dockerfile",
		context: ".",
	};
	expect(accepts({ source: git, build: dockerfile })).toBe(true);
	expect(accepts({ build: dockerfile })).toBe(false);
	expect(accepts({ source: git })).toBe(false);
	expect(accepts({ kind: "lambda" })).toBe(false);
});

test("a hostname is one name, a wildcard only over a real domain", () => {
	const ok = (h: string) => Hostname.safeParse(h).success;
	expect(Hostname.parse("App.Example.com")).toBe("app.example.com");
	expect(ok("*.preview.example.com")).toBe(true);
	for (const bad of [
		"localhost",
		"-a.example.com",
		"a..b",
		"a b.com",
		"https://a.example.com",
		"*",
		"*.com",
		"a.*.example.com",
		"*.*.example.com",
		"*example.com",
	])
		expect([bad, ok(bad)]).toEqual([bad, false]);
});

test("a domain names its certificate only when it brings its own", () => {
	const ok = (over: object) =>
		DomainInput.safeParse({
			hostname: "a.example.com",
			port: 80,
			https: true,
			cert: "auto",
			...over,
		}).success;
	expect(ok({})).toBe(true);
	expect(ok({ cert: "custom", customCertificateId: "crt_1" })).toBe(true);
	expect(ok({ cert: "custom" })).toBe(false);
	expect(ok({ customCertificateId: "crt_1" })).toBe(false);
});

test("a DNS record is refused before its provider sees it", () => {
	const caa = { flags: "0", tag: "iodef", value: 'mailto:"x"' };
	expect(parseDnsValue("CAA", formatDnsValue("CAA", caa))).toEqual(caa);
	expect(parseDnsValue("SRV", "10 5 5060 sip.example.com")).toEqual({
		priority: "10",
		weight: "5",
		port: "5060",
		target: "sip.example.com",
	});
	for (const [type, good, bad] of [
		["A", "1.2.3.4", "1.2.3.256"],
		["AAAA", "2001:db8::1", "2001:db8::g"],
		["MX", "10 mx.example.com", "70000 mx.example.com"],
		["SRV", "0 0 443 .", "0 0 70000 sip.example.com"],
	] as const) {
		expect(dnsValueIssues(type, good)).toEqual({});
		expect(dnsValueIssues(type, bad)).not.toEqual({});
	}
	const issues = (kind: "cloudflare" | "hetzner", over: object) =>
		dnsRecordSetIssues(kind, "example.com", {
			name: "www.example.com",
			type: "CNAME",
			ttl: 300,
			values: ["a.example.net"],
			...over,
		}).map(([field]) => field);
	expect(issues("cloudflare", { proxied: true })).toEqual([]);
	expect(issues("hetzner", { name: "example.com" })).toEqual(["name"]);
	for (const name of ["x.example.org", "notexample.com"])
		expect(issues("hetzner", { name })).toEqual(["name"]);
	expect(issues("hetzner", { ttl: 30, proxied: true })).toEqual([
		"ttl",
		"proxied",
	]);
	expect(issues("hetzner", { values: ["a.x.net", "b.x.net"] })).toEqual([
		"values",
	]);
});

test("a service icon is one of ours, never markup", () => {
	expect(ServiceIcon.safeParse("postgresql").success).toBe(true);
	expect(ServiceIcon.safeParse("<svg>").success).toBe(false);
	const icon = (image: string) =>
		defaultServiceIcon(
			ServiceSpec.parse({ ...app, source: { type: "image", image } }),
		);
	expect(icon("docker.io/library/postgres:17")).toBe("postgresql");
	expect(icon("ghcr.io/acme/web@sha256:abc")).toBeNull();
});

test("a variable name is a shell name, and LOGISTACK_ ones are ours", () => {
	const key = (k: string) =>
		EnvVarInput.safeParse({
			key: k,
			value: "x",
			isSecret: false,
			isBuildTime: false,
		}).success;
	expect(["DATABASE_URL", "1BAD", "BAD-KEY", "A=B"].map(key)).toEqual([
		true,
		false,
		false,
		false,
	]);
	const template = (env: object) =>
		TemplateApplication.safeParse({
			name: "web",
			kind: "application",
			image: "nginx:1.27",
			env,
		}).success;
	expect(template({ PORT: "80" })).toBe(true);
	expect(template({ LOGISTACK_URL: "x" })).toBe(false);
});

test("a template runs a fixed version of an image, never one that moves", () => {
	const digest = `nginx@sha256:${"a".repeat(64)}`;
	const accepted = (image: string) =>
		TemplateApplication.safeParse({ name: "web", kind: "application", image })
			.success;
	expect(
		[
			...["nginx:1.27", "localhost:5000/app:2", digest, "nginx:latest"],
			...["nginx", "localhost:5000/app", "app:stable", "app:$TAG"],
		].filter(accepted),
	).toEqual(["nginx:1.27", "localhost:5000/app:2", digest]);
});

test("a secret reference names one key in one provider and nothing else", () => {
	const ref = { provider: "op", path: ["Prod Vault", "a#b/c"], key: "x y" };
	const text = formatSecretReference(ref);
	expect(parseSecretReference(text)).toMatchObject({ ok: true, ref });
	for (const bad of [
		"vault://x/a#b",
		"secret://x/a/b",
		"secret://x/a#",
		"secret://Bad_Name/a#b",
		"secret://x/a//b#c",
		"secret://x/a/../b#c",
		"secret://x/%E0%A4%A#c",
		`secret://x/${"a".repeat(1100)}#c`,
	])
		expect([bad, parseSecretReference(bad).ok]).toEqual([bad, false]);
	expect(secretReferenceIssue("vault", { ...ref, path: ["one"] })).toContain(
		"<mount>",
	);
	expect(secretReferenceIssue("vault", ref)).toBeNull();
	expect(secretReferenceIssue("onepassword", ref)).toBeNull();
	expect(
		secretReferenceIssue("onepassword", { ...ref, path: ["a", "b", "c"] }),
	).toContain("<item>");
	expect(secretReferenceTail(ref)).toBe("Prod%20Vault/a%23b%2Fc#x%20y");
	const secret = (over: object) =>
		SecretInput.safeParse({
			scope: "organization",
			scopeId: "org_1",
			key: "DB_PASSWORD",
			...over,
		}).success;
	expect(secret({ value: "x" })).toBe(true);
	expect(secret({ reference: text })).toBe(true);
	expect(secret({ value: "x", reference: text })).toBe(false);
	expect(secret({})).toBe(false);
});

test("agent and server accept only well-formed frames, and a full chunk fits in one", () => {
	const frame = (m: unknown) => JSON.stringify(m);
	const exit = { type: "exec.exit" as const, id: "r", code: null };
	expect(parseFrame(AgentMessage, frame(exit))).toEqual(exit);
	const output = (data: string) =>
		frame({ type: "exec.output", id: "r", stream: "stdout", data });
	const full = Buffer.alloc(MAX_CHUNK_BYTES).toString("base64");
	expect(output(full).length).toBeLessThan(MAX_FRAME_BYTES);
	expect(() => parseFrame(AgentMessage, output(full))).not.toThrow();
	for (const bad of [
		"{",
		"[]",
		frame({ type: "nope" }),
		frame({ ...exit, code: "0" }),
		output(`${full}AAAA`),
		frame(exit).padEnd(MAX_FRAME_BYTES + 1),
	])
		expect(() => parseFrame(AgentMessage, bad)).toThrow();
	const container = {
		kind: "container",
		image: "busybox:1.37",
		containerName: "ls-job-abc",
		mounts: [{ type: "volume", source: "v", target: "/data" }],
		timeoutSec: 60,
	};
	const start = (over: object) =>
		parseFrame(
			ServerMessage,
			frame({ type: "run.job", id: "r", job: { ...container, ...over } }),
		);
	expect(start({})).toMatchObject({
		job: {
			cmd: ["sh"],
			outputLimitBytes: 1024 * 1024,
			mounts: [{ readOnly: false }],
		},
	});
	expect(() => start({ containerName: "Evil Name" })).toThrow();
	expect(() => start({ timeoutSec: 0 })).toThrow();
	const job = (cmd: unknown) => () =>
		parseFrame(
			ServerMessage,
			frame({
				type: "run.job",
				id: "r",
				job: {
					kind: "exec",
					target: { kind: "task", taskId: "t" },
					cmd,
					timeoutSec: 60,
				},
			}),
		);
	expect(job(["pg_dump", "-Fc"])).not.toThrow();
	expect(job("pg_dump -Fc")).toThrow();
});

test("what nobody chose is the safe choice", () => {
	// A gate that does not answer stops the deployment.
	expect(PluginGateSettings.parse({}).failMode).toBe("closed");
	// A fork's code would run with the preview's secrets.
	expect(
		PreviewSettings.parse({
			enabled: true,
			sourceEnvironmentId: "env",
			services: ["web"],
			domainPattern: null,
		}).allowForks,
	).toBe(false);
	expect([...secretInputTypes].sort()).toEqual([
		"base64",
		"password",
		"secret",
	]);
});

test("a path, a logo or an address from a user stays what it claims to be", () => {
	const compose = (composePath: string) =>
		StackGitSource.safeParse({
			gitProviderId: "g",
			repository: "acme/app",
			branch: "main",
			composePath,
		}).success;
	expect(compose("deploy/compose.yaml")).toBe(true);
	for (const bad of ["../compose.yaml", "a/../../b", "/etc/passwd", "a//b"])
		expect([bad, compose(bad)]).toEqual([bad, false]);
	const logo = (type: string, size = 8) =>
		OrganizationLogo.safeParse(`data:image/${type};base64,${"A".repeat(size)}`)
			.success;
	expect(["png", "webp", "jpeg"].every((t) => logo(t))).toBe(true);
	// An SVG can carry script, and the logo is every member's favicon.
	expect(logo("svg+xml")).toBe(false);
	expect(logo("png", 200 * 1024)).toBe(false);

	const upstream = (s: string) => {
		const u = parseHomeProxyUpstream(s);
		return u && `${u.scheme} ${u.host} ${u.port}`;
	};
	expect(upstream("192.168.1.10:8080")).toBe("http 192.168.1.10 8080");
	expect(upstream("nas.lan")).toBe("http nas.lan 80");
	expect(upstream("https://nas.lan")).toBe("https nas.lan 443");
	expect(upstream("https://nas.lan:5001/")).toBe("https nas.lan 5001");
	for (const bad of ["ftp://nas.lan", "http://u:p@nas.lan", "http://nas.lan/x"])
		expect(upstream(bad)).toBeNull();
});

test("one hostname may serve several paths, each its own domain", () => {
	const at = (pathPrefix?: string) =>
		domainKey({ hostname: "a.example.com", pathPrefix });
	expect(at()).toBe(at());
	expect(new Set([at(), at("/api"), at("/docs")]).size).toBe(3);
});

test("a build names each platform once, and Railpack only one", () => {
	const ok = (type: string, platforms: string[]) =>
		BuildConfig.safeParse({
			type,
			...(type === "dockerfile" && {
				dockerfilePath: "Dockerfile",
				context: ".",
			}),
			platforms,
		}).success;
	const both = ["linux/amd64", "linux/arm64"];
	expect(ok("dockerfile", both)).toBe(true);
	expect(ok("dockerfile", ["linux/amd64", "linux/amd64"])).toBe(false);
	expect(ok("dockerfile", [])).toBe(false);
	expect(ok("railpack", ["linux/arm64"])).toBe(true);
	expect(ok("railpack", both)).toBe(false);
});

test("a log destination fails when every node that sends to it fails", () => {
	const health = (...states: ("idle" | "ok" | "failing")[]) =>
		drainHealth(states.map((state) => ({ state })));
	expect(health("idle")).toBe("unknown");
	expect(health("ok", "idle")).toBe("healthy");
	expect(health("ok", "failing")).toBe("degraded");
	expect(health("failing", "idle")).toBe("failing");
});

test("a game server's DNS records lead players to its port", () => {
	expect(
		gameRecords("minecraft-java", "Play.Example.com", "203.0.113.7", 25570),
	).toEqual([
		{ name: "play.example.com", type: "A", value: "203.0.113.7" },
		{
			name: "_minecraft._tcp.play.example.com",
			type: "SRV",
			value: "0 5 25570 play.example.com",
		},
	]);
	expect(gameRecords("cs2", "cs.example.com", "2001:db8::1", 27015)).toEqual([
		{ name: "cs.example.com", type: "AAAA", value: "2001:db8::1" },
	]);
	expect(playerAddress("mumble", "v.example.com", 64740, true)).toBe(
		"v.example.com",
	);
	expect(playerAddress("mumble", "v.example.com", 64740, false)).toBe(
		"v.example.com:64740",
	);
	expect(playerAddress("cs2", "cs.example.com", 27015, true)).toBe(
		"cs.example.com",
	);
	expect(playerAddress("cs2", "cs.example.com", 27016, true)).toBe(
		"cs.example.com:27016",
	);
});
