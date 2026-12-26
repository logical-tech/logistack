import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { databaseUpgrade, service } from "@logistack/db";
import { eq, sql } from "drizzle-orm";
import { runUpgrade } from "../src/db-upgrade.ts";
import {
	addPostgres,
	docker,
	hasSwarm,
	id,
	pinnedVersion,
	psql,
	startAgent,
	type TestWorker,
	testWorker,
	until,
} from "./harness.ts";

const PG16 = pinnedVersion("postgres", "16");
const PG17 = pinnedVersion("postgres", "17");

describe.skipIf(!hasSwarm)("database major upgrade", () => {
	let t: TestWorker;
	let agent: Awaited<ReturnType<typeof startAgent>>;

	const row = async (upgradeId: string) => {
		const [u] = await t.db
			.select()
			.from(databaseUpgrade)
			.where(eq(databaseUpgrade.id, upgradeId));
		if (!u) throw new Error("no upgrade");
		return u;
	};
	/** A Postgres 16 with a thousand orders in it. */
	const database = async () => {
		const serviceId = await addPostgres(t, "16");
		await psql(
			t,
			serviceId,
			"create table orders as select g id, g * 2 total from generate_series(1, 1000) g",
		);
		return {
			serviceId,
			async start() {
				const upgradeId = id(
					await t.db
						.insert(databaseUpgrade)
						.values({
							...{ organizationId: t.orgId, serviceId },
							...{ fromVersion: PG16, toVersion: PG17 },
						})
						.returning(),
				);
				return { upgradeId, done: runUpgrade(t.ctx, upgradeId) };
			},
			volumes: () =>
				docker(
					...["volume", "ls", "--format", "{{.Name}}"],
					...["--filter", `label=logistack.resource=${serviceId}`],
				).split("\n"),
			async state() {
				const [s] = await t.db
					.select()
					.from(service)
					.where(eq(service.id, serviceId));
				const version = await psql(t, serviceId, "show server_version");
				const spec = s?.spec as { version: string } | undefined;
				return {
					version: `${spec?.version} ${version.split(".")[0]}`,
					volume: s?.dataVolumeId,
					orders: await psql(
						t,
						serviceId,
						"select count(*) || '|' || sum(total) from orders",
					),
				};
			},
		};
	};
	const atStep = (upgradeId: string, step: string) =>
		until(step, async () => (await row(upgradeId)).step === step, 90_000);
	const untouched = {
		version: `${PG16} 16`,
		volume: null,
		orders: "1000|1001000",
	};

	beforeAll(async () => {
		t = await testWorker("upg", { swarm: true, start: true });
		agent = await startAgent(t);
	}, 90_000);
	afterAll(async () => {
		await agent?.stop();
		await t?.stop();
	}, 60_000);

	test.concurrent("a copy that lost anything changes nothing and leaves no volume", async () => {
		const db = await database();
		// The index finds its table through search_path here, but not in the empty one a restore uses.
		await psql(
			t,
			db.serviceId,
			`create function orders_now(int) returns bigint language sql immutable as 'select count(*) from orders';
			create table report (id int); insert into report values (1);
			create index on report (orders_now(id))`,
		);
		const before = db.volumes();
		const { upgradeId, done } = await db.start();
		await done;
		expect(await row(upgradeId)).toMatchObject({
			...{ status: "failed", step: "copy" },
			message: expect.stringContaining('relation "orders" does not exist'),
		});
		expect(await db.state()).toEqual(untouched);
		expect(db.volumes()).toEqual(before);
	}, 90_000);

	test.concurrent("a new version that starts without the data is rolled back to the old one", async () => {
		const db = await database();
		// The fault ends with the new version: the old one must find its data again.
		await t.db.execute(sql`
			create function heal() returns trigger language plpgsql as
			$$ begin delete from env_var where key = 'PGDATA'; return new; end $$`);
		await t.db.execute(sql`
			create trigger heal after update on database_upgrade for each row
			when (new.step = 'reverify') execute function heal()`);
		const { upgradeId, done } = await db.start();
		await atStep(upgradeId, "copy");
		await t.setEnv(db.serviceId, "PGDATA", "/tmp/elsewhere");
		await done;
		expect(await row(upgradeId)).toMatchObject({
			status: "rolled_back",
			message: expect.stringContaining("does not match"),
		});
		expect(await db.state()).toEqual(untouched);
	}, 150_000);

	test.concurrent("the new version serves the same rows; the old volume is kept", async () => {
		const db = await database();
		const before = db.volumes();
		const { upgradeId, done } = await db.start();
		await done;
		expect(await row(upgradeId)).toMatchObject({
			...{ status: "succeeded", step: "done" },
			counts: { "postgres.public.orders": 1000 },
		});
		expect(await db.state()).toEqual({
			...untouched,
			...{ version: `${PG17} 17`, volume: upgradeId },
		});
		expect(db.volumes()).toEqual(expect.arrayContaining(before));
	}, 90_000);
});
