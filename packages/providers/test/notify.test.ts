import { expect, test } from "bun:test";
import { type EventEnvelope, eventTypes } from "@logistack/contracts";
import {
	instantiate,
	matchRules,
	type NotificationRule,
	notificationChannels,
	ProviderError,
	renderEvent,
	sendMail,
	signWebhook,
	smtpTransport,
	verifyWebhookSignature,
} from "../src/index.ts";
import { mockFetch } from "./helpers.ts";

const event: EventEnvelope = {
	id: "evt_1",
	type: "deployment.failed",
	organizationId: "org_1",
	resource: { type: "deployment", id: "dep_1" },
	payload: {
		name: "api <beta>",
		error: "build exited with code 1 <&>",
		project: "shop",
		environment: "production",
		url: "https://ls.example.com/deployments/dep_1",
		projectId: "prj_1",
		serviceId: "svc_1",
	},
	at: new Date("2026-11-03T10:00:00Z"),
};

test("a rule notifies its channel once, for its events and its scope only", () => {
	const rule = (
		id: string,
		over: Partial<NotificationRule> = {},
	): NotificationRule => ({
		id,
		events: ["deployment.failed"],
		scope: {},
		channelId: `nch_${id}`,
		enabled: true,
		...over,
	});
	expect(
		matchRules(event, [
			rule("all"),
			rule("project", { scope: { projectId: "prj_1" } }),
			rule("other-project", { scope: { projectId: "prj_2" } }),
			rule("service", { scope: { projectId: "prj_1", serviceId: "svc_1" } }),
			rule("other-service", {
				scope: { projectId: "prj_1", serviceId: "svc_9" },
			}),
			rule("other-event", { events: ["deployment.succeeded"] }),
			rule("off", { enabled: false }),
			rule("again", { channelId: "nch_all" }),
		]),
	).toEqual(["nch_all", "nch_project", "nch_service"]);
	// An event of the whole project is not about one of its services.
	const { serviceId: _, ...project } = event.payload as { serviceId: string };
	expect(
		matchRules({ ...event, payload: project }, [
			rule("service", { scope: { serviceId: "svc_1" } }),
		]),
	).toEqual([]);
	// The event is about the service itself, and says nothing of its project.
	expect(
		matchRules(
			{ ...event, resource: { type: "service", id: "svc_7" }, payload: {} },
			[
				rule("service", { scope: { serviceId: "svc_7" } }),
				rule("project", { scope: { projectId: "prj_1" } }),
			],
		),
	).toEqual(["nch_service"]);
});

test("a message says what failed, where and why, and when it is over", () => {
	const failed = renderEvent(event);
	expect(failed).toMatchObject({
		title: "Deployment failed: api <beta>",
		severity: "error",
		url: "https://ls.example.com/deployments/dep_1",
	});
	for (const part of ["build exited with code 1", "shop", "production"])
		expect(failed.body).toContain(part);

	const crash = { ...event, type: "service.crash_loop" as const };
	const state = (state: string) =>
		renderEvent({ ...crash, payload: { state, service: "api" } });
	expect(state("firing").severity).toBe("error");
	expect(state("resolved")).toMatchObject({
		title: expect.stringMatching(/^Resolved: .*api$/),
		severity: "success",
	});

	// What wakes someone up must not arrive as information.
	const severity = (type: EventEnvelope["type"]) =>
		renderEvent({ ...event, type, payload: {} }).severity;
	for (const type of eventTypes)
		if (/\.(failed|down|error|unhealthy|vulnerable)$|update_failed/.test(type))
			expect([type, severity(type)]).toEqual([type, "error"]);
		else expect(severity(type)).toMatch(/^(info|success|warning|error)$/);
	expect(severity("certificate.expiring")).toBe("warning");
});

test("every channel posts the message to its own address with its own credentials", async () => {
	const post = async (
		kind: keyof typeof notificationChannels,
		config: unknown,
	) => {
		const m = mockFetch(() => new Response("ok"));
		await instantiate(notificationChannels[kind], config, m).send(
			event,
			renderEvent(event),
		);
		expect(m.calls).toHaveLength(1);
		const [call] = m.calls;
		// Whatever the shape, the title, the reason and the link are in it.
		expect(call?.body).toMatch(/Deployment failed: api (<|&lt;)beta/);
		expect(call?.body).toContain("build exited with code 1");
		expect(call?.body).toContain("https://ls.example.com/deployments/dep_1");
		return {
			url: call?.url,
			headers: call?.headers ?? {},
			body: JSON.parse(call?.body ?? ""),
		};
	};
	const hook = "https://chat.example.com/hooks/x";
	const slack = await post("slack", { webhookUrl: hook });
	expect(slack.url).toBe(hook);
	expect(slack.body.blocks.map((b: { type: string }) => b.type)).toEqual([
		"header",
		"section",
		"context",
	]);
	const discord = await post("discord", { webhookUrl: hook });
	expect(discord.url).toBe(hook);
	expect(discord.body.embeds).toHaveLength(1);
	const mattermost = await post("mattermost", { webhookUrl: hook });
	expect(mattermost.url).toBe(hook);
	expect(mattermost.body.attachments).toHaveLength(1);
	const teams = await post("teams", { webhookUrl: hook });
	expect(teams.url).toBe(hook);
	expect(teams.body.attachments[0].contentType).toBe(
		"application/vnd.microsoft.card.adaptive",
	);

	const telegram = await post("telegram", {
		botToken: "123:abc",
		chatId: "-100",
	});
	expect(telegram.url).toBe("https://api.telegram.org/bot123:abc/sendMessage");
	// Telegram refuses the whole message over one stray angle bracket.
	expect(telegram.body).toMatchObject({ chat_id: "-100", parse_mode: "HTML" });
	expect(telegram.body.text).toContain("api &lt;beta&gt;");
	expect(telegram.body.text).toContain("code 1 &lt;&amp;&gt;");

	const ntfy = await post("ntfy", { topic: "alerts", token: "tk_x" });
	expect(ntfy.url).toBe("https://ntfy.sh/");
	expect(ntfy.body).toMatchObject({ topic: "alerts", priority: 5 });
	expect(ntfy.headers.authorization).toBe("Bearer tk_x");

	const gotify = await post("gotify", {
		serverUrl: "https://gotify.example.com/",
		appToken: "AppTok",
	});
	expect(gotify.url).toBe("https://gotify.example.com/message");
	expect(gotify.headers["x-gotify-key"]).toBe("AppTok");

	const pushover = await post("pushover", { appToken: "a", userKey: "u" });
	expect(pushover.url).toBe("https://api.pushover.net/1/messages.json");
	expect(pushover.body).toMatchObject({ token: "a", user: "u", priority: 1 });

	const email = await post("email", {
		transport: "resend",
		apiKey: "re_x",
		from: "LogiStack <ls@example.com>",
		to: ["ops@example.com", "dev@example.com"],
	});
	expect(email.url).toBe("https://api.resend.com/emails");
	expect(email.headers.authorization).toBe("Bearer re_x");
	expect(email.body).toMatchObject({
		from: "LogiStack <ls@example.com>",
		to: ["ops@example.com", "dev@example.com"],
		subject: "[error] Deployment failed: api <beta>",
	});
});

test("a refused message is an error that keeps the token out", async () => {
	const m = mockFetch(() => new Response("chat not found", { status: 400 }));
	const err = await notificationChannels.telegram
		.create({ botToken: "123:secret", chatId: "1" }, m)
		.test()
		.catch((e) => e);
	expect(err).toBeInstanceOf(ProviderError);
	expect(err.status).toBe(400);
	expect(err.message).toContain("chat not found");
	expect(err.message).not.toContain("123:secret");
});

test("outgoing webhooks are signed, and a receiver can refuse forgeries and replays", async () => {
	const key = "0123456789abcdef";
	const m = mockFetch(() => new Response("ok"));
	await instantiate(
		notificationChannels.webhook,
		{ url: "https://hooks.example.com/ls", secret: key },
		m,
	).send(event, renderEvent(event));
	const { headers = {}, body = "" } = m.calls[0] ?? {};
	expect(headers["x-logistack-event"]).toBe("deployment.failed");
	expect(headers["x-logistack-delivery"]).toBe("evt_1");
	expect(JSON.parse(body).event.id).toBe("evt_1");

	const sent = new Headers(headers);
	const ts = Number(sent.get("x-logistack-timestamp"));
	const accepts = (h: Headers, b = body, now = ts, k = key) =>
		verifyWebhookSignature(k, h, b, now);
	expect(await accepts(sent)).toBe(true);
	expect(await accepts(sent, body, ts + 299)).toBe(true);
	expect(await accepts(sent, body, ts + 301)).toBe(false);
	expect(await accepts(sent, body, ts - 301)).toBe(false);
	expect(await accepts(sent, body.replace("evt_1", "evt_2"))).toBe(false);
	expect(await accepts(sent, body, ts, "another key 1234")).toBe(false);
	// A captured body cannot be sent again under a fresh timestamp.
	const replayed = new Headers(sent);
	replayed.set("x-logistack-timestamp", String(ts + 1000));
	expect(await accepts(replayed, body, ts + 1000)).toBe(false);
	const cut = new Headers(sent);
	cut.set(
		"x-logistack-signature",
		String(sent.get("x-logistack-signature")).slice(0, 12),
	);
	expect(await accepts(cut)).toBe(false);
	sent.delete("x-logistack-signature");
	expect(await accepts(sent)).toBe(false);
	// The documented recipe, so receivers written against it keep working.
	expect(await signWebhook(key, 1_800_000_000, "{}")).toBe(
		`sha256=${new Bun.CryptoHasher("sha256", key).update("1800000000.{}").digest("hex")}`,
	);
	expect(() =>
		instantiate(notificationChannels.webhook, {
			url: "https://hooks.example.com/ls",
			secret: "short",
		}),
	).toThrow();
});

test("SMTP refuses private hosts, and LogiStack's own network always", async () => {
	const smtp = (host: string) => ({
		transport: "smtp" as const,
		host,
		port: 1,
		secure: false,
		from: "ls@example.com",
	});
	const mail = { to: "a@example.com", subject: "s", text: "t" };
	await expect(
		instantiate(notificationChannels.email, {
			...smtp("127.0.0.1"),
			to: ["ops@example.com"],
		}).test(),
	).rejects.toThrow("private address");
	await expect(sendMail(smtp("127.0.0.1"), mail)).rejects.toThrow(
		"private address",
	);
	await expect(
		sendMail(smtp("10.247.0.9"), mail, {
			hostPolicy: { allowPrivateHosts: true },
		}),
	).rejects.toThrow("control network");
	// The connection goes to the checked address, the certificate is still the name's.
	const dialled = await smtpTransport(smtp("localhost"), {
		hostPolicy: { allowPrivateHosts: true },
	});
	expect(dialled.options).toMatchObject({
		host: expect.stringMatching(/^(127\.0\.0\.1|::1)$/),
		tls: { servername: "localhost" },
	});
});
