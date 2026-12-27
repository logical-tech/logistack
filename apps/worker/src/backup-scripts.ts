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

const NO_TOOLS =
	'{ echo "could not download the backup tools: this server needs internet access to dl-cdn.alpinelinux.org" >&2; exit 1; }';
// Volumes: the tools image may lack zstd (alpine); it is fetched once per container then.
const ensureZstd = `command -v zstd >/dev/null 2>&1 || apk add --no-cache -q zstd >/dev/null || ${NO_TOOLS}`;

/** Archives /data (mounted read-only) to stdout. */
export const volumeBackupScript = `set -e -o pipefail\n${ensureZstd}\ntar --exclude='./.logistack-restore*' -C /data -cf - . | zstd -q -T0 -3 -c\n`;

/** What `lsdcBackupScript` needs to read and copy files of any owner, and to install its tools. */
export const LSDC_CAPABILITIES = ["CHOWN", "DAC_OVERRIDE", "FOWNER"];

/** Starts the stderr line a successful backup leaves for its run's `detail`. */
export const NOTE = "note: ";

/**
 * LSDC's /data (mounted read-write) as the same archive, while it runs. A plain tar reads `app.db`
 * and its WAL at different moments and can come out corrupt, so SQLite writes the copy. Like LSDC's
 * own copies it carries no sessions and is marked `_copy`: started from it, LSDC does not repeat
 * what its automations already sent.
 *
 * GNU tar's exit 1 is a file that changed or vanished meanwhile. What matters is whether the files
 * the copied database cites are in the archive. Up to ten and one in a hundred is what people
 * delete during a copy; more than that, or more than half, means the disk lost them.
 */
export const lsdcBackupScript = `set -e -o pipefail
{ command -v sqlite3 && command -v zstd && tar --version | grep GNU; } >/dev/null 2>&1 || apk add --no-cache -q sqlite tar zstd >/dev/null || ${NO_TOOLS}
w=/tmp/copy; mkdir $w /tmp/lists; db=$w/app.db
need=$({ du -ck /data/app.db /data/app.db-wal 2>/dev/null || true; } | awk 'END { print int($1 * 1.1 / 1024) + 64 }')
free=$(df -Pk /tmp | awk 'NR == 2 { print int($4 / 1024) }')
[ "$free" -ge "$need" ] || { echo "not enough disk space on the server to copy the database: $need MB needed, $free MB free" >&2; exit 1; }
sqlite3 -readonly -bail -cmd '.timeout 60000' /data/app.db "vacuum into '$db'" </dev/null
check=$(sqlite3 -bail "$db" "pragma secure_delete = on; delete from session; delete from verification; insert or replace into sys_settings (key, value) values ('_copy', 'true'); pragma quick_check;" </dev/null | tail -n 1)
[ "$check" = ok ] || { echo "the copy of app.db is damaged: $check" >&2; exit 1; }
cd /tmp/lists
: > cited
[ -z "$(sqlite3 "$db" "select 1 from sqlite_master where name = 'sys_files'" </dev/null)" ] || sqlite3 "$db" "select './uploads/' || path from sys_files" </dev/null | sort -u > cited
chown "$(stat -c %u:%g /data/app.db)" "$db"
chmod "$(stat -c %a /data/app.db)" "$db"
{ LC_ALL=C tar -v --index-file=names --quoting-style=literal --exclude=./app.db --exclude='./app.db-*' --exclude='./.logistack-restore*' -C /data -cf - . -C $w app.db 2>errors || [ $? -eq 1 ] || { tail -c 2000 errors >&2; exit 2; }; } | zstd -q -T0 -3 -c
sed -n 's/^[^:]*: \\(.*\\): File shrank by .*/\\1/p' errors | sort -u > cut
sort -u names | comm -23 - cut > whole
missing=$(comm -23 cited whole | wc -l)
total=$(wc -l < cited)
gone=$(grep -c 'File removed before we read it' errors || true)
lost="$missing of the $total files the database cites are not in the copy"
if [ $missing -gt $((10 + total / 100)) ] || [ $((missing * 2)) -gt $total ]; then echo "$lost. Check the instance's disk; the older copies are kept." >&2; exit 1; fi
[ $((missing + gone)) -eq 0 ] || echo "${NOTE}$lost; $gone files disappeared while copying" >&2
`;

/** Reads the archive on stdin to its end and writes nothing; fails when it is damaged or does not fit beside the current data. */
export const volumeCheckScript = `set -e -o pipefail
${ensureZstd}
free=$(df -Pk /data | awk 'NR == 2 { print int($4 / 1024) }')
zstd -q -dc | tar -tvf - | awk -v free="$free" '{ kb += 4 + int(($3 + 4095) / 4096) * 4 } END { need = int(kb / 1024) + 1; if (need > free) { print "not enough disk space: the restore needs " need " MB beside the current data and " free " MB are free. Nothing was changed." > "/dev/stderr"; exit 1 } }'`;

export const RESTORE_DIR = "/data/.logistack-restore";

// The swap. `ready` says that `new` is whole, `out` that the old data has left /data; the rename at
// the end commits. Run again from any point it ends the same way, so /data is never served mixed:
//   no folder           the restored data is in place
//   folder, no `ready`  the data from before is in place
const swap = `S=${RESTORE_DIR}
each() { for f in "$1"/* "$1"/.[!.]* "$1"/..?*; do
	if [ "$f" != "$S" ] && { [ -e "$f" ] || [ -L "$f" ]; }; then mv "$f" "$2/"; fi
done; }
finish() {
	if [ ! -e $S/out ]; then each /data $S/old; sync; touch $S/out; sync; fi
	each $S/new /data
	chown "$(stat -c %u:%g $S/new)" /data; chmod "$(stat -c %a $S/new)" /data
	sync; mv $S $S.done; sync; rm -rf $S.done
}
settle() {
	rm -rf $S.done
	if [ ! -d $S ]; then state=new
	elif [ -e $S/ready ]; then finish; state=new
	else rm -rf $S/new $S/old; state=old; fi
}`;

/** Finishes or undoes a restore that stopped halfway; prints whose data /data holds, `new` or `old`. */
export const volumeSettleScript = `set -e\n${swap}\nsettle\necho $state`;

/** Unpacks the archive on stdin beside /data's content, then swaps the two. */
export const volumeRestoreScript = `set -e -o pipefail
${ensureZstd}
${swap}
settle
mkdir -p $S/new $S/old
chown "$(stat -c %u:%g /data)" $S/new; chmod "$(stat -c %a /data)" $S/new
zstd -q -dc | tar -xf - -C $S/new
sync; touch $S/ready; sync
finish`;
