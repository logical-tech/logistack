import type { DatabaseEngine } from "@logistack/contracts";
import { connectionUri, DATABASE_PORTS } from "@logistack/core/db-access";
import type { EffectiveEnvVar } from "@/lib/api/service-ops";

type Vars = Pick<EffectiveEnvVar, "key" | "value" | "overridden">[];

/**
 * How a service of the same environment reaches a database. The password never comes to the page,
 * so the name of its variable stands in for it; a hidden user or database does the same.
 */
export function internalConnection(
	engine: DatabaseEngine,
	host: string,
	all: Vars,
) {
	// A definition a more specific scope replaces never reaches the container.
	const vars = all.filter((v) => !v.overridden);
	const read = (...keys: string[]) => {
		const v = keys.flatMap((k) => vars.find((v) => v.key === k) ?? [])[0];
		return v && (v.value ?? v.key);
	};
	const login = {
		postgres: () => {
			const user = read("POSTGRES_USER") || "postgres";
			return {
				user,
				password: "POSTGRES_PASSWORD",
				database: read("POSTGRES_DB") || user,
			};
		},
		mysql: () => ({
			user: "root",
			password: "MYSQL_ROOT_PASSWORD",
			database: read("MYSQL_DATABASE") ?? "",
		}),
		mariadb: () => ({
			user: "root",
			password:
				vars.find((v) => /^(MARIADB|MYSQL)_ROOT_PASSWORD$/.test(v.key))?.key ??
				"MARIADB_ROOT_PASSWORD",
			database: read("MARIADB_DATABASE", "MYSQL_DATABASE") ?? "",
		}),
		mongo: () => ({
			user: read("MONGO_INITDB_ROOT_USERNAME") || "root",
			password: "MONGO_INITDB_ROOT_PASSWORD",
			database: read("MONGO_INITDB_DATABASE") ?? "",
		}),
		redis: () => ({ user: "", password: "REDIS_PASSWORD", database: "0" }),
		libsql: () => ({ user: "", password: "LIBSQL_AUTH_TOKEN", database: "" }),
	}[engine]();
	const port = DATABASE_PORTS[engine];
	return {
		passwordKey: login.password,
		uri:
			engine === "libsql"
				? `http://${host}:${port}` // libsql:// means TLS, which it has none of
				: connectionUri({ engine, host, port, ...login, tls: false }),
	};
}
