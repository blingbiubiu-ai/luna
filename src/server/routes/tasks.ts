import {TaskProgressStore} from "@/timeline/task-progress-store";
import {GatewayError} from "../gateway-error";
import {ResourceRouteAccess} from "../policy/resource-route-access";
import {AgentError} from "@/agents/agent-store";
import { deleteDashboardTask } from "@/dashboard-api/task-deletion";
import { loadDashboardUserRows } from "@/dashboard-api/user-display";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { Hono, type Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { HTTPException } from "hono/http-exception";

import { ContextPackStore } from "@/context";
import type { DrizzleDB } from "@/data";
import { artifacts, channelIdentities, channelSurfaces, directRecipients, messages, sessionTurnEntries, sessionTimelineEntries, taskParticipants, taskRuns, taskSubscriptions, tasks, sessions, timelineEvents, channelUserBindings, userIdentityLinks, users } from "@/data/schema";
import {
  buildDashboardTaskContextBundle,
  buildDashboardTasks,
  linkedSessionIdsForTask,
  toDashboardArtifact,
  toDashboardTaskRun,
  toDashboardTimelineEvent,
  type ArtifactRow,
  type DashboardTasksProjectionRows,
  type TaskRow,
  type TaskRunRow,
  type TimelineEventRow,
  type SessionTurnEntryRow,
  type TimelineMessageRow,
} from "@/dashboard-api/tasks";
import {
  type DashboardArtifactSigner,
  createDashboardArtifactSigner,
} from "@/dashboard-api/local-paths";
import {
  requesterAccountIdFromContext,
  lunaAccessTokenClaimsFromContext,
} from "@/server/auth";
import { selectDashboardContextBundleRows } from "./dashboard-context-selection";
import { selectSessionDisplayTitleMessages } from "./dashboard-message-summaries";
import { getKernel } from "./kernel";

/**
 * Hono route collection for HTTP route DTO endpoints.
 */
export interface TasksRouteOptions {
  readonly db?: DrizzleDB;
}

/**
 * Tasks bound to a session, newest activity first, one short line each: what Main needs to
 * update, restart or cancel one. Details come from `GET /api/tasks/:id`.
 */
function sessionTasks(db: DrizzleDB, sessionId: string) {
  const rows = db.select({
    id: tasks.id,
    type: tasks.type,
    taskRoleSlug: tasks.task_role_slug,
    status: tasks.status,
    title: tasks.title,
    primarySessionId: tasks.primary_session_id,
    updatedAt: tasks.updated_at,
  })
    .from(tasks)
    .where(sql`${tasks.id} IN (SELECT ${taskSubscriptions.task_id} FROM ${taskSubscriptions} WHERE ${taskSubscriptions.session_id} = ${sessionId}) OR ${tasks.primary_session_id} = ${sessionId}`)
    .orderBy(desc(tasks.updated_at), asc(tasks.id)).limit(20).all();
  const subsByTaskId = new Map(
    db.select({ taskId: taskSubscriptions.task_id, notificationLevel: taskSubscriptions.notification_level })
      .from(taskSubscriptions)
      .where(eq(taskSubscriptions.session_id, sessionId))
      .all()
      .map(sub => [sub.taskId, sub.notificationLevel] as const),
  );
  return rows.map(row => ({
    taskId: row.id,
    taskType: row.type,
    ...(row.taskRoleSlug ? { role: row.taskRoleSlug } : {}),
    status: row.status,
    title: row.title,
    sessionRole: row.primarySessionId === sessionId || row.primarySessionId === null ? "primary" : "watcher",
    notificationLevel: subsByTaskId.get(row.id) ?? "none",
    ...(row.primarySessionId && row.primarySessionId !== sessionId ? { primarySessionId: row.primarySessionId } : {}),
    updatedAt: new Date(row.updatedAt).toISOString(),
  }));
}

export function createTasksRoutes(options: TasksRouteOptions = {}) {
  const routeDb = () => options.db ?? getKernel().database.db;
  const access=(c:Context)=>new ResourceRouteAccess(routeDb());
  const guard=async(c:Context,next:()=>Promise<void>)=>{
    if(c.req.param("id")==="dashboard"&&c.req.method==="POST")return next();
    if (c.req.method === "DELETE") access(c).requireDeletion(c, "task", c.req.param("id")!);
    else access(c).require(c, "task", c.req.param("id")!);
    await next();
  };
  return new Hono()
    .onError((error,c)=>{if(error instanceof GatewayError)return c.json({code:error.code,message:error.message},error.status as ContentfulStatusCode);if(error instanceof AgentError)return c.json({code:error.code},error.status);if(error instanceof HTTPException)return error.res ?? c.json({message:error.message},error.status);throw error;})
    .use("/:id",guard).use("/:id/*",guard)
    .delete("/:id", c => { deleteDashboardTask(routeDb(), c.req.param("id")); return c.json({ status: "ok" }); })
    .get("/", (c) => {
      const db = routeDb();
      const claims = lunaAccessTokenClaimsFromContext(c);
      // Main acts for one session: it gets its short Task list, never the Dashboard's full
      // projections (tens of thousands of tokens), whatever CLI version is baked into its image.
      const runnerSession = claims?.source === "runner" && claims.runnerKind === "main" ? claims.sessionId : undefined;
      const sessionId = c.req.query("sessionId") ?? runnerSession;
      if (sessionId) {
        // A Runner may read only its own session; the Task list follows the same rule.
        access(c).require(c, "session", sessionId);
        return c.json(sessionTasks(db, sessionId));
      }
      const artifactSigner = dashboardArtifactSignerForContext(c, db);
      const taskRows = selectDashboardTaskRows(db,access(c).listPredicate(c,"task"));
      return c.json(
        buildDashboardTasks(
          taskRows,
          selectDashboardTaskProjectionRows(db, taskRows, { artifactSigner, summaryOnly: true }),
        ),
      );
    })
    .get("/:id/progress",c=>{
      const limit=Number(c.req.query("limit")??20);
      if(!Number.isInteger(limit)||limit<1||limit>100)return c.json({code:"invalid_progress_limit"},400);
      return c.json(new TaskProgressStore(routeDb()).query(c.req.param("id"),{
        ...(c.req.query("runId")?{runId:c.req.query("runId")!}:{}),limit,...(c.req.query("cursor")?{cursor:c.req.query("cursor")!}:{}),
      }));
    })
    .get("/:id/timeline/page",c=>{
      const db=routeDb(),id=c.req.param("id");assertTaskExists(db,id);
      const limit=Number(c.req.query("limit")??50);
      if(!Number.isInteger(limit)||limit<1||limit>100)return c.json({code:"invalid_progress_limit"},400);
      const page=new TaskProgressStore(db).page(id,{limit,allEvents:true,...(c.req.query("cursor")?{cursor:c.req.query("cursor")!}:{})});
      const signer=dashboardArtifactSignerForContext(c,db),userRows=loadDashboardUserRows(db);
      const prunedTools=selectPrunedToolsSummaryForTask(db,id);
      return c.json({items:page.rows.map(row=>toDashboardTimelineEvent(row,{artifactSigner:signer,userRows})).reverse(),nextCursor:page.nextCursor,prunedTools});
    })
    .get("/:id", (c) => {
      const taskId = c.req.param("id");
      const db = routeDb();
      const artifactSigner = dashboardArtifactSignerForContext(c, db);
      const row = selectDashboardTaskRowById(db, taskId);
      if (!row) {
        throw new HTTPException(404, { message: `Task not found: ${taskId}` });
      }
      const claims=lunaAccessTokenClaimsFromContext(c);
      if(claims?.source==="runner")return c.json({
        id:taskId,
        taskId,
        title:row.title,
        summary:row.summary,
        status:row.status,
        primarySessionId:row.primary_session_id,
        ...(row.status==="waiting"?{blockReason:row.block_reason,wakeAt:row.wake_at,wakeReason:row.wake_reason}:{}),
        progress:new TaskProgressStore(db).query(taskId),
      });
      const [dashboardTask] = buildDashboardTasks(
        [row],
        selectDashboardTaskProjectionRows(db, [row], { artifactSigner }),
      );
      return c.json(dashboardTask);
    })
    .get("/:id/timeline", (c) => {
      const taskId = c.req.param("id");
      const db = routeDb();
      const artifactSigner = dashboardArtifactSignerForContext(c, db);
      assertTaskExists(db, taskId);
      const rows = selectDashboardTimelineEventRowsForTask(db, taskId);
      const sourceContextItems = new ContextPackStore(db).listTaskSourceItems();
      const subscriptionRows = db.select().from(taskSubscriptions).all();
      const sessionRows = db.select().from(sessions).all();
      const identityRows = db.select().from(channelIdentities).all();
      const userRows = loadDashboardUserRows(db);
      const channelUserBindingRows = db.select().from(channelUserBindings).all();
      const linkedSessionIds = linkedSessionIdsForTask(taskId, {
        sourceContextItems,
        subscriptionRows,
      });
      const taskSessionRows = sessionRows.filter((session) =>
        linkedSessionIds.has(session.id),
      );
      return c.json(
        rows.map((row) =>
          toDashboardTimelineEvent(row, {
            userRows,
            artifactSigner,
          }),
        ),
      );
    })
    .get("/:id/runs", (c) => {
      const taskId = c.req.param("id");
      const db = routeDb();
      const artifactSigner = dashboardArtifactSignerForContext(c, db);
      assertTaskExists(db, taskId);
      const rows = selectDashboardTaskRunRowsForTask(db, taskId);
      const contextBundleRows = selectDashboardContextBundleRows(db, "task", [
        taskId,
      ]);
      const contextBundle = buildDashboardTaskContextBundle(taskId, {
        contextBundleRows,
        messageRows: selectTimelineMessageRows(db),
        userRows: loadDashboardUserRows(db),
        artifactSigner,
      });
      return c.json(
        rows.map((row) =>
          toDashboardTaskRun(row, {
            contextPacks: contextBundle.contextPacks,
            seedRecords: contextBundle.seedRecords,
            artifactSigner,
          }),
        ),
      );
    })
    .get("/:id/artifacts", (c) => {
      const taskId = c.req.param("id");
      const db = routeDb();
      const artifactSigner = dashboardArtifactSignerForContext(c, db);
      assertTaskExists(db, taskId);
      const rows = selectDashboardArtifactRowsForTask(db, taskId);
      return c.json(rows.map((row) => toDashboardArtifact(row, { artifactSigner })));
    });
}

export const tasksRoutes = createTasksRoutes();

function dashboardArtifactSignerForContext(
  c: Context,
  db: DrizzleDB,
): DashboardArtifactSigner {
  return createDashboardArtifactSigner({
    db,
    requesterAccountId: requesterAccountIdFromContext(c),
    accessTokenClaims: lunaAccessTokenClaimsFromContext(c),
  });
}

function assertTaskExists(db: DrizzleDB, taskId: string): void {
  const row = db
    .select({ id: tasks.id })
    .from(tasks)
    .where(eq(tasks.id, taskId))
    .get();
  if (!row) {
    throw new HTTPException(404, { message: `Task not found: ${taskId}` });
  }
}

function dashboardTaskSelection() {
  return {
    id: tasks.id,
    type: tasks.type,
    task_role_id: tasks.task_role_id,
    task_role_slug: tasks.task_role_slug,
    title: tasks.title,
    summary: tasks.summary,
    status: tasks.status,
    block_reason: tasks.block_reason,
    wake_at: tasks.wake_at,
    wake_reason: tasks.wake_reason,
    priority: tasks.priority,
    severity: tasks.severity,
    creator_user_id: tasks.creator_user_id,
    session_id: tasks.primary_session_id,
    primary_session_id: tasks.primary_session_id,
    source_message_id: tasks.source_message_id,
    source_entry_id: tasks.source_entry_id,
    context_json: sql<string>`${tasks.context_json}`,
    created_at: tasks.created_at,
    updated_at: tasks.updated_at,
    last_activity_at: tasks.last_activity_at,
  };
}

function selectDashboardTaskRows(db: DrizzleDB,predicate: ReturnType<ResourceRouteAccess["listPredicate"]>): TaskRow[] {
  return db
    .select(dashboardTaskSelection())
    .from(tasks)
    .where(predicate)
    .orderBy(desc(tasks.last_activity_at))
    .all();
}

function selectDashboardTaskRowById(
  db: DrizzleDB,
  taskId: string,
): TaskRow | undefined {
  return db
    .select(dashboardTaskSelection())
    .from(tasks)
    .where(eq(tasks.id, taskId))
    .get();
}


function selectDashboardTaskProjectionRows(
  db: DrizzleDB,
  taskRows: readonly TaskRow[],
  input: {
    readonly artifactSigner: DashboardArtifactSigner;
    readonly summaryOnly?: boolean | undefined;
  },
): DashboardTasksProjectionRows {
  const summaryOnly = input.summaryOnly === true;
  const taskIds = taskRows.map((row) => row.id);
  if (summaryOnly && taskIds.length === 0) {
    return {
      participantRows: [],
      identityRows: [],
      userRows: [],
      channelUserBindingRows: [],
      directRecipientRows: [],
      userIdentityLinkRows: [],
      sourceContextItems: [],
      subscriptionRows: [],
      sessionRows: [],
      surfaceRows: [],
      messageRows: [],
      displayTitleMessages: [],
      turnEntryRows: [],
      runRows: [],
      timelineRows: [],
      artifactRows: [],
      contextBundleRows: selectDashboardContextBundleRows(db, "task", []),
      artifactSigner: input.artifactSigner,
      summaryOnly: true,
    };
  }
  const sessionRows = db.select().from(sessions).all();
  return {
    participantRows: summaryOnly
      ? db
          .select()
          .from(taskParticipants)
          .where(inArray(taskParticipants.task_id, taskIds))
          .orderBy(asc(taskParticipants.created_at), asc(sql`rowid`))
          .all()
      : db
          .select()
          .from(taskParticipants)
          .orderBy(asc(taskParticipants.created_at), asc(sql`rowid`))
          .all(),
    identityRows: db.select().from(channelIdentities).all(),
    userRows: loadDashboardUserRows(db),
    channelUserBindingRows: db.select().from(channelUserBindings).all(),
    directRecipientRows: db.select().from(directRecipients).all(),
    userIdentityLinkRows: db.select().from(userIdentityLinks).all(),
    sourceContextItems: new ContextPackStore(db).listTaskSourceItems(),
    subscriptionRows: summaryOnly
      ? db
          .select()
          .from(taskSubscriptions)
          .where(inArray(taskSubscriptions.task_id, taskIds))
          .all()
      : db.select().from(taskSubscriptions).all(),
    sessionRows,
    surfaceRows: db.select().from(channelSurfaces).all(),
    messageRows: summaryOnly ? [] : selectTimelineMessageRows(db),
    displayTitleMessages: summaryOnly
      ? selectSessionDisplayTitleMessages(
          db,
          sessionRows.map((s) => s.id),
        )
      : undefined,
    turnEntryRows: summaryOnly ? [] : selectDashboardSessionTurnEntryRows(db),
    runRows: summaryOnly
      ? selectDashboardTaskRunSummaryRows(db, taskIds)
      : selectDashboardTaskRunRows(db),
    timelineRows: summaryOnly
      ? []
      : taskRows.flatMap(row=>selectDashboardTimelineEventRowsForTask(db,row.id)),
    artifactRows: summaryOnly
      ? selectDashboardArtifactSummaryRows(db, taskIds)
      : selectDashboardArtifactRows(db),
    contextBundleRows: selectDashboardContextBundleRows(
      db,
      "task",
      summaryOnly ? [] : taskIds,
    ),
    artifactSigner: input.artifactSigner,
    summaryOnly,
  };
}
function dashboardTaskRunSelection() {
  return {
    id: taskRuns.id,
    task_id: taskRuns.task_id,
    run_index: taskRuns.run_index,
    status: taskRuns.status,
    reason: taskRuns.reason,
    input_snapshot: sql<string>`${taskRuns.input_snapshot}`,
    materialized_prompt: taskRuns.materialized_prompt,
    runner_type: taskRuns.runner_type,
    runner_context_id: taskRuns.runner_context_id,
    source_message_id: taskRuns.source_message_id,
    started_at: taskRuns.started_at,
    finished_at: taskRuns.finished_at,
    pause_reason: taskRuns.pause_reason,
    cancel_reason: taskRuns.cancel_reason,
    error: taskRuns.error,
    final_report_artifact_id: taskRuns.final_report_artifact_id,
  };
}

function selectDashboardTaskRunSummaryRows(
  db: DrizzleDB,
  taskIds: readonly string[],
): TaskRunRow[] {
  if (taskIds.length === 0) return [];
  const rows = db
    .select({
      id: taskRuns.id,
      task_id: taskRuns.task_id,
      run_index: taskRuns.run_index,
      status: taskRuns.status,
      reason: taskRuns.reason,
      input_snapshot: sql<string>`'null'`,
      materialized_prompt: sql<string>`''`,
      runner_type: taskRuns.runner_type,
      runner_context_id: taskRuns.runner_context_id,
      source_message_id: taskRuns.source_message_id,
      started_at: taskRuns.started_at,
      finished_at: taskRuns.finished_at,
      pause_reason: taskRuns.pause_reason,
      cancel_reason: taskRuns.cancel_reason,
      error: taskRuns.error,
      final_report_artifact_id: taskRuns.final_report_artifact_id,
    })
    .from(taskRuns)
    .where(inArray(taskRuns.task_id, taskIds))
    .orderBy(asc(taskRuns.task_id), desc(taskRuns.run_index))
    .all();
  // List view only uses the latest run per task; full run history comes from GET /api/tasks/:id.
  const latestByTaskId = new Map<string, TaskRunRow>();
  for (const row of rows) {
    if (!latestByTaskId.has(row.task_id)) {
      latestByTaskId.set(row.task_id, row);
    }
  }
  return [...latestByTaskId.values()];
}

function selectDashboardTaskRunRows(db: DrizzleDB): TaskRunRow[] {
  return db
    .select(dashboardTaskRunSelection())
    .from(taskRuns)
    .orderBy(asc(taskRuns.task_id), asc(taskRuns.run_index))
    .all();
}

function selectDashboardTaskRunRowsForTask(
  db: DrizzleDB,
  taskId: string,
): TaskRunRow[] {
  return db
    .select(dashboardTaskRunSelection())
    .from(taskRuns)
    .where(eq(taskRuns.task_id, taskId))
    .orderBy(asc(taskRuns.run_index))
    .all();
}

function selectTimelineMessageRows(db: DrizzleDB): TimelineMessageRow[] {
  return db
    .select({ entry: sessionTimelineEntries, message: messages })
    .from(sessionTimelineEntries)
    .innerJoin(messages, eq(messages.id, sessionTimelineEntries.messageId))
    .orderBy(
      asc(messages.occurredAt),
      asc(sessionTimelineEntries.createdAt),
      asc(sessionTimelineEntries.id),
    )
    .all();
}

function selectDashboardSessionTurnEntryRows(
  db: DrizzleDB,
): SessionTurnEntryRow[] {
  return db
    .select()
    .from(sessionTurnEntries)
    .orderBy(asc(sessionTurnEntries.created_at), asc(sessionTurnEntries.id))
    .all();
}

function dashboardTimelineEventSelection() {
  return {
    id: timelineEvents.id,
    task_id: timelineEvents.task_id,
    session_id: timelineEvents.session_id,
    message_id: timelineEvents.message_id,
    actor_user_id: timelineEvents.actor_user_id,
    source_message_id: timelineEvents.source_message_id,
    type: timelineEvents.type,
    summary: timelineEvents.summary,
    data: sql<string | null>`${timelineEvents.data}`,
    visibility: timelineEvents.visibility,
    created_at: timelineEvents.created_at,
  };
}

function selectPrunedToolsSummaryForTask(
  db: DrizzleDB,
  taskId: string,
): { totalCount: number; byRunIndex: Record<string, number> } {
  const rows = db
    .select({ data: sql<string | null>`${timelineEvents.data}` })
    .from(timelineEvents)
    .where(
      and(
        eq(timelineEvents.task_id, taskId),
        eq(timelineEvents.type, "timeline.tools_pruned"),
      ),
    )
    .all();
  let totalCount = 0;
  const byRunIndex: Record<string, number> = {};
  for (const row of rows) {
    if (!row.data) continue;
    try {
      const parsed = JSON.parse(row.data) as Record<string, unknown>;
      const count =
        typeof parsed.prunedToolCount === "number" && parsed.prunedToolCount > 0
          ? parsed.prunedToolCount
          : 0;
      if (count <= 0) continue;
      totalCount += count;
      if (typeof parsed.runIndex === "number") {
        const key = String(parsed.runIndex);
        byRunIndex[key] = (byRunIndex[key] ?? 0) + count;
      }
    } catch {
      // Ignore malformed marker payloads.
    }
  }
  return { totalCount, byRunIndex };
}

function selectDashboardTimelineEventRowsForTask(
  db: DrizzleDB,
  taskId: string,
): TimelineEventRow[] {
  return db
    .select(dashboardTimelineEventSelection())
    .from(timelineEvents)
    .where(eq(timelineEvents.task_id, taskId))
    .orderBy(desc(timelineEvents.created_at),desc(timelineEvents.id))
    .limit(100)
    .all().reverse();
}

function dashboardArtifactSelection() {
  return {
    id: artifacts.id,
    task_id: artifacts.task_id,
    timeline_event_id: artifacts.timeline_event_id,
    type: artifacts.type,
    name: artifacts.name,
    mime_type: artifacts.mime_type,
    path: artifacts.path,
    content: artifacts.content,
    metadata: sql<string | null>`${artifacts.metadata}`,
    status: artifacts.status,
    retention_expires_at: artifacts.retention_expires_at,
    created_at: artifacts.created_at,
  };
}

function selectDashboardArtifactRows(db: DrizzleDB): ArtifactRow[] {
  return db
    .select(dashboardArtifactSelection())
    .from(artifacts)
    .orderBy(asc(artifacts.created_at))
    .all();
}

function selectDashboardArtifactSummaryRows(
  db: DrizzleDB,
  taskIds: readonly string[],
): ArtifactRow[] {
  if (taskIds.length === 0) return [];
  return db
    .select({
      id: artifacts.id,
      task_id: artifacts.task_id,
      timeline_event_id: artifacts.timeline_event_id,
      type: artifacts.type,
      name: artifacts.name,
      mime_type: artifacts.mime_type,
      path: artifacts.path,
      content: sql<string | null>`NULL`,
      metadata: sql<string | null>`NULL`,
      status: artifacts.status,
      retention_expires_at: artifacts.retention_expires_at,
      created_at: artifacts.created_at,
    })
    .from(artifacts)
    .where(inArray(artifacts.task_id, taskIds))
    .orderBy(asc(artifacts.created_at))
    .all();
}

function selectDashboardArtifactRowsForTask(
  db: DrizzleDB,
  taskId: string,
): ArtifactRow[] {
  return db
    .select(dashboardArtifactSelection())
    .from(artifacts)
    .where(eq(artifacts.task_id, taskId))
    .orderBy(asc(artifacts.created_at))
    .all();
}
