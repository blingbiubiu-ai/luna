import { and, asc, eq, isNull } from "drizzle-orm";

import { createLogger } from "@/shared";
import type { DrizzleDB } from "@/data";
import {
  notificationAttempts,
  taskRuns,
  taskStatusCards,
} from "@/data/schema";
import type { ReplyChannel } from "@/channels/outbound";

import {
  TaskStatusCardStore,
  type TaskStatusCard,
} from "./task-status-card-store";
import { TaskRunNotificationService } from "./task-run-notification-service";

const logger = createLogger("task-run-notification-recovery");

export interface TaskRunNotificationRecoveryOptions {
  readonly db: DrizzleDB;
  readonly channelForNotification: (
    notification: TaskStatusCard,
  ) => ReplyChannel | undefined;
}

/**
 * Recovers task status-card state after process restart.
 */
export class TaskRunNotificationRecovery {
  private readonly _store: TaskStatusCardStore;
  private readonly _service: TaskRunNotificationService;

  constructor(private readonly _options: TaskRunNotificationRecoveryOptions) {
    this._store = new TaskStatusCardStore(_options.db);
    this._service = new TaskRunNotificationService(_options);
  }

  async recoverPending(): Promise<number> {
    let recovered = 0;
    recovered += this._backfillSentCreates();
    recovered += await this._retryUnsentCreates();
    recovered += await this._recoverTerminalUpdates();
    return recovered;
  }

  private _backfillSentCreates(): number {
    const rows = this._options.db
      .select()
      .from(taskStatusCards)
      .where(isNull(taskStatusCards.status_message_id))
      .orderBy(asc(taskStatusCards.created_at), asc(taskStatusCards.id))
      .all();
    let count = 0;
    for (const row of rows) {
      const attempt = this._options.db
        .select()
        .from(notificationAttempts)
        .where(
          eq(
            notificationAttempts.idempotency_key,
            JSON.stringify([
              "task-run-notification",
              row.current_run_id,
              row.subscription_id,
              "create_status_card",
            ]),
          ),
        )
        .get();
      if (
        attempt?.status !== "sent" ||
        attempt.outbound_id === null
      ) {
        continue;
      }
      this._store.setStatusMessageId(row.id, attempt.outbound_id);
      count += 1;
    }
    return count;
  }

  private async _retryUnsentCreates(): Promise<number> {
    const rows = this._options.db
      .select({
        notificationId: taskStatusCards.id,
        taskId: taskStatusCards.task_id,
        runId: taskRuns.id,
        runReason: taskRuns.reason,
        sourceMessageId: taskRuns.source_message_id,
      })
      .from(taskStatusCards)
      .innerJoin(taskRuns, eq(taskRuns.id, taskStatusCards.current_run_id))
      .where(and(isNull(taskStatusCards.status_message_id), eq(taskStatusCards.state, "active")))
      .orderBy(asc(taskStatusCards.created_at), asc(taskStatusCards.id))
      .all();

    let count = 0;
    for (const row of rows) {
      try {
        await this._service.onRunCreated({
          taskId: row.taskId,
          taskRunId: row.runId,
          ...(row.sourceMessageId !== null
            ? { sourceMessageId: row.sourceMessageId }
            : {}),
          reason: row.runReason,
        });
        const recovered = this._store.requireById(row.notificationId);
        if (recovered.statusMessageId !== null) {
          count += 1;
        }
      } catch (err) {
        logger.warn({ err, notificationId: row.notificationId }, "Status card creation remains pending recovery");
      }
    }
    return count;
  }

  private async _recoverTerminalUpdates(): Promise<number> {
    const rows = this._options.db
      .select({
        notificationId: taskStatusCards.id,
        runId: taskRuns.id,
        status: taskRuns.status,
        error: taskRuns.error,
      })
      .from(taskStatusCards)
      .innerJoin(taskRuns, eq(taskRuns.id, taskStatusCards.current_run_id))
      .where(eq(taskStatusCards.state, "active"))
      .orderBy(asc(taskStatusCards.created_at), asc(taskStatusCards.id))
      .all();

    let count = 0;
    for (const row of rows) {
      try {
        if (row.status === "completed") {
          await this._service.onRunCompleted({ taskRunId: row.runId });
          count += 1;
        } else if (row.status === "failed") {
          await this._service.onRunFailed({
            taskRunId: row.runId,
            error: row.error ?? "Recovered failed Task Run.",
          });
          count += 1;
        } else if (row.status === "cancelled") {
          await this._service.onRunCancelled({
            taskRunId: row.runId,
            reason: "Recovered cancelled Task Run.",
          });
          count += 1;
        }
      } catch (err) {
        logger.warn({ err, notificationId: row.notificationId }, "Status card update remains pending recovery");
      }
    }
    return count;
  }
}
