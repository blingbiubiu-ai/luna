import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { Hono } from "hono";

import { FakeFeishuChannel } from "../../extensions/channels/fake/fake-feishu-channel";
import { WebhookChannel } from "../../src/channels/webhook/webhook-channel";
import { DataConnection } from "../../src/data";
import * as schema from "../../src/data/schema";
import { deleteDashboardSession } from "../../src/dashboard-api/deletion";
import type { MainRunner, MainRunnerRunInput } from "../../src/main-runner/main-runner";
import {
  createPublicWebhookRoutes,
  createSessionWebhookAdminRoutes,
} from "../../src/server/routes/session-webhooks";
import { SessionStore } from "../../src/sessions/session-store";
import { config, DEFAULT_SESSION_CONFIG, setLunaHome } from "../../src/shared";
import { isIpAllowed, isValidIpAllowlistEntry } from "../../src/webhooks/ip-allowlist";
import {
  computeWebhookSignature,
  resetWebhookRateLimitState,
} from "../../src/webhooks/session-webhook-service";
import { fixtureOwnerUserId, fixtureSessionOwnership } from "../helpers/platform-fixtures";
import { LunaMessageIngress } from "./support/main-command-harness";

let home: string;
let previousHome: string;
let db: DataConnection<typeof schema>;
let localSessionId: string;
let feishuSessionId: string;
let ingress: LunaMessageIngress;
let webhookChannel: WebhookChannel;
let feishu: FakeFeishuChannel;
let runnerCalls: MainRunnerRunInput[];
let mockClientIp: string | null = "127.0.0.1";

beforeEach(async () => {
  resetWebhookRateLimitState();
  mockClientIp = "127.0.0.1";
  previousHome = config.paths.home;
  home = mkdtempSync(join(tmpdir(), "luna-webhook-"));
  setLunaHome(home);
  db = new DataConnection(schema);

  const ownership = fixtureSessionOwnership(db.db, "feishu", "test", "dashboard-user");
  const ownerUserId = fixtureOwnerUserId("dashboard-user");
  const store = new SessionStore(db.db);
  feishuSessionId = store.resolveByChannelSurface({
    channelType: "feishu",
    channelId: "test",
    groupId: "chat",
  }).id;
  localSessionId = store.createLocalSession(ownerUserId, {
    agentId: ownership.agent_id,
    shadowId: ownership.shadow_id,
  }).id;

  runnerCalls = [];
  feishu = new FakeFeishuChannel("test");
  webhookChannel = new WebhookChannel(db.db, (id) => (id === "test" ? feishu : undefined));
  ingress = new LunaMessageIngress({
    db: db.db,
    runnerType: "mock",
    sessionConfig: { ...DEFAULT_SESSION_CONFIG, coalesce_idle_ms: 80, coalesce_max_wait_ms: 200 },
    mainRunner: {
      run: async (input: MainRunnerRunInput) => {
        runnerCalls.push(input);
        return { operation: "message.send", reply: "已收到 Webhook 触发", reason: "test" };
      },
    } as unknown as MainRunner,
  });
  await ingress.registerChannel(feishu);
  await ingress.registerChannel(webhookChannel);
});

afterEach(async () => {
  await ingress?.stop();
  db.close();
  setLunaHome(previousHome);
  rmSync(home, { recursive: true, force: true });
});

function createApp(rateLimitMaxRequests?: number) {
  return new Hono<{ Variables: Record<string, unknown> }>()
    .use("/sessions/*", async (c, next) => {
      c.set("dashboardAuthSession", {
        authenticated: true,
        account: { id: "dashboard-user", name: "Tester", provider: "test" },
      });
      c.set("lunaRequestAuthKind", "dashboard-cookie");
      await next();
    })
    .route("/sessions", createSessionWebhookAdminRoutes({ db: db.db }))
    .route(
      "/webhooks",
      createPublicWebhookRoutes({
        db: db.db,
        channel: webhookChannel,
        resolveClientIp: () => mockClientIp,
        ...(rateLimitMaxRequests !== undefined ? { rateLimitMaxRequests } : {}),
      }),
    );
}

test("ip allowlist validates and matches IPv4, CIDR, IPv6, and IPv4-mapped IPv6", () => {
  expect(isValidIpAllowlistEntry("10.0.0.1")).toBe(true);
  expect(isValidIpAllowlistEntry("192.168.1.0/24")).toBe(true);
  expect(isValidIpAllowlistEntry("::1")).toBe(true);
  expect(isValidIpAllowlistEntry("2001:db8::/32")).toBe(true);
  expect(isValidIpAllowlistEntry("not-an-ip")).toBe(false);
  expect(isValidIpAllowlistEntry("10.0.0.1/33")).toBe(false);

  expect(isIpAllowed("192.168.1.42", ["192.168.1.0/24"])).toBe(true);
  expect(isIpAllowed("::ffff:192.168.1.42", ["192.168.1.0/24"])).toBe(true);
  expect(isIpAllowed("192.168.2.1", ["192.168.1.0/24"])).toBe(false);
  expect(isIpAllowed("2001:db8::1234", ["2001:db8::/32"])).toBe(true);
  expect(isIpAllowed(null, ["127.0.0.1"])).toBe(false);
  expect(isIpAllowed(null, [])).toBe(true);
});

test("notify mode delivers to pure local session without external binding or waking runner", async () => {
  const app = createApp();
  const createRes = await app.request(`/sessions/${localSessionId}/webhooks`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Deploy Bot", mode: "notify" }),
  });
  expect(createRes.status).toBe(201);
  const created = (await createRes.json()) as {
    webhook: { id: string; userId: string; mode: string; name: string };
    token: string;
    signingSecret: string | null;
  };
  expect(created.webhook.mode).toBe("notify");
  expect(created.signingSecret).toBeNull();

  // Dedicated non-human user is created
  const webhookUser = db.db
    .select()
    .from(schema.users)
    .where(eq(schema.users.id, created.webhook.userId))
    .get();
  expect(webhookUser).toMatchObject({ kind: "bot", displayName: "Webhook · Deploy Bot", status: "active" });

  // Push via public webhook endpoint (no cookie!)
  const push1 = await app.request(`/webhooks/${created.token}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Idempotency-Key": "deploy-1" },
    body: JSON.stringify({ title: "部署完成", text: "v1.2.3 已上线" }),
  });
  expect(push1.status).toBe(202);
  const body1 = (await push1.json()) as { messageId: string; mode: string; deduplicated: boolean };
  expect(body1.mode).toBe("notify");
  expect(body1.deduplicated).toBe(false);

  // Idempotent retry returns same messageId
  const push2 = await app.request(`/webhooks/${created.token}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Idempotency-Key": "deploy-1" },
    body: JSON.stringify({ title: "部署完成", text: "v1.2.3 已上线" }),
  });
  expect(push2.status).toBe(202);
  expect(await push2.json()).toMatchObject({ messageId: body1.messageId, deduplicated: true });

  // Different payload with same Idempotency-Key fails with 409
  const conflict = await app.request(`/webhooks/${created.token}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Idempotency-Key": "deploy-1" },
    body: JSON.stringify({ text: "different payload" }),
  });
  expect(conflict.status).toBe(409);

  await ingress.waitForIdle();
  expect(runnerCalls).toHaveLength(0);

  const persisted = db.db
    .select()
    .from(schema.messages)
    .where(eq(schema.messages.id, body1.messageId))
    .get();
  expect(persisted).toMatchObject({
    ownerSessionId: localSessionId,
    channelType: "webhook",
    senderUserId: created.webhook.userId,
  });
});

test("notify mode fans out to bound external channel with bottom sourceFooter", async () => {
  const app = createApp();
  const createRes = await app.request(`/sessions/${feishuSessionId}/webhooks`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Code Review", mode: "notify" }),
  });
  expect(createRes.status).toBe(201);
  const { token } = (await createRes.json()) as { token: string };

  const push = await app.request(`/webhooks/${token}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text: "PR #128 checks failed" }),
  });
  expect(push.status).toBe(202);

  await ingress.waitForIdle();
  expect(runnerCalls).toHaveLength(0);
  expect(feishu.outbound).toHaveLength(1);
  expect(feishu.outbound[0]).toMatchObject({
    sourceFooter: "来自 Webhook · Code Review",
  });
});

test("trigger mode wakes Main Runner as dedicated non-human webhook user", async () => {
  const app = createApp();
  const createRes = await app.request(`/sessions/${localSessionId}/webhooks`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Alert Ops", mode: "trigger" }),
  });
  expect(createRes.status).toBe(201);
  const { webhook, token } = (await createRes.json()) as {
    webhook: { id: string; userId: string };
    token: string;
  };

  const push = await app.request(`/webhooks/${token}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Idempotency-Key": "alert-1" },
    body: JSON.stringify({ text: "CPU > 95%，请排查" }),
  });
  expect(push.status).toBe(202);
  const resBody = (await push.json()) as { messageId: string; mode: string };
  expect(resBody.mode).toBe("trigger");

  await ingress.waitForIdle();
  expect(runnerCalls).toHaveLength(1);
  expect(runnerCalls[0]?.input.type).toBe("user_messages");

  const inboundMsg = db.db
    .select()
    .from(schema.messages)
    .where(eq(schema.messages.id, resBody.messageId))
    .get();
  expect(inboundMsg?.senderUserId).toBe(webhook.userId);
  expect(inboundMsg?.senderUserId).not.toBe(fixtureOwnerUserId("dashboard-user"));
});

test("security settings enforce custom keywords, IP allowlist, and HMAC-SHA256 signature together", async () => {
  const app = createApp();
  const createRes = await app.request(`/sessions/${localSessionId}/webhooks`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name: "Secure Hook",
      mode: "notify",
      keywords: ["Code Review", "告警"],
      ipAllowlist: ["10.10.0.0/16"],
      signatureRequired: true,
    }),
  });
  expect(createRes.status).toBe(201);
  const { token, signingSecret } = (await createRes.json()) as {
    token: string;
    signingSecret: string;
  };
  expect(signingSecret).toMatch(/^whsec_/);

  const payload = JSON.stringify({ text: "[Code Review] PR #42 ready" });
  const nowSec = String(Math.floor(Date.now() / 1000));
  const validSig = computeWebhookSignature(signingSecret, nowSec, payload);

  // 1. Blocked by IP allowlist
  mockClientIp = "192.168.1.10";
  const badIp = await app.request(`/webhooks/${token}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Luna-Timestamp": nowSec,
      "X-Luna-Signature": `sha256=${validSig}`,
    },
    body: payload,
  });
  expect(badIp.status).toBe(403);
  expect((await badIp.json()) as { code: string }).toMatchObject({ code: "webhook_ip_not_allowed" });

  // 2. Allowed IP, invalid signature
  mockClientIp = "10.10.5.9";
  const badSig = await app.request(`/webhooks/${token}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Luna-Timestamp": nowSec,
      "X-Luna-Signature": "sha256=deadbeef",
    },
    body: payload,
  });
  expect(badSig.status).toBe(401);

  // 3. Allowed IP + valid signature, missing keyword
  const noKwBody = JSON.stringify({ text: "hello world" });
  const noKwSig = computeWebhookSignature(signingSecret, nowSec, noKwBody);
  const badKw = await app.request(`/webhooks/${token}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Luna-Timestamp": nowSec,
      "X-Luna-Signature": `sha256=${noKwSig}`,
    },
    body: noKwBody,
  });
  expect(badKw.status).toBe(403);
  expect((await badKw.json()) as { code: string }).toMatchObject({
    code: "webhook_keyword_not_matched",
  });

  // 4. All three checks pass
  const ok = await app.request(`/webhooks/${token}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Luna-Timestamp": nowSec,
      "X-Luna-Signature": `sha256=${validSig}`,
    },
    body: payload,
  });
  expect(ok.status).toBe(202);
});

test("update, revoke, rate limit, and session deletion lifecycle", async () => {
  const app = createApp(2);
  const createRes = await app.request(`/sessions/${localSessionId}/webhooks`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Old Name", mode: "notify" }),
  });
  const { webhook, token } = (await createRes.json()) as {
    webhook: { id: string; userId: string };
    token: string;
  };

  // Rename updates dedicated user displayName
  const patchRes = await app.request(`/sessions/${localSessionId}/webhooks/${webhook.id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "New Name" }),
  });
  expect(patchRes.status).toBe(200);
  expect(
    db.db.select().from(schema.users).where(eq(schema.users.id, webhook.userId)).get()?.displayName,
  ).toBe("Webhook · New Name");

  // Rate limit triggers on 3rd call within window
  const sendOne = () =>
    app.request(`/webhooks/${token}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "ping" }),
    });
  expect((await sendOne()).status).toBe(202);
  expect((await sendOne()).status).toBe(202);
  expect((await sendOne()).status).toBe(429);

  // Deleting session removes session_webhooks and marks dedicated user removed
  deleteDashboardSession(db.db, localSessionId);
  expect(db.db.select().from(schema.sessionWebhooks).all()).toHaveLength(0);
  expect(
    db.db.select().from(schema.users).where(eq(schema.users.id, webhook.userId)).get()?.status,
  ).toBe("removed");
});
