import { sql } from "drizzle-orm";
import { check, foreignKey, index, integer, real, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { accounts } from "./accounts";
import { agentShadows, lunaAgents } from "./luna-agents";
import { teams } from "./teams";

export type WorkerManagerKind = "account" | "platform" | "team";
export type PlacementStatus = "pending" | "active" | "releasing" | "released" | "rejected";

/** Unified Workers table: personal (account-managed) and platform-managed Workers. */
export const workers = sqliteTable("workers", {
  workerId: text("worker_id").primaryKey(),
  managerKind: text("manager_kind", { enum: ["account", "platform", "team"] }).notNull(),
  managerAccountId: text("manager_account_id").references(() => accounts.id),
  managerTeamId: text("manager_team_id").references(() => teams.id),
  paused: integer("paused", { mode: "boolean" }).notNull().default(false),
  cpus: real("cpus"),
  memoryMib: integer("memory_mib"),
  diskGib: integer("disk_gib"),
  updatedByAccountId: text("updated_by_account_id").notNull().references(() => accounts.id),
  updatedAt: integer("updated_at").notNull(),
}, table => [
  index("workers_manager").on(table.managerKind, table.managerAccountId),
  check("workers_manager_account_check", sql`(${table.managerKind}='account') = (${table.managerAccountId} IS NOT NULL)`),
  check("workers_manager_team_check", sql`(${table.managerKind}='team') = (${table.managerTeamId} IS NOT NULL)`),
  check("workers_capacity_all_or_none", sql`(${table.cpus} IS NULL) = (${table.memoryMib} IS NULL) AND (${table.cpus} IS NULL) = (${table.diskGib} IS NULL)`),
]);

/** Platform-maintained container size catalog; readable by all logged-in users. */
export const workerSpecs = sqliteTable("worker_specs", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  cpus: real("cpus").notNull(),
  memoryMib: integer("memory_mib").notNull(),
  diskGib: integer("disk_gib").notNull(),
  systemDiskGib: integer("system_disk_gib").notNull().default(10),
  maxInstances: integer("max_instances"),
  status: text("status", { enum: ["active", "disabled"] }).notNull(),
  createdByAccountId: text("created_by_account_id").notNull().references(() => accounts.id),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

/** Unified Shadow placement records for both account-managed and platform-managed Workers. */
export const shadowPlacements = sqliteTable("shadow_placements", {
  id: text("id").primaryKey(),
  agentId: text("agent_id").notNull().references(() => lunaAgents.id),
  shadowId: text("shadow_id").notNull(),
  managerKind: text("manager_kind", { enum: ["account", "platform", "team"] }).notNull(),
  workerId: text("worker_id").references(() => workers.workerId, { onDelete: "set null" }),
  specId: text("spec_id").references(() => workerSpecs.id),
  cpus: real("cpus"),
  memoryMib: integer("memory_mib"),
  dataDiskGib: integer("data_disk_gib"),
  systemDiskGib: integer("system_disk_gib"),
  reserved: integer("reserved", { mode: "boolean" }).notNull().default(false),
  rootAllowed: integer("root_allowed", { mode: "boolean" }).notNull().default(false),
  status: text("status").$type<PlacementStatus>().notNull(),
  requestedByAccountId: text("requested_by_account_id").notNull().references(() => accounts.id),
  decidedByAccountId: text("decided_by_account_id").references(() => accounts.id),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
}, table => [
  foreignKey({ columns: [table.agentId, table.shadowId], foreignColumns: [agentShadows.agentId, agentShadows.id] }),
  uniqueIndex("shadow_placements_open").on(table.shadowId).where(sql`${table.status} IN ('pending','active','releasing')`),
  index("shadow_placements_worker").on(table.workerId, table.status),
  check("shadow_placements_reserved_check", sql`${table.reserved} = 0 OR (${table.workerId} IS NOT NULL AND ${table.cpus} IS NOT NULL)`),
]);
