import type { NativeProgressEntry } from "@/channels/outbound";

import { createHash } from "node:crypto";
import { AgentSettingsStore } from "@/agents/agent-settings-store";
import { SessionDispatcher } from "@/sessions/session-dispatcher";
import { GatewayError } from "@/server/gateway-error";
import type { OperationResult } from "@/runners/operation-contract";
import { SessionStore } from "@/sessions/session-store";
import { and, desc, eq } from "drizzle-orm";
import type { TaskStatusCardStepEvent } from "@/messaging/notifications/task-status-card-updater";

import type { NormalizedInboundMessage } from "@/channels";
import { lookupChannelSurfaceKind } from "@/channels/directory-store";
import type { DrizzleDB } from "@/data";
import {
  messages,
  runnerOperations,
  taskRuns,
  taskStatusCards,
  taskSubscriptions,
  tasks,
} from "@/data/schema";
import { NotificationAttemptStore } from "@/messaging/notifications/notification-attempt-store";
import { persistTaskStatusCardMessage } from "@/messaging/notifications/status-card-message-store";
import { TaskStatusCardUpdater } from "@/messaging/notifications/task-status-card-updater";
import type { TaskResultForMainRunner } from "@/main-runner/types";
import { TaskProgressStore } from "@/timeline/task-progress-store";
import { progressEntry } from "@/messaging/notifications/progress-update";
import type { ReplyChannel } from "@/channels/outbound";

import {
  TaskStatusCardStore,
  type TaskStatusCard,
} from "./task-status-card-store";
import type { TaskSubscription } from "./types";

export interface TaskRunNotificationServiceOptions {
  readonly db: DrizzleDB;
  readonly channelForNotification: (
    notification: TaskStatusCard,
  ) => ReplyChannel | undefined;
}

export interface OnTaskRunCreatedInput {
  readonly taskId: string;
  readonly taskRunId: string;
  readonly sourceMessageId?: string;
  readonly reason: "initial" | "restart" | string;
}

export interface OnTaskRunCancelledInput {
  readonly taskRunId: string;
  readonly cancelledByRunId?: string;
  readonly reason: string;
}

export interface OnTaskRunCompletedInput {
  readonly taskRunId: string;
  readonly result?: TaskRunNotificationResult;
}

export interface OnTaskRunProgressInput {
  readonly taskRunId: string;
  readonly events?: readonly TaskStatusCardStepEvent[];
  readonly nativeProgress?: readonly NativeProgressEntry[];
}

export interface OnTaskRunFailedInput {
  readonly taskRunId: string;
  readonly error: string;
}

export interface OnTaskRunWaitingInput {
  readonly taskRunId: string;
  readonly reason: string;
}

export interface OnTaskTransferredInput {
  readonly taskId: string;
  readonly previousSessionId?: string;
  readonly targetSessionId: string;
  readonly shouldSendCard: boolean;
}

export type TaskRunNotificationResult =
  Partial<TaskResultForMainRunner> &
  Pick<TaskResultForMainRunner, "taskId" | "title" | "summary" | "status">;

const ROLLOVER_ERROR_RE =
  /COT already in terminal state|Native progress receipt unavailable|Native progress delivery outcome is unknown|Feishu native progress rejected/i;

function isCardRolloverError(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error ?? "");
  return ROLLOVER_ERROR_RE.test(text);
}

/**
 * Owns Task status-card lifecycle backed by `task_status_cards`.
 *
 * - Default mode (`sendOnQuietRuns === false`): 1 active card per `(task_id, subscription_id)`,
 *   reused across multiple Runs (staying `active` while `waiting`), with automatic rollover to a
 *   fresh card if the upstream COT expires or rejects updates.
 * - Per-run mode (`sendOnQuietRuns === true`): each Run gets its own card and closes on `waiting`.
 * - On `task.transfer`: cancels any active card in the previous session and opens a fresh one in
 *   the target session when progress display is enabled.
 */
const cardLanes = new WeakMap<DrizzleDB, SessionDispatcher>();

export class TaskRunNotificationService {
  private readonly _cards: TaskStatusCardStore;
  private readonly _attempts: NotificationAttemptStore;
  private readonly _initialized = new Set<string>();

  constructor(private readonly _options: TaskRunNotificationServiceOptions) {
    this._cards = new TaskStatusCardStore(_options.db);
    this._attempts = new NotificationAttemptStore(_options.db);
  }

  private _isPerRunCardMode(task: { readonly agent_id: string | null }): boolean {
    if (!task.agent_id) return false;
    return Boolean(
      new AgentSettingsStore(this._options.db).get(task.agent_id).main.taskProgressCard.sendOnQuietRuns,
    );
  }

  async onRunCreated(input: OnTaskRunCreatedInput): Promise<void> {
    return this._serialize(input.taskId, () => this._onRunCreated(input));
  }

  private async _onRunCreated(input: OnTaskRunCreatedInput): Promise<void> {
    const task = this._requireTask(input.taskId);
    const run = this._requireRun(input.taskRunId);
    const perRunMode = this._isPerRunCardMode(task);
    const isQuiet = (run.input_snapshot as { quiet?: unknown } | null | undefined)?.quiet === true;
    const subscriptions = this._subscriptionsForTask(input.taskId);

    for (const subscription of subscriptions) {
      const existing = this._cards.findActiveForSubscription(task.id, subscription.id);

      if (!perRunMode) {
        if (existing && existing.statusMessageId !== null) {
          const reused =
            existing.taskRunId === run.id && existing.runIndex === run.run_index
              ? existing
              : this._cards.attachRun(existing.id, run.id, run.run_index);
          const updated = await this._resumeCardInPlace(reused, task, run, subscription, input.sourceMessageId);
          if (updated) continue;
          // Rollover: upstream card is terminal/expired; close record and create a fresh card below.
          this._cards.markTerminal(reused.id);
          this._initialized.delete(reused.id);
        } else if (!existing && isQuiet) {
          // A quiet-created background check with no existing card skips creating one when sendOnQuietRuns is off.
          continue;
        }
      } else if (existing && existing.taskRunId !== run.id) {
        this._cards.markTerminal(existing.id);
        this._initialized.delete(existing.id);
      }

      const card = this._cards.resolveActiveForSubscription({
        taskId: input.taskId,
        taskRunId: run.id,
        runIndex: run.run_index,
        subscriptionId: subscription.id,
        statusCardStyle: "native",
        sessionId: subscription.session_id,
        channelType: subscription.channel_type,
        channelId: subscription.channel_id,
        groupId: subscription.group_id,
        threadKey: subscription.thread_key,
        rootMessageKey: subscription.root_message_key,
        surfaceKey: subscription.surface_key,
      });
      if (card.statusMessageId !== null) {
        continue;
      }
      await this._createFreshCard(card, task, run, subscription, input.sourceMessageId, "running");
    }
  }

  private async _resumeCardInPlace(
    card: TaskStatusCard,
    task: ReturnType<TaskRunNotificationService["_requireTask"]>,
    run: ReturnType<TaskRunNotificationService["_requireRun"]>,
    subscription: TaskSubscription,
    sourceMessageId: string | undefined,
  ): Promise<boolean> {
    const channel = this._options.channelForNotification(card);
    if (channel === undefined || card.statusMessageId === null) {
      return true;
    }
    const inbound = this._syntheticInbound(card, sourceMessageId ?? run.source_message_id ?? undefined);
    const attempt = this._attempts.resolve({
      idempotencyKey: JSON.stringify([
        "task-run-notification",
        run.id,
        subscription.id,
        "resume_status_card",
        card.statusMessageId,
      ]),
      taskId: task.id,
      subscriptionId: subscription.id,
      messageId: sourceMessageId ?? run.id,
      action: "update_status_card_progress",
    });
    if (attempt.status === "sent") {
      return true;
    }
    const now = Date.now();
    try {
      new SessionStore(this._options.db).requireReplyUserId(card.sessionId);
      const outbound = await channel.send(inbound, {
        replyMode: "update_status_card",
        targetMessageId: card.statusMessageId,
        sessionId: card.sessionId,
        idempotencyKey: attempt.idempotency_key,
        statusCardStyle: card.statusCardStyle,
        statusCardState: "active",
        statusCard: {
          taskId: task.id,
          title: task.title,
          ...(task.summary !== null ? { summary: task.summary } : {}),
          status: "running",
        },
        progressUpdate: {
          streamKey: `task:${run.id}`,
          mode: "delta",
          position: now,
          entries: [
            {
              id: `resume:${run.id}`,
              kind: "text",
              text: `第 ${run.run_index} 轮继续执行`,
              createdAt: now,
              updatedAt: now,
            },
          ],
        },
        content: "",
      });
      this._initialized.add(card.id);
      this._attempts.markSent(attempt.id, outbound.id);
      persistTaskStatusCardMessage({
        db: this._options.db,
        sessionId: card.sessionId,
        taskId: task.id,
        taskRunId: run.id,
        runIndex: run.run_index,
        notificationId: card.id,
        inbound,
        subscription,
        taskTitle: task.title,
        taskSummary: task.summary,
        taskStatus: "running",
        outbound,
      });
      return true;
    } catch (error) {
      if (isCardRolloverError(error)) {
        return false;
      }
      throw error;
    }
  }

  private async _createFreshCard(
    card: TaskStatusCard,
    task: ReturnType<TaskRunNotificationService["_requireTask"]>,
    run: ReturnType<TaskRunNotificationService["_requireRun"]>,
    subscription: TaskSubscription,
    sourceMessageId: string | undefined,
    initialStatus: "running" | "waiting",
    initialContent = "",
  ): Promise<void> {
    const channel = this._options.channelForNotification(card);
    if (channel === undefined) {
      return;
    }
    const inbound = this._syntheticInbound(card, sourceMessageId ?? run.source_message_id ?? undefined);
    const attempt = this._attempts.resolve({
      idempotencyKey: JSON.stringify([
        "task-run-notification",
        run.id,
        subscription.id,
        "create_status_card",
        ...(card.id ? [card.id] : []),
      ]),
      taskId: task.id,
      subscriptionId: subscription.id,
      messageId: sourceMessageId ?? run.id,
      action: "create_status_card",
    });
    // Also check legacy key without card.id for recovery compatibility.
    const legacyAttempt = attempt.status === "sent"
      ? attempt
      : this._attempts.resolve({
          idempotencyKey: JSON.stringify([
            "task-run-notification",
            run.id,
            subscription.id,
            "create_status_card",
          ]),
          taskId: task.id,
          subscriptionId: subscription.id,
          messageId: sourceMessageId ?? run.id,
          action: "create_status_card",
        });
    if (legacyAttempt.status === "sent" && legacyAttempt.outbound_id !== null) {
      this._cards.setStatusMessageId(card.id, legacyAttempt.outbound_id);
      return;
    }

    new SessionStore(this._options.db).requireReplyUserId(card.sessionId);
    const outbound = await channel.send(inbound, {
      replyMode: subscription.thread_key ? "reply_in_thread" : "channel_message",
      targetMessageId: inbound.thread?.rootMessageExternalId ?? inbound.id,
      sessionId: card.sessionId,
      idempotencyKey: legacyAttempt.idempotency_key,
      statusCardStyle: card.statusCardStyle,
      statusCardState: "active",
      content: initialContent,
      statusCard: {
        taskId: task.id,
        title: task.title,
        ...(task.summary ? { summary: task.summary } : {}),
        status: initialStatus,
      },
      progressUpdate: new TaskProgressStore(this._options.db).snapshot(task.id, run.id),
    });
    this._initialized.add(card.id);
    this._attempts.markSent(legacyAttempt.id, outbound.id);
    const saved = this._cards.setStatusMessageId(card.id, outbound.id);
    persistTaskStatusCardMessage({
      db: this._options.db,
      sessionId: subscription.session_id,
      taskId: task.id,
      taskRunId: run.id,
      runIndex: run.run_index,
      notificationId: saved.id,
      inbound,
      subscription,
      taskTitle: task.title,
      taskSummary: task.summary,
      taskStatus: initialStatus,
      outbound,
    });
  }

  async onTaskTransferred(input: OnTaskTransferredInput): Promise<void> {
    return this._serialize(input.taskId, () => this._onTaskTransferred(input));
  }

  private async _onTaskTransferred(input: OnTaskTransferredInput): Promise<void> {
    const task = this._requireTask(input.taskId);
    const latestRun = this._options.db
      .select()
      .from(taskRuns)
      .where(eq(taskRuns.task_id, task.id))
      .orderBy(desc(taskRuns.run_index))
      .get();

    let hadActiveCard = false;
    if (input.previousSessionId && input.previousSessionId !== input.targetSessionId) {
      const oldCards = this._cards.listActiveForTaskSession(task.id, input.previousSessionId);
      for (const oldCard of oldCards) {
        if (oldCard.statusMessageId !== null) {
          hadActiveCard = true;
          const channel = this._options.channelForNotification(oldCard);
          if (channel) {
            const subscription = this._requireSubscription(oldCard.subscriptionId);
            const run = this._requireRun(oldCard.taskRunId);
            const inbound = this._syntheticInbound(oldCard, run.source_message_id ?? undefined);
            try {
              new SessionStore(this._options.db).requireReplyUserId(oldCard.sessionId);
              const outbound = await channel.send(inbound, {
                replyMode: "update_status_card",
                targetMessageId: oldCard.statusMessageId,
                sessionId: oldCard.sessionId,
                idempotencyKey: JSON.stringify([
                  "task-transfer-close",
                  oldCard.id,
                  input.targetSessionId,
                ]),
                statusCardStyle: oldCard.statusCardStyle,
                statusCardState: "terminal",
                statusCard: {
                  taskId: task.id,
                  title: task.title,
                  ...(task.summary !== null ? { summary: task.summary } : {}),
                  status: "cancelled",
                },
                content: "进度已转移到新的会话。",
              });
              persistTaskStatusCardMessage({
                db: this._options.db,
                sessionId: oldCard.sessionId,
                taskId: task.id,
                taskRunId: run.id,
                runIndex: run.run_index,
                notificationId: oldCard.id,
                inbound,
                subscription,
                taskTitle: task.title,
                taskSummary: task.summary,
                taskStatus: "cancelled",
                outbound,
              });
            } catch {
              // Best effort closing the superseded session card.
            }
          }
        }
        this._cards.markTerminal(oldCard.id);
        this._initialized.delete(oldCard.id);
      }
    }

    if (!latestRun || !["running", "waiting"].includes(latestRun.status)) {
      return;
    }
    if (!hadActiveCard && !input.shouldSendCard) {
      return;
    }

    const targetSub = this._options.db
      .select()
      .from(taskSubscriptions)
      .where(
        and(
          eq(taskSubscriptions.task_id, task.id),
          eq(taskSubscriptions.session_id, input.targetSessionId),
        ),
      )
      .get() as TaskSubscription | undefined;
    if (!targetSub || !["major_updates", "all"].includes(targetSub.notification_level)) {
      return;
    }

    const existingTarget = this._cards.findActiveForSubscription(task.id, targetSub.id);
    if (existingTarget && existingTarget.statusMessageId !== null) {
      return;
    }

    const freshCard = this._cards.resolveActiveForSubscription({
      taskId: task.id,
      taskRunId: latestRun.id,
      runIndex: latestRun.run_index,
      subscriptionId: targetSub.id,
      statusCardStyle: "native",
      sessionId: targetSub.session_id,
      channelType: targetSub.channel_type,
      channelId: targetSub.channel_id,
      groupId: targetSub.group_id,
      threadKey: targetSub.thread_key,
      rootMessageKey: targetSub.root_message_key,
      surfaceKey: targetSub.surface_key,
    });
    const status = latestRun.status === "waiting" ? "waiting" : "running";
    const waitingContent =
      status === "waiting" && latestRun.pause_reason ? `暂停等待中：${latestRun.pause_reason}` : "";
    await this._createFreshCard(
      freshCard,
      task,
      latestRun,
      targetSub,
      latestRun.source_message_id ?? undefined,
      status,
      waitingContent,
    );
  }

  async onRunCancelled(input: OnTaskRunCancelledInput): Promise<void> {
    const run = this._requireRun(input.taskRunId);
    const task = this._requireTask(run.task_id);
    const perRunMode = this._isPerRunCardMode(task);
    // In 1-card-per-task mode, a run superseded by a restart/update hands the same active card
    // over to the new run instead of cancelling and closing the card.
    if (!perRunMode && input.cancelledByRunId) {
      return;
    }
    const reason = input.reason.trim();
    const customReason = reason && reason !== "Task Run superseded by restart." ? reason : "";
    await this._updateTerminalCards({
      taskRunId: input.taskRunId,
      status: "cancelled",
      content: input.cancelledByRunId
        ? `收到新的补充信息，已切换至新的一轮继续执行。${customReason}`
        : `任务已取消。${reason}`,
    });
  }

  async onRunProgress(input: OnTaskRunProgressInput): Promise<void> {
    const run = this._requireRun(input.taskRunId);
    return this._serialize(run.task_id, () => this._onRunProgress(input));
  }

  private async _onRunProgress(input: OnTaskRunProgressInput): Promise<void> {
    const run = this._requireRun(input.taskRunId);
    const task = this._requireTask(run.task_id);
    const entries = input.events?.map(progressEntry);
    const update = entries
      ? {
          streamKey: `task:${run.id}`,
          mode: "delta" as const,
          position: Math.max(0, ...entries.map((e) => e.updatedAt)),
          entries,
        }
      : new TaskProgressStore(this._options.db).snapshot(run.task_id, run.id);
    if (!update.entries.length) return;
    const updateKey = createHash("sha256").update(JSON.stringify(update)).digest("hex");

    for (const card of this._cards.listForRun(input.taskRunId)) {
      if (card.state !== "active" || card.statusMessageId === null) {
        continue;
      }
      const channel = this._options.channelForNotification(card);
      if (channel === undefined) {
        continue;
      }
      const subscription = this._requireSubscription(card.subscriptionId);
      const inbound = this._syntheticInbound(card, run.source_message_id ?? undefined);
      const attempt = this._attempts.resolve({
        idempotencyKey: JSON.stringify([
          "task-run-notification",
          run.id,
          card.subscriptionId,
          "update_status_card_progress",
          card.statusMessageId,
          updateKey,
        ]),
        taskId: run.task_id,
        subscriptionId: card.subscriptionId,
        messageId: updateKey,
        action: "update_status_card_progress",
      });
      if (attempt.status === "sent") {
        continue;
      }

      const presentedUpdate = this._initialized.has(card.id)
        ? update
        : (() => {
            const snapshot = new TaskProgressStore(this._options.db).snapshot(run.task_id, run.id);
            const map = new Map(snapshot.entries.map((entry) => [entry.id, entry]));
            for (const entry of update.entries) map.set(entry.id, entry);
            return {
              ...snapshot,
              position: Math.max(snapshot.position, update.position),
              entries: [...map.values()]
                .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
                .slice(-200),
            };
          })();

      new SessionStore(this._options.db).requireReplyUserId(card.sessionId);
      try {
        const outbound = await channel.send(inbound, {
          replyMode: "update_status_card",
          targetMessageId: card.statusMessageId,
          sessionId: card.sessionId,
          idempotencyKey: attempt.idempotency_key,
          statusCardStyle: card.statusCardStyle,
          progressUpdate: presentedUpdate,
          statusCardState: "active",
          statusCard: {
            taskId: run.task_id,
            title: task.title,
            ...(task.summary !== null ? { summary: task.summary } : {}),
            status: "running",
          },
          content: "",
        });
        this._initialized.add(card.id);
        this._attempts.markSent(attempt.id, outbound.id);
        persistTaskStatusCardMessage({
          db: this._options.db,
          sessionId: card.sessionId,
          taskId: run.task_id,
          taskRunId: run.id,
          runIndex: run.run_index,
          notificationId: card.id,
          inbound,
          subscription,
          taskTitle: task.title,
          taskSummary: task.summary,
          taskStatus: "running",
          outbound,
        });
      } catch (error) {
        if (!this._isPerRunCardMode(task) && isCardRolloverError(error)) {
          this._cards.markTerminal(card.id);
          this._initialized.delete(card.id);
          const fresh = this._cards.resolveActiveForSubscription({
            taskId: task.id,
            taskRunId: run.id,
            runIndex: run.run_index,
            subscriptionId: subscription.id,
            statusCardStyle: "native",
            sessionId: subscription.session_id,
            channelType: subscription.channel_type,
            channelId: subscription.channel_id,
            groupId: subscription.group_id,
            threadKey: subscription.thread_key,
            rootMessageKey: subscription.root_message_key,
            surfaceKey: subscription.surface_key,
          });
          await this._createFreshCard(fresh, task, run, subscription, run.source_message_id ?? undefined, "running");
          continue;
        }
        throw error;
      }
    }
  }

  async onRunCompleted(input: OnTaskRunCompletedInput): Promise<void> {
    await this._updateTerminalCards({
      taskRunId: input.taskRunId,
      status: "completed",
      content: "处理完成。",
      ...(input.result !== undefined ? { result: input.result } : {}),
    });
  }

  async onRunWaiting(input: OnTaskRunWaitingInput): Promise<void> {
    const run = this._requireRun(input.taskRunId);
    const task = this._requireTask(run.task_id);
    if (!this._isPerRunCardMode(task)) {
      await this._serialize(task.id, () => this._updateWaitingCardsActive(run, task, input.reason));
      return;
    }
    await this._updateTerminalCards({
      taskRunId: input.taskRunId,
      status: "waiting",
      content: `暂停等待中：${input.reason}`,
    });
  }

  private async _updateWaitingCardsActive(
    run: ReturnType<TaskRunNotificationService["_requireRun"]>,
    task: ReturnType<TaskRunNotificationService["_requireTask"]>,
    reason: string,
  ): Promise<void> {
    const content = `暂停等待中：${reason}`;
    const now = Date.now();
    for (const card of this._cards.listForRun(run.id)) {
      if (card.state !== "active" || card.statusMessageId === null) {
        continue;
      }
      const channel = this._options.channelForNotification(card);
      if (channel === undefined) {
        continue;
      }
      const subscription = this._requireSubscription(card.subscriptionId);
      const inbound = this._syntheticInbound(card, run.source_message_id ?? undefined);
      const attempt = this._attempts.resolve({
        idempotencyKey: JSON.stringify([
          "task-run-notification",
          run.id,
          card.subscriptionId,
          "update_status_card",
          card.statusMessageId,
          "waiting",
        ]),
        taskId: run.task_id,
        subscriptionId: card.subscriptionId,
        messageId: run.source_message_id ?? run.id,
        action: "update_status_card",
      });
      if (attempt.status === "sent") {
        continue;
      }
      new SessionStore(this._options.db).requireReplyUserId(card.sessionId);
      const outbound = await channel.send(inbound, {
        replyMode: "update_status_card",
        targetMessageId: card.statusMessageId,
        sessionId: card.sessionId,
        idempotencyKey: attempt.idempotency_key,
        statusCardStyle: card.statusCardStyle,
        statusCardState: "active",
        progressUpdate: {
          streamKey: `task:${run.id}`,
          mode: "delta",
          position: now,
          entries: [
            {
              id: `waiting:${run.id}`,
              kind: "text",
              text: content,
              createdAt: now,
              updatedAt: now,
            },
          ],
        },
        statusCard: {
          taskId: run.task_id,
          title: task.title,
          ...(task.summary !== null ? { summary: task.summary } : {}),
          status: "waiting",
        },
        content,
      });
      this._initialized.add(card.id);
      this._attempts.markSent(attempt.id, outbound.id);
      persistTaskStatusCardMessage({
        db: this._options.db,
        sessionId: card.sessionId,
        taskId: run.task_id,
        taskRunId: run.id,
        runIndex: run.run_index,
        notificationId: card.id,
        inbound,
        subscription,
        taskTitle: task.title,
        taskSummary: task.summary,
        taskStatus: "waiting",
        outbound,
      });
    }
  }

  async onRunFailed(input: OnTaskRunFailedInput): Promise<void> {
    await this._updateTerminalCards({
      taskRunId: input.taskRunId,
      status: "failed",
      content: input.error,
    });
  }

  private async _updateTerminalCards(input: {
    readonly taskRunId: string;
    readonly status: "completed" | "waiting" | "failed" | "cancelled";
    readonly content: string;
    readonly result?: TaskRunNotificationResult;
  }): Promise<void> {
    const run = this._requireRun(input.taskRunId);
    try {
      await this._serialize(run.task_id, () => this._updateTerminalCardsUnlocked(input));
    } finally {
      for (const card of this._cards.listForRun(input.taskRunId)) {
        this._initialized.delete(card.id);
      }
    }
  }

  private async _updateTerminalCardsUnlocked(input: {
    readonly taskRunId: string;
    readonly status: "completed" | "waiting" | "failed" | "cancelled";
    readonly content: string;
    readonly result?: TaskRunNotificationResult;
  }): Promise<void> {
    const run = this._requireRun(input.taskRunId);
    const task = this._requireTask(run.task_id);
    for (const card of this._cards.listForRun(input.taskRunId)) {
      if (card.state === "terminal") {
        continue;
      }
      if (card.statusMessageId === null) {
        this._cards.markTerminal(card.id);
        continue;
      }
      const channel = this._options.channelForNotification(card);
      if (channel === undefined) {
        continue;
      }
      const subscription = this._requireSubscription(card.subscriptionId);
      const inbound = this._syntheticInbound(card, run.source_message_id ?? undefined);
      const attempt = this._attempts.resolve({
        idempotencyKey: JSON.stringify([
          "task-run-notification",
          run.id,
          card.subscriptionId,
          "update_status_card",
          card.statusMessageId,
          input.status,
        ]),
        taskId: run.task_id,
        subscriptionId: card.subscriptionId,
        messageId: run.source_message_id ?? run.id,
        action: "update_status_card",
      });
      if (attempt.status === "sent") {
        this._cards.markTerminal(card.id);
        continue;
      }

      const title = input.result?.title ?? task.title;
      const summary = input.result?.summary ?? task.summary;
      new SessionStore(this._options.db).requireReplyUserId(card.sessionId);
      const outbound = await channel.send(inbound, {
        replyMode: "update_status_card",
        targetMessageId: card.statusMessageId,
        sessionId: card.sessionId,
        idempotencyKey: attempt.idempotency_key,
        statusCardStyle: card.statusCardStyle,
        progressUpdate: this._initialized.has(card.id)
          ? { streamKey: `task:${run.id}`, mode: "delta", position: Date.now(), entries: [] }
          : new TaskProgressStore(this._options.db).snapshot(run.task_id, run.id),
        statusCardState: "terminal",
        statusCard: {
          taskId: run.task_id,
          title,
          ...(summary !== null ? { summary } : {}),
          status: input.status,
        },
        content: input.content,
      });
      this._attempts.markSent(attempt.id, outbound.id);
      const terminal = this._cards.markTerminal(card.id);
      persistTaskStatusCardMessage({
        db: this._options.db,
        sessionId: card.sessionId,
        taskId: run.task_id,
        taskRunId: run.id,
        runIndex: run.run_index,
        notificationId: terminal.id,
        inbound,
        subscription,
        taskTitle: title,
        taskSummary: summary,
        taskStatus: input.status,
        outbound,
      });
    }
  }

  private _serialize<T>(taskId: string, callback: () => Promise<T>): Promise<T> {
    let lane = cardLanes.get(this._options.db);
    if (!lane) {
      lane = new SessionDispatcher();
      cardLanes.set(this._options.db, lane);
    }
    return lane.dispatch({ kind: "message_delivery", sessionId: taskId }, callback);
  }

  async applyStatusCardCommand(operationId: string, result: OperationResult, resend: boolean): Promise<OperationResult> {
    return this._serialize(result.taskId!, async () => {
      const db = this._options.db;
      let saved = db.select().from(runnerOperations).where(eq(runnerOperations.id, operationId)).get()?.result ?? result;
      // Receipt persistence and pointer replacement commit together.
      if (saved.statusMessageId) return saved;
      let card = this._cards.requireById(saved.notificationId!);
      const channel = this._options.channelForNotification(card);
      if (!channel) throw new GatewayError("channel_unavailable", "Task status-card channel unavailable", 409);
      const subscription = this._requireSubscription(card.subscriptionId);
      new SessionStore(db).requireReplyUserId(card.sessionId);
      const run = this._requireRun(card.taskRunId);
      const inbound = this._syntheticInbound(card, run.source_message_id ?? undefined);
      const updater = new TaskStatusCardUpdater(channel, inbound);
      const snapshot = () => {
        const current = this._requireRun(run.id);
        return {
          ...updater.statusCardOperation(
            { ...subscription, status_card_style: "native" },
            {
              persistentTask: { ...this._requireTask(run.task_id), status: current.status },
              subscription,
            },
            `task-status-card:${operationId}`,
          ),
          progressUpdate: new TaskProgressStore(db).snapshot(run.task_id, current.id),
        };
      };
      if (!saved.cardDelivery) {
        const initial = snapshot();
        const operation = !resend && card.statusMessageId
          ? { ...initial, replyMode: "update_status_card" as const, targetMessageId: card.statusMessageId }
          : initial;
        saved = {
          ...saved,
          cardDelivery: {
            notificationId: card.id,
            previousMessageId: card.statusMessageId,
            operation,
          },
        };
        db.update(runnerOperations).set({ result: saved, updatedAt: Date.now() })
          .where(eq(runnerOperations.id, operationId)).run();
      }
      const delivery = saved.cardDelivery!;
      if (card.statusMessageId !== delivery.previousMessageId)
        throw new GatewayError("card_command_superseded", "A newer command replaced this status card", 409);
      if (resend && card.statusMessageId && card.state === "active") {
        await channel.send(inbound, {
          ...delivery.operation,
          replyMode: "update_status_card",
          statusCardStyle: "native",
          statusCardState: "terminal",
          statusCard: { ...delivery.operation.statusCard!, status: "cancelled" },
          targetMessageId: card.statusMessageId,
          idempotencyKey: `task-status-card:${operationId}:close`,
          content: "进度已转移到新的消息。",
        });
      }
      // Frozen payload + stable request key permit safe replay after ambiguous delivery.
      let outbound = await channel.send(inbound, delivery.operation);
      const messageId = delivery.operation.replyMode === "update_status_card"
        ? delivery.operation.targetMessageId! : outbound.id;
      const fresh = snapshot();
      const displayed = (value: Omit<import("@/channels/outbound").OutboundChannelOperation, "id" | "channelId">) =>
        JSON.stringify({
          content: value.content,
          statusCard: value.statusCard,
          statusCardStyle: value.statusCardStyle,
          progressUpdate: value.progressUpdate,
          statusCardState: value.statusCardState,
          statusCardSteps: value.statusCardSteps,
        });
      if (displayed(fresh) !== displayed(delivery.operation)) {
        const revision = createHash("sha256").update(displayed(fresh)).digest("hex").slice(0, 16);
        outbound = await channel.send(inbound, {
          ...fresh,
          replyMode: "update_status_card",
          targetMessageId: messageId,
          idempotencyKey: `task-status-card:${operationId}:refresh:${revision}`,
        });
      }
      const completed = { ...saved, statusMessageId: messageId };
      const taskRow = this._requireTask(run.task_id);
      const keepActiveOnWaiting =
        !this._isPerRunCardMode(taskRow) && outbound.statusCard?.status === "waiting";
      db.transaction(() => {
        db.update(taskStatusCards).set({
          status_message_id: messageId,
          status_card_style: "native",
          state: outbound.statusCardState === "terminal" && !keepActiveOnWaiting ? "terminal" : "active",
          updated_at: Date.now(),
        }).where(eq(taskStatusCards.id, card.id)).run();
        db.update(taskSubscriptions).set({
          notification_level: "major_updates",
          status_card_style: "native",
          updated_at: Date.now(),
        }).where(eq(taskSubscriptions.id, subscription.id)).run();
        persistTaskStatusCardMessage({
          db,
          sessionId: card.sessionId,
          taskId: run.task_id,
          taskRunId: run.id,
          runIndex: run.run_index,
          notificationId: card.id,
          inbound,
          subscription,
          taskTitle: outbound.statusCard!.title ?? taskRow.title,
          taskSummary: outbound.statusCard!.summary ?? null,
          taskStatus: outbound.statusCard!.status ?? this._requireRun(run.id).status,
          outbound,
        });
        db.update(runnerOperations).set({ result: completed, updatedAt: Date.now() })
          .where(eq(runnerOperations.id, operationId)).run();
      });
      return completed;
    });
  }

  private _requireTask(taskId: string) {
    const row = this._options.db
      .select()
      .from(tasks)
      .where(eq(tasks.id, taskId))
      .get();
    if (!row) {
      throw new Error(`Task "${taskId}" was not found.`);
    }
    return row;
  }

  private _requireRun(taskRunId: string) {
    const row = this._options.db
      .select()
      .from(taskRuns)
      .where(eq(taskRuns.id, taskRunId))
      .get();
    if (!row) {
      throw new Error(`Task Run "${taskRunId}" was not found.`);
    }
    return row;
  }

  private _subscriptionsForTask(taskId: string): TaskSubscription[] {
    return this._options.db
      .select()
      .from(taskSubscriptions)
      .where(eq(taskSubscriptions.task_id, taskId))
      .all()
      .filter(
        (subscription) =>
          subscription.notification_level === "major_updates" ||
          subscription.notification_level === "all",
      ) as TaskSubscription[];
  }

  private _requireSubscription(subscriptionId: string): TaskSubscription {
    const row = this._options.db
      .select()
      .from(taskSubscriptions)
      .where(eq(taskSubscriptions.id, subscriptionId))
      .get();
    if (!row) {
      throw new Error(`Task subscription "${subscriptionId}" was not found.`);
    }
    return row as TaskSubscription;
  }

  private _syntheticInbound(
    notification: TaskStatusCard,
    sourceMessageId: string | undefined,
  ): NormalizedInboundMessage {
    const sourceMessage = sourceMessageId === undefined
      ? undefined
      : this._options.db
          .select()
          .from(messages)
          .where(eq(messages.id, sourceMessageId))
          .get();
    const replyAnchorId = notification.rootMessageKey ??
      sourceMessage?.externalMessageId ??
      notification.statusMessageId ??
      notification.taskRunId;
    return {
      id: replyAnchorId,
      channel: {
        type: notification.channelType,
        id: notification.channelId,
      },
      surface: {
        externalId: notification.groupId ?? notification.channelId,
        kind:
          lookupChannelSurfaceKind(
            this._options.db,
            { type: notification.channelType, id: notification.channelId },
            notification.groupId,
          ) ?? (notification.groupId !== null ? "group" : "unknown"),
      },
      ...(notification.threadKey !== null
        ? {
            thread: {
              externalId: notification.threadKey,
              ...(notification.rootMessageKey !== null
                ? { rootMessageExternalId: notification.rootMessageKey }
                : {}),
            },
          }
        : {}),
      sender: {
        externalId: "luna-system",
        kind: "system",
        displayName: "Luna",
      },
      text: "",
      mentions: [],
      addressing: { addressedToBot: true, reason: "p2p" },
      rawPayload: {
        origin: "task_run_notification",
        taskRunId: notification.taskRunId,
        notificationId: notification.id,
      },
    };
  }
}
