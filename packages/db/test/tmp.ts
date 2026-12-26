import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Loaded before the tests (bunfig.toml): they get a temporary folder of their own, and a process
// that follows our stdin removes it when the run ends, killed or not.
const dir = mkdtempSync(join(tmpdir(), "ls-test-"));
process.env.TMPDIR = dir;
Bun.spawn(["sh", "-c", 'cat; rm -rf "$0"', dir], {
	...{ stdin: "pipe", stdout: "ignore", stderr: "ignore" },
	detached: true,
}).unref();
