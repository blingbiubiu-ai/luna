import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { DataConnection } from "@/data";
import * as schema from "@/data/schema";
import { setLunaHome } from "@/shared";
import { SessionResolver } from "@/sessions/session-resolver";
import { SessionStore } from "@/sessions/session-store";
import { MessageStore } from "@/sessions/message-store";
import { RunnerContextStore } from "@/runners/runner-context-store";
import { InvocationStore } from "@/runners/invocation-store";
import { encodeInvocation } from "@/runners/invocation-codec";
import { RunnerOperationService } from "@/runners/operation-service";
import {
  _containerProtocolError,
  _isRetryableRunnerFailure,
  _runnerFailure,
  isUpstreamAuthExpiredError,
} from "@/runners/runner-output";
import { normalizeProviderFailure } from "../../apps/executor/src/providers/failure-normalizer";
import { TaskRunSupervisor } from "@/tasks/task-run-supervisor";
import { TaskRunStore } from "@/tasks/task-run-store";
import { GatewayError } from "@/server/gateway-error";
import type { LunaAccessTokenClaims } from "@/server/auth/access-token-service";
import type { NormalizedInboundMessage } from "@/channels";
import { fixtureSessionOwnership, fixtureUser } from "../helpers/platform-fixtures";
import { registerTestRunnerJob } from "./support/runner-job";

let home: string | undefined;
let connection: DataConnection<typeof schema> | undefined;

afterEach(() => {
  connection?.close();
  connection = undefined;
  if (home) {
    rmSync(home, { recursive: true, force: true });
    home = undefined;
  }
});

function setupTaskResultFixture() {
  home = mkdtempSync(join(tmpdir(), "luna-task-result-recovery-"));
  setLunaHome(home);
  connection = new DataConnection(schema);
  const db = connection.db;
  const scope = fixtureSessionOwnership(db, "feishu", "test");
  fixtureUser(db, scope.agent_id, "user");

  const inbound: NormalizedInboundMessage = {
    id: "om_source_1",
    channel: { id: "test", type: "feishu" },
    surface: { externalId: "oc_chat_1", kind: "group" },
    sender: {
      externalId: "user",
      kind: "user",
      requesterIdentity: {
        provider: "local",
        externalUserId: "user",
        canonicalUserId: "user",
      },
    },
    text: "请帮我做高级代码评审",
    mentions: [],
    addressing: { addressedToBot: true, reason: "mention" },
  };
  const session = new SessionResolver(new SessionStore(db)).resolveFromNormalizedInbound(inbound);
  const msg = new MessageStore(db).appendOnce({
    sessionId: session.id,
    channelMessageKey: inbound.id,
    role: "user",
    senderUserId: "user",
    content: [{ type: "text", text: inbound.text }],
    inbound,
    channel: inbound.channel,
    surface: inbound.surface,
    sender: inbound.sender,
  }).row;
  const context = new RunnerContextStore(db).resolveForSession(session.id, "codex");

  const now = Date.now();
  const taskId = "task_review_failed_1";
  const taskRunId = "task_run_failed_1";
  db.insert(schema.tasks)
    .values({
      id: taskId,
      type: "task",
      title: "高级代码评审",
      summary: "只读评审 MR diff",
      status: "failed",
      priority: "normal",
      creator_user_id: "user",
      primary_session_id: session.id,
      source_message_id: msg.id,
      agent_id: session.agent_id,
      shadow_id: session.shadow_id,
      created_at: now - 10_000,
      updated_at: now - 1_000,
      last_activity_at: now - 1_000,
    })
    .run();
  db.insert(schema.taskRuns)
    .values({
      id: taskRunId,
      task_id: taskId,
      run_index: 1,
      status: "failed",
      reason: "initial",
      runner_type: "claude",
      input_snapshot: {},
      error: "API Error: 502 Claude Code: Claude Code is no longer signed in",
      started_at: now - 9_000,
    })
    .run();

  let syntheticRunIndex = 90;
  const registerTaskResultInvocation = (invocationId: string, tokenId: string, runIdForOrigin: string) => {
    const claims: LunaAccessTokenClaims = {
      tokenId,
      actorUserId: "user",
      source: "runner",
      role: "runner",
      runnerKind: "main",
      agentId: session.agent_id,
      shadowId: session.shadow_id,
      sessionId: session.id,
      taskId,
      taskRunId: runIdForOrigin,
      runnerJobId: context.id,
      issuedAt: 1,
      expiresAt: Date.now() + 60_000,
    };
    db.insert(schema.accessTokens)
      .values({
        id: tokenId,
        agentId: claims.agentId,
        tokenHash: `hash-${tokenId}`,
        userId: "user",
        source: "runner",
        name: tokenId,
        role: "runner",
        issuedAt: 1,
        expiresAt: Date.now() + 60_000,
        createdAt: 1,
        metadataJson: { invocationId },
      })
      .run();

    const snapshot = encodeInvocation("main", {
      invocationId,
      turnId: `turn-${invocationId}`,
      runnerContext: context,
      signal: new AbortController().signal,
      input: {
        type: "task_result",
        sessionId: session.id,
        taskId,
        context: { sessionId: session.id, candidateOpenTasks: [] },
        result: {
          taskId,
          taskRunId: runIdForOrigin,
          status: "failed",
          title: "高级代码评审",
          summary: "只读评审 MR diff",
          evidenceSummary: ["Task runner failed [authentication_failed, non-retryable]"],
          userVisibleReport: "failed",
          artifactIds: [],
          nextActions: [],
        },
      },
    });
    const store = new InvocationStore(db);
    // Ensure taskRunId exists in task_runs if different from initial
    if (runIdForOrigin !== taskRunId && !db.select().from(schema.taskRuns).where(eq(schema.taskRuns.id, runIdForOrigin)).get()) {
      db.insert(schema.taskRuns)
        .values({
          id: runIdForOrigin,
          task_id: taskId,
          run_index: ++syntheticRunIndex,
          status: "failed",
          reason: "restart",
          runner_type: "claude",
          input_snapshot: {},
          started_at: now - 500,
        })
        .run();
    }
    registerTestRunnerJob(db, invocationId, claims, snapshot, `task-result:${runIdForOrigin}:${session.id}`);
    void store;
    return claims;
  };

  let restarts = 0;
  let creates = 0;
  const supervisor = new TaskRunSupervisor({
    db,
    runnerType: "mock",
    executeRun: async (run) => {
      if (run.reason === "restart") restarts++;
      else creates++;
      return { finalReportArtifactId: "artifact-ok" };
    },
  });
  const service = new RunnerOperationService(db, supervisor);

  return {
    db,
    session,
    taskId,
    taskRunId,
    service,
    registerTaskResultInvocation,
    counts: () => ({ restarts, creates }),
  };
}

describe("task_result turn task operations and retry guardrails", () => {
  test("allows task.restart and fallback task.create in task_result turn while rejecting session control ops", async () => {
    const f = setupTaskResultFixture();
    const claims = f.registerTaskResultInvocation("inv-1", "tok-1", f.taskRunId);

    const restartReceipt = await f.service.execute(claims, "task.restart", "req-restart-1", {
      taskId: f.taskId,
    });
    expect(restartReceipt.status).toBe("applied");
    expect(restartReceipt.taskIds).toEqual([f.taskId]);
    expect(new TaskRunStore(f.db).listRunsForTask(f.taskId).length).toBe(2);

    const createReceipt = await f.service.execute(claims, "task.create", "req-fallback-1", {
      title: "默认角色代码评审",
      summary: "高阶角色登录态失效，改用默认角色评审",
      facts: ["MR 8714330"],
    });
    expect(createReceipt.status).toBe("applied");
    expect(createReceipt.taskIds).toHaveLength(1);

    await expect(
      f.service.execute(claims, "session.clarify", "req-clarify-1", {
        question: "需要确认吗",
        expectedReply: "是或否",
      }),
    ).rejects.toMatchObject({ code: "unsupported_source", status: 409 });
  });

  test("enforces automatic restart and fallback create limits across task_result turns", async () => {
    const f = setupTaskResultFixture();
    const claims1 = f.registerTaskResultInvocation("inv-r1", "tok-r1", f.taskRunId);
    const claims2 = f.registerTaskResultInvocation("inv-r2", "tok-r2", "task_run_failed_2");
    const claims3 = f.registerTaskResultInvocation("inv-r3", "tok-r3", "task_run_failed_3");

    // 2 recoveries allowed (restart + update combined per task)
    expect((await f.service.execute(claims1, "task.restart", "r1", { taskId: f.taskId })).status).toBe("applied");
    expect(
      (await f.service.execute(claims2, "task.update", "u1", { taskId: f.taskId, updateSummary: "switch role" })).status,
    ).toBe("applied");

    // 3rd recovery (either restart or update) blocked by loop guardrail
    let err: unknown;
    try {
      await f.service.execute(claims3, "task.restart", "r3", { taskId: f.taskId });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(GatewayError);
    expect((err as GatewayError).code).toBe("task_result_retry_limit_exceeded");
    expect((err as GatewayError).status).toBe(409);

    await expect(
      f.service.execute(claims3, "task.update", "u2", { taskId: f.taskId, updateSummary: "another retry" }),
    ).rejects.toMatchObject({ code: "task_result_retry_limit_exceeded", status: 409 });

    // 2 fallback creates allowed, 3rd blocked
    expect(
      (await f.service.execute(claims1, "task.create", "c1", { title: "fallback 1", summary: "s", facts: [] })).status,
    ).toBe("applied");
    expect(
      (await f.service.execute(claims2, "task.create", "c2", { title: "fallback 2", summary: "s", facts: [] })).status,
    ).toBe("applied");

    await expect(
      f.service.execute(claims3, "task.create", "c3", { title: "fallback 3", summary: "s", facts: [] }),
    ).rejects.toMatchObject({ code: "task_result_retry_limit_exceeded", status: 409 });
  });
});

describe("upstream auth-expired failure classification", () => {
  test("classifies Magpie 502 Claude Code sign-in error as non-retryable authentication_failed", () => {
    const err = _containerProtocolError({
      error:
        "API Error: 502 Claude Code: Claude Code is no longer signed in; sign in again in magpie. This is a server-side issue, usually temporary — try again in a moment.",
      failure: {
        kind: "service_unavailable",
        provider: "claude",
        message: "API Error: 502 Claude Code: Claude Code is no longer signed in",
        httpStatus: 502,
      },
    });
    expect(isUpstreamAuthExpiredError(err)).toBe(true);
    expect(_runnerFailure(err)?.kind).toBe("authentication_failed");
    expect(_isRetryableRunnerFailure(err)).toBe(false);

    const executorFailure = normalizeProviderFailure(
      "claude",
      "API Error: 502 Claude Code: Claude Code is no longer signed in; sign in again in magpie. HTTP status: 502",
    );
    expect(executorFailure.kind).toBe("authentication_failed");
  });
});
