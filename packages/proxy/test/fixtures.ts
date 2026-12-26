import type { DnsChallenge, ProxyInput } from "../src/index.ts";

export const settings: ProxyInput["settings"] = {
	adminListen: "0.0.0.0:2019",
	acmeEmail: "ops@example.com",
	storage: {
		redisUrl: "redis://:s%23cret@ls-redis:6379/2",
		keyPrefix: "logistack/caddy",
	},
};

export const dashboard: ProxyInput["dashboard"] = {
	hostname: "ls.example.com",
	upstream: { host: "logistack-api", port: 3000 },
};

export const dns: DnsChallenge = {
	provider: "cloudflare",
	credentials: { api_token: "cf-token" },
};
