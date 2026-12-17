import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";

import { AgentSettingsStore } from "@/agents/agent-settings-store";
import { DataConnection } from "@/data";
import * as schema from "@/data/schema";
import { setLunaHome } from "@/shared";
import { TaskRunNotificationService } from "@/tasks/task-run-notification-service";
import { TaskStatusCardStore } from "@/tasks/task-status-card-store";
import { fixtureScope, fixtureSessionOwnership } from "../helpers/platform-fixtures";

let home: string;
let db: DataConnection;
let agentId: string;
let shadowId: string;
let ownerAccountId: string;
let ownerUserId: string;
let ownership: ReturnType<typeof fixtureSessionOwnership>;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "luna-task-status-cards-"));
  setLunaHome(home);
  db = new DataConnection(schema);
  ownership = fixtureSessionOwnership(db.db, "feishu", "feishu-default");
  agentId = ownership.agent_id;
  shadowId = ownership.shadow_id;
  const agent = db.db.select().from(schema.lunaAgents).where(eq(schema.lunaAgents.id, agentId)).get()!;
  ownerAccountId = agent.ownerAccountId;
  ownerUserId = db.db.select().from(schema.users).where(eq(schema.users.agentId, agentId)).get()!.id;
});

afterEach(() => {
  db.close();
  rmSync(home, { recursive: true, force: true });
});

function seedSession(id: string, groupId: string) {
  db.db.insert(schema.sessions).values({
    id,
    surface_key: `["v1","feishu","feishu-default","${groupId}","channel","rootless"]`,
    channel_type: "feishu",
    channel_id: "feishu-default",
    group_id: groupId,
    thread_key: null,
    root_message_key: null,
    parent_session_id: null,
    title: id,
    status: "active",
    created_by_user_id: ownerUserId,
    created_at: 1,
    updated_at: 1,
    last_activity_at: 1,
    ...ownership,
  }).run();
}

function seedTaskWithRun(taskId: string, sessionId: string, groupId: string, runId: string, runIndex = 1) {
  db.db.insert(schema.tasks).values({
    id: taskId,
    type: "task",
    title: "长期跟进需求",
    summary: "测试单卡复用",
    status: "running",
    priority: "medium",
    severity: null,
    creator_user_id: ownerUserId,
    primary_session_id: sessionId,
    source_message_id: null,
    source_entry_id: null,
    context_json: {},
    agent_id: agentId,
    shadow_id: shadowId,
    created_at: 1,
    updated_at: 1,
    last_activity_at: 1,
  }).run();
  db.db.insert(schema.taskSubscriptions).values({
    id: `sub_${taskId}_${sessionId}`,
    task_id: taskId,
    session_id: sessionId,
    channel_type: "feishu",
    channel_id: "feishu-default",
    group_id: groupId,
    thread_key: null,
    root_message_key: null,
    surface_key: `["v1","feishu","feishu-default","${groupId}","channel","rootless"]`,
    visibility: "full",
    notification_level: "major_updates",
    status_card_style: "native",
    created_at: 1,
    updated_at: 1,
  }).run();
  db.db.insert(schema.taskRuns).values({
    id: runId,
    task_id: taskId,
    run_index: runIndex,
    status: "running",
    reason: runIndex === 1 ? "initial" : "restart",
    input_snapshot: {},
    materialized_prompt: "",
    runner_type: "mock",
    runner_context_id: "ctx-1",
    source_message_id: null,
    started_at: 1,
    finished_at: null,
    cancel_reason: null,
    error: null,
    final_report_artifact_id: null,
  }).run();
}

describe("TaskStatusCards 1-card-per-task lifecycle", () => {
  test("default mode (sendOnQuietRuns=false) reuses a single card across waiting and restart runs until completed", async () => {
    seedSession("sess-a", "oc_group_a");
    seedTaskWithRun("task-1", "sess-a", "oc_group_a", "run-1", 1);

    let seq = 0;
    const ops: Array<Record<string, unknown>> = [];
    const channel = {
      send: async (_inbound: unknown, op: Record<string, unknown>) => {
        ops.push(op);
        if (op.replyMode === "update_status_card") {
          return { ...op, id: op.targetMessageId, channelId: "feishu-default" };
        }
        seq += 1;
        return { ...op, id: `om_card_${seq}`, channelId: "feishu-default" };
      },
    };
    const svc = new TaskRunNotificationService({ db: db.db, channelForNotification: () => channel as never });
    const store = new TaskStatusCardStore(db.db);

    // Run #1 starts -> creates card om_card_1.
    await svc.onRunCreated({ taskId: "task-1", taskRunId: "run-1", reason: "initial" });
    expect(store.listForTask("task-1")).toHaveLength(1);
    expect(store.listForTask("task-1")[0]).toMatchObject({ statusMessageId: "om_card_1", state: "active", taskRunId: "run-1" });

    // Run #1 pauses into waiting -> updates om_card_1 with statusCardState="active" (stays open!).
    db.db.update(schema.taskRuns).set({ status: "waiting", pause_reason: "等 QA 排期" }).where(eq(schema.taskRuns.id, "run-1")).run();
    await svc.onRunWaiting({ taskRunId: "run-1", reason: "等 QA 排期" });
    expect(store.listForTask("task-1")[0]?.state).toBe("active");
    expect(ops.at(-1)).toMatchObject({
      replyMode: "update_status_card",
      targetMessageId: "om_card_1",
      statusCardState: "active",
      statusCard: { status: "waiting" },
    });

    // Run #2 wakes up -> reuses om_card_1 (no second card created!).
    db.db.insert(schema.taskRuns).values({
      id: "run-2", task_id: "task-1", run_index: 2, status: "running", reason: "restart",
      input_snapshot: {}, materialized_prompt: "", runner_type: "mock", runner_context_id: "ctx-1",
      source_message_id: null, started_at: 2, finished_at: null, cancel_reason: null, error: null, final_report_artifact_id: null,
    }).run();
    await svc.onRunCreated({ taskId: "task-1", taskRunId: "run-2", reason: "restart" });
    expect(seq).toBe(1);
    expect(store.listForTask("task-1")).toHaveLength(1);
    expect(store.listForTask("task-1")[0]).toMatchObject({ statusMessageId: "om_card_1", state: "active", taskRunId: "run-2", runIndex: 2 });
    expect(ops.at(-1)).toMatchObject({
      replyMode: "update_status_card",
      targetMessageId: "om_card_1",
      statusCardState: "active",
      statusCard: { status: "running" },
    });

    // Run #2 completes -> closes om_card_1 as terminal.
    db.db.update(schema.taskRuns).set({ status: "completed" }).where(eq(schema.taskRuns.id, "run-2")).run();
    await svc.onRunCompleted({ taskRunId: "run-2" });
    expect(store.listForTask("task-1")[0]?.state).toBe("terminal");
    expect(ops.at(-1)).toMatchObject({
      replyMode: "update_status_card",
      targetMessageId: "om_card_1",
      statusCardState: "terminal",
      statusCard: { status: "completed" },
    });
  });

  test("rolls over to a fresh card automatically if upstream rejects updates on an expired card", async () => {
    seedSession("sess-r", "oc_group_r");
    seedTaskWithRun("task-roll", "sess-r", "oc_group_r", "run-r1", 1);

    let seq = 0;
    const channel = {
      send: async (_inbound: unknown, op: Record<string, unknown>) => {
        if (op.replyMode === "update_status_card" && op.targetMessageId === "om_card_1") {
          throw new Error("Feishu native progress rejected (999): COT already in terminal state.");
        }
        seq += 1;
        return { ...op, id: `om_card_${seq}`, channelId: "feishu-default" };
      },
    };
    const svc = new TaskRunNotificationService({ db: db.db, channelForNotification: () => channel as never });
    const store = new TaskStatusCardStore(db.db);

    await svc.onRunCreated({ taskId: "task-roll", taskRunId: "run-r1", reason: "initial" });
    db.db.update(schema.taskRuns).set({ status: "waiting" }).where(eq(schema.taskRuns.id, "run-r1")).run();
    db.db.insert(schema.taskRuns).values({
      id: "run-r2", task_id: "task-roll", run_index: 2, status: "running", reason: "restart",
      input_snapshot: {}, materialized_prompt: "", runner_type: "mock", runner_context_id: "ctx-1",
      source_message_id: null, started_at: 2, finished_at: null, cancel_reason: null, error: null, final_report_artifact_id: null,
    }).run();
    await svc.onRunCreated({ taskId: "task-roll", taskRunId: "run-r2", reason: "restart" });

    const cards = store.listForTask("task-roll");
    expect(cards).toHaveLength(2);
    expect(cards.find(c => c.statusMessageId === "om_card_1")?.state).toBe("terminal");
    expect(cards.find(c => c.statusMessageId === "om_card_2")).toMatchObject({ state: "active", taskRunId: "run-r2" });
  });

  test("onTaskTransferred cancels the active card in the old session and creates a new card in the target session", async () => {
    seedSession("sess-old", "oc_old");
    seedSession("sess-new", "oc_new");
    seedTaskWithRun("task-tr", "sess-old", "oc_old", "run-tr1", 1);

    let seq = 0;
    const ops: Array<Record<string, unknown>> = [];
    const channel = {
      send: async (_inbound: unknown, op: Record<string, unknown>) => {
        ops.push(op);
        if (op.replyMode === "update_status_card") {
          return { ...op, id: op.targetMessageId, channelId: "feishu-default" };
        }
        seq += 1;
        return { ...op, id: `om_tr_${seq}`, channelId: "feishu-default" };
      },
    };
    const svc = new TaskRunNotificationService({ db: db.db, channelForNotification: () => channel as never });
    const store = new TaskStatusCardStore(db.db);

    await svc.onRunCreated({ taskId: "task-tr", taskRunId: "run-tr1", reason: "initial" });
    db.db.insert(schema.taskSubscriptions).values({
      id: "sub_task-tr_sess-new",
      task_id: "task-tr",
      session_id: "sess-new",
      channel_type: "feishu",
      channel_id: "feishu-default",
      group_id: "oc_new",
      thread_key: null,
      root_message_key: null,
      surface_key: '["v1","feishu","feishu-default","oc_new","channel","rootless"]',
      visibility: "full",
      notification_level: "major_updates",
      status_card_style: "native",
      created_at: 2,
      updated_at: 2,
    }).run();
    await svc.onTaskTransferred({
      taskId: "task-tr",
      previousSessionId: "sess-old",
      targetSessionId: "sess-new",
      shouldSendCard: true,
    });

    const cards = store.listForTask("task-tr");
    expect(cards).toHaveLength(2);
    expect(cards.find(c => c.sessionId === "sess-old")).toMatchObject({ statusMessageId: "om_tr_1", state: "terminal" });
    expect(cards.find(c => c.sessionId === "sess-new")).toMatchObject({ statusMessageId: "om_tr_2", state: "active" });
    expect(ops[1]).toMatchObject({
      replyMode: "update_status_card",
      targetMessageId: "om_tr_1",
      statusCardState: "terminal",
      statusCard: { status: "cancelled" },
    });
    expect(ops[2]).toMatchObject({
      replyMode: "channel_message",
      sessionId: "sess-new",
      statusCardState: "active",
    });
  });

  test("sendOnQuietRuns=true switches to 1-card-per-run mode", async () => {
    seedSession("sess-p", "oc_p");
    seedTaskWithRun("task-p", "sess-p", "oc_p", "run-p1", 1);
    new AgentSettingsStore(db.db).save(ownerAccountId, agentId, {
      main: { taskProgressCard: { send: true, sendOnQuietRuns: true } },
    });

    let seq = 0;
    const channel = {
      send: async (_inbound: unknown, op: Record<string, unknown>) => {
        if (op.replyMode === "update_status_card") {
          return { ...op, id: op.targetMessageId, channelId: "feishu-default" };
        }
        seq += 1;
        return { ...op, id: `om_per_${seq}`, channelId: "feishu-default" };
      },
    };
    const svc = new TaskRunNotificationService({ db: db.db, channelForNotification: () => channel as never });
    const store = new TaskStatusCardStore(db.db);

    await svc.onRunCreated({ taskId: "task-p", taskRunId: "run-p1", reason: "initial" });
    db.db.update(schema.taskRuns).set({ status: "waiting" }).where(eq(schema.taskRuns.id, "run-p1")).run();
    await svc.onRunWaiting({ taskRunId: "run-p1", reason: "等外部" });
    expect(store.listForTask("task-p")[0]?.state).toBe("terminal");

    db.db.insert(schema.taskRuns).values({
      id: "run-p2", task_id: "task-p", run_index: 2, status: "running", reason: "restart",
      input_snapshot: {}, materialized_prompt: "", runner_type: "mock", runner_context_id: "ctx-1",
      source_message_id: null, started_at: 2, finished_at: null, cancel_reason: null, error: null, final_report_artifact_id: null,
    }).run();
    await svc.onRunCreated({ taskId: "task-p", taskRunId: "run-p2", reason: "restart" });

    expect(seq).toBe(2);
    expect(store.listForTask("task-p")).toHaveLength(2);
  });
});
