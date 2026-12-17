import { and, desc, eq } from "drizzle-orm";

import type { DrizzleDB } from "@/data";
import { taskStatusCards } from "@/data/schema";
import { createId } from "@/shared";

export type TaskStatusCardState = "active" | "terminal";

export interface TaskStatusCard {
  readonly id: string;
  readonly taskId: string;
  readonly taskRunId: string;
  readonly runIndex: number;
  readonly subscriptionId: string;
  readonly sessionId: string;
  readonly channelType: string;
  readonly channelId: string;
  readonly groupId: string | null;
  readonly threadKey: string | null;
  readonly rootMessageKey: string | null;
  readonly surfaceKey: string | null;
  readonly statusCardStyle: "native";
  readonly statusMessageId: string | null;
  readonly state: TaskStatusCardState;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface ResolveTaskStatusCardInput {
  readonly statusCardStyle?: "native";
  readonly taskId: string;
  readonly taskRunId: string;
  readonly runIndex: number;
  readonly subscriptionId: string;
  readonly sessionId: string;
  readonly channelType: string;
  readonly channelId: string;
  readonly groupId?: string | null;
  readonly threadKey?: string | null;
  readonly rootMessageKey?: string | null;
  readonly surfaceKey?: string | null;
}

export interface FindTaskStatusCardByMessageInput {
  readonly channelType: string;
  readonly channelId: string;
  readonly statusMessageId: string;
}

/**
 * Persists and reads Task-scoped status cards (`task_status_cards`).
 * At most one `active` card exists per `(task_id, subscription_id)`.
 */
export class TaskStatusCardStore {
  constructor(private readonly _db: DrizzleDB) {}

  findActiveForSubscription(taskId: string, subscriptionId: string): TaskStatusCard | undefined {
    const row = this._db
      .select()
      .from(taskStatusCards)
      .where(
        and(
          eq(taskStatusCards.task_id, taskId),
          eq(taskStatusCards.subscription_id, subscriptionId),
          eq(taskStatusCards.state, "active"),
        ),
      )
      .get();
    return row ? _toTaskStatusCard(row) : undefined;
  }

  findLatestForSubscription(taskId: string, subscriptionId: string): TaskStatusCard | undefined {
    const active = this.findActiveForSubscription(taskId, subscriptionId);
    if (active) return active;
    const row = this._db
      .select()
      .from(taskStatusCards)
      .where(
        and(
          eq(taskStatusCards.task_id, taskId),
          eq(taskStatusCards.subscription_id, subscriptionId),
        ),
      )
      .orderBy(desc(taskStatusCards.updated_at), desc(taskStatusCards.created_at))
      .get();
    return row ? _toTaskStatusCard(row) : undefined;
  }

  /**
   * Returns the active card for `(taskId, subscriptionId)` (updating its `current_run_id`
   * if needed), or creates a fresh `active` card if none exists.
   */
  resolveActiveForSubscription(input: ResolveTaskStatusCardInput): TaskStatusCard {
    const existing = this.findActiveForSubscription(input.taskId, input.subscriptionId);
    if (existing) {
      if (existing.taskRunId !== input.taskRunId || existing.runIndex !== input.runIndex) {
        return this.attachRun(existing.id, input.taskRunId, input.runIndex);
      }
      return existing;
    }

    const now = Date.now();
    const row: typeof taskStatusCards.$inferInsert = {
      id: createId("task_status_card"),
      task_id: input.taskId,
      subscription_id: input.subscriptionId,
      session_id: input.sessionId,
      channel_type: input.channelType,
      channel_id: input.channelId,
      group_id: input.groupId ?? null,
      thread_key: input.threadKey ?? null,
      root_message_key: input.rootMessageKey ?? null,
      surface_key: input.surfaceKey ?? null,
      status_card_style: input.statusCardStyle ?? "native",
      status_message_id: null,
      current_run_id: input.taskRunId,
      current_run_index: input.runIndex,
      state: "active",
      created_at: now,
      updated_at: now,
    };
    this._db.insert(taskStatusCards).values(row).run();
    return _toTaskStatusCard(row as typeof taskStatusCards.$inferSelect);
  }

  listActiveForTask(taskId: string): TaskStatusCard[] {
    return this._db
      .select()
      .from(taskStatusCards)
      .where(and(eq(taskStatusCards.task_id, taskId), eq(taskStatusCards.state, "active")))
      .all()
      .map(_toTaskStatusCard);
  }

  listActiveForTaskSession(taskId: string, sessionId: string): TaskStatusCard[] {
    return this._db
      .select()
      .from(taskStatusCards)
      .where(
        and(
          eq(taskStatusCards.task_id, taskId),
          eq(taskStatusCards.session_id, sessionId),
          eq(taskStatusCards.state, "active"),
        ),
      )
      .all()
      .map(_toTaskStatusCard);
  }

  listForRun(taskRunId: string): TaskStatusCard[] {
    return this._db
      .select()
      .from(taskStatusCards)
      .where(eq(taskStatusCards.current_run_id, taskRunId))
      .all()
      .map(_toTaskStatusCard);
  }

  listForTask(taskId: string): TaskStatusCard[] {
    return this._db
      .select()
      .from(taskStatusCards)
      .where(eq(taskStatusCards.task_id, taskId))
      .orderBy(desc(taskStatusCards.created_at))
      .all()
      .map(_toTaskStatusCard);
  }

  getById(id: string): TaskStatusCard | undefined {
    const row = this._db
      .select()
      .from(taskStatusCards)
      .where(eq(taskStatusCards.id, id))
      .get();
    return row ? _toTaskStatusCard(row) : undefined;
  }

  requireById(id: string): TaskStatusCard {
    const found = this.getById(id);
    if (!found) {
      throw new Error(`Task status card not found: ${id}`);
    }
    return found;
  }

  attachRun(id: string, taskRunId: string, runIndex: number): TaskStatusCard {
    const now = Date.now();
    this._db
      .update(taskStatusCards)
      .set({
        current_run_id: taskRunId,
        current_run_index: runIndex,
        updated_at: now,
      })
      .where(eq(taskStatusCards.id, id))
      .run();
    return this.requireById(id);
  }

  setStatusMessageId(id: string, statusMessageId: string): TaskStatusCard {
    const now = Date.now();
    this._db
      .update(taskStatusCards)
      .set({
        status_message_id: statusMessageId,
        updated_at: now,
      })
      .where(eq(taskStatusCards.id, id))
      .run();
    return this.requireById(id);
  }

  markTerminal(id: string): TaskStatusCard {
    const now = Date.now();
    this._db
      .update(taskStatusCards)
      .set({
        state: "terminal",
        updated_at: now,
      })
      .where(eq(taskStatusCards.id, id))
      .run();
    return this.requireById(id);
  }

  findByStatusMessage(input: FindTaskStatusCardByMessageInput): TaskStatusCard | undefined {
    const row = this._db
      .select()
      .from(taskStatusCards)
      .where(
        and(
          eq(taskStatusCards.channel_type, input.channelType),
          eq(taskStatusCards.channel_id, input.channelId),
          eq(taskStatusCards.status_message_id, input.statusMessageId),
        ),
      )
      .get();
    return row ? _toTaskStatusCard(row) : undefined;
  }
}

function _toTaskStatusCard(row: typeof taskStatusCards.$inferSelect): TaskStatusCard {
  return {
    id: row.id,
    taskId: row.task_id,
    taskRunId: row.current_run_id,
    runIndex: row.current_run_index,
    subscriptionId: row.subscription_id,
    sessionId: row.session_id,
    channelType: row.channel_type,
    channelId: row.channel_id,
    groupId: row.group_id,
    threadKey: row.thread_key,
    rootMessageKey: row.root_message_key,
    surfaceKey: row.surface_key,
    statusCardStyle: row.status_card_style,
    statusMessageId: row.status_message_id,
    state: row.state as TaskStatusCardState,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
