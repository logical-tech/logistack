import { expect, test } from "bun:test";
import { type PermissionAction, permissionActions } from "@logistack/contracts";
import {
	type BuiltinRole,
	can,
	checkFolderPlacement,
	type Grant,
	interpolateSecrets,
	markShadowed,
	type Resource,
	resolveEnv,
	type Scope,
	secretChain,
	secretInChain,
	secretMasker,
	twoFactorAccess,
} from "../src/index.ts";

const service: Resource = {
	type: "service",
	organizationId: "acme",
	folderIds: ["parent", "child"],
	projectId: "shop",
	environmentId: "prod",
	serviceId: "web",
};
const organization: Resource = { type: "organization", organizationId: "acme" };
const grant = (
	role: Grant["role"],
	scope: Scope = { kind: "organization", id: "acme" },
): Grant[] => [{ subjectId: "ann", scope, role }];
const allowed = (role: Grant["role"], on = service) =>
	permissionActions.filter((a) => can({ id: "ann" }, a, on, grant(role)));

test("each built-in role allows exactly its own actions", () => {
	const expected: Record<BuiltinRole, readonly PermissionAction[]> = {
		owner: permissionActions,
		admin: permissionActions,
		developer: ["read", "deploy", "write", "read:work", "work", "comment:work"],
		viewer: ["read", "read:work", "comment:work"],
		manager: ["read:work", "comment:work", "work", "work:admin"],
		guest: ["read:work", "comment:work"],
	};
	for (const [role, actions] of Object.entries(expected))
		expect([role, new Set(allowed(role as BuiltinRole))]).toEqual([
			role,
			new Set(actions),
		]);
	expect(allowed({ id: "bot", actions: ["deploy"] })).toEqual(["deploy"]);
});

test("only an owner deletes the organization", () => {
	for (const role of [
		"admin",
		{ id: "x", actions: permissionActions },
	] as const)
		expect(allowed(role, organization)).not.toContain("delete");
	expect(allowed("owner", organization)).toContain("delete");
});

test("a grant reaches its scope and what is below it, for its own subject only", () => {
	const reaches = (scope: Scope, on = service, who = "ann") =>
		can({ id: who }, "write", on, grant("developer", scope));
	for (const [kind, id] of [
		["organization", "acme"],
		["folder", "parent"],
		["folder", "child"],
		["project", "shop"],
		["environment", "prod"],
		["service", "web"],
	] as const) {
		expect([kind, reaches({ kind, id })]).toEqual([kind, true]);
		expect(reaches({ kind, id: "other" })).toBe(false);
		expect(reaches({ kind, id }, service, "bob")).toBe(false);
	}
	const env = { ...service, type: "environment", serviceId: undefined };
	expect(reaches({ kind: "service", id: "web" }, env)).toBe(false);
	expect(reaches({ kind: "project", id: "prod" })).toBe(false);
});

test("a secret is visible only from its own scope down, the nearest one wins", () => {
	expect(secretInChain({ scope: "project", scopeId: "shop" }, service)).toBe(
		true,
	);
	expect(secretInChain({ scope: "project", scopeId: "blog" }, service)).toBe(
		false,
	);
	expect(secretInChain({ scope: "folder", scopeId: "shop" }, service)).toBe(
		false,
	);
	const defs = (
		[
			["organization", "acme"],
			["folder", "child"],
			["folder", "parent"],
		] as const
	).map(([scope, scopeId]) => ({ scope, scopeId, key: "TOKEN" }));
	expect(
		markShadowed(defs, secretChain(service))
			.filter((s) => !s.shadowed)
			.map((s) => s.scopeId),
	).toEqual(["child"]);
});

test("the most specific variable wins with its own secret flag", () => {
	const v = (
		scope: "organization" | "service",
		value: string,
		isSecret: boolean,
	) => ({
		scope,
		key: "K",
		value,
		isSecret,
		isBuildTime: false,
	});
	const env = resolveEnv([
		v("service", "", true),
		v("organization", "o", false),
	]);
	expect(env.K).toMatchObject({ value: "", isSecret: true, scope: "service" });
});

test("logs never show a secret, plain or in base64, even inside a longer one", () => {
	const mask = secretMasker(["hunter2", "hunter2-long", "abc"]);
	expect(mask(`a hunter2-long b hunter2 c ${btoa("hunter2")} abc`)).toBe(
		"a *** b *** c *** abc",
	);
});

test("secret expressions are filled and unknown ones reported, not blanked", () => {
	const url = "postgres://u:$" + "{{ secrets.PW }}@$" + "{{secrets.HOST}}";
	expect(
		interpolateSecrets(url, (k) => (k === "PW" ? "$&x" : undefined)),
	).toEqual({
		value: "postgres://u:$&x@$" + "{{secrets.HOST}}",
		used: ["PW"],
		missing: ["HOST"],
	});
});

test("folders stay two levels deep and inside one organization", () => {
	const place = (parent: object, folder: object = {}) =>
		checkFolderPlacement({
			folder: {
				id: "f",
				organizationId: "acme",
				hasChildren: false,
				...folder,
			},
			parent: { id: "p", organizationId: "acme", parentId: null, ...parent },
		});
	expect(place({})).toBeNull();
	expect(place({ organizationId: "evil" })).toBe("cross_organization");
	expect(place({ parentId: "root" })).toBe("parent_is_subfolder");
	expect(place({}, { hasChildren: true })).toBe("folder_has_children");
	expect(place({ id: "f" })).toBe("self_parent");
});

test("the two-factor rule blocks after the grace period, counted from the later date", () => {
	const day = 86_400_000;
	const at = (d: number) => new Date(d * day);
	const nothing = { totp: false, passkey: false, ssoOnly: false };
	const access = (
		user: Partial<typeof nothing>,
		policy: object,
		joined: number,
		now: number,
	) =>
		twoFactorAccess(
			{ ...nothing, ...user },
			{
				mode: "required",
				graceDays: 7,
				trustIdpMfa: false,
				...policy,
			} as never,
			{ joinedAt: at(joined), enabledAt: at(10) },
			at(now),
		).kind;
	expect(access({}, {}, 0, 16.9)).toBe("enroll_prompt");
	expect(access({}, {}, 0, 17)).toBe("blocked");
	expect(access({}, {}, 20, 26)).toBe("enroll_prompt");
	expect(access({ ssoOnly: true }, {}, 0, 99)).toBe("blocked");
	expect(access({ ssoOnly: true }, { trustIdpMfa: true }, 0, 99)).toBe("allow");
	expect(access({ totp: true }, {}, 0, 99)).toBe("allow");
	expect(access({ passkey: true }, {}, 0, 99)).toBe("allow");
	expect(access({}, { mode: "off" }, 0, 99)).toBe("allow");
});
