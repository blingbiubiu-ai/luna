import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { runClientCli } from "@luna/cli/main";
import { DataConnection } from "@/data";
import * as schema from "@/data/schema";
import { setLunaHome } from "@/shared";
import { SELF_ROUTINE_ORIGINS } from "@/agents/self-routines";
import { ChannelDirectoryStore } from "@/channels/directory-store";
import { finalizeRunnerReply } from "@/messaging/runner-answer";
import { sessionCommandsFor } from "@/messaging/session-command-service";
import { MessageStore } from "@/sessions/message-store";
import { SessionResolver } from "@/sessions/session-resolver";
import { SessionStore } from "@/sessions/session-store";
import { MainRunner, renderMainRunnerPrompt } from "@/main-runner/main-runner";
import {
  buildMainCapabilities,
  compactTurnCapabilities,
  isMainSelfRoutineInput,
  RUNNER_PROTOCOL_VERSION,
  shouldIgnoreMainTerminalOutput,
} from "@/runners/capabilities";
import { SessionRunnerAttemptStore } from "@/sessions/session-runner-attempt-store";
import { encodeInvocation } from "@/runners/invocation-codec";
import { InvocationStore } from "@/runners/invocation-store";
import { mainInvocations } from "@/runners/main-invocation-registry";
import { runnerMessageEnvelopeFromRow } from "@/runners/message-envelope";
import { RunnerOperationService } from "@/runners/operation-service";
import { RunnerContextStore } from "@/runners/runner-context-store";
import type { LunaAccessTokenClaims } from "@/server/auth/access-token-service";
import { createRunnerGroupRoutes } from "@/server/routes/runner-groups";
import { createRunnerMessageRoutes } from "@/server/routes/runner-messages";
import { createRunnerOperationRoutes } from "@/server/routes/runner-operations";
import { createRunnerProactivityRoutes } from "@/server/routes/runner-proactivity";
import { createRunnerProtocolV2Routes } from "@/server/routes/runner-protocol-v2";
import { createRunnerRequestRoutes } from "@/server/routes/runner-requests";
import { createSessionsRoutes } from "@/server/routes/sessions";
import { createTaskReportRoutes } from "@/server/routes/task-reports";
import { createTasksRoutes } from "@/server/routes/tasks";
import { TaskReportService } from "@/tasks/task-report-service";
import type { NormalizedInboundMessage } from "@/channels";
import {
  fixtureSessionOwnership,
  fixtureUser,
} from "../helpers/platform-fixtures";
import { registerTestRunnerJob } from "./support/runner-job";

let home: string;
let connection: DataConnection<typeof schema>;
let server: ReturnType<typeof Bun.serve> | undefined;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "luna-stage3-v2-"));
  setLunaHome(home);
  connection = new DataConnection(schema);
});

afterEach(async () => {
  server?.stop(true);
  server = undefined;
  if (connection) {
    await sessionCommandsFor(connection.db, () => undefined).stop();
    connection.close();
  }
  if (home) rmSync(home, { recursive: true, force: true });
});

function setupGroupInvocation() {
  const db = connection.db;
  const ownership = fixtureSessionOwnership(db, "feishu", "ch-v2");
  fixtureUser(db, ownership.agent_id, "colleague");
  const inbound: NormalizedInboundMessage = {
    id: "om_group_1",
    channel: { id: "ch-v2", type: "feishu" },
    surface: { externalId: "oc_group_v2", kind: "group" },
    sender: { externalId: "colleague", kind: "user" },
    text: "请帮我开话题排查这个问题",
    mentions: [],
    addressing: { addressedToBot: true, reason: "mention" },
  };
  new ChannelDirectoryStore(db).upsertSurface({
    channel: inbound.channel,
    surface: inbound.surface,
  });
  const session = new SessionResolver(
    new SessionStore(db),
  ).resolveFromNormalizedInbound(inbound);
  const msgRow = new MessageStore(db).appendOnce({
    sessionId: session.id,
    channelMessageKey: inbound.id,
    role: "user",
    senderUserId: "colleague",
    content: [{ type: "text", text: inbound.text }],
    inbound,
    channel: inbound.channel,
    surface: inbound.surface,
    sender: inbound.sender,
  }).row;

  const context = new RunnerContextStore(db).resolveForSession(
    session.id,
    "codex",
  );
  const invocationId = "inv-v2-main";
  const controller = new AbortController();
  const invStore = new InvocationStore(db);
  controller.signal.addEventListener("abort", () =>
    invStore.revoke(invocationId, "cancelled"),
  );
  const mainInput = {
    type: "user_messages" as const,
    messages: [
      {
        ...runnerMessageEnvelopeFromRow({ row: msgRow, rawMessage: inbound }),
        rawMessage: inbound,
      },
    ],
    latestMessage: inbound,
    context: { sessionId: session.id, candidateOpenTasks: [] },
  };
  mainInvocations(db).set(invocationId, {
    invocationId,
    turnId: "turn-v2-1",
    runnerContext: context,
    signal: controller.signal,
    input: mainInput,
  });

  const claims: LunaAccessTokenClaims = {
    tokenId: "tok-v2-main",
    actorUserId: "colleague",
    source: "runner",
    role: "runner",
    runnerKind: "main",
    agentId: session.agent_id,
    shadowId: session.shadow_id,
    sessionId: session.id,
    runnerJobId: context.id,
    issuedAt: 1,
    expiresAt: Date.now() + 60_000,
  };
  db.insert(schema.accessTokens)
    .values({
      id: claims.tokenId,
      agentId: claims.agentId,
      tokenHash: "hash-v2-main",
      userId: "colleague",
      source: "runner",
      name: "v2-test",
      role: "runner",
      issuedAt: 1,
      expiresAt: claims.expiresAt,
      createdAt: 1,
      metadataJson: { invocationId },
    })
    .run();
  const snapshot = encodeInvocation(
    "main",
    mainInvocations(db).get(invocationId)!,
  );
  registerTestRunnerJob(db, invocationId, claims, snapshot, "turn-v2-1");

  let sentCount = 0;
  const channelFor = () => ({
    send: async (_in: unknown, op: Record<string, unknown>) => {
      sentCount++;
      return { ...op, id: `out-${sentCount}`, channelId: "ch-v2" } as never;
    },
  });
  sessionCommandsFor(db, channelFor).start();

  const ops = new RunnerOperationService(db, {
    startInitialRun: () => ({ id: "run-v2-1" } as never),
    restartTaskRun: () => ({ id: "run-v2-2" } as never),
    cancelTaskRun: () => undefined,
  });
  const reports = new TaskReportService(db, async () => {});

  const app = new Hono<{
    Variables: {
      lunaAccessTokenClaims: LunaAccessTokenClaims;
      lunaRequestAuthKind: string;
      dashboardAuthSession: unknown;
    };
  }>()
    .use("*", async (c, next) => {
      c.set("lunaAccessTokenClaims", claims);
      c.set("lunaRequestAuthKind", "luna-access-token");
      c.set("dashboardAuthSession", { authenticated: true, account: null });
      await next();
    })
    .route("/api/runner", createRunnerProtocolV2Routes({ db, channelFor }))
    .route("/api/runner", createRunnerMessageRoutes({ db, channelFor }))
    .route("/api/runner", createRunnerProactivityRoutes({ db, channelFor }))
    .route("/api/runner", createRunnerRequestRoutes({ db, channelFor }))
    .route("/api/runner", createRunnerGroupRoutes({ db, channelFor }))
    .route("/api/runner", createRunnerOperationRoutes(ops))
    .route("/api/runner/task-reports", createTaskReportRoutes(reports))
    .route("/api/sessions", createSessionsRoutes({ db }))
    .route("/api/tasks", createTasksRoutes({ db }));

  return {
    db,
    app,
    session,
    msgRow,
    mainInput,
    invocationId,
    claims,
    sentCount: () => sentCount,
  };
}

test("Protocol v2 renders <capabilities> and <events> envelopes and suppresses legacy v1 tags", () => {
  const f = setupGroupInvocation();
  const capabilities = buildMainCapabilities(f.db, f.mainInput, {
    agentId: f.session.agent_id,
    shadowId: f.session.shadow_id,
    actorUserId: "colleague",
  });
  expect(capabilities.protocolVersion).toBe(RUNNER_PROTOCOL_VERSION);
  expect(capabilities.turn.originKind).toBe("user_messages");
  expect(capabilities.turn.terminalOutputMode).toBe("reply_current_session");
  expect(capabilities.turn.allowSilent).toBe(true);

  const prompt = renderMainRunnerPrompt(f.mainInput, {
    db: f.db,
    capabilities,
    timezone: "Asia/Shanghai",
  });
  expect(prompt).toContain("<capabilities>");
  expect(prompt).toContain("<events>");
  expect(prompt).toContain("<now>");
  expect(prompt).not.toContain("<messages>");
  expect(prompt).not.toContain("<trigger>");
  expect(prompt).not.toContain("<task_result>");

  // Normal turn `<capabilities>` omits static identity/commands/addressScope and idle governance.
  const capMatch = prompt.match(/<capabilities>\n([\s\S]*?)\n<\/capabilities>/);
  expect(capMatch).toBeTruthy();
  const renderedCap = JSON.parse(capMatch![1]!);
  expect(renderedCap).toEqual({
    turn: {
      originKind: "user_messages",
      allowSilent: true,
      terminalOutputMode: "reply_current_session",
    },
  });

  // Active quiet hours or quota consumption surfaces outboundGovernance on normal turns.
  const quietSummary = compactTurnCapabilities({
    ...capabilities,
    outboundGovernance: {
      heartbeatApprovalRequired: true,
      sessionHourlyLimit: 3,
      sessionHourlyUsed: 1,
      sessionHourlyRemaining: 2,
      recipientDailyLimit: 10,
      quietHours: null,
      inQuietHours: false,
      quietHoursEndsAt: null,
    },
  });
  expect(quietSummary.outboundGovernance?.sessionHourlyUsed).toBe(1);
  expect(quietSummary.commands).toBeUndefined();

  // Self-routine turns switch terminalOutputMode to "ignored" and isMainSelfRoutineInput returns true.
  const heartbeatTriggerId = "hb-cmd-1";
  f.db
    .insert(schema.sessionCommands)
    .values({
      id: heartbeatTriggerId,
      kind: "session.invoke",
      sessionId: f.session.id,
      sourceSessionId: f.session.id,
      actorUserId: "colleague",
      originId: `${SELF_ROUTINE_ORIGINS.heartbeat}${f.session.shadow_id}:1`,
      dedupeKey: "hb-1",
      payload: { content: "heartbeat check" },
      status: "running",
      correlationId: heartbeatTriggerId,
      hops: 2,
      availableAt: 1,
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  const hbInput = {
    type: "session_trigger" as const,
    triggerId: heartbeatTriggerId,
    instruction: "heartbeat check",
    correlationId: heartbeatTriggerId,
    hops: 2,
    sourceSessionId: f.session.id,
    requesterUserId: "colleague",
    artifactRefs: [],
    context: { sessionId: f.session.id, candidateOpenTasks: [] },
  };
  expect(isMainSelfRoutineInput(f.db, hbInput)).toBe(true);
  const hbCaps = buildMainCapabilities(f.db, hbInput, {
    agentId: f.session.agent_id,
    shadowId: f.session.shadow_id,
  });
  expect(hbCaps.identity.routineKind).toBe("heartbeat");
  expect(hbCaps.turn.terminalOutputMode).toBe("ignored");
  expect(hbCaps.addressScope.allowCurrent).toBe(false);

  const hbPrompt = renderMainRunnerPrompt(hbInput, {
    db: f.db,
    capabilities: hbCaps,
    timezone: "Asia/Shanghai",
  });
  const hbCapMatch = hbPrompt.match(/<capabilities>\n([\s\S]*?)\n<\/capabilities>/);
  expect(hbCapMatch).toBeTruthy();
  const renderedHbCap = JSON.parse(hbCapMatch![1]!);
  expect(renderedHbCap.turn).toEqual({
    originKind: "self_routine",
    allowSilent: true,
    terminalOutputMode: "ignored",
    routineKind: "heartbeat",
  });
  expect(renderedHbCap.commands).toContain("say --via-main");
  expect(renderedHbCap.outboundGovernance).toBeDefined();

  // schedule_fired turns also ignore terminal output, keep allowCurrent=true, and are not classified as heartbeat.
  const scheduleTriggerId = "sched-cmd-1";
  f.db
    .insert(schema.sessionCommands)
    .values({
      id: scheduleTriggerId,
      kind: "session.invoke",
      sessionId: f.session.id,
      sourceSessionId: f.session.id,
      actorUserId: "colleague",
      originId: `schedule:${f.session.id}:occ-1`,
      dedupeKey: "sched-1",
      payload: { content: "09:30 QA review check" },
      status: "running",
      correlationId: scheduleTriggerId,
      hops: 2,
      availableAt: 1,
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  const scheduleInput = {
    type: "session_trigger" as const,
    triggerId: scheduleTriggerId,
    instruction: "09:30 QA review check",
    correlationId: scheduleTriggerId,
    hops: 2,
    sourceSessionId: f.session.id,
    requesterUserId: "colleague",
    artifactRefs: [],
    context: { sessionId: f.session.id, candidateOpenTasks: [] },
  };
  expect(isMainSelfRoutineInput(f.db, scheduleInput)).toBe(false);
  expect(shouldIgnoreMainTerminalOutput(f.db, scheduleInput)).toBe(true);
  const schedCaps = buildMainCapabilities(f.db, scheduleInput, {
    agentId: f.session.agent_id,
    shadowId: f.session.shadow_id,
  });
  expect(schedCaps.turn.originKind).toBe("schedule_fired");
  expect(schedCaps.turn.terminalOutputMode).toBe("ignored");
  expect(schedCaps.turn.allowSilent).toBe(true);
  expect(schedCaps.addressScope.allowCurrent).toBe(true);
  const schedCompact = compactTurnCapabilities(schedCaps);
  expect(schedCompact.turn).toEqual({
    originKind: "schedule_fired",
    allowSilent: true,
    terminalOutputMode: "ignored",
  });
  expect(schedCompact.commands).toBeUndefined();
});

test("MainRunner skips service-final-answer on schedule_fired turns so terminal wrap-up prose never leaks to the chat", async () => {
  const f = setupGroupInvocation();
  const scheduleTriggerId = "sched-cmd-leak-guard";
  f.db
    .insert(schema.sessionCommands)
    .values({
      id: scheduleTriggerId,
      kind: "session.invoke",
      sessionId: f.session.id,
      sourceSessionId: f.session.id,
      actorUserId: "colleague",
      originId: `schedule:${f.session.id}:occ-2`,
      dedupeKey: "sched-leak-guard",
      payload: { content: "检查 QA Review 并在群里提醒" },
      status: "running",
      correlationId: scheduleTriggerId,
      hops: 2,
      availableAt: 1,
      createdAt: 1,
      updatedAt: 1,
    })
    .run();

  const runnerContextStore = new RunnerContextStore(f.db);
  const runnerContext = runnerContextStore.resolveForSession(
    f.session.id,
    "mock",
  );
  const mainRunner = new MainRunner({
    runner: {
      type: "mock",
      async *stream(_userMessage, options) {
        const sid = options?.runnerSessionId ?? "prov_sched_1";
        yield {
          id: sid,
          session_id: sid,
          role: "system",
          subtype: "init",
          content: [],
        } as never;
        yield {
          id: "asst_sched_1",
          session_id: sid,
          role: "assistant",
          final: true,
          content: [
            {
              type: "text",
              text: "09:30 复核完成：已在群里发消息 om_xxx，12:00 继续复核。",
            },
          ],
        } as never;
      },
    },
    runnerContextStore,
    attemptStore: new SessionRunnerAttemptStore(f.db),
    serviceAuthDb: f.db,
    accessTokenSigningSecret: "test-signing-secret-32-bytes-minimum",
  });

  const completion = await mainRunner.run({
    runnerContext,
    input: {
      type: "session_trigger",
      triggerId: scheduleTriggerId,
      instruction: "检查 QA Review 并在群里提醒",
      correlationId: scheduleTriggerId,
      hops: 2,
      sourceSessionId: f.session.id,
      requesterUserId: "colleague",
      artifactRefs: [],
      context: { sessionId: f.session.id, candidateOpenTasks: [] },
    },
  });
  expect(completion.status).toBe("completed");
  const leaked = f.db
    .select()
    .from(schema.sessionCommands)
    .all()
    .filter(
      cmd =>
        cmd.kind === "message.send" &&
        cmd.originId === scheduleTriggerId &&
        cmd.dedupeKey.endsWith(":service-final-answer"),
    );
  expect(leaked).toHaveLength(0);
});

test("request_opened, request_message, and request_update turns ignore terminal output and never leak wrap-up prose", async () => {
  const f = setupGroupInvocation();
  const cases = [
    {
      originKind: "request_opened" as const,
      id: "req-opened-cmd-1",
      originId: "request-opened:req_1",
      payload: {
        content: "请以 owner 单人卡片发到群里确认",
        requestOpened: {
          requestId: "req_1",
          mode: "delegate",
          goal: "请以 owner 单人卡片发到群里确认",
          source: "task:task_1",
          originSessionId: f.session.id,
          originTaskId: "task_1",
          targetAddress: "main",
        },
      },
    },
    {
      originKind: "request_message" as const,
      id: "req-message-cmd-1",
      originId: "request-message:req_1:1",
      payload: {
        content: "补充说明",
        requestMessage: {
          requestId: "req_1",
          text: "补充说明",
          source: "task:task_1",
        },
      },
    },
    {
      originKind: "request_update" as const,
      id: "req-update-cmd-1",
      originId: "request-result:req_2",
      payload: {
        content: "owner 已选择再等等看",
        requestUpdate: {
          requestId: "req_2",
          mode: "card",
          status: "done",
          goal: "是否触发流水线",
          selectedOption: "再等等看",
        },
      },
    },
  ];

  for (const c of cases) {
    f.db
      .insert(schema.sessionCommands)
      .values({
        id: c.id,
        kind: "session.invoke",
        sessionId: f.session.id,
        sourceSessionId: f.session.id,
        actorUserId: "colleague",
        originId: c.originId,
        dedupeKey: `dedupe-${c.id}`,
        payload: c.payload,
        status: "running",
        correlationId: c.id,
        hops: 2,
        availableAt: 1,
        createdAt: 1,
        updatedAt: 1,
      })
      .run();

    const triggerInput = {
      type: "session_trigger" as const,
      triggerId: c.id,
      instruction: c.payload.content,
      correlationId: c.id,
      hops: 2,
      sourceSessionId: f.session.id,
      requesterUserId: "colleague",
      artifactRefs: [],
      context: { sessionId: f.session.id, candidateOpenTasks: [] },
    };
    expect(isMainSelfRoutineInput(f.db, triggerInput)).toBe(false);
    expect(shouldIgnoreMainTerminalOutput(f.db, triggerInput)).toBe(true);
    const caps = buildMainCapabilities(f.db, triggerInput, {
      agentId: f.session.agent_id,
      shadowId: f.session.shadow_id,
    });
    expect(caps.turn.originKind).toBe(c.originKind);
    expect(caps.turn.terminalOutputMode).toBe("ignored");
    expect(caps.turn.allowSilent).toBe(true);
    expect(caps.addressScope.allowCurrent).toBe(true);
    const compact = compactTurnCapabilities(caps);
    expect(compact.turn).toEqual({
      originKind: c.originKind,
      allowSilent: true,
      terminalOutputMode: "ignored",
    });
    expect(compact.commands).toBeUndefined();
  }

  const runnerContextStore = new RunnerContextStore(f.db);
  const runnerContext = runnerContextStore.resolveForSession(
    f.session.id,
    "mock",
  );
  const mainRunner = new MainRunner({
    runner: {
      type: "mock",
      async *stream(_userMessage, options) {
        const sid = options?.runnerSessionId ?? "prov_req_opened_1";
        yield {
          id: sid,
          session_id: sid,
          role: "system",
          subtype: "init",
          content: [],
        } as never;
        yield {
          id: "asst_req_opened_1",
          session_id: sid,
          role: "assistant",
          final: true,
          content: [
            {
              type: "text",
              text: "已向王华杰发出单人卡片，确认“重试/触发流水线”还是“再等等看”。",
            },
          ],
        } as never;
      },
    },
    runnerContextStore,
    attemptStore: new SessionRunnerAttemptStore(f.db),
    serviceAuthDb: f.db,
    accessTokenSigningSecret: "test-signing-secret-32-bytes-minimum",
  });

  const completion = await mainRunner.run({
    runnerContext,
    input: {
      type: "session_trigger",
      triggerId: "req-opened-cmd-1",
      instruction: "请以 owner 单人卡片发到群里确认",
      correlationId: "req-opened-cmd-1",
      hops: 2,
      sourceSessionId: f.session.id,
      requesterUserId: "colleague",
      artifactRefs: [],
      context: { sessionId: f.session.id, candidateOpenTasks: [] },
    },
  });
  expect(completion.status).toBe("completed");
  const leaked = f.db
    .select()
    .from(schema.sessionCommands)
    .all()
    .filter(
      cmd =>
        cmd.kind === "message.send" &&
        cmd.originId === "req-opened-cmd-1" &&
        cmd.dedupeKey.endsWith(":service-final-answer"),
    );
  expect(leaked).toHaveLength(0);
});

test("Protocol v2 rejects x-luna-protocol-version < 2 with HTTP 426 and serves /api/runner/whoami", async () => {
  const f = setupGroupInvocation();
  const v1Res = await f.app.request("/api/runner/whoami", {
    headers: { "x-luna-protocol-version": "1" },
  });
  expect(v1Res.status).toBe(426);
  expect(await v1Res.json()).toMatchObject({
    error: "protocol_version_unsupported",
  });

  const v2Res = await f.app.request("/api/runner/whoami", {
    headers: { "x-luna-protocol-version": "2" },
  });
  expect(v2Res.status).toBe(200);
  const body = (await v2Res.json()) as {
    capabilities: { protocolVersion: number; commands: string[] };
  };
  expect(body.capabilities.protocolVersion).toBe(2);
  expect(body.capabilities.commands).toContain("say");
});

test("CLI Protocol v2 derives idempotency, rejects legacy commands/flags, queries unified commands ledger, and suppresses parent-group duplicate reply on direct topic launch", async () => {
  const f = setupGroupInvocation();
  const otherSession = new SessionStore(f.db).createLocalSession("colleague", {
    agentId: f.session.agent_id,
    shadowId: f.session.shadow_id,
  });
  server = Bun.serve({
    port: 0,
    fetch: req => f.app.fetch(req),
  });
  const env = {
    LUNA_SERVICE_URL: `http://127.0.0.1:${server.port}`,
    LUNA_ACCESS_TOKEN: "test-token",
    LUNA_INVOCATION_ID: f.invocationId,
    LUNA_SESSION_ID: f.session.id,
    LUNA_AGENT_ID: f.session.agent_id,
  };

  // Legacy commands and flags are rejected cleanly.
  expect((await runClientCli(["messages", "send", "--text", "hi"], env)).status).toBe("error");
  expect((await runClientCli(["task", "list"], env)).status).toBe("error");
  expect((await runClientCli(["session", "messages"], env)).status).toBe("error");
  expect((await runClientCli(["asks", "list"], env)).status).toBe("error");
  expect((await runClientCli(["requests", "list"], env)).status).toBe("error");
  expect((await runClientCli(["ask", "create", "--to", `session:${otherSession.id}`, "--text", "hi"], env)).status).toBe("error");
  expect((await runClientCli(["ask", "update", "req_1", "--done", "--text", "ok"], env)).status).toBe("error");
  expect((await runClientCli(["handoffs", "list"], env)).status).toBe("error");
  expect((await runClientCli(["handoff", "--to", `session:${otherSession.id}`, "--text", "hi"], env)).status).toBe("error");
  expect((await runClientCli(["sessions", "create-thread", "--handoff", "legacy"], env)).status).toBe("error");
  expect((await runClientCli(["say", "--text", "hi", "--request-id", "old"], env)).status).toBe("error");

  // `luna whoami`
  const whoami = await runClientCli(["whoami"], env);
  expect(whoami.status).toBe("ok");
  expect(JSON.parse(whoami.output!).capabilities.protocolVersion).toBe(2);

  // `luna say` to `current` requires explicit `--purpose`; identical calls deduplicate and `--repeat` sends again.
  const sayMissingPurpose = await runClientCli(["say", "--text", "进度更新"], env);
  expect(sayMissingPurpose.status).toBe("error");
  expect(sayMissingPurpose.code).toBe("invalid_say_command");

  const say1 = await runClientCli(["say", "--purpose", "progress", "--text", "进度更新"], env);
  expect(say1.status).toBe("ok");
  const say1Json = JSON.parse(say1.output!) as { commandId: string; status: string };
  expect(say1Json.status).toBe("sent");
  const sayDup = await runClientCli(["say", "--purpose", "progress", "--text", "进度更新"], env);
  expect(JSON.parse(sayDup.output!).commandId).toBe(say1Json.commandId);
  expect(f.sentCount()).toBe(1);

  const sayRepeat = await runClientCli(["say", "--purpose", "progress", "--text", "进度更新", "--repeat"], env);
  expect(sayRepeat.status).toBe("ok");
  expect(JSON.parse(sayRepeat.output!).commandId).not.toBe(say1Json.commandId);
  expect(f.sentCount()).toBe(2);

  // Unified `luna commands status` & `wait` inspect ledgers.
  const cmdStatus = await runClientCli(["commands", "status", say1Json.commandId], env);
  expect(cmdStatus.status).toBe("ok");
  expect(JSON.parse(cmdStatus.output!)).toMatchObject({
    commandId: say1Json.commandId,
    kind: "message.send",
    status: "sent",
  });

  // Direct `luna ask --to ...` + `luna commands status <requestId>`
  const askRes = await runClientCli(
    [
      "ask",
      "--to",
      `session:${otherSession.id}`,
      "--text",
      "是否继续？",
      "--options",
      '["继续","暂停"]',
    ],
    env,
  );
  expect(askRes.status).toBe("ok");
  const askJson = JSON.parse(askRes.output!) as { requestId: string; commandId: string };
  const askCmdStatus = await runClientCli(["commands", "status", askJson.requestId], env);
  expect(askCmdStatus.status).toBe("ok");
  expect(JSON.parse(askCmdStatus.output!)).toMatchObject({
    commandId: askJson.requestId,
    kind: "request",
    status: "open",
  });

  // Direct topic launch: `luna sessions create-thread` + `luna say --to session:<topicId>` materializes topic and suppresses duplicate parent-group reply!
  const threadRes = await runClientCli(
    [
      "sessions",
      "create-thread",
      "--title",
      "异常排查",
    ],
    env,
  );
  expect(threadRes.status).toBe("ok");
  const threadJson = JSON.parse(threadRes.output!) as {
    commandId: string;
    targetSessionId: string;
  };
  expect(threadJson.targetSessionId).toBeTruthy();

  const topicOpening = await runClientCli(
    [
      "say",
      "--to",
      `session:${threadJson.targetSessionId}`,
      "--text",
      "已开话题，正在启动排查任务。",
    ],
    env,
  );
  expect(topicOpening.status).toBe("ok");

  const topicOpeningJson = JSON.parse(topicOpening.output!) as { commandId: string };

  const opLedger = await runClientCli(["commands", "status", threadJson.commandId], env);
  expect(JSON.parse(opLedger.output!)).toMatchObject({
    commandId: threadJson.commandId,
    kind: "session.create_thread",
    status: "applied",
  });

  // Source turn terminal text is suppressed automatically when anchored thread already received opening/Task!
  const settlement = finalizeRunnerReply(f.db, {
    sessionId: f.session.id,
    originId: "turn-v2-1",
    invocationId: f.invocationId,
    text: "已为您创建话题跟进",
    allowSilent: true,
    actorUserId: "colleague",
  });
  expect(settlement).toEqual({
    kind: "thread_handoff",
    commandId: topicOpeningJson.commandId,
  });
});
