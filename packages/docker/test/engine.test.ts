import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	buildTar,
	createDockerClient,
	type DockerEvent,
	DockerVersionConflictError,
	type Frame,
	firstTarFile,
	managedFilters,
	managedLabels,
	type ServiceSpec,
} from "../src/index.ts";

const hasDocker =
	Bun.spawnSync(["docker", "info"], { stdout: "ignore", stderr: "ignore" })
		.exitCode === 0;
const IMAGE = "busybox:1.37";
const docker = createDockerClient();
const run = crypto.randomUUID().slice(0, 8);
const name = (what: string) => `ls-test-docker-${run}-${what}`;
const labels = {
	...managedLabels({ resource: run, kind: "service", org: "ls-test" }),
	"logistack.test": "docker",
};
const mine = managedFilters({ resource: run });

async function text(output: AsyncIterable<Frame>) {
	const out = { stdin: "", stdout: "", stderr: "" };
	for await (const f of output) out[f.stream] += Buffer.from(f.data);
	return out;
}

async function until<T>(what: string, fn: () => Promise<T | false>) {
	for (const end = Date.now() + 45_000; Date.now() < end; ) {
		const v = await fn();
		if (v) return v;
		await Bun.sleep(100);
	}
	throw new Error(`timed out waiting for ${what}`);
}

describe.skipIf(!hasDocker)("against a real engine", () => {
	let ctr = "";
	beforeAll(async () => {
		await docker.images.inspect(IMAGE).catch(() => docker.images.pull(IMAGE));
		const { Id } = await docker.containers.create(name("ctr"), {
			Image: IMAGE,
			Cmd: ["sh", "-c", "echo out; echo err >&2; exec sleep 300"],
			Labels: labels,
		});
		ctr = Id;
		await docker.containers.start(ctr);
	}, 120_000);
	afterAll(async () => {
		const gone = () => {};
		await docker.services.remove(name("svc")).catch(gone);
		await until("containers to go", async () => {
			for (const c of await docker.containers.list(mine, true))
				Bun.spawnSync(["docker", "rm", "-f", "-v", c.Id]);
			return (await docker.containers.list(mine, true)).length === 0;
		});
		for (const c of await docker.configs.list(mine))
			await docker.configs.remove(c.ID).catch(gone);
		for (const s of await docker.secrets.list(mine))
			await docker.secrets.remove(s.ID).catch(gone);
		await docker.volumes.remove(name("vol")).catch(gone);
		await docker.networks.remove(name("net")).catch(gone);
	}, 60_000);

	test("a service rolls to a new spec, and a stale writer is told so", async () => {
		const stop = new AbortController();
		const events: DockerEvent[] = [];
		const watching = (async () => {
			for await (const e of docker.events({
				filters: { type: ["service"], service: [name("svc")] },
				since: Math.floor(Date.now() / 1000) - 1,
				signal: stop.signal,
			}))
				events.push(e);
		})().catch((e) => e.name);
		const spec = (v: number): ServiceSpec => ({
			Name: name("svc"),
			Labels: labels,
			TaskTemplate: {
				ContainerSpec: {
					Image: IMAGE,
					Labels: labels,
					Command: ["sh", "-c", `echo started-${v}; exec sleep 300`],
					StopGracePeriod: 1e8,
				},
			},
			Mode: { Replicated: { Replicas: 1 } },
			UpdateConfig: { Parallelism: 1, Order: "start-first", Monitor: 1e8 },
		});
		const { ID } = await docker.services.create(spec(1));
		expect((await docker.services.list(mine)).map((s) => s.ID)).toEqual([ID]);
		const running = async () =>
			(
				await docker.tasks.list({
					service: [ID],
					"desired-state": ["running"],
				})
			).some((t) => t.Status.State === "running");
		await until("the first task", running);
		const before = (await docker.services.inspect(ID)).Version.Index;
		await docker.services.update(ID, before, spec(2));
		const stale = await docker.services
			.update(ID, before, spec(3))
			.catch((e) => e);
		expect(stale).toBeInstanceOf(DockerVersionConflictError);
		await until(
			"the update",
			async () =>
				(await docker.services.inspect(ID)).UpdateStatus?.State === "completed",
		);
		const { stdout, stderr } = await text(await docker.services.logs(ID));
		expect(stdout.split("\n").sort()).toEqual(["", "started-1", "started-2"]);
		expect(stderr).toBe("");
		const { Version } = await docker.services.inspect(ID);
		await docker.services.update(ID, Version.Index, spec(2), {
			rollback: true,
		});
		await until(
			"the rollback",
			async () =>
				(await docker.services.inspect(ID)).UpdateStatus?.State ===
				"rollback_completed",
		);
		expect(
			(await docker.services.inspect(ID)).Spec.TaskTemplate.ContainerSpec
				.Command?.[2],
		).toContain("started-1");
		await docker.services.remove(ID);
		await until("the remove event", async () =>
			events.some((e) => e.Action === "remove"),
		);
		stop.abort();
		expect(await watching).toBe("AbortError");
		expect(new Set(events.map((e) => e.Action))).toEqual(
			new Set(["create", "update", "remove"]),
		);
		expect(await docker.services.inspect(ID).catch((e) => e)).toMatchObject({
			status: 404,
			notFound: true,
		});
	}, 60_000);

	test("a throwaway container takes its anonymous volume with it, only when asked", async () => {
		const left = async (volumes?: boolean) => {
			const { Id } = await docker.containers.create(name(`vol-${volumes}`), {
				...{ Image: IMAGE, Cmd: ["true"], Labels: labels },
				HostConfig: { Mounts: [{ Type: "volume", Source: "", Target: "/v" }] },
			});
			const [mount] = (
				(await docker.containers.inspect(Id)) as unknown as {
					Mounts: { Name: string }[];
				}
			).Mounts;
			const volume = mount?.Name ?? "";
			expect(volume).toMatch(/^[0-9a-f]{64}$/);
			await docker.containers.remove(Id, true, volumes);
			return docker.volumes.remove(volume).then(
				() => true,
				() => false,
			);
		};
		expect(await left()).toBe(true);
		expect(await left(true)).toBe(false);
	});

	test("logs keep stdout and stderr apart, and following stops on abort", async () => {
		const logs = await until("both lines", async () => {
			const t = await text(await docker.containers.logs(ctr));
			return t.stdout !== "" && t.stderr !== "" && t;
		});
		expect(logs).toEqual({ stdin: "", stdout: "out\n", stderr: "err\n" });
		const stop = new AbortController();
		const follow = await docker.containers.logs(ctr, {
			follow: true,
			signal: stop.signal,
		});
		await follow.next();
		stop.abort();
		await expect(text(follow)).rejects.toMatchObject({ name: "AbortError" });
	});

	test("exec pipes a large stdin through, ends it, and returns the exit code", async () => {
		const s = await docker.containers.exec(ctr, {
			cmd: ["sh", "-c", 'cat; echo "$V" >&2; exit 3'],
			env: ["V=bye"],
		});
		const dump = "0123456789abcdef".repeat(64 * 1024);
		const output = text(s.output);
		await s.write(dump);
		await s.closeStdin();
		const { stdout, stderr } = await output;
		expect(stdout === dump).toBe(true);
		expect(stderr).toBe("bye\n");
		expect(await s.exitCode()).toBe(3);
		await expect(s.write("late")).rejects.toThrow("closed");
	});

	test("a terminal has the size we give it", async () => {
		const s = await docker.containers.exec(ctr, { cmd: ["sh"], tty: true });
		await s.resize({ rows: 40, cols: 123 });
		await s.write("stty size; exit 7\n");
		expect((await text(s.output)).stdout).toContain("40 123");
		expect(await s.exitCode()).toBe(7);
	});

	test("an exec on a missing container is a 404", async () => {
		await expect(
			docker.containers.exec(name("nope"), { cmd: ["true"] }),
		).rejects.toMatchObject({ status: 404 });
	});

	test("files go in and out of a container", async () => {
		const data = new Uint8Array([0, 1, 2, 255]);
		await docker.containers.putArchive(
			ctr,
			"/tmp",
			buildTar([{ path: "up/a.bin", data }]),
		);
		const back = await docker.containers.archive(ctr, "/tmp/up/a.bin");
		expect(firstTarFile(back)).toEqual(data);
		expect(
			await docker.containers.statPath(ctr, "/tmp/up/a.bin"),
		).toMatchObject({ name: "a.bin", size: 4 });
	});

	test("configs, secrets, networks and volumes are found by label, and a taken name is a conflict", async () => {
		const at = (what: string) => ({ Name: name(what), Labels: labels });
		const cfg = { ...at("cfg"), Data: new Uint8Array([0, 10, 255]) };
		await docker.configs.create(cfg);
		await docker.secrets.create({ ...at("sec"), Data: "s3cret" });
		await docker.networks.create({ ...at("net"), Driver: "overlay" });
		await docker.volumes.create(at("vol"));
		const [found] = await docker.configs.list(mine);
		expect([...Buffer.from(found?.Spec.Data ?? "", "base64")]).toEqual([
			0, 10, 255,
		]);
		expect((await docker.secrets.list(mine)).map((s) => s.Spec.Name)).toEqual([
			name("sec"),
		]);
		expect((await docker.networks.list(mine)).map((n) => n.Name)).toEqual([
			name("net"),
		]);
		expect((await docker.volumes.list(mine)).map((v) => v.Name)).toEqual([
			name("vol"),
		]);
		expect(await docker.configs.create(cfg).catch((e) => e)).toMatchObject({
			conflict: true,
		});
	});
});

test("errors the engine sends late still arrive: a refused exec, a pull that breaks halfway", async () => {
	const unix = join(tmpdir(), `${name("engine")}.sock`);
	const engine = Bun.serve({
		unix,
		fetch: (req) => {
			if (req.url.includes("/images/create"))
				return new Response('{"status":"Pulling"}\n{"error":"denied"}\n');
			// The engine refuses the upgrade and keeps the connection open.
			return req.url.endsWith("/start")
				? Response.json({ message: "not running" }, { status: 409 })
				: Response.json({ Id: "e1" }, { status: 201 });
		},
	});
	const client = createDockerClient({ socketPath: unix });
	try {
		const exec = client.containers.exec("c1", { cmd: ["true"] });
		expect(await exec.catch((e) => e)).toMatchObject({
			name: "DockerError",
			status: 409,
			message: "not running",
		});
		const pull = client.images.pull("private/app:1");
		expect(await pull.catch((e) => e)).toMatchObject({
			name: "DockerError",
			message: "denied",
		});
	} finally {
		await engine.stop(true);
	}
});
