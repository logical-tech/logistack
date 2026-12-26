export const hasDocker =
	Bun.spawnSync(["docker", "info"], { stdout: "ignore", stderr: "ignore" })
		.exitCode === 0;

export function docker(...args: string[]): string {
	const p = Bun.spawnSync(["docker", ...args], { stderr: "pipe" });
	if (p.exitCode !== 0)
		throw new Error(`docker ${args[0]} failed: ${p.stderr.toString()}`);
	return p.stdout.toString().trim();
}
