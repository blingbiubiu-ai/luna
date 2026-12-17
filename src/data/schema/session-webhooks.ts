import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

import { agentShadows, lunaAgents } from "./luna-agents";
import { sessions } from "./sessions";
import { users } from "./users";

export const SESSION_WEBHOOK_MODES = ["notify", "trigger"] as const;
export type SessionWebhookMode = (typeof SESSION_WEBHOOK_MODES)[number];

/**
 * Channel-agnostic incoming webhooks bound to a single Shadow session.
 * Each webhook owns a dedicated non-human canonical user (`users.kind = "bot"`)
 * so permissions, prompt context, and audit attribution stay isolated from human users.
 */
export const sessionWebhooks = sqliteTable(
  "session_webhooks",
  {
    id: text("id").primaryKey(),
    agentId: text("agent_id")
      .notNull()
      .references(() => lunaAgents.id),
    shadowId: text("shadow_id")
      .notNull()
      .references(() => agentShadows.id),
    sessionId: text("session_id")
      .notNull()
      .references(() => sessions.id),
    userId: text("user_id")
      .notNull()
      .references(() => users.id),
    name: text("name").notNull(),
    mode: text("mode", { enum: SESSION_WEBHOOK_MODES }).notNull().default("notify"),
    tokenHash: text("token_hash").notNull(),
    tokenPrefix: text("token_prefix").notNull(),
    keywordsJson: text("keywords_json", { mode: "json" }).$type<string[]>().notNull().default([]),
    ipAllowlistJson: text("ip_allowlist_json", { mode: "json" }).$type<string[]>().notNull().default([]),
    signatureRequired: integer("signature_required", { mode: "boolean" }).notNull().default(false),
    signingSecret: text("signing_secret"),
    createdByAccountId: text("created_by_account_id").notNull(),
    enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
    lastUsedAt: integer("last_used_at"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    revokedAt: integer("revoked_at"),
  },
  (table) => ({
    tokenHashUniqueIdx: uniqueIndex("session_webhooks_token_hash_idx").on(table.tokenHash),
    sessionActiveIdx: index("session_webhooks_session_idx").on(table.sessionId, table.revokedAt),
    scopeIdx: index("session_webhooks_scope_idx").on(table.agentId, table.shadowId),
  }),
);
