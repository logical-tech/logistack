import { expect, test } from "bun:test";
import {
	databaseEngines,
	LogDrainConfig,
	type LogRecord,
} from "@logistack/contracts";
import {
	compareRowCounts,
	drainTarget,
	dumpScript,
	encodeDrainBatch,
	isLaterVersion,
	isPublicRead,
	parseRowCounts,
	publicReadPolicy,
	restoreScript,
	rowCountScript,
	scopedKeyPolicy,
	splitSql,
	storageCredentials,
	syslogMessage,
	UPGRADABLE_ENGINES,
	upgradeDumpScript,
	upgradeRestoreScript,
} from "../src/index.ts";

/** Runs a script with every database tool replaced by one that prints its argv. */
const argvOf = (script: string) => {
	const tools =
		"pg_dump pg_dumpall pg_restore psql mysqldump mysql mariadb-dump mariadb mongodump mongorestore mongosh redis-cli";
	const stubs = tools
		.split(" ")
		.map((t) => `${t}() { printf '%s\\n' "${t} $*" >&9; }`)
		.join("\n");
	const p = Bun.spawnSync(
		["bash", "-c", `exec 9>&2\nexec() { "$@"; }\n${stubs}\n${script}`],
		{
			stdin: new Uint8Array(),
			stdout: "ignore",
			stderr: "pipe",
			env: {
				PATH: process.env.PATH ?? "",
				...Object.fromEntries(
					[
						"POSTGRES_PASSWORD",
						"MYSQL_ROOT_PASSWORD",
						"MONGO_INITDB_ROOT_PASSWORD",
						"REDIS_PASSWORD",
					].map((k) => [k, "hunter2"]),
				),
				POSTGRES_USER: "app",
			},
		},
	);
	return p.stderr.toString();
};

test("dump, restore and upgrade tools never get a password as an argument", () => {
	const scripts = [
		...databaseEngines.filter((e) => e !== "libsql").map(dumpScript),
		...UPGRADABLE_ENGINES.flatMap((e) => [
			restoreScript(e),
			upgradeDumpScript(e),
			upgradeRestoreScript(e),
			rowCountScript(e),
		]),
	];
	for (const script of scripts) {
		const argv = argvOf(script);
		expect(argv).toMatch(/pg_|psql|mysql|mariadb|mongo|redis-cli/);
		expect(argv).not.toContain("hunter2");
	}
	expect(argvOf(dumpScript("postgres"))).toContain("pg_dump -Fc -U app -d app");
	expect(argvOf(restoreScript("postgres"))).toContain(
		"--single-transaction --clean --if-exists",
	);
	expect(argvOf(restoreScript("mongo"))).toContain("--drop");
	for (const engine of ["redis", "libsql"] as const)
		expect(() => restoreScript(engine)).toThrow("restore the volume instead");
});

test("an upgrade compares every table and only moves to a later version", () => {
	const source = parseRowCounts("app.public.a\t3\napp.public.b\t0\nnoise\n");
	expect(source).toEqual({ "app.public.a": 3, "app.public.b": 0 });
	expect(compareRowCounts(source, { ...source })).toEqual([]);
	expect(compareRowCounts(source, { "app.public.a": 2 })).toEqual([
		"app.public.a: 3 before, 2 after",
		"app.public.b: 0 before, missing after",
	]);
	for (const [from, to, later] of [
		["16", "17", true],
		["8.0", "8.4", true],
		["9.6", "10", true],
		["17", "17-alpine", false],
		["17", "16", false],
		["latest", "17", false],
	] as const)
		expect([from, to, isLaterVersion(from, to)]).toEqual([from, to, later]);
});

test("a SQL script splits only on real statement ends", () => {
	const texts = (sql: string, d?: "mysql") =>
		splitSql(sql, d).map((s) => s.text);
	const tricky = [
		"insert into t values ('a;''b')",
		'select $f$ ; $f$, "x;y"',
		"select E'\\';' /* ; /* ; */ ; */",
		"delete from t where a = $1",
	];
	expect(texts(`${tricky.join(";\n")};\n-- only; a comment\n`)).toEqual(tricky);
	expect(
		texts("select 'it\\'s;'; select `a;b` # x;\n; # end", "mysql"),
	).toEqual(["select 'it\\'s;'", "select `a;b` # x;"]);
	// Comments nest in Postgres and do not in MySQL.
	expect(texts("select 1 /* /* */; select 2", "mysql")).toHaveLength(2);
	expect(texts("select 1 /* /* */; select 2")).toHaveLength(1);
	const script = "  select 1;\n select 2";
	for (const s of splitSql(script))
		expect(script.slice(s.from, s.to)).toBe(s.text);
});

test("a scoped storage key reaches its own buckets and nothing else", () => {
	const actions = (access: "read" | "readwrite") =>
		scopedKeyPolicy(["a", "b"], access).Statement.flatMap((s) => s.Action);
	expect(actions("read")).toEqual([
		"s3:GetBucketLocation",
		"s3:ListBucket",
		"s3:GetObject",
	]);
	expect(actions("readwrite")).toContain("s3:DeleteObject");
	expect(actions("readwrite").some((a) => /\*|Policy|ListAll/.test(a))).toBe(
		false,
	);
	expect(
		scopedKeyPolicy(["a", "b"], "read").Statement.flatMap((s) => s.Resource),
	).toEqual([
		"arn:aws:s3:::a",
		"arn:aws:s3:::b",
		"arn:aws:s3:::a/*",
		"arn:aws:s3:::b/*",
	]);
	expect(() => scopedKeyPolicy([], "read")).toThrow();
	expect(isPublicRead(publicReadPolicy("a"))).toBe(true);
	expect(isPublicRead(scopedKeyPolicy(["a"], "read"))).toBe(false);
	expect(isPublicRead(null)).toBe(false);
	expect(storageCredentials("minio")).not.toEqual(storageCredentials("minio"));
});

const record = (line: string, over: Partial<LogRecord> = {}): LogRecord => ({
	at: Date.UTC(2026, 0, 1),
	nanos: 456789,
	stream: "stdout",
	line,
	meta: {
		organizationId: "org_1",
		organization: 'Ac"me]',
		projectId: "prj_1",
		project: "shop",
		environmentId: "env_1",
		environment: "production",
		serviceId: "svc_1",
		service: "web api",
	},
	deploymentId: "dep_1",
	node: "node a",
	...over,
});

test("a drain list never shows the destination's credentials", () => {
	const shown = (c: object) => drainTarget(LogDrainConfig.parse(c));
	expect(
		shown({
			kind: "http",
			url: "https://user:pw@logs.example.com/in?token=abc",
		}),
	).toBe("https://logs.example.com/in");
	expect(shown({ kind: "loki", url: "https://loki.example.com" })).toBe(
		"https://loki.example.com/loki/api/v1/push",
	);
	expect(shown({ kind: "datadog", site: "datadoghq.eu", apiKey: "key" })).toBe(
		"http-intake.logs.datadoghq.eu",
	);
});

test("each log destination gets every line in its own protocol", () => {
	const lines = [record("one"), record("two", { stream: "stderr" })];
	const send = (c: object) => encodeDrainBatch(LogDrainConfig.parse(c), lines);
	const http = (c: object) => {
		const r = send(c);
		if (r.kind !== "http") throw new Error("expected http");
		return { ...r, json: JSON.parse(r.body) };
	};
	const loki = http({
		kind: "loki",
		url: "https://loki.example.com",
		username: "u",
		password: "p",
		tenantId: "t",
	});
	expect(loki.headers).toMatchObject({
		authorization: "Basic dTpw",
		"x-scope-orgid": "t",
	});
	expect(loki.json.streams.map((s: { values: unknown }) => s.values)).toEqual([
		[["1767225600000456789", "one"]],
		[["1767225600000456789", "two"]],
	]);
	const otlp = http({
		kind: "otlp",
		url: "https://otel.example.com",
		headers: { k: "v" },
	});
	expect(otlp.url).toBe("https://otel.example.com/v1/logs");
	expect(otlp.headers.k).toBe("v");
	expect(otlp.json.resourceLogs[0].scopeLogs[0].logRecords).toHaveLength(2);
	const plain = http({
		kind: "http",
		url: "https://logs.example.com/in?token=abc",
	});
	expect(plain.url).toBe("https://logs.example.com/in?token=abc");
	expect(plain.json.map((r: { message: string }) => r.message)).toEqual([
		"one",
		"two",
	]);
	const dd = http({ kind: "datadog", site: "datadoghq.eu", apiKey: "key" });
	expect(dd.headers["dd-api-key"]).toBe("key");
	expect(dd.json[1]).toMatchObject({ message: "two", hostname: "node a" });
	const tls = encodeDrainBatch(
		LogDrainConfig.parse({
			kind: "syslog",
			host: "h",
			port: 6514,
			protocol: "tls",
		}),
		[record("perché 🚀")],
	);
	if (tls.kind !== "syslog") throw new Error("expected syslog");
	const [frame = ""] = tls.messages;
	const [size, ...rest] = frame.split(" ");
	expect(Number(size)).toBe(Buffer.byteLength(rest.join(" ")));
});

test("syslog fields cannot be forged from names", () => {
	const m = syslogMessage(record("x", { stream: "stderr" }));
	expect(m).toStartWith(
		"<11>1 2026-01-01T00:00:00.000Z node_a web_api - stderr [",
	);
	expect(m).toContain('org="Ac\\"me\\]"');
});
