import { sql } from "drizzle-orm";
import {
  check,
  foreignKey,
  index,
  integer,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { accounts } from "./accounts";
import { agentProfileRevisions, agentProfiles } from "./agent-profiles";
import { lunaAgents } from "./luna-agents";

export const agentTaskRoles = sqliteTable(
  "agent_task_roles",
  {
    id: text("id").primaryKey(),
    agentId: text("agent_id")
      .notNull()
      .references(() => lunaAgents.id, { onDelete: "cascade" }),
    slug: text("slug").notNull(),
    name: text("name").notNull(),
    description: text("description").notNull(),
    profileId: text("profile_id")
      .notNull()
      .references(() => agentProfiles.id),
    revisionId: text("revision_id").notNull(),
    promptInstructions: text("prompt_instructions"),
    enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
    sortOrder: integer("sort_order").notNull().default(0),
    updatedByAccountId: text("updated_by_account_id")
      .notNull()
      .references(() => accounts.id),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.profileId, table.revisionId],
      foreignColumns: [agentProfileRevisions.profile_id, agentProfileRevisions.id],
    }),
    uniqueIndex("agent_task_roles_agent_slug_unique").on(table.agentId, table.slug),
    index("agent_task_roles_agent_sort_idx").on(table.agentId, table.sortOrder, table.createdAt),
    check("agent_task_roles_enabled_bool", sql`${table.enabled} IN (0, 1)`),
  ],
);

export const agentTaskDefaultModels = sqliteTable(
  "agent_task_default_models",
  {
    agentId: text("agent_id")
      .primaryKey()
      .references(() => lunaAgents.id, { onDelete: "cascade" }),
    mode: text("mode", { enum: ["inherit", "fixed"] }).notNull(),
    profileId: text("profile_id").references(() => agentProfiles.id),
    revisionId: text("revision_id"),
    updatedByAccountId: text("updated_by_account_id")
      .notNull()
      .references(() => accounts.id),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.profileId, table.revisionId],
      foreignColumns: [agentProfileRevisions.profile_id, agentProfileRevisions.id],
    }),
    check(
      "agent_task_default_model_mode",
      sql`(${table.mode} = 'inherit' AND ${table.profileId} IS NULL AND ${table.revisionId} IS NULL) OR (${table.mode} = 'fixed' AND ${table.profileId} IS NOT NULL AND ${table.revisionId} IS NOT NULL)`,
    ),
  ],
);
