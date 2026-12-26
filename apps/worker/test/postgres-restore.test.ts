import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { restoreScript, upgradeRestoreScript } from "@logistack/core";
import {
	addPostgres,
	containerOf,
	docker,
	hasSwarm,
	psql,
	type TestWorker,
	testWorker,
	until,
} from "./harness.ts";

describe.skipIf(!hasSwarm)("restoring a real Postgres", () => {
	let t: TestWorker;
	beforeAll(async () => {
		t = await testWorker("pgr", { swarm: true, start: true });
	}, 60_000);
	afterAll(() => t?.stop(), 60_000);

	const feed = async (
		serviceId: string,
		script: string,
		stdin: string | Uint8Array,
	) => {
		const p = Bun.spawn(
			[
				...["docker", "exec", "-i", await containerOf(t, serviceId)],
				...["sh", "-c", script],
			],
			{ stdin: new Blob([stdin]), stdout: "ignore", stderr: "pipe" },
		);
		const stderr = await new Response(p.stderr).text();
		return { code: await p.exited, stderr };
	};
	const restore = (serviceId: string, dump: Uint8Array) =>
		feed(serviceId, restoreScript("postgres"), dump);
	const dump = async (serviceId: string) =>
		Bun.spawnSync([
			...["docker", "exec", await containerOf(t, serviceId)],
			...["pg_dump", "-Fc", "-U", "postgres", "postgres"],
		]).stdout;
	const fill = async (serviceId: string, from: number, to: number) => {
		// Small steps: creating tables takes locks too.
		for (let i = from; i <= to; i += 250)
			await psql(
				t,
				serviceId,
				`do $$ begin for i in ${i}..${Math.min(i + 249, to)} loop
				execute format('create table t%s (id serial primary key, note text)', i); end loop; end $$`,
			);
	};
	const state = (serviceId: string) =>
		psql(
			t,
			serviceId,
			"select (select note from t1) || ' ' || count(*) from pg_tables where schemaname = 'public'",
		);

	test("many tables come back in place and in a new database; a failure changes nothing", async () => {
		const [live, fresh] = await Promise.all([
			addPostgres(t, "16"),
			addPostgres(t, "16"),
		]);
		await fill(live, 1, 850);
		await psql(t, live, "insert into t1 (note) values ('backed-up')");
		const small = await dump(live);
		await psql(t, live, "update t1 set note = 'live'");

		const cut = await restore(live, small.slice(0, small.length - 2000));
		expect(cut.code).not.toBe(0);
		expect(cut.stderr).toContain("Nothing was changed");
		expect(cut.stderr).not.toContain("incomplete");
		expect(await state(live)).toBe("live 850");
		expect(await restore(live, small)).toEqual({ code: 0, stderr: "" });
		expect(await state(live)).toBe("backed-up 850");

		await fill(live, 851, 2000);
		const large = await dump(live);
		// A database last deployed by an earlier release still has the image's own limit.
		const name = (await t.live(fresh)).Spec.Name;
		docker("service", "update", "-d", "--args", "", name);
		await until("the old limit", async () => {
			const limit = psql(t, fresh, "show max_locks_per_transaction");
			return (await limit.catch(() => "")) === "64";
		});
		const half = await restore(fresh, large.slice(0, large.length - 2000));
		expect(half.code).not.toBe(0);
		expect(half.stderr).toContain(
			"The database is incomplete. Restore it again.",
		);
		expect(half.stderr).not.toContain("Nothing was changed");
		await psql(
			t,
			fresh,
			"do $$ declare n text; begin for n in select tablename from pg_tables where schemaname = 'public' loop execute 'drop table ' || n; commit; end loop; end $$",
		);
		expect(await restore(fresh, large)).toEqual({ code: 0, stderr: "" });
		expect(await state(fresh)).toBe("backed-up 2000");
		const damaged = await restore(fresh, small.slice(0, small.length - 2000));
		expect(damaged.stderr).toContain("Nothing was changed");
		expect(damaged.stderr).not.toContain("Deploy this database once");
		await psql(t, fresh, "update t1 set note = 'live'");
		const full = await restore(fresh, large);
		expect(full.stderr).toContain("out of shared memory");
		expect(full.stderr).toContain("Deploy this database once");
		expect(await state(fresh)).toBe("live 2000");
	}, 180_000);

	test("an upgrade copy fails when the server goes away halfway", async () => {
		const db = await addPostgres(t, "16");
		const copy = (sql: string) =>
			feed(db, upgradeRestoreScript("postgres"), sql);
		expect(
			await copy(
				"create role postgres; create database postgres; create table kept (id int);",
			),
		).toEqual({ code: 0, stderr: "" });
		// The kernel kills a backend the same way when memory runs out.
		const lost = await copy(
			"copy (select 1) to program 'kill -9 $PPID';\ncreate index on kept (id);",
		);
		expect(lost.code).toBe(1);
		expect(lost.stderr).toContain("stopped with exit code");
	}, 90_000);
});
