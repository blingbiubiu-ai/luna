import { sql } from "drizzle-orm";
import { check, index, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { accounts } from "./accounts";

export const TEAM_ROLES = ["owner", "admin", "member"] as const;
export type TeamRole = typeof TEAM_ROLES[number];
export const TEAM_INVITE_ROLES = ["admin", "member"] as const;
export type TeamInviteRole = typeof TEAM_INVITE_ROLES[number];

/** A set of accounts. Team Agents use the team's models and Workers instead of any member's own. */
export const teams = sqliteTable("teams", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  avatarUrl: text("avatar_url"),
  status: text("status", { enum: ["active", "deleted"] }).notNull(),
  createdByAccountId: text("created_by_account_id").notNull().references(() => accounts.id),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
}, t => [check("teams_status_check", sql`${t.status} IN ('active','deleted')`)]);

/** Shareable invite links; only the token hash is used for lookup. */
export const teamInvites = sqliteTable("team_invites", {
  id: text("id").primaryKey(),
  teamId: text("team_id").notNull().references(() => teams.id),
  tokenHash: text("token_hash").notNull().unique(),
  token: text("token"),
  label: text("label").notNull().default(""),
  role: text("role", { enum: TEAM_INVITE_ROLES }).notNull(),
  maxUses: integer("max_uses"),
  usedCount: integer("used_count").notNull().default(0),
  expiresAt: integer("expires_at"),
  status: text("status", { enum: ["active", "revoked"] }).notNull(),
  createdByAccountId: text("created_by_account_id").notNull().references(() => accounts.id),
  createdAt: integer("created_at").notNull(),
}, t => [index("team_invites_team_idx").on(t.teamId, t.status)]);

/** Team roles govern the team itself; access inside a team Agent is derived from active membership. */
export const teamMemberships = sqliteTable("team_memberships", {
  teamId: text("team_id").notNull().references(() => teams.id),
  accountId: text("account_id").notNull().references(() => accounts.id),
  role: text("role", { enum: TEAM_ROLES }).notNull(),
  status: text("status", { enum: ["active", "removed"] }).notNull(),
  inviteId: text("invite_id").references(() => teamInvites.id),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
}, t => [
  primaryKey({ columns: [t.teamId, t.accountId] }),
  index("team_memberships_account_idx").on(t.accountId, t.status),
]);

/** Audit of team Agent owner transfers. */
export const agentOwnerTransfers = sqliteTable("agent_owner_transfers", {
  id: text("id").primaryKey(),
  agentId: text("agent_id").notNull(),
  fromAccountId: text("from_account_id").notNull().references(() => accounts.id),
  toAccountId: text("to_account_id").notNull().references(() => accounts.id),
  actorAccountId: text("actor_account_id").notNull().references(() => accounts.id),
  createdAt: integer("created_at").notNull(),
}, t => [index("agent_owner_transfers_agent_idx").on(t.agentId, t.createdAt)]);

/** Delegated administrators for team Agents, with configurable capability packs. */
export const agentAdmins = sqliteTable("agent_admins", {
  agentId: text("agent_id").notNull(),
  accountId: text("account_id").notNull().references(() => accounts.id),
  permissionsJson: text("permissions_json").notNull().default("[]"),
  grantedByAccountId: text("granted_by_account_id").notNull().references(() => accounts.id),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
}, t => [
  primaryKey({ columns: [t.agentId, t.accountId] }),
  index("agent_admins_account_idx").on(t.accountId),
]);
