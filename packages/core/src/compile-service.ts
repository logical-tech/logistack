import type {
	ApplicationSpec,
	BuildPlatform,
	Capability,
	DatabaseEngine,
	DatabaseSpec,
	DesiredState,
	GameSpec,
	Healthcheck as HealthcheckSpec,
	MountKind,
	ServiceSpec as ServiceSpecInput,
	StorageSpec,
} from "@logistack/contracts";
import {
	type ConfigReference,
	type Healthcheck,
	LABEL_DISPOSABLE,
	type Labels,
	type ManagedKind,
	type Mount,
	managedLabels,
	type SecretReference,
	type ServiceSpec,
} from "@logistack/docker";
import { REDIS_TLS_PORT } from "./db-access.ts";
import { PG_MAX_LOCKS } from "./db-scripts.ts";
import {
	type DeploymentContext,
	deploymentContextEnv,
} from "./deployment-context.ts";
import {
	gameDefs,
	gamePlatforms,
	gameRequiredEnv,
	gameSpecPorts,
} from "./game.ts";
import { dockerName } from "./ids.ts";
import { LIBSQL_ENV, LIBSQL_HEALTH } from "./libsql.ts";
import type { RouterFlavor } from "./migration.ts";
import { storageEngineDefs } from "./storage.ts";

export type CompileMount = {
	id: string;
	kind: MountKind;
	target: string;
	readOnly: boolean;
	/** Decrypted file content; required for config and secret mounts. */
	content?: string;
};

export type CompileServiceInput = {
	service: {
		id: string;
		organizationId: string;
		environmentId: string;
		/** DNS alias on the environment network; validated by the API. */
		slug: string;
		desiredState: DesiredState;
		spec: ApplicationSpec | DatabaseSpec | StorageSpec | GameSpec;
		/** The autoscaler's count; replaces `spec.replicas` of an application. */
		scaledReplicas?: number;
	};
	/** Rolls the tasks even when nothing else changed, so every deployment is a real update. */
	deploymentId: string;
	/** Application image ref; databases use the engine's official image. */
	image?: string;
	/** Resolved and decrypted runtime env. */
	env: Record<string, string>;
	/** Injected as `LOGISTACK_*` env on top of `env`, with `deploymentId`. */
	context: Omit<DeploymentContext, "deploymentId">;
	mounts: CompileMount[];
	/** Volumes another platform created, by owner id (volume mount id, or service id for a data dir); mounted as they are. */
	adoptedVolumes?: Record<string, string>;
	/** A preview service: its volumes are labelled disposable, so they go with it. */
	disposable?: boolean;
	domains: { port: number }[];
	/** `storage`: the shared network the api and worker reach storage services on; required for storage. */
	/** `db`: the shared network the api reaches databases on for the explorer; absent leaves them off it. */
	/** `game`: the shared network the api dials game admin ports (RCON, ServerQuery) on; absent leaves them off it. */
	/**
	 * `bridge`: the network of the platform a service was migrated from (`dokploy-network`), joined
	 * under the slug, so that platform's proxy and services still reach it until they are gone.
	 */
	networks: {
		environment: string;
		ingress: string;
		storage?: string;
		db?: string;
		game?: string;
		bridge?: string;
	};
	/** Labels for the old platform's proxy while bridged (`bridgeRouterLabels`); service-level. */
	bridgeLabels?: Record<string, string>;
	/** The same, on the task containers: Coolify's Traefik reads containers, not Swarm services. */
	bridgeContainerLabels?: Record<string, string>;
	/** Names the service answers to on `networks.bridge`; the slug when absent. */
	bridgeAliases?: string[];
	/** Swarm node id stateful services are pinned to. */
	pinNodeId?: string;
	/** Platforms the image was built for; tasks only land on nodes of these architectures. */
	platforms?: BuildPlatform[];
	/** False when the image has no `/bin/sh` (distroless, scratch): the tcp and http checks cannot run in it. */
	imageShell?: boolean;
	/**
	 * A database's certificate for public access (docs/plans/database-ops.md): the engine serves
	 * TLS beside plain, so apps and the explorer keep connecting as before.
	 */
	tls?: { certPem: string; keyPem: string };
	/** Owner id of a database's data volume after a major-version upgrade moved it; the service id otherwise. */
	dataVolumeOwner?: string;
	/** Swarm ids of the configs and secrets named by `serviceFiles`, keyed by name. */
	fileIds: Record<string, string>;
	/** Test isolation: a prefix for every derived name and extra labels on every object. */
	scope?: { namePrefix: string; labels: Labels };
};

export type ServiceFile = {
	mountId: string;
	target: string;
	kind: "config" | "secret";
	/** Owner and mode inside the container; root-owned 0444 when absent. */
	file?: { uid: string; mode: number };
	/** Carries a content hash, so a content change creates a new object and rolls the service. */
	name: string;
	data: string;
	labels: Labels;
};

const s = (n: number) => n * 1e9;
const ROLLOUT_MONITOR = s(30);

type Engine = {
	image: (version: string) => string;
	dataDir: string;
	/** Env keys the official image needs to initialise with credentials. */
	required: string[];
	healthcheck: string[];
	args?: string[];
	/** Arguments appended to the image's own entrypoint. */
	options?: string[];
	/** Arguments that turn TLS on beside plain, appended to the image's own entrypoint. */
	tlsArgs?: string[];
};

/** Where a database's certificate files land (`serviceFiles`). */
export const DB_TLS_FILES = {
	crt: "/run/secrets/ls-tls.crt",
	key: "/run/secrets/ls-tls.key",
	/** Mongo wants certificate and key in one file. */
	pem: "/run/secrets/ls-tls.pem",
} as const;

const redisServer = (tls: boolean) =>
	`umask 077 && printf 'requirepass %s\\n' "$REDIS_PASSWORD" > /tmp/redis.conf && chown redis:redis /tmp/redis.conf && exec docker-entrypoint.sh redis-server /tmp/redis.conf --appendonly yes${
		tls
			? ` --tls-port ${REDIS_TLS_PORT} --tls-cert-file ${DB_TLS_FILES.crt} --tls-key-file ${DB_TLS_FILES.key} --tls-auth-clients no`
			: ""
	}`;

const engines: Record<DatabaseEngine, Engine> = {
	postgres: {
		image: (v) => `postgres:${v}`,
		dataDir: "/var/lib/postgresql/data",
		required: ["POSTGRES_PASSWORD"],
		healthcheck: [
			"CMD-SHELL",
			// biome-ignore lint/suspicious/noTemplateCurlyInString: expanded by the container shell
			'pg_isready -U "${POSTGRES_USER:-postgres}" -h 127.0.0.1',
		],
		// The image's entrypoint puts `postgres` in front of arguments that start with a dash.
		options: ["-c", `max_locks_per_transaction=${PG_MAX_LOCKS}`],
		tlsArgs: [
			"-c",
			"ssl=on",
			"-c",
			`ssl_cert_file=${DB_TLS_FILES.crt}`,
			"-c",
			`ssl_key_file=${DB_TLS_FILES.key}`,
		],
	},
	mysql: {
		image: (v) => `mysql:${v}`,
		dataDir: "/var/lib/mysql",
		required: ["MYSQL_ROOT_PASSWORD"],
		healthcheck: ["CMD", "mysqladmin", "ping", "-h", "127.0.0.1", "--silent"],
		tlsArgs: [
			`--ssl-cert=${DB_TLS_FILES.crt}`,
			`--ssl-key=${DB_TLS_FILES.key}`,
		],
	},
	mariadb: {
		image: (v) => `mariadb:${v}`,
		dataDir: "/var/lib/mysql",
		required: ["MARIADB_ROOT_PASSWORD"],
		healthcheck: ["CMD", "healthcheck.sh", "--connect", "--innodb_initialized"],
		tlsArgs: [
			`--ssl-cert=${DB_TLS_FILES.crt}`,
			`--ssl-key=${DB_TLS_FILES.key}`,
		],
	},
	mongo: {
		image: (v) => `mongo:${v}`,
		dataDir: "/data/db",
		required: ["MONGO_INITDB_ROOT_USERNAME", "MONGO_INITDB_ROOT_PASSWORD"],
		healthcheck: [
			"CMD",
			"mongosh",
			"--quiet",
			"--eval",
			"db.adminCommand('ping').ok",
		],
		tlsArgs: [
			"--tlsMode",
			"preferTLS",
			"--tlsCertificateKeyFile",
			DB_TLS_FILES.pem,
			"--tlsAllowConnectionsWithoutCertificates",
		],
	},
	redis: {
		image: (v) => `redis:${v}`,
		dataDir: "/data",
		required: ["REDIS_PASSWORD"],
		healthcheck: [
			"CMD-SHELL",
			'REDISCLI_AUTH="$REDIS_PASSWORD" redis-cli ping | grep -q PONG',
		],
		// The official image has no password env; a config file keeps it out of the process argv.
		args: ["sh", "-c", redisServer(false)],
	},
	libsql: {
		image: (v) => `ghcr.io/tursodatabase/libsql-server:v${v}`,
		dataDir: "/var/lib/sqld",
		required: [LIBSQL_ENV.jwtKey],
		healthcheck: ["CMD", "bash", "-c", LIBSQL_HEALTH],
	},
};

/** The image a database service runs: each engine's official one at the pinned version. */
export const databaseImage = (engine: DatabaseEngine, version: string) =>
	engines[engine].image(version);

const sha256 = (data: string) =>
	new Bun.CryptoHasher("sha256").update(data).digest("hex").slice(0, 12);

/** A Postgres version's major number; a tag without one (`latest`, `alpine`) is today's, 18 or later. */
export const postgresMajor = (version: string) =>
	Number.parseInt(version, 10) || Number.POSITIVE_INFINITY;

/**
 * Postgres 18+ keeps PGDATA in `/var/lib/postgresql/<major>/docker` and refuses to start with a
 * mount at the old `/var/lib/postgresql/data`, so the volume goes on the parent directory.
 */
export function databaseDataDir(
	db: Pick<DatabaseSpec, "engine" | "version">,
): string {
	return db.engine === "postgres" && postgresMajor(db.version) >= 18
		? "/var/lib/postgresql"
		: engines[db.engine].dataDir;
}

/** Where a database or storage service keeps its data; an adopted volume can take that place. */
export function dataDirOf(spec: ServiceSpecInput): string | undefined {
	if (spec.kind === "database") return databaseDataDir(spec);
	if (spec.kind === "storage") return storageEngineDefs[spec.engine].dataDir;
	if (spec.kind === "game") return gameDefs[spec.settings.game].dataDir;
	return undefined;
}

const prefixOf = (input: CompileServiceInput) => input.scope?.namePrefix ?? "";

function labelsFor(
	input: CompileServiceInput,
	resource: string,
	kind: ManagedKind,
): Labels {
	return {
		...managedLabels({ resource, kind, org: input.service.organizationId }),
		...input.scope?.labels,
	};
}

/** The Swarm configs and secrets a service mounts; create them before `compileService`. */
export function serviceFiles(input: CompileServiceInput): ServiceFile[] {
	const spec = input.service.spec;
	const engineFiles = (
		spec.kind === "storage" ? (storageEngineDefs[spec.engine].files ?? []) : []
	).map(
		(f, i): ServiceFile => ({
			mountId: `${input.service.id}#${i}`,
			target: f.target,
			kind: "config",
			name: `${prefixOf(input)}${dockerName("cfg", input.service.id)}-${sha256(f.content)}`,
			data: f.content,
			labels: labelsFor(input, input.service.id, "config"),
		}),
	);
	return input.mounts
		.flatMap((m): ServiceFile[] => {
			if (m.kind === "volume") return [];
			if (m.content === undefined)
				throw new Error(`mount ${m.id}: ${m.kind} mount without content`);
			const kind = m.kind;
			const base = dockerName(kind === "config" ? "cfg" : "sec", m.id);
			return [
				{
					mountId: m.id,
					target: m.target,
					kind,
					name: `${prefixOf(input)}${base}-${sha256(m.content)}`,
					data: m.content,
					labels: labelsFor(input, m.id, kind),
				},
			];
		})
		.concat(engineFiles, dbTlsFiles(input));
}

/** Postgres refuses a key others can read; its user is 70 in the Alpine images, 999 in Debian's. */
const postgresUid = (version: string) =>
	version.includes("alpine") ? "70" : "999";

function dbTlsFiles(input: CompileServiceInput): ServiceFile[] {
	const spec = input.service.spec;
	if (spec.kind !== "database" || !input.tls) return [];
	const { certPem, keyPem } = input.tls;
	const file = (
		part: keyof typeof DB_TLS_FILES,
		data: string,
		owner?: ServiceFile["file"],
	): ServiceFile => ({
		mountId: `${input.service.id}#tls-${part}`,
		target: DB_TLS_FILES[part],
		kind: "secret",
		// Docker caps names at 64 characters, test prefixes included.
		name: `${prefixOf(input)}${dockerName("sec", input.service.id)}-${part}-${sha256(data)}`,
		data,
		labels: labelsFor(input, input.service.id, "secret"),
		...(owner && { file: owner }),
	});
	if (spec.engine === "mongo")
		return [file("pem", `${certPem.trim()}\n${keyPem.trim()}\n`)];
	return [
		file("crt", certPem),
		file(
			"key",
			keyPem,
			spec.engine === "postgres"
				? { uid: postgresUid(spec.version), mode: 0o600 }
				: undefined,
		),
	];
}

function shellQuote(v: string): string {
	return `'${v.replaceAll("'", `'"'"'`)}'`;
}

/** Listening check without nc or curl: any image with a shell and grep has /proc/net/tcp. */
function tcpCheck(port: number): string[] {
	const hex = port.toString(16).toUpperCase().padStart(4, "0");
	return [
		"CMD-SHELL",
		`grep -sqE ':${hex} [0-9A-F]{8,32}:0000 0A' /proc/net/tcp /proc/net/tcp6`,
	];
}

/**
 * The port checked for listening when an application declares no healthcheck: only a service
 * behind a domain gets one, on its first port or the domain's.
 */
export const fallbackHealthPort = (
	app: { ports: { target: number }[] },
	domains: { port: number }[],
): number | undefined =>
	domains.length ? (app.ports[0]?.target ?? domains[0]?.port) : undefined;

function healthcheckTest(
	check: HealthcheckSpec | undefined,
	fallbackPort: number | undefined,
	shell: boolean,
): string[] | undefined {
	// Without a shell the default check can never pass; Swarm then counts the task healthy once it runs.
	if (!check) return fallbackPort && shell ? tcpCheck(fallbackPort) : undefined;
	if (!shell && check.type !== "command")
		throw new Error(
			`the image has no /bin/sh, so a ${check.type} healthcheck cannot run in it; use a command healthcheck`,
		);
	switch (check.type) {
		case "tcp":
			return tcpCheck(check.port);
		case "http": {
			const url = shellQuote(`http://127.0.0.1:${check.port}${check.path}`);
			return [
				"CMD-SHELL",
				`wget -q -O /dev/null ${url} || curl -fsS -o /dev/null ${url}`,
			];
		}
		case "command":
			return ["CMD", ...check.command];
	}
}

const cap = (c: Capability) => (c === "ALL" ? c : `CAP_${c}`);

const healthTimings = (startPeriod: number): Omit<Healthcheck, "Test"> => ({
	Interval: s(5),
	Timeout: s(3),
	Retries: 3,
	StartPeriod: s(startPeriod),
	StartInterval: s(1),
});

/** Pure: compiles a service row plus resolved inputs into a Swarm service spec. */
export function compileService(input: CompileServiceInput): ServiceSpec {
	const { service } = input;
	const spec = service.spec;
	const prefix = prefixOf(input);
	const db = spec.kind === "database" ? spec : undefined;
	const app = spec.kind === "application" ? spec : undefined;
	const store =
		spec.kind === "storage" ? storageEngineDefs[spec.engine] : undefined;
	const game = spec.kind === "game" ? spec : undefined;
	const gdef = game ? gameDefs[game.settings.game] : undefined;
	const isDb = db !== undefined;
	const kind: ManagedKind = isDb ? "db" : "service";
	// The slug is the service's DNS name on the environment network; siblings resolve it.
	if (!/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(service.slug))
		throw new Error(
			`service ${service.id}: slug ${service.slug} is not a DNS label`,
		);

	// An adopted volume keeps its own name and gets no labels: Docker cannot relabel an existing volume.
	const volume = (ownerId: string, Target: string): Mount => {
		const adopted = input.adoptedVolumes?.[ownerId];
		return adopted
			? { Type: "volume", Source: adopted, Target }
			: {
					Type: "volume",
					Source: `${prefix}${dockerName("vol", ownerId)}`,
					Target,
					VolumeOptions: {
						Labels: {
							...labelsFor(input, ownerId, "volume"),
							...(input.disposable && { [LABEL_DISPOSABLE]: "true" }),
						},
					},
				};
	};
	const volumeMounts: Mount[] = input.mounts
		.filter((m) => m.kind === "volume")
		.map((m) => ({ ...volume(m.id, m.target), ReadOnly: m.readOnly }));
	const engine = db ? engines[db.engine] : undefined;
	if (db && engine) {
		const missing = engine.required.filter((k) => !input.env[k]);
		if (missing.length)
			throw new Error(
				`service ${service.id}: ${db.engine} needs env ${missing.join(", ")}`,
			);
		volumeMounts.push(
			volume(input.dataVolumeOwner ?? service.id, databaseDataDir(db)),
		);
	}
	if (store) {
		const missing = store.required.filter((k) => !input.env[k]);
		if (missing.length)
			throw new Error(
				`service ${service.id}: ${store.label} needs env ${missing.join(", ")}`,
			);
		if (!input.networks.storage)
			throw new Error(
				`service ${service.id}: storage needs the storage network`,
			);
		volumeMounts.push(volume(service.id, store.dataDir));
	}
	if (game && gdef) {
		const missing = gameRequiredEnv(game.settings).filter((k) => !input.env[k]);
		if (missing.length)
			throw new Error(
				`service ${service.id}: ${game.settings.game} needs env ${missing.join(", ")}`,
			);
		volumeMounts.push(volume(service.id, gdef.dataDir));
	}

	const bindMounts: Mount[] = (app?.mounts ?? []).map((m) => ({
		Type: "bind",
		Source: m.hostPath,
		Target: m.target,
		ReadOnly: m.readOnly ?? false,
	}));

	const configs: ConfigReference[] = [];
	const secrets: SecretReference[] = [];
	for (const f of serviceFiles(input)) {
		const id = input.fileIds[f.name];
		if (!id) throw new Error(`${f.kind} ${f.name} has no Swarm id`);
		const File = {
			Name: f.target,
			UID: f.file?.uid ?? "0",
			GID: f.file?.uid ?? "0",
			Mode: f.file?.mode ?? 0o444,
		};
		if (f.kind === "config")
			configs.push({ ConfigID: id, ConfigName: f.name, File });
		else secrets.push({ SecretID: id, SecretName: f.name, File });
	}

	const stateful = volumeMounts.length > 0 || bindMounts.length > 0;
	if (stateful && !input.pinNodeId)
		throw new Error(
			`service ${service.id} is stateful and needs a node to pin`,
		);

	const image =
		db && engine
			? engine.image(db.version)
			: (store?.image ??
				(game && gdef ? gdef.image(game.settings) : undefined) ??
				input.image);
	if (!image) throw new Error(`service ${service.id}: no image to deploy`);

	const hasIngress = !isDb && input.domains.length > 0;
	const test = engine
		? engine.healthcheck
		: store
			? store.healthcheck
			: game && gdef
				? gdef.healthcheck(game.port)
				: healthcheckTest(
						app?.healthcheck,
						app ? fallbackHealthPort(app, input.domains) : undefined,
						input.imageShell !== false,
					);

	const deploymentLabel = { "logistack.deployment": input.deploymentId };
	const platforms = input.platforms?.length
		? input.platforms
		: game && gamePlatforms(game.settings.game);
	const published = (app?.ports ?? (game ? gameSpecPorts(game) : [])).filter(
		(p) => p.published,
	);
	// A host port is held by the old task until it stops, so a start-first update would never schedule.
	const holdsHostPort = published.some((p) => (p.mode ?? "host") === "host");
	const order = stateful || holdsHostPort ? "stop-first" : "start-first";
	const resources = spec.resources;
	const replicas =
		service.desiredState === "stopped"
			? 0
			: isDb
				? 1
				: app
					? (service.scaledReplicas ?? app.replicas)
					: 1;
	const env = Object.entries({
		...input.env,
		...store?.env(input.env),
		...(game && gdef ? gdef.env(game, input.env) : {}),
		...deploymentContextEnv({
			...input.context,
			deploymentId: input.deploymentId,
		}),
	})
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
		.map(([k, v]) => `${k}=${v}`);

	return {
		Name: `${prefix}${dockerName("svc", service.id)}`,
		Labels: {
			...input.bridgeLabels,
			...labelsFor(input, service.id, kind),
			"logistack.environment": service.environmentId,
			...deploymentLabel,
		},
		TaskTemplate: {
			ContainerSpec: {
				Image: image,
				Labels: {
					...input.bridgeContainerLabels,
					...labelsFor(input, service.id, kind),
					...deploymentLabel,
				},
				...(db?.engine === "redis" && input.tls
					? { Command: ["sh", "-c", redisServer(true)] }
					: engine?.args
						? { Command: engine.args }
						: engine?.options || (input.tls && engine?.tlsArgs)
							? {
									Args: [
										...(engine.options ?? []),
										...((input.tls && engine.tlsArgs) || []),
									],
								}
							: (app?.command ?? store?.args)
								? { Args: app?.command ?? store?.args }
								: {}),
				...(app?.entrypoint ? { Command: app.entrypoint } : {}),
				Env: env,
				...(app?.user ? { User: app.user } : {}),
				...(app?.capAdd?.length ? { CapabilityAdd: app.capAdd.map(cap) } : {}),
				...(app?.capDrop?.length
					? { CapabilityDrop: app.capDrop.map(cap) }
					: {}),
				Mounts: [...volumeMounts, ...bindMounts],
				Configs: configs,
				Secrets: secrets,
				StopGracePeriod: s(app?.drainTimeout ?? gdef?.stopGrace ?? 10),
				...(test
					? {
							Healthcheck: {
								Test: test,
								...healthTimings(
									gdef?.startPeriod ?? (isDb || store ? 30 : 15),
								),
							},
						}
					: {}),
			},
			Resources: {
				Limits: {
					...(resources.cpu
						? { NanoCPUs: Math.round(resources.cpu * 1e9) }
						: {}),
					...(resources.memoryMb
						? { MemoryBytes: resources.memoryMb * 1024 * 1024 }
						: {}),
				},
			},
			RestartPolicy: {
				Condition: app?.restart ?? "any",
				Delay: s(5),
				MaxAttempts: 0,
			},
			Placement: {
				Constraints: [
					...(app?.placement ?? []),
					...(stateful ? [`node.id==${input.pinNodeId}`] : []),
				],
				// The Engine API resolves no manifest, so Swarm only filters by platform when told.
				...(platforms?.length
					? {
							Platforms: platforms.map((p) => ({
								OS: "linux",
								Architecture: p.slice("linux/".length),
							})),
						}
					: {}),
			},
			Networks: [
				{ Target: input.networks.environment, Aliases: [service.slug] },
				...(hasIngress ? [{ Target: input.networks.ingress }] : []),
				...(store && input.networks.storage
					? [{ Target: input.networks.storage }]
					: []),
				...(isDb && input.networks.db ? [{ Target: input.networks.db }] : []),
				...(game && input.networks.game
					? [{ Target: input.networks.game }]
					: []),
				...(input.networks.bridge
					? [
							{
								Target: input.networks.bridge,
								Aliases: input.bridgeAliases ?? [service.slug],
							},
						]
					: []),
			],
		},
		Mode: { Replicated: { Replicas: replicas } },
		UpdateConfig: {
			Parallelism: 1,
			Order: order,
			FailureAction: "rollback",
			Monitor: ROLLOUT_MONITOR,
			MaxFailureRatio: 0,
		},
		RollbackConfig: {
			Parallelism: 1,
			Order: order,
			FailureAction: "pause",
			Monitor: ROLLOUT_MONITOR,
		},
		EndpointSpec: {
			Mode: "vip",
			Ports: published.map((p) => ({
				Protocol: p.protocol,
				TargetPort: p.target,
				PublishedPort: p.published,
				PublishMode: p.mode ?? "host",
			})),
		},
	};
}

/**
 * Routers for the old platform's Traefik to this service, while it is bridged onto that
 * platform's network. Dokploy routes compose domains by labels, not by DNS name, and Coolify routes
 * every domain that way, so until the proxy switch a moved service keeps its domains only through
 * these. `traefik-swarm` (Dokploy) puts them on the Swarm service and names entrypoints
 * `web`/`websecure`; `traefik-docker` (Coolify) puts them on the containers, `http`/`https`.
 */
export function bridgeRouterLabels(
	serviceId: string,
	network: string,
	domains: {
		hostname: string;
		port: number;
		pathPrefix: string | null;
		https: boolean;
	}[],
	flavor: RouterFlavor = "traefik-swarm",
): Record<string, string> {
	if (!domains.length) return {};
	const swarm = flavor === "traefik-swarm";
	const labels: Record<string, string> = {
		"traefik.enable": "true",
		[swarm ? "traefik.swarm.network" : "traefik.docker.network"]: network,
	};
	domains.forEach((d, i) => {
		const r = `ls-${serviceId.replaceAll("_", "-")}-${i}`;
		const path =
			d.pathPrefix && d.pathPrefix !== "/"
				? ` && PathPrefix(\`${d.pathPrefix}\`)`
				: "";
		labels[`traefik.http.routers.${r}.rule`] = `Host(\`${d.hostname}\`)${path}`;
		labels[`traefik.http.routers.${r}.entrypoints`] = d.https
			? swarm
				? "websecure"
				: "https"
			: swarm
				? "web"
				: "http";
		labels[`traefik.http.routers.${r}.service`] = r;
		// Above the source's own router for the same host (Traefik ranks by rule length), so traffic
		// moves the moment the old proxy sees this one, before the source stops: no gap at cutover.
		labels[`traefik.http.routers.${r}.priority`] = "100000";
		labels[`traefik.http.services.${r}.loadbalancer.server.port`] = String(
			d.port,
		);
		if (d.https) {
			labels[`traefik.http.routers.${r}.tls`] = "true";
			labels[`traefik.http.routers.${r}.tls.certresolver`] = "letsencrypt";
		}
	});
	return labels;
}
