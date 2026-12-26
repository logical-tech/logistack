import { docker } from "../../../packages/db/test/infra.ts";

const names = (...args: string[]) =>
	docker(...args)
		.split("\n")
		.filter(Boolean);

/**
 * Removes what carries this run's unique prefix and nothing else. Swarm ends its own tasks: a task's
 * container removed by hand leaves its network half deleted, and its subnet taken, until the daemon
 * restarts. Networks and volumes come free some time later, so it retries until nothing is left.
 */
function sweep(prefix: string) {
	const swarm =
		docker("info", "--format", "{{.Swarm.LocalNodeState}}") === "active";
	const named = (...args: string[]) =>
		names(...args, "--filter", `name=${prefix}`).filter((n) =>
			n.startsWith(prefix),
		);
	const objects = (kind: string) =>
		named(kind, "ls", "--format", "{{.Name}}").map((n) => [kind, n] as const);
	const images = () =>
		names("images", "--format", "{{.Repository}}:{{.Tag}}").filter((r) =>
			r.includes(`/${prefix}`),
		);
	const remove = (...args: string[]) =>
		Bun.spawnSync(["docker", ...args], { stdout: "ignore", stderr: "ignore" });

	for (const deadline = Date.now() + 60_000; ; Bun.sleepSync(200)) {
		const services = swarm ? objects("service") : [];
		for (const [kind, name] of services) remove(kind, "rm", name);
		const task = '{{.Names}} {{.Label "com.docker.swarm.task.id"}}';
		const containers = named("ps", "-a", "--format", task).map((c) =>
			c.split(" "),
		);
		const own = containers.filter(([, taskId]) => !taskId);
		for (const [name] of own) remove("rm", "-f", "-v", name as string);
		let left = [...services, ...containers].map((o) => o.join(" "));
		if (!left.length) {
			const rest = [
				...(swarm ? ["config", "secret"] : []),
				...["network", "volume"],
			].flatMap(objects);
			for (const [kind, name] of rest) remove(kind, "rm", name);
			for (const image of images()) remove("rmi", "-f", image);
			left = [...rest.map((o) => o.join(" ")), ...images()];
		}
		if (!left.length) return;
		if (Date.now() > deadline)
			throw new Error(`could not remove ${left.join(", ")}`);
	}
}

/** Reads what a test run is using from stdin; when the run ends, however it ends, removes the rest. */
if (import.meta.main) {
	const left = new Set<string>();
	for (const line of (await Bun.stdin.text()).split("\n").filter(Boolean))
		if (line[0] === "+") left.add(line.slice(1));
		else left.delete(line.slice(1));
	for (const prefix of left) sweep(prefix);
}

let watcher: Bun.FileSink | undefined;
function tell(line: string) {
	if (!watcher) {
		// Its own session, so what stops the run does not stop it too.
		const p = Bun.spawn([process.execPath, import.meta.path], {
			...{ stdin: "pipe", stdout: "ignore", stderr: "ignore" },
			detached: true,
		});
		p.unref();
		watcher = p.stdin;
	}
	watcher.write(`${line}\n`);
	watcher.flush();
}

/** Call before creating anything named with `prefix`: a killed run then leaves nothing either. */
export const guardDockerObjects = (prefix: string) => tell(`+${prefix}`);

export function removeDockerObjects(prefix: string) {
	sweep(prefix);
	tell(`-${prefix}`);
}
