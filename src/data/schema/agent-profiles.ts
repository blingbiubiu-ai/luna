import {lunaAgents} from "./luna-agents";
import {accounts} from "./accounts";
import {teams} from "./teams";
import {sql} from "drizzle-orm";
import { foreignKey, index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

/**
 * Model profile libraries. A profile without `team_id` belongs to the account's personal library
 * and serves that account's personal Agents; a profile with `team_id` belongs to the team's
 * library and serves the team's Agents, and `account_id` then records the account that created it.
 */
export const agentProfiles = sqliteTable(
  "agent_profiles",
  {
    id: text("id").primaryKey(),
    account_id: text("account_id").notNull().references(() => accounts.id),
    team_id: text("team_id").references(() => teams.id),
    name: text("name").notNull(),
    agent_type: text("agent_type").notNull(),
    deleted_at: integer("deleted_at"),
    created_by_account_id: text("created_by_account_id"),
    created_at: integer("created_at").notNull(),
    updated_at: integer("updated_at").notNull(),
  },
  (table) => [
    index("agent_profiles_account_idx").on(table.account_id),
    uniqueIndex("agent_profiles_type_name_unique").on(
      table.account_id,
      table.agent_type,
      table.name,
    ).where(sql`${table.team_id} IS NULL`),
    uniqueIndex("agent_profiles_team_type_name_unique").on(
      table.team_id,
      table.agent_type,
      table.name,
    ).where(sql`${table.team_id} IS NOT NULL`),
    index("agent_profiles_team_idx").on(table.team_id),
  ],
);

export const agentProfileRevisions = sqliteTable(
  "agent_profile_revisions",
  {
    id: text("id").primaryKey(),
    profile_id: text("profile_id").notNull(),
    revision_number: integer("revision_number").notNull(),
    model: text("model").notNull(),
    execution_driver: text("execution_driver").notNull().default("stdio"),
    resume_on_model_change: integer("resume_on_model_change", {
      mode: "boolean",
    }).notNull().default(true),
    env_json: text("env_json").notNull().default("{}"),
    config_files_json: text("config_files_json"),
    model_provider_json: text("model_provider_json"),
    config_fingerprint: text("config_fingerprint").notNull(),
    validation_state: text("validation_state").notNull().default("draft"),
    validation_result_json: text("validation_result_json"),
    validated_at: integer("validated_at"),
    created_by_account_id: text("created_by_account_id"),
    created_at: integer("created_at").notNull(),
  },
  (table) => [
    uniqueIndex("agent_profile_revisions_profile_id").on(table.profile_id, table.id),
    uniqueIndex("agent_profile_revisions_profile_number_unique").on(
      table.profile_id,
      table.revision_number,
    ),
  ],
);

export const agentProfileSecrets = sqliteTable(
  "agent_profile_secrets",
  {
    revision_id: text("revision_id").notNull(),
    env_key: text("env_key").notNull(),
    ciphertext: text("ciphertext").notNull(),
    nonce: text("nonce").notNull(),
    auth_tag: text("auth_tag").notNull(),
    algorithm: text("algorithm").notNull(),
    key_version: integer("key_version").notNull(),
    credential_identity: text("credential_identity").notNull(),
    updated_by_account_id: text("updated_by_account_id"),
    updated_at: integer("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("agent_profile_secrets_revision_key_unique").on(
      table.revision_id,
      table.env_key,
    ),
  ],
);

export const activeAgentConfig = sqliteTable("active_agent_config", {
  agent_id: text("agent_id").primaryKey().references(() => lunaAgents.id),
  agent_type: text("agent_type").notNull(),
  profile_id: text("profile_id").notNull().references(() => agentProfiles.id),
  revision_id: text("revision_id").notNull(),
  activation_sequence: integer("activation_sequence").notNull(),
  activated_by_account_id: text("activated_by_account_id"),
  activated_at: integer("activated_at").notNull(),
}, (table) => [
  foreignKey({columns:[table.profile_id,table.revision_id],foreignColumns:[agentProfileRevisions.profile_id,agentProfileRevisions.id]}),
]);

/**
 * Space-level default model for a personal account (`owner_key = account_id`) or team
 * (`owner_key = "team:" + team_id`). Agents without an explicit `active_agent_config` override
 * inherit their owning space's default model.
 */
export const spaceDefaultModels = sqliteTable("space_default_models", {
  owner_key: text("owner_key").primaryKey(),
  account_id: text("account_id").references(() => accounts.id),
  team_id: text("team_id").references(() => teams.id),
  agent_type: text("agent_type").notNull(),
  profile_id: text("profile_id").notNull().references(() => agentProfiles.id),
  revision_id: text("revision_id").notNull(),
  activation_sequence: integer("activation_sequence").notNull(),
  activated_by_account_id: text("activated_by_account_id"),
  activated_at: integer("activated_at").notNull(),
}, (table) => [
  foreignKey({columns:[table.profile_id,table.revision_id],foreignColumns:[agentProfileRevisions.profile_id,agentProfileRevisions.id]}),
]);
