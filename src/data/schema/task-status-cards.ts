import { sql } from "drizzle-orm";
import {
  index,
  integer,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

/**
 * Drizzle table definition for Task-scoped status cards.
 *
 * Each `(task_id, subscription_id)` holds at most one `active` status card at a time.
 * By default (when `sendOnQuietRuns` is false), subsequent Runs of the same Task reuse
 * the active card; when `sendOnQuietRuns` is true, each Run closes the prior card and
 * opens a fresh one. `task_status_cards` is the sole status-card persistence model.
 */
export const taskStatusCards = sqliteTable(
  "task_status_cards",
  {
    id: text("id").primaryKey(),
    task_id: text("task_id").notNull(),
    subscription_id: text("subscription_id").notNull(),
    session_id: text("session_id").notNull(),
    channel_type: text("channel_type").notNull(),
    channel_id: text("channel_id").notNull(),
    group_id: text("group_id"),
    thread_key: text("thread_key"),
    root_message_key: text("root_message_key"),
    surface_key: text("surface_key"),
    status_card_style: text("status_card_style", { enum: ["native"] }).notNull().default("native"),
    status_message_id: text("status_message_id"),
    current_run_id: text("current_run_id").notNull(),
    current_run_index: integer("current_run_index").notNull(),
    state: text("state").notNull(),
    created_at: integer("created_at").notNull(),
    updated_at: integer("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("task_status_cards_active_subscription_unique")
      .on(table.task_id, table.subscription_id)
      .where(sql`${table.state} = 'active'`),
    uniqueIndex("task_status_cards_channel_message_unique")
      .on(table.channel_type, table.channel_id, table.status_message_id)
      .where(sql`${table.status_message_id} IS NOT NULL`),
    index("task_status_cards_task_idx").on(table.task_id),
    index("task_status_cards_run_idx").on(table.current_run_id),
    index("task_status_cards_subscription_idx").on(table.subscription_id),
  ],
);
