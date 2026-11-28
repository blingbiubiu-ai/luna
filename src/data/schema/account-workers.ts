import {integer,primaryKey,sqliteTable,text} from "drizzle-orm/sqlite-core";
import {accounts} from "./accounts";

/** Workers bound to an account serve all of its Agents. Worker IDs refer to the independently owned Runtime registry. */
export const accountWorkers=sqliteTable("account_workers",{
 accountId:text("account_id").notNull().references(()=>accounts.id),
 workerId:text("worker_id").notNull(),
 paused:integer("paused",{mode:"boolean"}).notNull().default(false),
 updatedByAccountId:text("updated_by_account_id").notNull().references(()=>accounts.id),
 updatedAt:integer("updated_at").notNull(),
},t=>[primaryKey({columns:[t.accountId,t.workerId]})]);
