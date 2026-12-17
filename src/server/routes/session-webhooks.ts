import { Hono, type Context } from "hono";
import { z } from "zod";

import { AgentError } from "@/agents/agent-store";
import type { WebhookChannel } from "@/channels/webhook/webhook-channel";
import type { DrizzleDB } from "@/data";
import { SESSION_WEBHOOK_MODES } from "@/data/schema";
import { SessionWebhookService } from "@/webhooks/session-webhook-service";
import { isGuardResponse, requireDashboardOnly } from "../auth/guards";
import { GatewayError } from "../gateway-error";
import { getKernel } from "./kernel";

const createWebhookSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    mode: z.enum(SESSION_WEBHOOK_MODES).default("notify"),
    keywords: z.array(z.string().max(100)).max(50).optional(),
    ipAllowlist: z.array(z.string().max(128)).max(100).optional(),
    signatureRequired: z.boolean().optional(),
  })
  .strict();

const updateWebhookSchema = z
  .object({
    name: z.string().trim().min(1).max(80).optional(),
    mode: z.enum(SESSION_WEBHOOK_MODES).optional(),
    enabled: z.boolean().optional(),
    keywords: z.array(z.string().max(100)).max(50).optional(),
    ipAllowlist: z.array(z.string().max(128)).max(100).optional(),
    signatureRequired: z.boolean().optional(),
    rotateSigningSecret: z.boolean().optional(),
  })
  .strict();

const webhookPushSchema = z
  .object({
    text: z.string().trim().min(1).max(20000),
    title: z.string().trim().min(1).max(200).optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
    idempotencyKey: z
      .string()
      .trim()
      .regex(/^[\w.-]{1,128}$/)
      .optional(),
  })
  .strict();

function resolveClientIp(c: Context): string | null {
  const trustProxy = process.env.LUNA_TRUST_PROXY === "true";
  if (trustProxy) {
    const xff = c.req.header("x-forwarded-for");
    if (xff) {
      const first = xff.split(",")[0]?.trim();
      if (first) return first;
    }
    const realIp = c.req.header("x-real-ip")?.trim();
    if (realIp) return realIp;
  }
  const env = c.env as { requestIP?: (req: Request) => { address: string } | null } | undefined;
  const socketIp = env?.requestIP?.(c.req.raw)?.address;
  if (socketIp) return socketIp;
  return null;
}

/**
 * Dashboard-authenticated session webhook management routes.
 * Mounted inside `/api/sessions` so `ResourceRouteAccess` enforces session access first.
 */
export function createSessionWebhookAdminRoutes(options: { db?: DrizzleDB } = {}) {
  const db = () => options.db ?? getKernel().database.db;

  return new Hono()
    .onError((error, c) => {
      if (error instanceof AgentError) return c.json({ code: error.code }, error.status);
      if (error instanceof GatewayError) {
        return c.json({ code: error.code, message: error.message }, error.status as 400);
      }
      throw error;
    })
    .get("/:id/webhooks", (c) => {
      const auth = requireDashboardOnly(c);
      if (isGuardResponse(auth)) return auth;
      const items = new SessionWebhookService(db()).listForSession(c.req.param("id"));
      return c.json({ webhooks: items });
    })
    .post("/:id/webhooks", async (c) => {
      const auth = requireDashboardOnly(c);
      if (isGuardResponse(auth)) return auth;
      const parsed = createWebhookSchema.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) {
        return c.json({ code: "invalid_webhook_input", message: "Invalid webhook configuration" }, 400);
      }
      const created = new SessionWebhookService(db()).createForSession({
        sessionId: c.req.param("id"),
        createdByAccountId: auth.account.id,
        name: parsed.data.name,
        mode: parsed.data.mode,
        ...(parsed.data.keywords !== undefined ? { keywords: parsed.data.keywords } : {}),
        ...(parsed.data.ipAllowlist !== undefined ? { ipAllowlist: parsed.data.ipAllowlist } : {}),
        ...(parsed.data.signatureRequired !== undefined
          ? { signatureRequired: parsed.data.signatureRequired }
          : {}),
      });
      return c.json(
        {
          webhook: created.webhook,
          token: created.token,
          webhookPath: `/api/webhooks/${created.token}`,
          signingSecret: created.signingSecret,
        },
        201,
      );
    })
    .patch("/:id/webhooks/:webhookId", async (c) => {
      const auth = requireDashboardOnly(c);
      if (isGuardResponse(auth)) return auth;
      const parsed = updateWebhookSchema.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) {
        return c.json({ code: "invalid_webhook_input", message: "Invalid webhook update payload" }, 400);
      }
      const updated = new SessionWebhookService(db()).updateForSession(
        c.req.param("id"),
        c.req.param("webhookId"),
        parsed.data,
      );
      return c.json(updated);
    })
    .delete("/:id/webhooks/:webhookId", (c) => {
      const auth = requireDashboardOnly(c);
      if (isGuardResponse(auth)) return auth;
      new SessionWebhookService(db()).revokeForSession(
        c.req.param("id"),
        c.req.param("webhookId"),
      );
      return c.json({ status: "ok" });
    });
}

/**
 * Public incoming webhook endpoint (`POST /api/webhooks/:token`).
 * Authenticates via high-entropy URL token + optional IP allowlist / HMAC-SHA256 signature / custom keywords.
 */
export function createPublicWebhookRoutes(
  options: {
    readonly db?: DrizzleDB;
    readonly channel?: WebhookChannel;
    readonly resolveClientIp?: (c: Context) => string | null;
    readonly rateLimitMaxRequests?: number;
    readonly rateLimitWindowMs?: number;
  } = {},
) {
  const db = () => options.db ?? getKernel().database.db;

  return new Hono()
    .onError((error, c) => {
      if (error instanceof GatewayError) {
        return c.json({ code: error.code, message: error.message }, error.status as 400);
      }
      if (error instanceof AgentError) {
        return c.json({ code: error.code }, error.status);
      }
      throw error;
    })
    .post("/:token", async (c) => {
      const rawBody = await c.req.text();
      let jsonBody: unknown = null;
      try {
        jsonBody = JSON.parse(rawBody);
      } catch {
        return c.json({ code: "invalid_json", message: "Request body must be valid JSON" }, 400);
      }

      const parsed = webhookPushSchema.safeParse(jsonBody);
      if (!parsed.success) {
        return c.json(
          { code: "invalid_payload", message: "Valid non-empty text (<= 20000 chars) is required" },
          400,
        );
      }

      const headerIdempotencyKey = c.req.header("Idempotency-Key")?.trim();
      if (headerIdempotencyKey && !/^[\w.-]{1,128}$/.test(headerIdempotencyKey)) {
        return c.json({ code: "invalid_idempotency_key", message: "Invalid Idempotency-Key header" }, 400);
      }
      const idempotencyKey = headerIdempotencyKey || parsed.data.idempotencyKey;

      const clientIp = (options.resolveClientIp ?? resolveClientIp)(c);
      const service = new SessionWebhookService(db(), {
        ...(options.rateLimitMaxRequests !== undefined
          ? { rateLimitMaxRequests: options.rateLimitMaxRequests }
          : {}),
        ...(options.rateLimitWindowMs !== undefined
          ? { rateLimitWindowMs: options.rateLimitWindowMs }
          : {}),
      });

      const webhook = service.verifyAndResolve({
        token: c.req.param("token"),
        rawBody,
        ...(parsed.data.title !== undefined ? { title: parsed.data.title } : {}),
        text: parsed.data.text,
        clientIp,
        timestampHeader: c.req.header("X-Luna-Timestamp") ?? null,
        signatureHeader: c.req.header("X-Luna-Signature") ?? null,
      });

      const channel = options.channel ?? getKernel().webhookChannel();
      const result = await channel.deliver({
        webhook,
        text: parsed.data.text,
        ...(parsed.data.title !== undefined ? { title: parsed.data.title } : {}),
        ...(parsed.data.metadata !== undefined ? { metadata: parsed.data.metadata } : {}),
        ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
      });

      return c.json(result, 202);
    });
}
