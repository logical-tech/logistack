import { expect, test } from "bun:test";
import { internalConnection } from "./connect-uri";

test("defaults match the logins the server uses", () => {
	const uri = (e: Parameters<typeof internalConnection>[0]) =>
		internalConnection(e, "db", []).uri;
	expect(uri("postgres")).toBe(
		"postgres://postgres:POSTGRES_PASSWORD@db:5432/postgres",
	);
	expect(uri("mysql")).toBe("mysql://root:MYSQL_ROOT_PASSWORD@db:3306/");
	expect(uri("mongo")).toBe(
		"mongodb://root:MONGO_INITDB_ROOT_PASSWORD@db:27017/?authSource=admin",
	);
	expect(uri("redis")).toBe("redis://:REDIS_PASSWORD@db:6379/0");
	expect(uri("libsql")).toBe("http://db:8080");
});

test("the service's own variables win, a hidden one by its name", () => {
	expect(
		internalConnection("postgres", "db", [
			{ key: "POSTGRES_USER", value: "shop", overridden: false },
			{ key: "POSTGRES_DB", value: null, overridden: false },
		]).uri,
	).toBe("postgres://shop:POSTGRES_PASSWORD@db:5432/POSTGRES_DB");
	expect(
		internalConnection("mariadb", "db", [
			{ key: "MYSQL_ROOT_PASSWORD", value: null, overridden: false },
			{ key: "MYSQL_DATABASE", value: "app", overridden: false },
		]),
	).toEqual({
		passwordKey: "MYSQL_ROOT_PASSWORD",
		uri: "mysql://root:MYSQL_ROOT_PASSWORD@db:3306/app",
	});
});

test("a value the service overrides is not the one it runs with", () => {
	const { uri } = internalConnection("postgres", "db", [
		{ key: "POSTGRES_USER", value: "everyone", overridden: true },
		{ key: "POSTGRES_USER", value: "shop", overridden: false },
	]);
	expect(uri).toBe("postgres://shop:POSTGRES_PASSWORD@db:5432/shop");
});
