import { integer, sqliteTable, text, uniqueIndex, index } from "drizzle-orm/sqlite-core";
import { lunaAgents } from "./luna-agents";

export const cliCredentialAccounts = sqliteTable(
  "cli_credential_accounts",
  {
    id: text("id").primaryKey(),
    agentId: text("agent_id")
      .notNull()
      .references(() => lunaAgents.id, { onDelete: "cascade" }),
    pluginId: text("plugin_id").notNull(),
    providerId: text("provider_id").notNull(),
    status: text("status").notNull(),
    accountLabel: text("account_label"),
    refreshStateCiphertext: text("refresh_state_ciphertext"),
    materialCiphertext: text("material_ciphertext"),
    materialExpiresAt: integer("material_expires_at"),
    lastRefreshedAt: integer("last_refreshed_at"),
    lastError: text("last_error"),
    alertedAt: integer("alerted_at"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("cli_credential_accounts_agent_provider_idx").on(
      table.agentId,
      table.pluginId,
      table.providerId,
    ),
    index("cli_credential_accounts_status_expires_idx").on(
      table.status,
      table.materialExpiresAt,
    ),
  ],
);
