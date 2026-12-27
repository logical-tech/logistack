import type { DatabaseEngine } from "@logistack/contracts";
import { LIBSQL_HEALTH } from "@logistack/core";

// Shell run inside containers (script on stdin, or `sh -c` for execs that need stdin for data).
// Credentials come from the container's own env and reach the tools through env or a 0600 file,
// never argv. Pure: unit-tested in backup-scripts.test.ts. Dumps and restores live in core (db-scripts.ts).

export const VOLUME_EXTENSION = "tar.zst";

// A throwaway verify container runs without credentials: trust auth, nothing to leak.

export const VERIFY_DATA_DIR: Record<DatabaseEngine, string> = {
	postgres: "/var/lib/postgresql",
	mysql: "/var/lib/mysql",
	mariadb: "/var/lib/mysql",
	mongo: "/data/db",
	redis: "/data",
	libsql: "/var/lib/sqld",
};

export const VERIFY_ENV: Record<DatabaseEngine, string[]> = {
	postgres: ["POSTGRES_HOST_AUTH_METHOD=trust"],
	mysql: ["MYSQL_ALLOW_EMPTY_PASSWORD=yes"],
	mariadb: ["MARIADB_ALLOW_EMPTY_ROOT_PASSWORD=yes"],
	mongo: [],
	redis: [],
	libsql: [],
};

/**
 * Exits 0 once the server accepts TCP connections. The images' init phase runs a temporary server
 * first: on the socket only for the SQL engines, but on TCP for Mongo, whose entrypoint hands PID 1
 * to mongod when the init is over.
 */
export function readyScript(engine: DatabaseEngine, timeoutSec = 120): string {
	const probe: Record<DatabaseEngine, string> = {
		postgres: "pg_isready -q -h 127.0.0.1 -U postgres",
		mysql: "mysqladmin ping -h 127.0.0.1 -uroot --silent",
		mariadb: "mariadb-admin ping -h 127.0.0.1 -uroot --silent",
		mongo:
			"[ \"$(cat /proc/1/comm)\" = mongod ] && mongosh --quiet --host 127.0.0.1 --eval 'db.adminCommand({ping:1}).ok' >/dev/null",
		redis: "redis-cli -h 127.0.0.1 ping | grep -q PONG",
		libsql: `bash -c '${LIBSQL_HEALTH}'`,
	};
	return `i=0\nuntil ${probe[engine]} 2>/dev/null; do\n  i=$((i+1)); [ $i -ge ${timeoutSec} ] && { echo "not ready after ${timeoutSec}s" >&2; exit 1; }\n  sleep 1\ndone\n`;
}

/** Restore into the verify container: no owners or grants, since its roles are not the original's. */
export function verifyRestoreScript(engine: DatabaseEngine): string {
	switch (engine) {
		case "postgres":
			return "exec pg_restore --no-owner --no-privileges -U postgres -d postgres";
		case "mysql":
			return "exec mysql -uroot";
		case "mariadb":
			return "exec mariadb -uroot";
		case "mongo":
			return "exec mongorestore --quiet --archive";
		case "redis":
		case "libsql":
			throw new Error(`${engine} backups cannot be verified by a restore`);
	}
}

/** Prints one line: a count of user tables (SQL) or the user databases (Mongo). */
export function sanityScript(engine: DatabaseEngine): string {
	const sqlTables = (cli: string) =>
		`exec ${cli} -uroot -N -e "select count(*) from information_schema.tables where table_schema not in ('mysql','information_schema','performance_schema','sys')"`;
	switch (engine) {
		case "postgres":
			return `exec psql -U postgres -d postgres -tAc "select count(*) from information_schema.tables where table_schema not in ('pg_catalog','information_schema')"`;
		case "mysql":
			return sqlTables("mysql");
		case "mariadb":
			return sqlTables("mariadb");
		case "mongo":
			return `exec mongosh --quiet --eval "db.adminCommand({ping:1}).ok === 1 && print(db.adminCommand({listDatabases:1}).databases.map(d => d.name).filter(n => !['admin','local','config'].includes(n)).join(','))"`;
		case "redis":
		case "libsql":
			throw new Error(`${engine} backups cannot be verified by a restore`);
	}
}

/** What the sanity output means: passes only on at least one table (or database). */
export function judgeSanity(
	engine: DatabaseEngine,
	output: string,
): { ok: boolean; detail: string } {
	const line = output.trim().split("\n").at(-1)?.trim() ?? "";
	if (engine === "mongo") {
		const dbs = line ? line.split(",") : [];
		return dbs.length
			? { ok: true, detail: `${dbs.length} database(s): ${dbs.join(", ")}` }
			: { ok: false, detail: "the restored server has no user databases" };
	}
	const n = Number(line);
	if (!Number.isInteger(n))
		return {
			ok: false,
			detail: `unexpected sanity output: ${line.slice(0, 200)}`,
		};
	return n > 0
		? { ok: true, detail: `${n} table${n === 1 ? "" : "s"} restored` }
		: { ok: false, detail: "the restore produced no tables" };
}

// Volumes: the tools image may lack zstd (alpine); it is fetched once per container then.
const ensureZstd =
	"command -v zstd >/dev/null 2>&1 || apk add --no-cache -q zstd >/dev/null";

/** Archives /data (mounted read-only) to stdout. */
export const volumeBackupScript = `set -e -o pipefail\n${ensureZstd}\ntar -C /data -cf - . | zstd -q -T0 -3 -c\n`;

/**
 * LSDC's /data (mounted read-write) as the same archive, while it runs. A plain tar reads `app.db`
 * and its WAL at different moments and can come out corrupt, so SQLite writes the copy. Like LSDC's
 * own copies it carries no sessions and is marked `_copy`: started from it, LSDC does not repeat
 * what its automations already sent. GNU tar's exit 1 is an upload changed or deleted meanwhile.
 */
export const lsdcBackupScript = `set -e -o pipefail
{ command -v sqlite3 && command -v zstd && tar --version | grep GNU; } >/dev/null 2>&1 || apk add --no-cache -q sqlite tar zstd >/dev/null
mkdir /tmp/copy
db=/tmp/copy/app.db
sqlite3 -readonly -bail -cmd '.timeout 60000' /data/app.db "vacuum into '$db'" </dev/null
check=$(sqlite3 -bail "$db" "pragma secure_delete = on; delete from session; delete from verification; insert or replace into sys_settings (key, value) values ('_copy', 'true'); pragma quick_check;" </dev/null | tail -n 1)
[ "$check" = ok ] || { echo "the copy of app.db is damaged: $check" >&2; exit 1; }
chown "$(stat -c %u:%g /data/app.db)" "$db"
chmod "$(stat -c %a /data/app.db)" "$db"
{ tar --exclude=./app.db --exclude='./app.db-*' -C /data -cf - . -C /tmp/copy app.db || [ $? -eq 1 ]; } | zstd -q -T0 -3 -c
`;

/** Reads the archive on stdin to its end without writing anything; fails when it is damaged. */
export const volumeCheckScript = `set -e -o pipefail\n${ensureZstd}\nzstd -q -dc | tar -tf - >/dev/null`;

/** Empties /data, then unpacks the archive on stdin into it. */
export const volumeRestoreScript = `set -e -o pipefail\n${ensureZstd}\nfind /data -mindepth 1 -delete\nzstd -q -dc | tar -xf - -C /data`;
