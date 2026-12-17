import { InvocationService } from "./invocation-service";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { and, eq, gte, inArray, isNull, like } from "drizzle-orm";
import type { DrizzleDB } from "@/data";
import {
  messages,
  runnerOperations,
  sessionTimelineEntries,
  sessions,
  tasks,
  users,
} from "@/data/schema";
import { isHeartbeatSession } from "@/messaging/correlated-request-service";
import { runnerActorUserId, type LunaAccessTokenClaims } from "@/server/auth/access-token-service";
import { GatewayError } from "@/server/gateway-error";
import { SessionDispatcher } from "@/sessions/session-dispatcher";
import { ThreadCommandService } from "@/sessions/thread-command-service";
import { SessionStateStore } from "@/main-runner/session-state-store";
import { TaskStatusCardCommandService } from "@/tasks/task-status-card-command-service";
import { TaskRunNotificationService } from "@/tasks/task-run-notification-service";
import { TaskCommandService, type TaskCommandSupervisor } from "@/tasks/task-command-service";
import { mainMessageOrigin } from "./main-invocation-registry";
import { operationSchemas, type OperationContext, type OperationKind, type OperationRequest } from "./operation-contract";

export class OperationExecutionError extends Error {
  constructor(readonly receipt: object, readonly httpStatus: number, cause: unknown) {
    super(String(cause), {cause});
  }
}

type Operation = typeof runnerOperations.$inferSelect;
const lanes = new WeakMap<DrizzleDB, SessionDispatcher>();

function extractPlainText(contentJson: unknown): string | undefined {
  if (!Array.isArray(contentJson)) return undefined;
  const parts: string[] = [];
  for (const item of contentJson) {
    if (item && typeof item === "object" && "text" in item && typeof item.text === "string") {
      parts.push(item.text);
    }
  }
  const joined = parts.join("\n").trim();
  return joined || undefined;
}

const TASK_RESULT_ALLOWED_OPERATIONS = new Set<OperationKind>([
  "task.create",
  "task.update",
  "task.restart",
  "task.cancel",
  "task.transfer",
  "task.watch",
  "task.unwatch",
  "task.status_card",
]);
const TASK_RESULT_AUTO_RETRY_WINDOW_MS = 30 * 60 * 1000;
const TASK_RESULT_MAX_AUTO_RESTARTS_PER_TASK = 2;
const TASK_RESULT_MAX_AUTO_CREATES_PER_SESSION = 2;

/** Authenticated transport and durable operation lifecycle, separate from task domain logic. */
export class RunnerOperationService {
  constructor(private readonly db: DrizzleDB, private readonly supervisor: TaskCommandSupervisor, private readonly cards?: TaskRunNotificationService) {}

  private active(claims: LunaAccessTokenClaims | undefined) {
    if (claims?.runnerKind !== "main") throw new GatewayError("main_required", "Only Main may change task or session state", 403);
    const { snapshot } = new InvocationService(this.db).requireActive(claims!, "main");
    if (snapshot.kind !== "main") throw new GatewayError("main_required", "Only Main may change task or session state", 403);
    return snapshot.input;
  }

  async execute(claims: LunaAccessTokenClaims | undefined, kind: OperationKind, requestId: string, value: unknown) {
    const active = this.active(claims);
    const input = active.input;
    if (input.type === "task_result" && !TASK_RESULT_ALLOWED_OPERATIONS.has(kind)) {
      throw new GatewayError("unsupported_source", "Task result invocations cannot perform session control operations", 409);
    }
    if (isHeartbeatSession(this.db, input.context.sessionId)) {
      throw new GatewayError(
        "heartbeat_operation_forbidden",
        "Heartbeat self session cannot create or mutate Tasks or threads directly; delegate to the target session via luna say --via-main or luna ask",
        403,
      );
    }
    if (kind === "session.create_thread" && input.type === "user_messages" && value && typeof value === "object" &&
        !Array.isArray(value) && !("anchorMessageId" in value)) {
      const anchorMessageId = input.messages.at(-1)?.messageId;
      if (anchorMessageId) value = { ...value, anchorMessageId };
    }
    const payload = operationSchemas[kind].parse(value);
    const request = {kind, payload} as OperationRequest;
    const sessionId = input.context.sessionId;
    let lane = lanes.get(this.db);
    if (!lane) {lane = new SessionDispatcher(); lanes.set(this.db, lane);}
    return lane.dispatch({kind: "user_messages", sessionId}, async () => {
      this.active(claims);
      const originId = mainMessageOrigin(active);
      const existing = this.db.select().from(runnerOperations).where(and(eq(runnerOperations.sessionId, sessionId), eq(runnerOperations.originId, originId), eq(runnerOperations.requestId, requestId))).get();
      if (existing) {
        if (!isDeepStrictEqual(existing.request, request)) throw new GatewayError("idempotency_conflict", "Request ID already used with different operation or payload", 409);
        return this.apply(existing);
      }
      const session = this.db.select().from(sessions).where(eq(sessions.id, sessionId)).get();
      if (!session || session.status !== "active") throw new GatewayError("session_unavailable", "Session unavailable", 409);

      if (
        input.type === "task_result" &&
        (request.kind === "task.restart" || request.kind === "task.update" || request.kind === "task.create")
      ) {
        const since = Date.now() - TASK_RESULT_AUTO_RETRY_WINDOW_MS;
        const recentTaskResultOps = this.db
          .select()
          .from(runnerOperations)
          .where(
            and(
              eq(runnerOperations.sessionId, sessionId),
              eq(runnerOperations.status, "applied"),
              like(runnerOperations.originId, "task-result:%"),
              gte(runnerOperations.createdAt, since),
            ),
          )
          .all();
        if (request.kind === "task.restart" || request.kind === "task.update") {
          const targetTaskId = request.payload.taskId;
          const recoveriesForTask = recentTaskResultOps.filter(
            op =>
              (op.request.kind === "task.restart" || op.request.kind === "task.update") &&
              op.request.payload.taskId === targetTaskId,
          ).length;
          if (recoveriesForTask >= TASK_RESULT_MAX_AUTO_RESTARTS_PER_TASK) {
            throw new GatewayError(
              "task_result_retry_limit_exceeded",
              "Automatic task recovery limit reached from task_result turns; report the failure to the user instead of retrying again",
              409,
            );
          }
        } else {
          const fallbackCreates = recentTaskResultOps.filter(op => op.request.kind === "task.create").length;
          if (fallbackCreates >= TASK_RESULT_MAX_AUTO_CREATES_PER_SESSION) {
            throw new GatewayError(
              "task_result_retry_limit_exceeded",
              "Automatic fallback task creation limit reached from task_result turns; report the failure to the user instead of spawning another task",
              409,
            );
          }
        }
      }

      const inheritedTaskSourceId =
        input.type === "task_result"
          ? (() => {
              const sourceId = this.db
                .select({ sourceMessageId: tasks.source_message_id })
                .from(tasks)
                .where(eq(tasks.id, input.taskId))
                .get()?.sourceMessageId;
              if (!sourceId) return undefined;
              const visible = this.db
                .select({ messageId: sessionTimelineEntries.messageId })
                .from(sessionTimelineEntries)
                .innerJoin(messages, eq(messages.id, sessionTimelineEntries.messageId))
                .where(
                  and(
                    eq(sessionTimelineEntries.sessionId, sessionId),
                    eq(sessionTimelineEntries.messageId, sourceId),
                    isNull(messages.deletedAt),
                  ),
                )
                .get();
              return visible?.messageId ?? undefined;
            })()
          : undefined;
      const availableIds =
        input.type === "user_messages"
          ? input.messages.map(row => row.messageId)
          : inheritedTaskSourceId
            ? [inheritedTaskSourceId]
            : [];
      const selectedIds = "sourceMessageIds" in payload && payload.sourceMessageIds ? payload.sourceMessageIds : availableIds;
      if (input.type === "user_messages") {
        if (selectedIds.some(id => !availableIds.includes(id))) {
          throw new GatewayError("invalid_source", "Source messages must belong to the current invocation", 403);
        }
      } else if (selectedIds.length > 0) {
        // In a trigger or task_result turn, allow linking earlier non-deleted messages visible in THIS session's timeline.
        const uniqueSelected = [...new Set(selectedIds)];
        const visibleRows = this.db
          .select({ messageId: sessionTimelineEntries.messageId })
          .from(sessionTimelineEntries)
          .innerJoin(messages, eq(messages.id, sessionTimelineEntries.messageId))
          .where(
            and(
              eq(sessionTimelineEntries.sessionId, sessionId),
              inArray(sessionTimelineEntries.messageId, uniqueSelected),
              isNull(messages.deletedAt),
            ),
          )
          .all();
        const visibleSet = new Set(visibleRows.map(r => r.messageId).filter((v): v is string => Boolean(v)));
        if (uniqueSelected.some(id => !visibleSet.has(id))) {
          throw new GatewayError("invalid_source", "Source messages must belong to this session", 403);
        }
      }

      const triggerAnchorMsg =
        input.type !== "user_messages" && selectedIds.length > 0
          ? (() => {
              const rowsById = new Map(
                this.db
                  .select()
                  .from(messages)
                  .where(inArray(messages.id, [...new Set(selectedIds)]))
                  .all()
                  .map(m => [m.id, m] as const),
              );
              const ordered = selectedIds
                .map(id => rowsById.get(id))
                .filter((m): m is NonNullable<typeof m> => Boolean(m));
              return [...ordered].reverse().find(m => m.role === "user") ?? ordered.at(-1);
            })()
          : undefined;

      const context: OperationContext = {
        sessionId,
        originId,
        actorUserId: runnerActorUserId(claims!),
        sourceMessageIds: [...new Set(selectedIds)],
        inbound:
          input.type === "user_messages"
            ? (input.messages.find(row => row.messageId === selectedIds.at(-1))?.rawMessage ?? input.latestMessage)
            : {
                id:
                  triggerAnchorMsg?.externalMessageId ??
                  session.root_message_key ??
                  (input.type === "task_result" ? `task-result:${input.result.taskRunId}` : `trigger:${input.triggerId}`),
                channel: { type: session.channel_type, id: session.channel_id },
                surface: { externalId: session.group_id ?? session.channel_id, kind: session.group_id ? "group" : "unknown" },
                sender: {
                  kind: "user",
                  externalId: triggerAnchorMsg?.senderUserId ?? runnerActorUserId(claims!),
                  requesterIdentity: {
                    provider: "local",
                    externalUserId: triggerAnchorMsg?.senderUserId ?? runnerActorUserId(claims!),
                    canonicalUserId: triggerAnchorMsg?.senderUserId ?? runnerActorUserId(claims!),
                  },
                },
                text:
                  (triggerAnchorMsg ? extractPlainText(triggerAnchorMsg.contentJson) : undefined) ??
                  (input.type === "task_result" ? input.result.title : input.instruction),
                mentions: [],
                addressing: { addressedToBot: true, reason: session.group_id ? "mention" : "p2p" },
                ...(session.thread_key
                  ? {
                      thread: {
                        externalId: session.thread_key,
                        ...(session.root_message_key ? { rootMessageExternalId: session.root_message_key } : {}),
                      },
                    }
                  : {}),
              },
      };
      const now = Date.now();
      const row: Operation = {id: randomUUID(), sessionId, originId, requestId, request, context, status: "accepted", result: null, error: null, createdAt: now, updatedAt: now};
      this.db.insert(runnerOperations).values(row).run();
      return this.apply(row);
    });
  }

  get(claims: LunaAccessTokenClaims | undefined, id: string) {
    const active = this.active(claims);
    const row = this.db.select().from(runnerOperations).where(eq(runnerOperations.id, id)).get();
    if (!row || row.sessionId !== active.input.context.sessionId || row.context.actorUserId !== runnerActorUserId(claims!))
      throw new GatewayError("operation_not_found", "Operation not found", 404);
    return this.receipt(row);
  }

  /** Accepted operations survive Main exit. Prepared operations safely redispatch after a crash. */
  async recoverPending() {
    let recovered = 0;
    for (const row of this.db.select().from(runnerOperations).where(inArray(runnerOperations.status, ["accepted", "prepared"])).all()) {
      try {await this.apply(row); recovered++;} catch { /* Receipt retains the failure for inspection/retry. */ }
    }
    return recovered;
  }

  private async apply(row: Operation) {
    if (row.status === "applied") return this.receipt(row);
    try {
      const actor = this.db.select().from(users).where(eq(users.id, row.context.actorUserId)).get();
      const session = this.db.select().from(sessions).where(eq(sessions.id, row.sessionId)).get();
      if (!actor || actor.status !== "active" || !session || session.status !== "active") throw new GatewayError("operation_scope_inactive", "Actor or session inactive", 409);
      if (row.status !== "prepared") {
        row = this.db.transaction(tx => {
          const db = tx as unknown as DrizzleDB;
          let result = {};
          if (row.request.kind === "task.status_card") {
            result = new TaskStatusCardCommandService(db).prepare(row.request.payload.taskId, row.context);
          } else if (row.request.kind === "session.create_thread") {
            result = new ThreadCommandService(db).prepare(row.id, row.request, row.context);
          } else if (row.request.kind === "session.clarify") {
            const {question, ...state} = row.request.payload;
            new SessionStateStore(db).saveClarification(row.sessionId, {...state, lastReply: question});
          } else if (row.request.kind === "session.release") {
            // The completion adapter reads this durable operation to close the activation window.
          } else result = new TaskCommandService(db, this.supervisor).prepare(row.id, row.request, row.context);
          return tx.update(runnerOperations).set({result, status: "prepared", error: null, updatedAt: Date.now()}).where(eq(runnerOperations.id, row.id)).returning().get()!;
        });
      }
      const req = row.request;
      const result = req.kind === "task.status_card"
        ? await (this.cards ?? new TaskRunNotificationService({db: this.db, channelForNotification: () => undefined})).applyStatusCardCommand(row.id, row.result!, req.payload.resend)
        : req.kind === "session.create_thread" || req.kind === "session.clarify" || req.kind === "session.release" ? row.result! :
        await (async () => {
          const dispatched = new TaskCommandService(this.db, this.supervisor).dispatch(row.id, req, row.context, row.result!);
          if (req.kind === "task.transfer" && dispatched.taskId && dispatched.targetSessionId && this.cards) {
            await this.cards.onTaskTransferred({
              taskId: dispatched.taskId,
              ...(dispatched.previousSessionId ? { previousSessionId: dispatched.previousSessionId } : {}),
              targetSessionId: dispatched.targetSessionId,
              shouldSendCard: Boolean(dispatched.spawnStatusCard),
            }).catch(() => {});
          } else if (req.kind === "task.watch" && dispatched.spawnStatusCard && dispatched.runId && dispatched.taskId && this.cards) {
            await this.cards.onRunCreated({taskId: dispatched.taskId, taskRunId: dispatched.runId, reason: "restart"}).catch(() => {});
          }
          return dispatched;
        })();
      row = this.db.update(runnerOperations).set({result, status: "applied", error: null, updatedAt: Date.now()}).where(eq(runnerOperations.id, row.id)).returning().get()!;
      return this.receipt(row);
    } catch (error) {
      const failed = this.db.update(runnerOperations).set({status: row.status === "prepared" ? "prepared" : "failed", error: String(error), updatedAt: Date.now()}).where(eq(runnerOperations.id, row.id)).returning().get()!;
      throw new OperationExecutionError(this.receipt(failed), error instanceof GatewayError ? error.status : 500, error);
    }
  }

  private receipt(row: Operation) {
    const cleanResult = row.result ? (({ cardDelivery: _cd, spawnStatusCard: _sc, ...rest }) => rest)(row.result) : null;
    return {commandId: row.id, kind: row.request.kind, sessionId: row.sessionId, operation: row.request.kind, status: row.status, result: cleanResult,
      ...(row.result?.targetSessionId ? {targetSessionId: row.result.targetSessionId} : {}),
      ...(row.result?.previousSessionId ? {previousSessionId: row.result.previousSessionId} : {}),
      ...(row.result?.statusMessageId ? {statusMessageId: row.result.statusMessageId} : {}),
      ...(row.result?.taskSessionId ? {taskSessionId: row.result.taskSessionId} : {}),
      ...(row.result?.cancelled !== undefined ? {cancelled: row.result.cancelled} : {}),
      ...(row.result?.unwatched !== undefined ? {unwatched: row.result.unwatched} : {}),
      taskIds: row.result?.taskId ? [row.result.taskId] : [], ...(row.result?.runId ? {runId: row.result.runId} : {}), error: row.error};
  }
}
