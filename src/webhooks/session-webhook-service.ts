import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

import { and, desc, eq, isNull } from "drizzle-orm";

import type { DrizzleDB } from "@/data";
import {
  agentShadows,
  channelIdentities,
  lunaAgents,
  sessions,
  sessionWebhooks,
  users,
  type SessionWebhookMode,
} from "@/data/schema";
import { ChannelDirectoryStore } from "@/channels/directory-store";
import { GatewayError } from "@/server/gateway-error";
import { uuid } from "@/shared";
import { isIpAllowed, isValidIpAllowlistEntry } from "./ip-allowlist";

export const WEBHOOK_CHANNEL_ID = "luna-webhook";
export const WEBHOOK_TOKEN_PREFIX = "whk_";
export const WEBHOOK_SIGNATURE_WINDOW_SECONDS = 300;
const DEFAULT_RATE_LIMIT_MAX_REQUESTS = 60;
const DEFAULT_RATE_LIMIT_WINDOW_MS = 60_000;

export type SessionWebhookRow = typeof sessionWebhooks.$inferSelect;

export interface SessionWebhookDto {
  readonly id: string;
  readonly agentId: string;
  readonly shadowId: string;
  readonly sessionId: string;
  readonly userId: string;
  readonly name: string;
  readonly mode: SessionWebhookMode;
  readonly tokenPrefix: string;
  readonly keywords: readonly string[];
  readonly ipAllowlist: readonly string[];
  readonly signatureRequired: boolean;
  readonly hasSigningSecret: boolean;
  readonly enabled: boolean;
  readonly lastUsedAt: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface CreateSessionWebhookInput {
  readonly sessionId: string;
  readonly createdByAccountId: string;
  readonly name: string;
  readonly mode: SessionWebhookMode;
  readonly keywords?: readonly string[];
  readonly ipAllowlist?: readonly string[];
  readonly signatureRequired?: boolean;
}

export interface UpdateSessionWebhookInput {
  readonly name?: string | undefined;
  readonly mode?: SessionWebhookMode | undefined;
  readonly enabled?: boolean | undefined;
  readonly keywords?: readonly string[] | undefined;
  readonly ipAllowlist?: readonly string[] | undefined;
  readonly signatureRequired?: boolean | undefined;
  readonly rotateSigningSecret?: boolean | undefined;
}

export interface VerifyWebhookRequestInput {
  readonly token: string;
  readonly rawBody: string;
  readonly title?: string;
  readonly text: string;
  readonly clientIp?: string | null;
  readonly timestampHeader?: string | null;
  readonly signatureHeader?: string | null;
  readonly now?: number;
}

const rateLimitBuckets = new Map<string, number[]>();

export function resetWebhookRateLimitState(): void {
  rateLimitBuckets.clear();
}

export function hashWebhookToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function computeWebhookSignature(secret: string, timestamp: string, rawBody: string): string {
  return createHmac("sha256", secret).update(`${timestamp}\n${rawBody}`).digest("hex");
}

function generateWebhookToken(): { readonly token: string; readonly hash: string; readonly prefix: string } {
  const raw = `${WEBHOOK_TOKEN_PREFIX}${randomBytes(24).toString("base64url")}`;
  return {
    token: raw,
    hash: hashWebhookToken(raw),
    prefix: `${raw.slice(0, 10)}…${raw.slice(-4)}`,
  };
}

function generateSigningSecret(): string {
  return `whsec_${randomBytes(24).toString("base64url")}`;
}

function normalizeKeywords(input: readonly string[] | undefined): string[] {
  if (!input) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of input) {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    if (trimmed.length > 100) {
      throw new GatewayError("invalid_webhook_keyword", "Keyword must be at most 100 characters", 400);
    }
    seen.add(trimmed);
    out.push(trimmed);
  }
  if (out.length > 50) {
    throw new GatewayError("invalid_webhook_keyword", "At most 50 keywords are allowed", 400);
  }
  return out;
}

function normalizeIpAllowlist(input: readonly string[] | undefined): string[] {
  if (!input) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of input) {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    if (!isValidIpAllowlistEntry(trimmed)) {
      throw new GatewayError("invalid_ip_allowlist", `Invalid IP or CIDR entry: ${trimmed}`, 400);
    }
    seen.add(trimmed);
    out.push(trimmed);
  }
  if (out.length > 100) {
    throw new GatewayError("invalid_ip_allowlist", "At most 100 IP allowlist entries are allowed", 400);
  }
  return out;
}

function webhookDisplayName(name: string): string {
  return `Webhook · ${name}`;
}

function toDto(row: SessionWebhookRow): SessionWebhookDto {
  return {
    id: row.id,
    agentId: row.agentId,
    shadowId: row.shadowId,
    sessionId: row.sessionId,
    userId: row.userId,
    name: row.name,
    mode: row.mode,
    tokenPrefix: row.tokenPrefix,
    keywords: Array.isArray(row.keywordsJson) ? row.keywordsJson : [],
    ipAllowlist: Array.isArray(row.ipAllowlistJson) ? row.ipAllowlistJson : [],
    signatureRequired: Boolean(row.signatureRequired),
    hasSigningSecret: Boolean(row.signingSecret),
    enabled: Boolean(row.enabled),
    lastUsedAt: row.lastUsedAt ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function secureHexEqual(a: string, b: string): boolean {
  const left = Buffer.from(a.toLowerCase(), "utf8");
  const right = Buffer.from(b.toLowerCase(), "utf8");
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

export class SessionWebhookService {
  constructor(
    private readonly db: DrizzleDB,
    private readonly options: {
      readonly rateLimitMaxRequests?: number;
      readonly rateLimitWindowMs?: number;
    } = {},
  ) {}

  listForSession(sessionId: string): SessionWebhookDto[] {
    return this.db
      .select()
      .from(sessionWebhooks)
      .where(and(eq(sessionWebhooks.sessionId, sessionId), isNull(sessionWebhooks.revokedAt)))
      .orderBy(desc(sessionWebhooks.createdAt))
      .all()
      .map(toDto);
  }

  createForSession(input: CreateSessionWebhookInput): {
    readonly webhook: SessionWebhookDto;
    readonly token: string;
    readonly signingSecret: string | null;
  } {
    const name = input.name.trim();
    if (!name || name.length > 80) {
      throw new GatewayError("invalid_webhook_name", "Webhook name must be 1-80 characters", 400);
    }
    const keywords = normalizeKeywords(input.keywords);
    const ipAllowlist = normalizeIpAllowlist(input.ipAllowlist);
    const signatureRequired = Boolean(input.signatureRequired);

    const session = this.db.select().from(sessions).where(eq(sessions.id, input.sessionId)).get();
    if (!session || session.status !== "active") {
      throw new GatewayError("session_unavailable", "Session is unavailable", 404);
    }

    const now = Date.now();
    const webhookId = uuid();
    const userId = uuid();
    const generated = generateWebhookToken();
    const signingSecret = signatureRequired ? generateSigningSecret() : null;
    const displayName = webhookDisplayName(name);

    const row = this.db.transaction((tx) => {
      tx.insert(users)
        .values({
          id: userId,
          agentId: session.agent_id,
          kind: "bot",
          displayName,
          status: "active",
          profileSource: "channel",
          createdAt: String(now),
          updatedAt: String(now),
        })
        .run();

      new ChannelDirectoryStore(tx as unknown as DrizzleDB).ensureAuthenticatedIdentity(
        { type: "webhook", id: WEBHOOK_CHANNEL_ID },
        { externalId: webhookId, kind: "bot", displayName },
        userId,
      );

      tx.insert(sessionWebhooks)
        .values({
          id: webhookId,
          agentId: session.agent_id,
          shadowId: session.shadow_id,
          sessionId: session.id,
          userId,
          name,
          mode: input.mode,
          tokenHash: generated.hash,
          tokenPrefix: generated.prefix,
          keywordsJson: keywords,
          ipAllowlistJson: ipAllowlist,
          signatureRequired,
          signingSecret,
          createdByAccountId: input.createdByAccountId,
          enabled: true,
          lastUsedAt: null,
          createdAt: now,
          updatedAt: now,
          revokedAt: null,
        })
        .run();

      return tx.select().from(sessionWebhooks).where(eq(sessionWebhooks.id, webhookId)).get()!;
    });

    return {
      webhook: toDto(row),
      token: generated.token,
      signingSecret,
    };
  }

  updateForSession(
    sessionId: string,
    webhookId: string,
    patch: UpdateSessionWebhookInput,
  ): {
    readonly webhook: SessionWebhookDto;
    readonly signingSecret?: string;
  } {
    const existing = this.db
      .select()
      .from(sessionWebhooks)
      .where(
        and(
          eq(sessionWebhooks.id, webhookId),
          eq(sessionWebhooks.sessionId, sessionId),
          isNull(sessionWebhooks.revokedAt),
        ),
      )
      .get();
    if (!existing) {
      throw new GatewayError("webhook_not_found", "Webhook not found", 404);
    }

    const nextName = patch.name !== undefined ? patch.name.trim() : existing.name;
    if (!nextName || nextName.length > 80) {
      throw new GatewayError("invalid_webhook_name", "Webhook name must be 1-80 characters", 400);
    }
    const nextKeywords =
      patch.keywords !== undefined ? normalizeKeywords(patch.keywords) : existing.keywordsJson;
    const nextIpAllowlist =
      patch.ipAllowlist !== undefined ? normalizeIpAllowlist(patch.ipAllowlist) : existing.ipAllowlistJson;
    const nextSignatureRequired =
      patch.signatureRequired !== undefined ? patch.signatureRequired : existing.signatureRequired;

    let newSigningSecret: string | undefined;
    let storedSigningSecret = existing.signingSecret;
    if (nextSignatureRequired && (!storedSigningSecret || patch.rotateSigningSecret)) {
      newSigningSecret = generateSigningSecret();
      storedSigningSecret = newSigningSecret;
    }

    const now = Date.now();
    const updated = this.db.transaction((tx) => {
      tx.update(sessionWebhooks)
        .set({
          name: nextName,
          mode: patch.mode ?? existing.mode,
          enabled: patch.enabled ?? existing.enabled,
          keywordsJson: nextKeywords,
          ipAllowlistJson: nextIpAllowlist,
          signatureRequired: nextSignatureRequired,
          signingSecret: storedSigningSecret,
          updatedAt: now,
        })
        .where(eq(sessionWebhooks.id, webhookId))
        .run();

      if (nextName !== existing.name) {
        const displayName = webhookDisplayName(nextName);
        tx.update(users)
          .set({ displayName, updatedAt: String(now) })
          .where(eq(users.id, existing.userId))
          .run();
        tx.update(channelIdentities)
          .set({ displayName, updatedAt: String(now) })
          .where(
            and(
              eq(channelIdentities.channelType, "webhook"),
              eq(channelIdentities.channelId, WEBHOOK_CHANNEL_ID),
              eq(channelIdentities.externalId, existing.id),
            ),
          )
          .run();
      }

      return tx.select().from(sessionWebhooks).where(eq(sessionWebhooks.id, webhookId)).get()!;
    });

    return {
      webhook: toDto(updated),
      ...(newSigningSecret ? { signingSecret: newSigningSecret } : {}),
    };
  }

  revokeForSession(sessionId: string, webhookId: string): void {
    const existing = this.db
      .select()
      .from(sessionWebhooks)
      .where(
        and(
          eq(sessionWebhooks.id, webhookId),
          eq(sessionWebhooks.sessionId, sessionId),
          isNull(sessionWebhooks.revokedAt),
        ),
      )
      .get();
    if (!existing) {
      throw new GatewayError("webhook_not_found", "Webhook not found", 404);
    }

    const now = Date.now();
    this.db.transaction((tx) => {
      tx.update(sessionWebhooks)
        .set({ enabled: false, revokedAt: now, updatedAt: now })
        .where(eq(sessionWebhooks.id, webhookId))
        .run();
      tx.update(users)
        .set({ status: "removed", updatedAt: String(now) })
        .where(eq(users.id, existing.userId))
        .run();
    });
  }

  verifyAndResolve(input: VerifyWebhookRequestInput): SessionWebhookRow {
    const token = input.token.trim();
    if (!token) {
      throw new GatewayError("webhook_unauthorized", "Invalid webhook token", 401);
    }
    const row = this.db
      .select()
      .from(sessionWebhooks)
      .where(eq(sessionWebhooks.tokenHash, hashWebhookToken(token)))
      .get();

    if (!row || row.revokedAt !== null) {
      throw new GatewayError("webhook_unauthorized", "Webhook not found or revoked", 401);
    }
    if (!row.enabled) {
      throw new GatewayError("webhook_disabled", "Webhook is disabled", 403);
    }

    const now = input.now ?? Date.now();
    this._enforceRateLimit(row.id, now);

    // Verify owning session, shadow, agent, and dedicated webhook user are all active.
    const session = this.db.select().from(sessions).where(eq(sessions.id, row.sessionId)).get();
    if (!session || session.status !== "active") {
      throw new GatewayError("session_unavailable", "Target session is unavailable", 404);
    }
    const agent = this.db.select().from(lunaAgents).where(eq(lunaAgents.id, row.agentId)).get();
    const shadow = this.db.select().from(agentShadows).where(eq(agentShadows.id, row.shadowId)).get();
    const webhookUser = this.db.select().from(users).where(eq(users.id, row.userId)).get();
    if (
      !agent ||
      agent.status !== "active" ||
      !shadow ||
      shadow.status !== "active" ||
      !webhookUser ||
      webhookUser.status !== "active"
    ) {
      throw new GatewayError("webhook_unavailable", "Target agent or shadow is unavailable", 403);
    }

    // 1. IP Allowlist
    const ipAllowlist = Array.isArray(row.ipAllowlistJson) ? row.ipAllowlistJson : [];
    if (ipAllowlist.length > 0 && !isIpAllowed(input.clientIp, ipAllowlist)) {
      throw new GatewayError("webhook_ip_not_allowed", "Client IP is not in the webhook allowlist", 403);
    }

    // 2. HMAC-SHA256 Signature
    if (row.signatureRequired) {
      if (!row.signingSecret) {
        throw new GatewayError("webhook_signature_invalid", "Webhook signing secret is not configured", 401);
      }
      const tsHeader = input.timestampHeader?.trim() ?? "";
      const sigHeader = input.signatureHeader?.trim() ?? "";
      if (!tsHeader || !sigHeader || !/^\d+$/.test(tsHeader)) {
        throw new GatewayError(
          "webhook_signature_invalid",
          "Valid X-Luna-Timestamp and X-Luna-Signature headers are required",
          401,
        );
      }
      const tsSeconds = Number.parseInt(tsHeader, 10);
      const nowSeconds = Math.floor(now / 1000);
      if (Math.abs(nowSeconds - tsSeconds) > WEBHOOK_SIGNATURE_WINDOW_SECONDS) {
        throw new GatewayError("webhook_signature_expired", "Webhook signature timestamp is outside the allowed window", 401);
      }
      const normalizedSig = sigHeader.startsWith("sha256=") ? sigHeader.slice(7) : sigHeader;
      const expected = computeWebhookSignature(row.signingSecret, tsHeader, input.rawBody);
      if (!secureHexEqual(normalizedSig, expected)) {
        throw new GatewayError("webhook_signature_invalid", "Webhook signature verification failed", 401);
      }
    }

    // 3. Custom Keywords (OR within list, matching Feishu custom bot behavior)
    const keywords = Array.isArray(row.keywordsJson) ? row.keywordsJson : [];
    if (keywords.length > 0) {
      const searchable = `${input.title ?? ""}\n${input.text}`;
      if (!keywords.some((kw) => searchable.includes(kw))) {
        throw new GatewayError(
          "webhook_keyword_not_matched",
          "Message does not contain any required webhook keyword",
          403,
        );
      }
    }

    this.db
      .update(sessionWebhooks)
      .set({ lastUsedAt: now })
      .where(eq(sessionWebhooks.id, row.id))
      .run();

    return row;
  }

  private _enforceRateLimit(webhookId: string, now: number): void {
    const maxRequests = this.options.rateLimitMaxRequests ?? DEFAULT_RATE_LIMIT_MAX_REQUESTS;
    const windowMs = this.options.rateLimitWindowMs ?? DEFAULT_RATE_LIMIT_WINDOW_MS;
    const cutoff = now - windowMs;
    const recent = (rateLimitBuckets.get(webhookId) ?? []).filter((ts) => ts > cutoff);
    if (recent.length >= maxRequests) {
      rateLimitBuckets.set(webhookId, recent);
      throw new GatewayError("webhook_rate_limited", "Webhook rate limit exceeded", 429);
    }
    recent.push(now);
    rateLimitBuckets.set(webhookId, recent);
  }
}
