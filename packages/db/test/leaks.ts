import { readdirSync } from "node:fs";
import { tmpdir } from "node:os";

// Runs `bun test` with the given arguments, then fails if Docker or the temporary folder holds
// anything it did not before.
// shortcut: compares the whole daemon, so another suite running at the same time shows up too.
const kinds = {
	container: ["ps", "-a", "--format", "{{.Names}}"],
	service: ["service", "ls", "--format", "{{.Name}}"],
	volume: ["volume", "ls", "-q"],
	network: ["network", "ls", "--format", "{{.Name}}"],
	config: ["config", "ls", "--format", "{{.Name}}"],
	secret: ["secret", "ls", "--format", "{{.Name}}"],
};

function inventory() {
	const folders = readdirSync(tmpdir()).filter((f) => f.startsWith("ls-"));
	const objects = Object.entries(kinds).flatMap(([kind, args]) => {
		const p = Bun.spawnSync(["docker", ...args], { stderr: "pipe" });
		if (p.exitCode !== 0) throw new Error(p.stderr.toString());
		const ids = p.stdout.toString().split("\n").filter(Boolean);
		return ids.map((id) => `${kind} ${id}`);
	});
	return [...objects, ...folders.map((f) => `temporary ${f}`)];
}

const before = new Set(inventory());
const tests = Bun.spawnSync(["bun", "run", "test", ...process.argv.slice(2)], {
	stdio: ["inherit", "inherit", "inherit"],
});

// Swarm removes the tasks of a deleted service, and their volumes, in the background.
let left: string[] = [];
for (let i = 0; i < 30; i++) {
	left = inventory().filter((o) => !before.has(o));
	if (!left.length) break;
	await Bun.sleep(1000);
}
if (left.length) console.error(`Left behind:\n${left.join("\n")}`);
process.exit(tests.exitCode || (left.length ? 1 : 0));
