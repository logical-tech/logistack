import { createDb, runMigrations } from "../src/index.ts";

export const hasDocker =
	Bun.spawnSync(["docker", "info"], { stdout: "ignore", stderr: "ignore" })
		.exitCode === 0;

export function docker(...args: string[]): string {
	const p = Bun.spawnSync(["docker", ...args], { stderr: "pipe" });
	if (p.exitCode !== 0)
		throw new Error(`docker ${args[0]} failed: ${p.stderr.toString()}`);
	return p.stdout.toString().trim();
}

type Infra = { postgres: string; redis: string };

/** Its main process follows our stdin, so the container is gone even after a killed test run. */
async function container(
	name: string,
	image: string,
	port: number,
	cmd: string[],
	...options: string[]
) {
	const p = Bun.spawn(
		[
			...["docker", "run", "--rm", "-i", "--name", name, ...options],
			...["--label", "logistack.test=infra", "-p", `127.0.0.1::${port}`],
			...["--entrypoint", "sh", image, "-c"],
			...['docker-entrypoint.sh "$@" & cat; kill $!; wait', "sh", ...cmd],
		],
		{ stdin: "pipe", stdout: "ignore", stderr: "ignore" },
	);
	p.unref();
	for (;;) {
		try {
			return docker("port", name, `${port}/tcp`).split("\n")[0] as string;
		} catch (err) {
			if (p.exitCode !== null) throw err;
			await Bun.sleep(50);
		}
	}
}

async function start(): Promise<Infra> {
	const tag = `ls-test-infra-${crypto.randomUUID().slice(0, 8)}`;
	const [pg, redis] = await Promise.all([
		container(
			`${tag}-pg`,
			"postgres:17-alpine",
			5432,
			["postgres", "-c", "fsync=off", "-c", "max_connections=300"],
			...["-e", "POSTGRES_PASSWORD=test"],
			...["--tmpfs", "/var/lib/postgresql/data"],
		),
		container(`${tag}-redis`, "redis:7-alpine", 6379, [
			...["redis-server", "--save", "", "--databases", "512"],
		]),
	]);
	const postgres = `postgres://postgres:test@${pg}`;
	const deadline = Date.now() + 60_000;
	for (;;) {
		try {
			await query(`${postgres}/postgres`, "create database migrated");
			break;
		} catch (err) {
			if (Date.now() > deadline) throw err;
			await Bun.sleep(200);
		}
	}
	await runMigrations(`${postgres}/migrated`);
	return { postgres, redis: `redis://${redis}` };
}

async function query(url: string, statement: string) {
	const db = createDb(url, { max: 1, onnotice: () => {} });
	try {
		await db.$client.unsafe(statement);
	} finally {
		await db.$client.end();
	}
}

// Test files get their own module registry but share the process, hence globalThis.
const shared = globalThis as {
	lsTestInfra?: Promise<Infra>;
	lsTestCount?: number;
};

/** An empty migrated database and an empty Redis, on containers the whole test run shares. */
export async function testInfra() {
	shared.lsTestInfra ??= start();
	const { postgres, redis } = await shared.lsTestInfra;
	const n = (shared.lsTestCount ?? 0) + 1;
	shared.lsTestCount = n;
	await query(
		`${postgres}/postgres`,
		`create database t${n} template migrated`,
	);
	return { databaseUrl: `${postgres}/t${n}`, redisUrl: `${redis}/${n}` };
}
