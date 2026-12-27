import { expect, test } from "bun:test";
import {
	RESTORE_DIR,
	volumeRestoreScript,
	volumeSettleScript,
} from "../src/backup-scripts.ts";
import { hasDocker, pinned } from "./harness.ts";

// Every command that changes the volume first counts itself, and the script dies at number $AT.
const dieAt = `i=0
step() { i=$((i + 1)); [ $i -ne $AT ] || exit 99; }
for c in mv touch sync chown chmod mkdir; do eval "$c() { step; command $c \\"\\$@\\"; }"; done
rm() { step; command rm -rf "$2/old"; step; command rm "$@"; }
`;
const q = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;

test.skipIf(!hasDocker)(
	"a restore stopped at any step ends with all of the old data or all of the new",
	async () => {
		const bench = `
restore=${q(dieAt + volumeRestoreScript)}; settle=${q(dieAt + volumeSettleScript)}
fill() { mkdir -p /data/uploads; for f in app.db app.db-wal .hidden "uploads/a b"; do echo $1 > "/data/$f"; done; echo $1 > "/data/only $1"; chown 7:7 /data; chmod $2 /data; }
seen() { cd /data; ls -lnAR . | awk '{ print $1, $3, $4, $9, $10 }'; stat -c '%a %u' .; find . -type f -print0 | sort -z | xargs -0 cat; cd /; }
empty() { find /data -mindepth 1 -delete; }
empty; fill new 750; seen > /new; tar -C /data -cf - . | zstd -q > /archive
empty; fill old 700; seen > /old
trial() {
	empty; fill old 700; mkdir ${RESTORE_DIR}
	AT=$1 sh -c "$restore" < /archive 2>/dev/null; first=$?
	AT=$2 sh -c "$settle" >/dev/null 2>&1; second=$?
	state=$(AT=0 sh -c "$settle"); [ $state != old ] || rmdir ${RESTORE_DIR}
	seen > /got; cmp -s /got /$state || { echo "mixed after $1 and $2: $state"; diff /got /$state; exit 1; }
	echo $state >> /states
}
n=1; first=99
while [ $first -eq 99 ]; do
	m=1; second=99
	while [ $second -eq 99 ]; do trial $n $m; m=$((m + 1)); done
	n=$((n + 1))
done
sort /states | uniq -c | awk '{ print $2 }'
echo "steps $n"
`;
		const p = Bun.spawn(
			[
				...["docker", "run", "--rm", "-i", "--tmpfs", "/data"],
				...[pinned("postgres:17-alpine"), "sh"],
			],
			{ stdin: new Blob([bench]), stderr: "pipe" },
		);
		const out = await new Response(p.stdout).text();
		expect(await new Response(p.stderr).text()).toBe("");
		expect(out).toMatch(/^new\nold\nsteps \d\d\n$/);
	},
	60_000,
);
