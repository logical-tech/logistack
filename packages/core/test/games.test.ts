import { expect, test } from "bun:test";
import type { GameKind, GameSettings } from "@logistack/contracts";
import { dataDirOf } from "../src/compile-service.ts";
import {
	GAME_ENV,
	gameAdminPort,
	gameCredentials,
	gameRequiredEnv,
	minecraftHeapMb,
	minecraftJavaImage,
} from "../src/game.ts";
import { compile } from "./fixtures.ts";

const games: Record<
	GameKind,
	{ settings: GameSettings; port: number; env: string[]; data: string }
> = {
	"minecraft-java": {
		settings: {
			game: "minecraft-java",
			eula: true,
			flavour: "paper",
			version: "1.21.4",
			motd: "Hello",
			maxPlayers: 20,
			difficulty: "normal",
			gamemode: "survival",
			onlineMode: true,
			whitelist: true,
			pvp: true,
			geyser: true,
		},
		port: 25566,
		env: [
			"EULA=TRUE",
			"VERSION=1.21.4",
			"ONLINE_MODE=TRUE",
			"ENABLE_WHITELIST=TRUE",
			"MEMORY=3072M",
			"RCON_PASSWORD=GAME_ADMIN_PASSWORD-value",
		],
		data: "/data",
	},
	"minecraft-bedrock": {
		settings: {
			game: "minecraft-bedrock",
			eula: true,
			version: "LATEST",
			serverName: "Bedrock",
			maxPlayers: 10,
			difficulty: "easy",
			gamemode: "survival",
			allowCheats: false,
			allowList: false,
			onlineMode: true,
		},
		port: 19132,
		env: ["EULA=TRUE", "ONLINE_MODE=true", "ALLOW_CHEATS=false"],
		data: "/data",
	},
	cs2: {
		settings: {
			game: "cs2",
			serverName: "Frag",
			maxPlayers: 10,
			mode: "competitive",
			map: "de_dust2",
			workshopCollection: "123",
			private: true,
		},
		port: 27016,
		env: [
			"CS2_PORT=27016",
			"CS2_PW=GAME_JOIN_PASSWORD-value",
			"CS2_RCONPW=GAME_ADMIN_PASSWORD-value",
			"SRCDS_TOKEN=GAME_STEAM_TOKEN-value",
		],
		data: "/home/steam/cs2-dedicated",
	},
	teamspeak3: {
		settings: { game: "teamspeak3", license: true },
		port: 9987,
		env: [
			"TS3SERVER_LICENSE=accept",
			"TS3SERVER_SERVERADMIN_PASSWORD=GAME_ADMIN_PASSWORD-value",
		],
		data: "/var/ts3server",
	},
	mumble: {
		settings: {
			game: "mumble",
			serverName: "Voice",
			welcomeText: "Hi",
			maxUsers: 50,
			private: true,
		},
		port: 64738,
		env: [
			"MUMBLE_SUPERUSER_PASSWORD=GAME_ADMIN_PASSWORD-value",
			"MUMBLE_CONFIG_SERVERPASSWORD=GAME_JOIN_PASSWORD-value",
		],
		data: "/data",
	},
};

test("each game server runs on its own node with its world on a volume and its ports on the host", () => {
	for (const { settings, port, env, data } of Object.values(games)) {
		const service = {
			kind: "game",
			settings,
			port,
			resources: { memoryMb: 4096 },
		} as const;
		expect(dataDirOf(service)).toBe(data);
		const { spec, task, box } = compile({
			spec: service,
			env: Object.fromEntries(
				gameRequiredEnv(settings).map((k) => [k, `${k}-value`]),
			),
			networks: { environment: "env", ingress: "ingress", game: "game" },
			pinNodeId: "node-abc",
		});
		expect(box.Image).toMatch(/@sha256:[0-9a-f]{64}$/);
		expect(box.Env).toEqual(expect.arrayContaining(env));
		expect(box.Mounts?.map((m) => m.Target)).toContain(data);
		expect(task.Placement?.Constraints).toContain("node.id==node-abc");
		expect(task.Networks?.map((n) => n.Target)).toEqual(["env", "game"]);
		expect(spec.UpdateConfig?.Order).toBe("stop-first");
		expect(
			spec.EndpointSpec?.Ports?.every((p) => p.PublishMode === "host"),
		).toBe(true);
		expect(spec.EndpointSpec?.Ports?.[0]?.PublishedPort).toBe(port);
	}
});

test("a Minecraft version gets the Java that runs it and a heap inside its limit", () => {
	for (const [version, java] of [
		["1.16.5", 8],
		["1.20.4", 17],
		["1.20.5", 25],
		["LATEST", 25],
		["26.1", 25],
	] as const)
		expect(minecraftJavaImage(version)).toContain(`:java${java}@`);
	expect(minecraftHeapMb(4096)).toBe(3072);
	expect(minecraftHeapMb(256)).toBe(512);
});

test("a game's own passwords are generated, the Steam token is asked for", () => {
	const { settings, port } = games.cs2;
	const minted = gameCredentials(settings);
	expect(Object.keys(minted).sort()).toEqual(
		[GAME_ENV.admin, GAME_ENV.join].sort(),
	);
	expect(minted[GAME_ENV.join]).toMatch(/^[A-HJ-NP-Za-km-z2-9]{10}$/);
	expect(gameCredentials(games["minecraft-bedrock"].settings)).toEqual({});
	expect(gameAdminPort({ settings, port })).toBe(27016);
});
