import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { accounts } from "./accounts";

export const REGISTRATION_INVITE_STATUSES = ["active", "revoked"] as const;
export type RegistrationInviteStatus = (typeof REGISTRATION_INVITE_STATUSES)[number];

/** Platform-level invite links/codes allowing new users to register via Feishu OAuth when invite-only mode is enabled. */
export const registrationInvites = sqliteTable(
  "registration_invites",
  {
    id: text("id").primaryKey(),
    tokenHash: text("token_hash").notNull().unique(),
    token: text("token"),
    label: text("label").notNull().default(""),
    maxUses: integer("max_uses"),
    usedCount: integer("used_count").notNull().default(0),
    expiresAt: integer("expires_at"),
    status: text("status", { enum: REGISTRATION_INVITE_STATUSES }).notNull().default("active"),
    createdByAccountId: text("created_by_account_id").notNull().references(() => accounts.id),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [index("registration_invites_status_idx").on(t.status)],
);
