import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
	instanceSettings,
	project,
	workAttachment,
	workField,
	workFieldValue,
	workNotification,
	workOrgSettings,
	workShare,
	workTaskAssignee,
	workView,
} from "@logistack/db";
import { and, eq } from "drizzle-orm";
import sharp from "sharp";
import { hasDocker, startWorld, type Who, type World } from "./harness.ts";

const doc = (...parts: (string | { mention: string })[]) => ({
	type: "doc",
	content: [
		{
			type: "paragraph",
			content: parts.map((p) =>
				typeof p === "string"
					? { type: "text", text: p }
					: { type: "mention", attrs: { id: p.mention, label: "x" } },
			),
		},
	],
});

/** `guest` may read and comment on the shop's tasks, `manager` runs them; neither reaches `internal`. */
describe.skipIf(!hasDocker)("tasks and the people around them", () => {
	let w: World;
	let list: string;
	const listOf = async (projectId: string) =>
		(await w.ok("owner", "GET", `/work/projects/${projectId}/lists`))[0]
			.id as string;
	const task = async (title: string, extra: object = {}, who: Who = "owner") =>
		(await w.ok(who, "POST", "/work/tasks", { listId: list, title, ...extra }))
			.id as string;
	const settings = (body: object, id = w.shop.id) =>
		w.ok("owner", "PATCH", `/work/projects/${id}/settings`, body);
	const comment = async (who: Who, taskId: string, body: object) =>
		w.as(who, "POST", `/work/tasks/${taskId}/comments`, body);
	const upload = (who: Who, fields: Record<string, string | File>) => {
		const form = new FormData();
		for (const [k, v] of Object.entries(fields)) form.set(k, v);
		return w.app.request("/api/work/attachments", {
			method: "POST",
			headers: { origin: w.config.WEB_ORIGIN, ...w.headers[who] },
			body: form,
		});
	};
	const text = (name = "note.txt", body = "plain words") =>
		new File([body], name, { type: "text/plain" });

	beforeAll(async () => {
		w = await startWorld();
		list = await listOf(w.shop.id);
	}, 60_000);
	afterAll(() => w?.close());

	describe("guests", () => {
		test("an invited guest joins one project and meets only the people on it", async () => {
			const invite = (who: Who, body: object) =>
				w.as(who, "POST", `/work/projects/${w.shop.id}/guests`, body);
			expect(
				(await invite("owner", { email: "GUEST@example.com" })).status,
			).toBe(409);
			const { invitationId } = await w.ok(
				"owner",
				"POST",
				`/work/projects/${w.shop.id}/guests`,
				{ email: "Client@example.com" },
			);
			const signed = await w.call("POST", "/api/auth/sign-up/email", {
				body: {
					name: "Client",
					email: "client@example.com",
					password: "a long enough password",
				},
			});
			expect(signed.status).toBe(200);
			const client = {
				cookie: await w.signIn("client@example.com", "a long enough password"),
			};
			const accepted = await w.call(
				"POST",
				"/api/auth/organization/accept-invitation",
				{ headers: client, body: { invitationId } },
			);
			expect(accepted.status).toBe(200);
			const seen = async (path: string) =>
				(await w.as(client, "GET", path)).status;
			expect({
				theirs: await seen(`/work/projects/${w.shop.id}`),
				other: await seen(`/work/projects/${w.internal.id}`),
				service: await seen(`/services/${w.web}`),
				members: await seen("/members"),
			}).toEqual({ theirs: 200, other: 403, service: 403, members: 403 });
			const projects = await w.ok(client, "GET", "/work/projects");
			expect(JSON.stringify(projects)).toContain(w.shop.id);
			expect(JSON.stringify(projects)).not.toContain(w.internal.id);

			// Someone on another project only: known to the organization, not to a guest.
			await w.person("elsewhere", w.A, "guest");
			await w.ok("owner", "POST", "/grants", {
				userId: "user-elsewhere",
				role: "guest",
				scope: { kind: "project", id: w.internal.id },
			});
			const people = async (who: Who) =>
				JSON.stringify(
					await w.ok(who, "GET", `/work/projects/${w.shop.id}/people`),
				);
			expect(await people("guest")).toContain("user-manager");
			expect(await people("guest")).not.toContain("user-elsewhere");
		});

		test("a guest creates tasks only where allowed, and never chooses where they land", async () => {
			const body = { listId: list, title: "From outside", priority: "urgent" };
			const create = () => w.as("guest", "POST", "/work/tasks", body);
			expect((await create()).status).toBe(403);
			await settings({ guestsCanCreate: true });
			const statuses = await w.ok(
				"owner",
				"GET",
				`/work/projects/${w.shop.id}/statuses`,
			);
			const of = (category: string) =>
				statuses.find((s: { category: string }) => s.category === category).id;
			const made = await w.ok("guest", "POST", "/work/tasks", {
				...body,
				statusId: of("done"),
			});
			const full = await w.ok("owner", "GET", `/work/tasks/${made.id}`);
			expect(full.statusId).toBe(of("backlog"));
			expect(full.listId).toBe(list);
			const tags = await w.ok(
				"owner",
				"GET",
				`/work/projects/${w.shop.id}/tags`,
			);
			expect(
				tags
					.filter((g: { id: string }) => full.tagIds.includes(g.id))
					.map((g: { name: string }) => g.name),
			).toEqual(["From guest"]);
			// A viewer of the whole organization is not a guest.
			await w.setMemberRole("viewer", "viewer");
			expect((await w.as("viewer", "POST", "/work/tasks", body)).status).toBe(
				403,
			);
			await settings({ guestsCanCreate: false });
		});
	});

	describe("comments", () => {
		test("belong to their author: others cannot edit them, only a Work admin removes them", async () => {
			const t = await task("Discussed");
			const mine = (await comment("guest", t, { body: doc("first") })).json;
			// Taking one reaction back leaves the others, one's own and other people's.
			const emoji = async (who: Who, method: string, e: string) =>
				(
					await w.ok(
						who,
						method,
						`/work/comments/${mine.id}/reactions/${encodeURIComponent(e)}`,
					)
				).reactions
					.map((r: { emoji: string; userIds: string[] }) => [
						r.emoji,
						r.userIds.length,
					])
					.sort();
			await emoji("guest", "PUT", "👍");
			await emoji("guest", "PUT", "🚀");
			expect(await emoji("owner", "PUT", "👍")).toEqual([
				["👍", 2],
				["🚀", 1],
			]);
			expect(await emoji("guest", "DELETE", "👍")).toEqual([
				["👍", 1],
				["🚀", 1],
			]);
			const edit = (who: Who, id = mine.id) =>
				w.as(who, "PATCH", `/work/comments/${id}`, { body: doc("changed") });
			const remove = (who: Who, id = mine.id) =>
				w.as(who, "DELETE", `/work/comments/${id}`);
			expect((await edit("owner")).status).toBe(403);
			const other = (await comment("owner", t, { body: doc("answer") })).json;
			expect((await remove("guest", other.id)).status).toBe(403);
			expect((await edit("guest")).json).toMatchObject({
				bodyText: "changed",
				editedAt: expect.any(String),
			});
			const file = (await (
				await upload("guest", { file: text(), commentId: mine.id })
			).json()) as { id: string };
			expect((await remove("owner")).json).toMatchObject({
				body: null,
				bodyText: null,
			});
			// Its files go with it, and nothing brings it back.
			expect(
				(await w.as("owner", "GET", `/work/attachments/${file.id}`)).status,
			).toBe(404);
			expect((await edit("guest")).status).toBe(409);
			const react = await w.as(
				"guest",
				"PUT",
				`/work/comments/${mine.id}/reactions/${encodeURIComponent("👍")}`,
			);
			expect(react.status).toBe(409);
			const thread = await w.ok("guest", "GET", `/work/tasks/${t}/comments`);
			expect(JSON.stringify(thread)).not.toContain("changed");
			expect(thread).toHaveLength(2);
		});

		test("a reply joins its own task's thread, and a comment takes only its author's fresh uploads", async () => {
			const [t, elsewhere] = [await task("Here"), await task("There")];
			const root = (await comment("owner", t, { body: doc("root") })).json;
			const reply = (
				await comment("manager", t, { body: doc("one"), parentId: root.id })
			).json;
			const nested = (
				await comment("guest", t, { body: doc("two"), parentId: reply.id })
			).json;
			expect([reply.parentId, nested.parentId]).toEqual([root.id, root.id]);
			expect(
				(
					await comment("owner", elsewhere, {
						body: doc("lost"),
						parentId: root.id,
					})
				).status,
			).toBe(404);

			const file = (await (
				await upload("guest", { file: text(), taskId: t, inline: "comment" })
			).json()) as { id: string };
			const attach = async (who: Who, taskId = t) =>
				(
					await comment(who, taskId, {
						body: doc("see file"),
						attachmentIds: [file.id],
					})
				).status;
			expect(await attach("owner")).toBe(400);
			expect(await attach("guest", elsewhere)).toBe(400);
			expect(await attach("guest")).toBe(201);
			expect(await attach("guest")).toBe(400);
			// A refused comment leaves no trace.
			const thread = await w.ok("owner", "GET", `/work/tasks/${t}/comments`);
			expect(
				thread.filter((c: { bodyText: string }) => c.bodyText === "see file"),
			).toHaveLength(1);
		});

		test("a mention reaches people who may read the task, once, and nobody else", async () => {
			const t = await task("Mentioned");
			const everyone = [
				"user-manager",
				"user-elsewhere",
				"user-outsider",
				"user-owner",
			].map((mention) => ({ mention }));
			const c = (await comment("owner", t, { body: doc("hey ", ...everyone) }))
				.json;
			const told = async () =>
				(
					await w.db
						.select()
						.from(workNotification)
						.where(eq(workNotification.taskId, t))
				)
					.map((n) => `${n.userId} ${n.kind}`)
					.sort();
			expect(await told()).toEqual(["user-manager mentioned"]);
			await w.ok("manager", "POST", "/work/me/inbox/read", { all: true });
			// Editing tells only the newly mentioned.
			await w.ok("owner", "PATCH", `/work/comments/${c.id}`, {
				body: doc(
					"hey ",
					{ mention: "user-manager" },
					{ mention: "user-guest" },
				),
			});
			expect(await told()).toEqual([
				"user-guest mentioned",
				"user-manager mentioned",
			]);
			// The mentioned watch from now on; whoever speaks is not told of it.
			await comment("guest", t, { body: doc("noted") });
			expect(await told()).toContain("user-owner commented");
			expect(await told()).toContain("user-manager commented");
			expect(
				(await told()).filter((x) => x.startsWith("user-guest")),
			).toHaveLength(1);
		});

		test("an inbox is one person's, in one organization", async () => {
			const inbox = async (who: Who) =>
				(await w.ok(who, "GET", "/work/me/inbox")).items as { id: string }[];
			const [own] = await inbox("owner");
			expect(own).toBeDefined();
			const marked = await w.ok("manager", "POST", "/work/me/inbox/read", {
				ids: [own?.id],
			});
			expect(marked.updated).toBe(0);
			expect(await inbox("outsider")).toEqual([]);
			const [row] = await w.db
				.select()
				.from(workNotification)
				.where(eq(workNotification.id, own?.id ?? ""));
			expect(row?.readAt).toBeNull();
		});
	});

	describe("attachments", () => {
		test("a file goes on a task its uploader may change and off by its uploader or a Work admin", async () => {
			const t = await task("Files");
			expect((await upload("guest", { file: text(), taskId: t })).status).toBe(
				403,
			);
			expect((await upload("guest", { file: text() })).status).toBe(400);
			const a = (await (
				await upload("manager", { file: text(), taskId: t })
			).json()) as { id: string };
			const at = `/work/attachments/${a.id}`;
			expect((await w.as("guest", "GET", at)).text).toBe("plain words");
			expect((await w.as("outsider", "GET", at)).status).toBe(404);
			expect((await w.as("guest", "DELETE", at)).status).toBe(403);
			await w.ok("owner", "DELETE", at);
			expect((await w.as("manager", "GET", at)).status).toBe(404);
			await w.db.insert(workAttachment).values(
				Array.from({ length: 100 }, () => ({
					projectId: w.shop.id,
					taskId: t,
					name: "n",
					contentType: "text/plain",
					size: 1,
					sha256: "0",
					objectKey: "0",
				})),
			);
			expect(
				(await upload("manager", { file: text(), taskId: t })).status,
			).toBe(409);
		});

		test("what a browser could run is a download, and pictures lose where they were taken", async () => {
			const t = await task("Dangerous");
			for (const [name, body] of [
				["x.html", "<script>alert(1)</script>"],
				[
					"x.svg",
					`<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>`,
				],
			] as const) {
				const a = (await (
					await upload("owner", {
						file: new File([body], name, { type: "image/png" }),
						taskId: t,
					})
				).json()) as { id: string };
				const res = await w.as("owner", "GET", `/work/attachments/${a.id}`);
				expect([name, res.status]).toEqual([name, 200]);
				expect(res.headers.get("content-disposition")).toStartWith(
					"attachment",
				);
				expect(res.headers.get("content-security-policy")).toContain("sandbox");
				expect(res.headers.get("x-content-type-options")).toBe("nosniff");
			}
			const photo = await sharp({
				create: { width: 8, height: 4, channels: 3, background: "red" },
			})
				.withExif({ IFD0: { Copyright: "at home" } })
				.jpeg()
				.toBuffer();
			expect((await sharp(photo).metadata()).exif).toBeDefined();
			const a = (await (
				await upload("owner", {
					file: new File([new Uint8Array(photo)], "p.jpg"),
					taskId: t,
				})
			).json()) as { id: string; width: number };
			expect(a.width).toBe(8);
			const res = await w.app.request(`/api/work/attachments/${a.id}`, {
				headers: w.headers.owner,
			});
			const meta = await sharp(await res.arrayBuffer()).metadata();
			expect(meta.exif).toBeUndefined();
		});

		test("the size limit and the organization's quota stop an upload before it is stored", async () => {
			const t = await task("Heavy");
			const stored = () =>
				w.db.$count(workAttachment, eq(workAttachment.taskId, t));
			const mb = 1024 * 1024;
			const big = await upload("owner", {
				file: new File([new Uint8Array(25 * mb + 1)], "big.bin"),
				taskId: t,
			});
			expect(big.status).toBe(413);
			const csv = new FormData();
			csv.set("file", new File([new Uint8Array(10 * mb + 1)], "big.csv"));
			const imported = await w.app.request("/api/work/imports/csv/upload", {
				method: "POST",
				headers: { ...w.headers.owner, origin: w.config.WEB_ORIGIN },
				body: csv,
			});
			expect(imported.status).toBe(413);
			await w.ok("owner", "PUT", "/work/attachment-settings", { quotaGb: 1 });
			await w.db.insert(workAttachment).values({
				projectId: w.shop.id,
				taskId: await task("Hoard"),
				uploaderId: "user-owner",
				name: "old.bin",
				contentType: "application/octet-stream",
				size: 1024 * mb - 5,
				sha256: "x",
				driver: "db",
				objectKey: "x",
			});
			expect((await upload("owner", { file: text(), taskId: t })).status).toBe(
				409,
			);
			expect(await stored()).toBe(0);
			await w.ok("owner", "PUT", "/work/attachment-settings", {
				quotaGb: null,
			});
			expect((await upload("owner", { file: text(), taskId: t })).status).toBe(
				201,
			);
		});
	});

	describe("share links", () => {
		const page = (path: string, headers: Record<string, string> = {}) =>
			w.call("GET", path, { headers });
		const share = async (body: object = {}) => {
			const { url, share } = await w.ok(
				"manager",
				"POST",
				`/work/projects/${w.shop.id}/shares`,
				{ name: "For the client", listId: list, ...body },
			);
			return { path: new URL(url).pathname, id: share.id as string };
		};

		test("show the chosen list, without names, comments, files of comments or hidden fields unless allowed", async () => {
			const create = (body: object) =>
				w.as("manager", "POST", `/work/projects/${w.shop.id}/shares`, {
					name: "x",
					listId: list,
					...body,
				});
			expect((await create({})).status).toBe(409);
			await settings({ allowShareLinks: true });
			const foreign = await listOf(w.internal.id);
			expect((await create({ listId: foreign })).status).toBe(404);
			await w.db.insert(workView).values({
				id: "view-private",
				projectId: w.shop.id,
				ownerId: "user-owner",
				name: "Mine",
				kind: "board",
				config: {} as never,
				position: "zz",
			});
			for (const viewId of ["view-private", "view-unknown"])
				expect((await create({ viewId, listId: undefined })).status).toBe(404);
			const field = async (name: string, projectId: string) => {
				const id = `field-${name}`;
				await w.db.insert(workField).values({
					id,
					projectId,
					name,
					kind: "text",
					config: { kind: "text" },
					position: name,
				});
				return id;
			};
			const [shown, hidden, alien] = [
				await field("Budget", w.shop.id),
				await field("Margin", w.shop.id),
				await field("Alien", w.internal.id),
			];
			expect((await create({ fieldIds: [alien] })).status).toBe(400);

			const t = await task("Hero <script>", {});
			await w.db
				.insert(workTaskAssignee)
				.values({ taskId: t, userId: "user-manager" });
			await w.db.insert(workFieldValue).values([
				{ taskId: t, fieldId: shown, value: "4k" },
				{ taskId: t, fieldId: hidden, value: "between-us" },
			]);
			const c = (await comment("owner", t, { body: doc("candid words") })).json;
			const file = async (fields: Record<string, string>) =>
				(
					(await (
						await upload("owner", { file: text(), ...fields })
					).json()) as { id: string }
				).id;
			const [onTask, onComment] = [
				await file({ taskId: t }),
				await file({ commentId: c.id }),
			];
			const other = (
				await w.ok("owner", "POST", "/work/tasks", {
					listId: foreign,
					title: "Internal plan",
				})
			).id;
			const onOther = await file({ taskId: other });
			const { number } = await w.ok("owner", "GET", `/work/tasks/${t}`);

			const s = await share({
				fieldIds: [shown],
				showAssignees: false,
				showComments: false,
			});
			const board = await page(s.path);
			expect(board.status).toBe(200);
			expect(board.text).toContain("Hero &lt;script&gt;");
			const detail = await page(`${s.path}/t/${number}`);
			for (const { text, headers } of [board, detail]) {
				expect(text).toContain("4k");
				for (const secret of [
					"between-us",
					"manager person",
					"candid",
					"Internal plan",
				])
					expect(text).not.toContain(secret);
				expect(headers.get("x-robots-tag")).toContain("noindex");
				expect(headers.get("referrer-policy")).toBe("no-referrer");
				expect(headers.get("content-security-policy")).toContain(
					"default-src 'none'",
				);
			}
			const files = async (p: string) =>
				Promise.all(
					[onTask, onComment, onOther].map(
						async (id) => (await page(`${p}/a/${id}`)).status,
					),
				);
			expect(await files(s.path)).toEqual([200, 404, 404]);
			expect(detail.text).toContain(`/a/${onTask}`);
			expect(detail.text).not.toContain(onOther);
			expect((await page(`${s.path}/t/9999`)).status).toBe(404);
			const open = await share({ showAssignees: true, showComments: true });
			const full = (await page(`${open.path}/t/${number}`)).text;
			expect(full).toContain("candid words");
			expect(full).toContain("manager person");
			expect(await files(open.path)).toEqual([200, 200, 404]);
			await w.ok("owner", "DELETE", `/work/comments/${c.id}`);
			expect((await page(`${open.path}/t/${number}`)).text).not.toContain(
				"candid",
			);
			// Archiving a task takes it off the page.
			await w.ok("owner", "POST", `/work/tasks/${t}/archive`);
			expect((await page(s.path)).text).not.toContain("Hero");
			expect(await files(s.path)).toEqual([404, 404, 404]);
		});

		test("give out files kept in the organization's own storage", async () => {
			const bytes = "brief on s3";
			const key = `work/${w.A}/brief`;
			const s3 = Bun.serve({
				port: 0,
				fetch: (req) =>
					new URL(req.url).pathname === `/bucket/${key}`
						? new Response(bytes)
						: new Response("NoSuchKey", { status: 404 }),
			});
			try {
				await w.db.update(instanceSettings).set({ allowPrivateHosts: true });
				const { id } = await w.ok("owner", "POST", "/s3-destinations", {
					name: "Files",
					endpoint: `http://127.0.0.1:${s3.port}`,
					region: "us-east-1",
					bucket: "bucket",
					accessKeyId: "a",
					secretAccessKey: "s",
					forcePathStyle: true,
				});
				await w.db
					.insert(workOrgSettings)
					.values({ organizationId: w.A, attachmentDestinationId: id })
					.onConflictDoUpdate({
						target: workOrgSettings.organizationId,
						set: { attachmentDestinationId: id },
					});
				await w.db.insert(workAttachment).values({
					id: "att-s3",
					projectId: w.shop.id,
					taskId: await task("Brief"),
					name: "brief.txt",
					contentType: "text/plain",
					size: bytes.length,
					sha256: "0",
					driver: "s3",
					objectKey: key,
				});
				const file = await page(`${(await share()).path}/a/att-s3`);
				expect([file.status, file.text]).toEqual([200, bytes]);
			} finally {
				await w.db
					.update(workOrgSettings)
					.set({ attachmentDestinationId: null });
				await w.db.update(instanceSettings).set({ allowPrivateHosts: false });
				s3.stop(true);
			}
		});

		test("end when revoked, expired or switched off, and are stored as a hash", async () => {
			const alive = async (p: string) => (await page(p)).status;
			const [revoked, expired, off] = [
				await share(),
				await share({ expiresAt: new Date(Date.now() + 60_000) }),
				await share(),
			];
			expect(await alive(expired.path)).toBe(200);
			const revoke = (who: Who) =>
				w.as(who, "DELETE", `/work/shares/${revoked.id}`);
			expect((await revoke("outsider")).status).toBe(404);
			expect((await revoke("guest")).status).toBe(403);
			expect((await revoke("owner")).status).toBe(204);
			await w.db
				.update(workShare)
				.set({ expiresAt: new Date(Date.now() - 1000) })
				.where(eq(workShare.id, expired.id));
			expect([
				await alive(revoked.path),
				await alive(expired.path),
				await alive(off.path),
			]).toEqual([404, 404, 200]);
			await settings({ allowShareLinks: false });
			expect(await alive(off.path)).toBe(404);
			await settings({ allowShareLinks: true });
			const rows = JSON.stringify(await w.db.select().from(workShare));
			expect(rows).not.toContain(off.path.split("/").at(-1) as string);
		});

		test("a password is asked first; the cookie it gives opens this link only, until the password changes", async () => {
			const [a, b] = [
				await share({ password: "open sesame" }),
				await share({ password: "open sesame" }),
			];
			const locked = await page(a.path);
			expect([locked.status, locked.text.includes("Mentioned")]).toEqual([
				401,
				false,
			]);
			const enter = (password: string) =>
				w.app.request(a.path, {
					method: "POST",
					body: new URLSearchParams({ password }),
				});
			expect((await enter("guess")).status).toBe(401);
			const ok = await enter("open sesame");
			expect(ok.status).toBe(303);
			const set = ok.headers.get("set-cookie") ?? "";
			expect(set).toContain("HttpOnly");
			const [name, value] = (set.split(";")[0] ?? "").split("=") as [
				string,
				string,
			];
			expect((await page(a.path, { cookie: `${name}=${value}` })).status).toBe(
				200,
			);
			expect(
				(await page(b.path, { cookie: `ls_share_${b.id}=${value}` })).status,
			).toBe(401);
			const later = value.replace(/^\d+/, (ms) => String(Number(ms) + 1));
			expect((await page(a.path, { cookie: `${name}=${later}` })).status).toBe(
				401,
			);
			await w.db
				.update(workShare)
				.set({ passwordHash: await Bun.password.hash("new", "argon2id") })
				.where(eq(workShare.id, a.id));
			expect((await page(a.path, { cookie: `${name}=${value}` })).status).toBe(
				401,
			);
		});
	});

	describe("the calendar feed", () => {
		test("holds the open tasks of whoever owns the token, while they may read them", async () => {
			const due = async (title: string, who: string, projectId?: string) => {
				const id = projectId
					? (
							await w.ok("owner", "POST", "/work/tasks", {
								listId: await listOf(projectId),
								title,
								dueDate: "2099-01-15",
							})
						).id
					: await task(title, { dueDate: "2099-01-15" });
				await w.db.insert(workTaskAssignee).values({ taskId: id, userId: who });
				return id as string;
			};
			await due("Launch, then; party", "user-manager");
			await due("Someone else", "user-owner");
			await due("Out of reach", "user-manager", w.internal.id);
			const finished = await due("Finished", "user-manager");
			const statuses = await w.ok(
				"owner",
				"GET",
				`/work/projects/${w.shop.id}/statuses`,
			);
			await w.ok("owner", "PATCH", `/work/tasks/${finished}`, {
				statusId: statuses.find(
					(s: { category: string }) => s.category === "done",
				).id,
			});
			const token = async () =>
				new URL((await w.ok("manager", "POST", "/work/me/ical-token")).url)
					.pathname;
			const [old, current] = [await token(), await token()];
			const feed = async (path: string) => w.call("GET", path);
			expect((await feed(old)).status).toBe(404);
			const { status, text } = await feed(current);
			expect(status).toBe(200);
			expect(text).toContain("Launch\\, then\\; party");
			expect(text).toContain("DTSTART;VALUE=DATE:20990115");
			expect(text).toContain("DTEND;VALUE=DATE:20990116");
			for (const title of ["Someone else", "Out of reach", "Finished"])
				expect(text).not.toContain(title);
			await w.ok("owner", "DELETE", "/members/member-manager");
			expect((await feed(current)).text).not.toContain("Launch");
		});
	});

	test("an archived project's tasks can be read and not changed", async () => {
		const t = await task("Frozen");
		const c = (await comment("owner", t, { body: doc("before") })).json;
		await w.ok("owner", "POST", `/projects/${w.shop.id}/archive`);
		const [p] = await w.db
			.select()
			.from(project)
			.where(and(eq(project.id, w.shop.id)));
		expect(p?.archivedAt).toBeInstanceOf(Date);
		expect((await w.as("guest", "GET", `/work/tasks/${t}`)).status).toBe(200);
		for (const [method, path, body] of [
			["PATCH", `/work/tasks/${t}`, { title: "Thawed" }],
			["POST", `/work/tasks/${t}/comments`, { body: doc("after") }],
			["PATCH", `/work/comments/${c.id}`, { body: doc("after") }],
			["POST", "/work/tasks", { listId: list, title: "New" }],
			["DELETE", `/work/tasks/${t}`],
		] as const)
			expect([
				method,
				path,
				(await w.as("owner", method, path, body)).status,
			]).toEqual([method, path, 409]);
	});
});
