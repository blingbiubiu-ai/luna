import {integer,real,sqliteTable,text} from "drizzle-orm/sqlite-core";
import {accounts} from "./accounts";
import {lunaAgents} from "./luna-agents";

/** Preset container sizes maintained by platform administrators. */
export const hostedSpecs=sqliteTable("hosted_specs",{
 id:text("id").primaryKey(),
 name:text("name").notNull(),
 cpus:real("cpus").notNull(),
 memoryMib:integer("memory_mib").notNull(),
 diskGib:integer("disk_gib").notNull(),
 systemDiskGib:integer("system_disk_gib").notNull().default(10),
 status:text("status",{enum:["active","disabled"]}).notNull(),
 createdByAccountId:text("created_by_account_id").notNull().references(()=>accounts.id),
 createdAt:integer("created_at").notNull(),
 updatedAt:integer("updated_at").notNull(),
});

/** Workers the platform runs for hosted instances, with the capacity it may allocate on each. */
export const hostedWorkers=sqliteTable("hosted_workers",{
 workerId:text("worker_id").primaryKey(),
 cpus:real("cpus").notNull(),
 memoryMib:integer("memory_mib").notNull(),
 diskGib:integer("disk_gib").notNull(),
 systemDiskGib:integer("system_disk_gib").notNull().default(10),
 accepting:integer("accepting",{mode:"boolean"}).notNull().default(true),
 updatedByAccountId:text("updated_by_account_id").notNull().references(()=>accounts.id),
 updatedAt:integer("updated_at").notNull(),
});

export type HostedInstanceStatus="pending"|"active"|"releasing"|"released"|"rejected";
/** One hosted container of one Shadow; capacity is held while active or releasing. */
export const hostedInstances=sqliteTable("hosted_instances",{
 id:text("id").primaryKey(),
 agentId:text("agent_id").notNull().references(()=>lunaAgents.id),
 shadowId:text("shadow_id").notNull(),
 specId:text("spec_id").notNull().references(()=>hostedSpecs.id),
 workerId:text("worker_id").references(()=>hostedWorkers.workerId),
 rootAllowed:integer("root_allowed",{mode:"boolean"}).notNull().default(false),
 status:text("status").$type<HostedInstanceStatus>().notNull(),
 requestedByAccountId:text("requested_by_account_id").notNull().references(()=>accounts.id),
 decidedByAccountId:text("decided_by_account_id").references(()=>accounts.id),
 createdAt:integer("created_at").notNull(),
 updatedAt:integer("updated_at").notNull(),
});
