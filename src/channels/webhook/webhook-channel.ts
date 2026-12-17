import { and, eq } from "drizzle-orm";
import type { ReplyDocument } from "@luna/runner-protocol/reply";

import type { ChannelAdapter, NormalizedInboundMessage } from "@/channels";
import { ChannelDirectoryStore, lookupChannelSurfaceKind } from "@/channels/directory-store";
import type { OutboundChannelOperation, ReplyChannel } from "@/channels/outbound";
import type { DrizzleDB } from "@/data";
import { messages } from "@/data/schema";
import { SessionReplyDispatcher } from "@/messaging/session-reply-dispatcher";
import { GatewayError } from "@/server/gateway-error";
import { MessageStore } from "@/sessions/message-store";
import { SessionStore } from "@/sessions/session-store";
import { WEBHOOK_CHANNEL_ID, type SessionWebhookRow } from "@/webhooks/session-webhook-service";

type Operation = Omit<OutboundChannelOperation, "id" | "channelId">;

export interface WebhookDeliveryInput {
  readonly webhook: SessionWebhookRow;
  readonly text: string;
  readonly title?: string;
  readonly metadata?: Record<string, unknown>;
  readonly idempotencyKey?: string;
}

export interface WebhookDeliveryResult {
  readonly messageId: string | null;
  readonly sessionId: string;
  readonly mode: "notify" | "trigger";
  readonly deduplicated: boolean;
}

/**
 * Channel-agnostic HTTP webhook adapter.
 * - `trigger` mode feeds a normalized inbound message into `LunaMessageIngress` (waking the Shadow's Main Runner).
 * - `notify` mode persists the message to the session timeline and fans out to any bound external channels
 *   via `SessionReplyDispatcher` with a subtle bottom `sourceFooter` — without waking the Runner.
 */
export class WebhookChannel implements ChannelAdapter {
  readonly id = WEBHOOK_CHANNEL_ID;
  readonly type = "webhook";
  private handler?: (message: NormalizedInboundMessage) => Promise<void>;
  private readonly submissions = new Map<
    string,
    { readonly fingerprint: string; readonly promise: Promise<WebhookDeliveryResult> }
  >();

  constructor(
    private readonly db: DrizzleDB,
    private readonly channelFor?: (id: string) => ReplyChannel | undefined,
  ) {}

  async start() {}
  async stop() {}

  async subscribeInbound(handler: (message: NormalizedInboundMessage) => Promise<void>) {
    this.handler = handler;
  }

  deliver(input: WebhookDeliveryInput): Promise<WebhookDeliveryResult> {
    const key = input.idempotencyKey?.trim();
    const externalMessageId = key
      ? `webhook:${JSON.stringify([input.webhook.id, key])}`
      : `webhook:${input.webhook.id}:${crypto.randomUUID()}`;
    const fingerprint = JSON.stringify({
      title: input.title ?? null,
      text: input.text,
      mode: input.webhook.mode,
    });

    if (key) {
      const pending = this.submissions.get(externalMessageId);
      if (pending) {
        if (pending.fingerprint !== fingerprint) {
          throw new GatewayError(
            "idempotency_conflict",
            "Idempotency-Key already used with different payload",
            409,
          );
        }
        return pending.promise;
      }
    }

    const promise = this._deliverInternal(input, externalMessageId, fingerprint).finally(() => {
      this.submissions.delete(externalMessageId);
    });

    if (key) {
      this.submissions.set(externalMessageId, { fingerprint, promise });
    }
    return promise;
  }

  private async _deliverInternal(
    input: WebhookDeliveryInput,
    externalMessageId: string,
    fingerprint: string,
  ): Promise<WebhookDeliveryResult> {
    const { webhook, text, title, metadata } = input;
    const findExisting = () =>
      this.db
        .select()
        .from(messages)
        .where(
          and(
            eq(messages.channelId, this.id),
            eq(messages.externalMessageId, externalMessageId),
          ),
        )
        .get();

    const formattedText = title ? `**${title}**\n\n${text}` : text;

    const existing = findExisting();
    if (existing) {
      const originalParts = Array.isArray(existing.contentJson)
        ? (existing.contentJson as { type: string; text?: string }[])
        : [];
      const originalText = originalParts.map((part) => part.text ?? "").join("");
      const raw = existing.rawPayloadJson as { webhookFingerprint?: string } | null;
      if (
        (raw?.webhookFingerprint && raw.webhookFingerprint !== fingerprint) ||
        originalText !== formattedText
      ) {
        throw new GatewayError(
          "idempotency_conflict",
          "Idempotency-Key already used with different payload",
          409,
        );
      }
      return {
        messageId: existing.id,
        sessionId: webhook.sessionId,
        mode: webhook.mode,
        deduplicated: true,
      };
    }

    const displayName = `Webhook · ${webhook.name}`;
    new ChannelDirectoryStore(this.db).ensureAuthenticatedIdentity(
      { type: this.type, id: this.id },
      { externalId: webhook.id, kind: "bot", displayName },
      webhook.userId,
    );

    if (webhook.mode === "trigger") {
      if (!this.handler) {
        throw new GatewayError("channel_unavailable", "Webhook channel is not ready", 503);
      }
      const store = new SessionStore(this.db);
      const session = store.getById(webhook.sessionId);
      if (!session || session.status !== "active") {
        throw new GatewayError("session_unavailable", "Target session is unavailable", 404);
      }
      const binding = store.channelBindings(webhook.sessionId)[0];
      const surfaceKind =
        (binding
          ? lookupChannelSurfaceKind(
              this.db,
              { type: binding.channelType, id: binding.channelId },
              binding.surfaceId,
            )
          : undefined) ??
        lookupChannelSurfaceKind(
          this.db,
          { type: session.channel_type, id: session.channel_id },
          session.group_id,
        ) ??
        "webhook";

      await this.handler({
        id: externalMessageId,
        targetSessionId: webhook.sessionId,
        channel: { type: this.type, id: this.id },
        surface: { externalId: webhook.sessionId, kind: surfaceKind },
        sender: {
          externalId: webhook.id,
          kind: "bot",
          displayName,
          requesterIdentity: {
            provider: "webhook",
            externalUserId: webhook.id,
            canonicalUserId: webhook.userId,
          },
        },
        text: formattedText,
        contentKind: "text",
        mentions: [],
        addressing: {
          addressedToBot: true,
          reason: surfaceKind === "p2p" ? "p2p" : "mention",
        },
        rawPayload: {
          origin: "webhook",
          webhookId: webhook.id,
          webhookName: webhook.name,
          webhookFingerprint: fingerprint,
          ...(title ? { title } : {}),
          ...(metadata ? { metadata } : {}),
        },
      });

      return {
        messageId: findExisting()?.id ?? null,
        sessionId: webhook.sessionId,
        mode: "trigger",
        deduplicated: false,
      };
    }

    // `notify` mode: persist to session timeline and broadcast to bound external channels (if any) without waking Runner.
    const messageStore = new MessageStore(this.db);
    const persisted = messageStore.appendOnce({
      sessionId: webhook.sessionId,
      channel: { type: this.type, id: this.id },
      channelMessageKey: externalMessageId,
      senderUserId: webhook.userId,
      role: "assistant",
      contentKind: "text",
      presentationKind: "rich_markdown",
      content: [{ type: "text", text: formattedText }],
      rawPayload: {
        origin: "webhook",
        webhookId: webhook.id,
        webhookName: webhook.name,
        webhookFingerprint: fingerprint,
        ...(title ? { title } : {}),
        ...(metadata ? { metadata } : {}),
      },
    });

    if (this.channelFor) {
      const bindings = new SessionStore(this.db).channelBindings(webhook.sessionId);
      if (bindings.length > 0) {
        const reply: ReplyDocument = {
          type: "luna.reply",
          version: 1,
          presentation: "card",
          ...(title ? { title } : {}),
          content: [{ type: "text", text }],
        };
        const sourceFooter = `来自 Webhook · ${webhook.name}`;
        const inbound: NormalizedInboundMessage = {
          id: externalMessageId,
          targetSessionId: webhook.sessionId,
          channel: { type: this.type, id: this.id },
          surface: { externalId: webhook.sessionId, kind: "webhook" },
          sender: { externalId: webhook.id, kind: "bot", displayName },
          text: formattedText,
          contentKind: "text",
          mentions: [],
          addressing: { addressedToBot: false, reason: "silent_group" },
          rawPayload: { origin: "webhook", webhookId: webhook.id },
        };
        const dispatcher = new SessionReplyDispatcher(this.db, this.channelFor);
        await dispatcher.send(inbound, {
          replyMode: "channel_message",
          sessionId: webhook.sessionId,
          idempotencyKey: externalMessageId,
          content: formattedText,
          reply,
          sourceFooter,
        });
      }
    }

    return {
      messageId: persisted.row.id,
      sessionId: webhook.sessionId,
      mode: "notify",
      deduplicated: !persisted.created,
    };
  }

  async send(_inbound: NormalizedInboundMessage, operation: Operation): Promise<OutboundChannelOperation> {
    // Compatibility for ingress control responses only. Session replies never deliver here.
    return {
      ...operation,
      id:
        operation.replyMode === "update_status_card"
          ? operation.targetMessageId!
          : `webhook-reply:${operation.idempotencyKey ?? crypto.randomUUID()}`,
      channelId: this.id,
    };
  }
}
