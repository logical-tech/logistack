import { expect, test } from "bun:test";
import {
	deploymentContextEnv,
	diffSpecs,
	specSnapshot,
	summarizeChange,
} from "../src/index.ts";
import { appSpec, input } from "./fixtures.ts";

type Over = NonNullable<Parameters<typeof input>[0]>;
type Spec = NonNullable<Parameters<typeof appSpec>[0]>;

const web: Spec = {
	ports: [{ target: 80, published: 8080, protocol: "tcp", mode: "ingress" }],
	replicas: 1,
	resources: { memoryMb: 512 },
};
const snap = ({ spec, ...over }: Omit<Over, "spec"> & { spec?: Spec } = {}) =>
	specSnapshot(input({ ...over, spec: appSpec({ ...web, ...spec }) }), {
		API_KEY: { isSecret: true },
	});
const changes = (
	before: Parameters<typeof snap>[0],
	after: Parameters<typeof snap>[0],
) => diffSpecs(snap(before), snap(after)).map(summarizeChange);

test("a pending change names what the next deployment will do, in people's units", () => {
	expect(
		changes(
			{},
			{
				image: "nginx:1.28",
				spec: { resources: { memoryMb: 1024, cpu: 0.5 }, replicas: 3 },
			},
		),
	).toEqual([
		"image registry.example.com/org/web:dep_one → nginx:1.28",
		"CPU limit unlimited → 0.5 cores",
		"memory limit 512 MB → 1 GB",
		"replicas 1 → 3",
	]);
	expect(changes({}, { spec: { command: ["serve"] } })).toEqual([
		"command changed",
	]);
	expect(changes({}, { spec: { drainTimeout: 30 } })).toEqual([
		"drain timeout changed",
	]);
	expect(
		diffSpecs(snap(), snap({ spec: { drainTimeout: 30 } })),
	).toContainEqual({
		area: "other",
		path: "TaskTemplate.ContainerSpec.StopGracePeriod",
		before: "10s",
		after: "30s",
	});
});

test("pending changes cover mounts, files, ports and domains", () => {
	const volume = {
		id: "mnt_data",
		kind: "volume" as const,
		target: "/data",
		readOnly: false,
	};
	const key = {
		id: "mnt_key",
		kind: "secret" as const,
		target: "/run/key",
		readOnly: true,
		content: "file-secret-ONE",
	};
	const before = snap({ mounts: [volume, key], pinNodeId: "n1" });
	const after = snap({
		mounts: [
			{ ...volume, readOnly: true },
			{ ...key, content: "file-secret-TWO" },
		],
		spec: { mounts: [{ kind: "bind", hostPath: "/srv/x", target: "/x" }] },
		pinNodeId: "n1",
	});
	const diff = diffSpecs(before, after);
	expect(diff.map(summarizeChange)).toEqual([
		"volume mount /data changed",
		"bind mount /x added",
		"secret file /run/key changed",
	]);
	expect(JSON.stringify(diff)).not.toContain("file-secret");
	expect(
		changes(
			{},
			{
				spec: {
					ports: [
						{ target: 81, published: 8080, protocol: "tcp", mode: "ingress" },
					],
				},
			},
		),
	).toContain("port 8080/tcp now targets 81 (ingress)");
	expect(changes({}, { spec: { ports: [] } })).toContain(
		"port 8080/tcp removed",
	);
	expect(
		changes(
			{},
			{
				domains: [{ port: 80 }] as never,
				context: {
					...input().context,
					domains: [
						{
							hostname: "shop.example.com",
							https: true,
							tunnel: false,
							pathPrefix: null,
							redirectTo: null,
							isGenerated: false,
						},
					],
				},
			},
		),
	).toEqual([
		"env var LOGISTACK_URL added",
		"domain shop.example.com added",
		"healthcheck added",
		"ingress network added",
	]);
});

test("Docker ids, a stop and an external secret's value are not changes to show", () => {
	expect(
		changes(
			{},
			{
				networks: { environment: "other", ingress: "other-ingress" },
				scope: { namePrefix: "ls-test-x-", labels: { a: "b" } },
			},
		),
	).toEqual([]);
	expect(changes({}, { service: { desiredState: "stopped" } })).toEqual([]);
	const stored = specSnapshot(input(), {
		API_KEY: { isSecret: true, snapshotValue: "external:sec_1:abc" },
	});
	expect(stored.spec.TaskTemplate.ContainerSpec.Env).toContain(
		"API_KEY=external:sec_1:abc",
	);
	expect(JSON.stringify(stored)).not.toContain("s3cret");
});

test("a preview tells each service where the others answer", () => {
	const env = deploymentContextEnv({
		...input().context,
		deploymentId: "dep_one",
		commit: { sha: "abc", message: `${"x".repeat(300)}\nbody`, branch: "feat" },
		preview: {
			primaryUrl: "https://pr-7.example.com",
			serviceUrls: { "api-v2": "https://api.example.com" },
		},
	});
	expect(env).toMatchObject({
		LOGISTACK_PREVIEW_URL: "https://pr-7.example.com",
		LOGISTACK_PREVIEW_URL_API_V2: "https://api.example.com",
		LOGISTACK_COMMIT_SHA: "abc",
		LOGISTACK_BRANCH: "feat",
		LOGISTACK_COMMIT_MESSAGE: "x".repeat(200),
	});
	expect(env).not.toHaveProperty("LOGISTACK_URL");
});
