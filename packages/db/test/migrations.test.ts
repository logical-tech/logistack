import { expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { readMigrationFiles } from "drizzle-orm/migrator";
import postgres from "postgres";
import { runMigrations } from "../src/index.ts";
import { pendingMigrations } from "../src/migrate.ts";
import { hasDocker, testInfra } from "./infra.ts";

const dir = join(import.meta.dir, "../drizzle");

/**
 * An update migrates before the old api and worker stop, so release N-1 runs on release N's
 * schema for the length of the roll, and again after a rollback. A statement that breaks old
 * code needs the line `-- logistack:contract <why N-1 no longer uses it>` in its file.
 */
const BREAKING = [
	/\bdrop\s+(table|column|type|view|schema)\b/i,
	/\brename\b/i,
	/\balter\s+column\b[^;]*\b(type|set\s+not\s+null)\b/i,
	/\bdelete\s+from\b|\btruncate\b/i,
	/\badd\s+column\b(?![^;]*\bdefault\b)[^;]*\bnot\s+null\b/i,
];
/** Written before updates rolled; never edited again. */
const GRANDFATHERED = "0009_node_token_org.sql";

const breaking = (sql: string) =>
	/^--\s*logistack:contract\s+\S/m.test(sql)
		? []
		: sql
				.split("--> statement-breakpoint")
				.filter((s) => BREAKING.some((re) => re.test(s)));

test("every migration only adds, or says why it may not", async () => {
	for (const [sql, hits] of [
		[`ALTER TABLE "a" DROP COLUMN "b";`, 1],
		[`ALTER TABLE "a" RENAME COLUMN "b" TO "c";`, 1],
		[`ALTER TABLE "a" ALTER COLUMN "b" SET NOT NULL;`, 1],
		[`ALTER TABLE "a" ADD COLUMN "b" text NOT NULL;`, 1],
		[`ALTER TABLE "a" ADD COLUMN "b" text DEFAULT 'x' NOT NULL;`, 0],
		[`-- logistack:contract unused\nALTER TABLE "a" DROP COLUMN "b";`, 0],
	] as const)
		expect([sql, breaking(sql).length]).toEqual([sql, hits]);
	for (const f of (await readdir(dir)).filter((f) => f.endsWith(".sql")))
		if (f !== GRANDFATHERED)
			expect([f, breaking(await Bun.file(join(dir, f)).text())]).toEqual([
				f,
				[],
			]);
});

test("a migration that was renumbered or edited after it ran is not run again", () => {
	const m = (folderMillis: number, hash: string) => ({
		folderMillis,
		hash,
		sql: [],
		bps: true,
	});
	const applied = [
		{ hash: "renumbered", created_at: "250" },
		{ hash: "before-edit", created_at: "100" },
	];
	const journal = [
		m(300, "renumbered"),
		m(100, "edited"),
		m(9, "c"),
		m(5, "a"),
	];
	expect(pendingMigrations(journal, applied).map((x) => x.hash)).toEqual([
		"c",
		"a",
	]);
});

test.skipIf(!hasDocker)(
	"an update keeps the data and applies each missing migration once, whatever its timestamp",
	async () => {
		const { databaseUrl } = await testInfra();
		const url = databaseUrl.replace(/\/[^/]*$/, "/update");
		const admin = postgres(databaseUrl, { max: 1 });
		await admin`create database update`;
		await admin.end();
		const journal = readMigrationFiles({ migrationsFolder: dir });
		// Before 0049, two racing sign-ins could make somebody a member twice.
		await runMigrations(url, journal.slice(0, 49));
		const db = postgres(url, { max: 1, onnotice: () => {} });
		try {
			await db`insert into organization (id, name, slug, created_at) values ('org_1', 'Acme', 'acme', now())`;
			await db`insert into "user" (id, name, email) values ('usr_1', 'Ada', 'ada@example.com')`;
			await db`insert into member (id, organization_id, user_id, role, created_at) values ('a_second', 'org_1', 'usr_1', 'viewer', '2026-02-01'), ('b_first', 'org_1', 'usr_1', 'owner', '2026-01-01')`;
			// 0.7.0 shipped far-future timestamps, and drizzle's own migrator then skipped what followed.
			await db`update drizzle.__drizzle_migrations set created_at = created_at + 10000000000`;
			// Two api replicas boot at once, and a third comes later.
			await Promise.all([runMigrations(url), runMigrations(url)]);
			await runMigrations(url);
			const [{ n } = { n: 0 }] = await db<
				{ n: number }[]
			>`select count(*)::int as n from drizzle.__drizzle_migrations`;
			expect(n).toBe(journal.length);
			expect(await db`select to_regclass('lsdc_instance') as t`).toMatchObject([
				{ t: "lsdc_instance" },
			]);
			expect(await db`select name from organization`).toMatchObject([
				{ name: "Acme" },
			]);
			expect(await db`select id, role from member`).toMatchObject([
				{ id: "b_first", role: "owner" },
			]);
			// An install made before instance admins existed gets one: its oldest owner.
			expect(await db`select role from "user"`).toMatchObject([
				{ role: "admin" },
			]);
		} finally {
			await db.end();
		}
	},
	60_000,
);
