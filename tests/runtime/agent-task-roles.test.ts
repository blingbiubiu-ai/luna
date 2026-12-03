import { afterEach, beforeEach, expect, test } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { ActiveAgentConfigService, AgentProfileStore, AgentSecretCipher } from "@/agent-config";
import { AgentTaskDefaultModelStore } from "@/agents/agent-task-default-model-store";
import { AgentTaskRoleStore } from "@/agents/agent-task-role-store";
import { ShadowModelSelectionStore } from "@/agents/shadow-model-selection-store";
import { DataConnection } from "@/data";
import * as schema from "@/data/schema";
import { buildTaskRunPrompt } from "@/kernel/task-run-handler";
import { renderMainRunnerPrompt } from "@/main-runner/main-runner";
import { encodeInvocation } from "@/runners/invocation-codec";
import { InvocationService } from "@/runners/invocation-service";
import { InvocationStore } from "@/runners/invocation-store";
import { operationSchemas } from "@/runners/operation-contract";
import { RunnerContextStore } from "@/runners/runner-context-store";
import { createPlatformAgentRoutes } from "@/server/routes/platform-agents";
import { config, setLunaHome } from "@/shared";
import { TaskRunSupervisor } from "@/tasks/task-run-supervisor";
import { fixtureScope } from "../helpers/platform-fixtures";

let home: string;
let previousHome: string;
let db: DataConnection<typeof schema>;
let alice: ReturnType<typeof fixtureScope>;
let bob: ReturnType<typeof fixtureScope>;
let profiles: AgentProfileStore;
let active: ActiveAgentConfigService;
let first: ReturnType<AgentProfileStore["createProfile"]>;
let second: ReturnType<AgentProfileStore["createProfile"]>;

beforeEach(() => {
  previousHome = config.paths.home;
  home = mkdtempSync(join(tmpdir(), "luna-task-roles-"));
  setLunaHome(home);
  db = new DataConnection(schema);
  alice = fixtureScope(db.db, "alice");
  bob = fixtureScope(db.db, "bob");
  const cipher = AgentSecretCipher.fromEnvironment({
    LUNA_AGENT_CONFIG_MASTER_KEY: randomBytes(32).toString("base64"),
  });
  profiles = new AgentProfileStore(db.db, cipher, "alice");
  active = new ActiveAgentConfigService(db.db, cipher);
  first = profiles.createProfile({
    name: "General",
    agentType: "codex",
    model: "model-general",
    env: {},
    secrets: { OPENAI_API_KEY: { set: "general-secret" } },
  });
  second = profiles.createProfile({
    name: "Deep Coder",
    agentType: "claude",
    model: "claude-opus-4-6",
    env: {},
    secrets: { ANTHROPIC_API_KEY: { set: "coder-secret" } },
  });
  for (const profile of [first, second]) {
    profiles.recordValidation(profile.latestRevision.id, { success: true, message: "ok" });
  }
  active.activate(alice.agentId, first.latestRevision.id, "alice");
});

afterEach(() => {
  db.close();
  setLunaHome(previousHome);
  rmSync(home, { recursive: true, force: true });
});

function app(actor = "alice") {
  return new Hono()
    .use("*", async (c, next) => {
      (c as any).set("dashboardAuthSession", {
        authenticated: true,
        account: { id: actor, name: actor, provider: "test" },
      });
      (c as any).set("lunaRequestAuthKind", "dashboard-cookie");
      await next();
    })
    .route("/agents", createPlatformAgentRoutes(db.db));
}

const rolesPath = () => `/agents/${alice.agentId}/task-roles`;

test("task role CRUD API enforces ownership, validation, slug uniqueness and hides secrets", async () => {
  const createRes = await app().request(rolesPath(), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      slug: "Coding-Deep",
      name: "深度编码",
      description: "复杂代码重构与排障",
      revisionId: second.latestRevision.id,
      promptInstructions: "优先补齐回归测试",
    }),
  });
  expect(createRes.status).toBe(201);
  const created = (await createRes.json()) as { role: { id: string; slug: string; model: string; agentType: string } };
  expect(created.role).toMatchObject({
    slug: "coding-deep",
    model: "claude-opus-4-6",
    agentType: "claude",
  });

  // Duplicate slug rejected
  const dupRes = await app().request(rolesPath(), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      slug: "coding-deep",
      name: "Duplicate",
      description: "dup",
      revisionId: second.latestRevision.id,
    }),
  });
  expect(dupRes.status).toBe(409);

  // Foreign profile rejected
  const foreign = new AgentProfileStore(db.db, undefined, "bob").createProfile({
    name: "Foreign",
    agentType: "codex",
    model: "foreign",
    env: {},
    secrets: {},
  });
  const foreignRes = await app().request(rolesPath(), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      slug: "foreign",
      name: "Foreign",
      description: "foreign",
      revisionId: foreign.latestRevision.id,
    }),
  });
  expect(foreignRes.status).toBe(409);

  // Unvalidated draft rejected
  const draft = profiles.createRevision(second.id, { model: "draft-model", env: {}, secrets: {} });
  const draftRes = await app().request(rolesPath(), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      slug: "draft-role",
      name: "Draft",
      description: "draft",
      revisionId: draft.id,
    }),
  });
  expect(draftRes.status).toBe(409);

  // Non-owner rejected
  expect((await app("bob").request(rolesPath())).status).toBe(403);

  // List hides secrets
  const listRes = await app().request(rolesPath());
  expect(listRes.status).toBe(200);
  const listText = await listRes.text();
  expect(listText).toContain("coding-deep");
  expect(listText).not.toContain("coder-secret");
  expect(listText).not.toContain("general-secret");

  // Update and delete
  const patchRes = await app().request(`${rolesPath()}/${created.role.id}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ enabled: false }),
  });
  expect(patchRes.status).toBe(200);
  expect(((await patchRes.json()) as { role: { enabled: boolean } }).role.enabled).toBe(false);

  const delRes = await app().request(`${rolesPath()}/${created.role.id}`, { method: "DELETE" });
  expect(delRes.status).toBe(200);
});

test("profile referenced by a task role cannot be deleted until the role is removed", () => {
  const roles = new AgentTaskRoleStore(db.db);
  const role = roles.create("alice", alice.agentId, {
    slug: "coder",
    name: "Coder",
    description: "Deep coding",
    revisionId: second.latestRevision.id,
  });
  expect(() => profiles.deleteProfile(second.id)).toThrow("agent_profile_in_use");
  roles.delete("alice", alice.agentId, role.id);
  profiles.deleteProfile(second.id);
  expect(profiles.getProfile(second.id)?.deletedAt).not.toBeNull();
});

test("resolveTaskExecutionSnapshot enforces priority: task role -> task default -> shadow fixed -> agent default", () => {
  const third = profiles.createProfile({
    name: "Task Default",
    agentType: "claude",
    model: "claude-sonnet-4-6",
    env: {},
    secrets: { ANTHROPIC_API_KEY: { set: "task-default-secret" } },
  });
  const fourth = profiles.createProfile({
    name: "Shadow Fixed",
    agentType: "codex",
    model: "model-shadow",
    env: {},
    secrets: { OPENAI_API_KEY: { set: "shadow-secret" } },
  });
  for (const profile of [third, fourth]) {
    profiles.recordValidation(profile.latestRevision.id, { success: true, message: "ok" });
  }

  const roles = new AgentTaskRoleStore(db.db);
  const taskDefaults = new AgentTaskDefaultModelStore(db.db);
  const shadowSelections = new ShadowModelSelectionStore(db.db);

  const role = roles.create("alice", alice.agentId, {
    slug: "coder",
    name: "Coder",
    description: "Deep coding",
    revisionId: second.latestRevision.id,
  });
  taskDefaults.save("alice", alice.agentId, {
    mode: "fixed",
    revisionId: third.latestRevision.id,
  });
  shadowSelections.save("alice", alice, {
    mode: "fixed",
    revisionId: fourth.latestRevision.id,
  });

  const now = Date.now();
  db.db
    .insert(schema.tasks)
    .values({
      id: "task_role_test",
      agent_id: alice.agentId,
      shadow_id: alice.shadowId,
      type: "task",
      task_role_id: role.id,
      task_role_slug: role.slug,
      title: "Implement feature",
      summary: "summary",
      status: "new",
      created_at: now,
      updated_at: now,
      last_activity_at: now,
    })
    .run();

  // 1. Enabled task role wins over task default, shadow fixed, and agent default
  const snapshot = active.resolveTaskExecutionSnapshot(alice, "task_role_test");
  expect(snapshot).toMatchObject({
    profileId: second.id,
    revisionId: second.latestRevision.id,
    agentType: "claude",
    model: "claude-opus-4-6",
    env: { ANTHROPIC_API_KEY: "coder-secret" },
  });

  // 2. Disabling task role falls back to Task default model (beats shadow fixed)
  roles.update("alice", alice.agentId, role.id, { enabled: false });
  expect(active.resolveTaskExecutionSnapshot(alice, "task_role_test")).toMatchObject({
    profileId: third.id,
    revisionId: third.latestRevision.id,
    agentType: "claude",
    model: "claude-sonnet-4-6",
    env: { ANTHROPIC_API_KEY: "task-default-secret" },
  });

  // 3. Resetting Task default to inherit falls back to Shadow fixed model
  taskDefaults.save("alice", alice.agentId, { mode: "inherit" });
  expect(active.resolveTaskExecutionSnapshot(alice, "task_role_test")).toMatchObject({
    profileId: fourth.id,
    revisionId: fourth.latestRevision.id,
    agentType: "codex",
    model: "model-shadow",
  });

  // 4. Resetting Shadow to inherit falls back to Agent default model
  shadowSelections.save("alice", alice, { mode: "inherit" });
  expect(active.resolveTaskExecutionSnapshot(alice, "task_role_test").model).toBe("model-general");
});

test("task default model API enforces ownership, validation, profile delete protection and hides secrets", async () => {
  const defaultPath = () => `${rolesPath()}/default-model`;

  // Initial list & get return inherit
  const initList = await app().request(rolesPath());
  expect(initList.status).toBe(200);
  expect(((await initList.json()) as { defaultModel: { mode: string } }).defaultModel).toMatchObject({
    mode: "inherit",
    profileId: null,
    revisionId: null,
    available: true,
  });

  const initGet = await app().request(defaultPath());
  expect(initGet.status).toBe(200);
  expect(((await initGet.json()) as { defaultModel: { mode: string } }).defaultModel.mode).toBe("inherit");

  // Non-owner rejected
  expect((await app("bob").request(defaultPath())).status).toBe(403);
  expect(
    (
      await app("bob").request(defaultPath(), {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ mode: "fixed", revisionId: second.latestRevision.id }),
      })
    ).status,
  ).toBe(403);

  // Foreign profile rejected
  const foreign = new AgentProfileStore(db.db, undefined, "bob").createProfile({
    name: "Foreign",
    agentType: "codex",
    model: "foreign",
    env: {},
    secrets: {},
  });
  const foreignRes = await app().request(defaultPath(), {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ mode: "fixed", revisionId: foreign.latestRevision.id }),
  });
  expect(foreignRes.status).toBe(409);

  // Unvalidated draft rejected
  const draft = profiles.createRevision(second.id, { model: "draft-model", env: {}, secrets: {} });
  const draftRes = await app().request(defaultPath(), {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ mode: "fixed", revisionId: draft.id }),
  });
  expect(draftRes.status).toBe(409);

  // Save fixed selection & verify response hides secrets
  const saveRes = await app().request(defaultPath(), {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ mode: "fixed", revisionId: second.latestRevision.id }),
  });
  expect(saveRes.status).toBe(200);
  const saveText = await saveRes.text();
  expect(saveText).not.toContain("coder-secret");
  expect(JSON.parse(saveText).defaultModel).toMatchObject({
    mode: "fixed",
    profileId: second.id,
    revisionId: second.latestRevision.id,
    profileName: "Deep Coder",
    agentType: "claude",
    model: "claude-opus-4-6",
    available: true,
  });

  // Profile referenced by Task default model cannot be deleted until reset to inherit
  expect(() => profiles.deleteProfile(second.id)).toThrow("agent_profile_in_use");

  const resetRes = await app().request(defaultPath(), {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ mode: "inherit" }),
  });
  expect(resetRes.status).toBe(200);
  expect(((await resetRes.json()) as { defaultModel: { mode: string } }).defaultModel.mode).toBe("inherit");

  profiles.deleteProfile(second.id);
  expect(profiles.getProfile(second.id)?.deletedAt).not.toBeNull();
});

test("Main prompt injects <task_roles> only when enabled roles exist and task prompt supports reserved rolePrompt", () => {
  const baseInput = {
    type: "user_messages" as const,
    messages: [],
    latestMessage: {
      channelType: "feishu",
      channelId: "ch_1",
      messageId: "msg_1",
      senderId: "user_1",
      surface: { kind: "dm" },
      text: "帮我调研一下",
      timestamp: Date.now(),
    },
    requesterUserId: "user_1",
    context: {
      sessionId: "sess_1",
      channelType: "feishu",
      channelId: "ch_1",
      agentId: alice.agentId,
      shadowId: alice.shadowId,
    },
  };
  const caps = {
    protocolVersion: 2 as const,
    identity: { agentId: alice.agentId, shadowId: alice.shadowId, runnerKind: "main" as const },
    turn: {
      sessionId: "sess_1",
      originKind: "user_messages" as const,
      allowSilent: false,
      terminalOutputMode: "reply_current_session" as const,
    },
    commands: ["tasks create|update"],
    addressScope: {
      allowCurrent: true,
      allowSelf: false,
      allowOwner: true,
      allowMain: false,
      allowTask: true,
      allowSession: true,
      allowGroup: false,
      allowUser: false,
    },
  };

  const withoutRoles = renderMainRunnerPrompt(baseInput as any, { db: db.db, capabilities: caps });
  expect(withoutRoles).not.toContain("<task_roles>");

  new AgentTaskRoleStore(db.db).create("alice", alice.agentId, {
    slug: "research",
    name: "资料调研",
    description: "多来源检索与长文总结",
    revisionId: second.latestRevision.id,
  });

  const withRoles = renderMainRunnerPrompt(baseInput as any, { db: db.db, capabilities: caps });
  expect(withRoles).toContain("<task_roles>");
  expect(withRoles).toContain('"role":"research"');
  expect(withRoles).toContain("多来源检索与长文总结");

  const taskPrompt = buildTaskRunPrompt({
    taskType: "task",
    roleSlug: "research",
    rolePrompt: "所有结论必须附带来源链接",
    title: "调研竞品",
    summary: "整理对比报告",
    reason: "initial",
    pendingText: "帮我调研一下",
    facts: [],
    assumptions: [],
  });
  expect(taskPrompt).toContain('"role":"research"');
  expect(taskPrompt).toContain("<role_instructions>");
  expect(taskPrompt).toContain("所有结论必须附带来源链接");

  // Operation schemas accept role on create and role/null on update
  expect(
    operationSchemas["task.create"].parse({
      title: "T",
      summary: "S",
      facts: ["F"],
      role: "research",
    }).role,
  ).toBe("research");
  expect(
    operationSchemas["task.update"].parse({
      taskId: "task_1",
      updateSummary: "switch",
      role: null,
    }).role,
  ).toBeNull();
});

test("Kernel TaskRunSupervisor resolves task role agentType and keeps task_runs aligned with invocation scope", async () => {
  const roles = new AgentTaskRoleStore(db.db);
  const role = roles.create("alice", alice.agentId, {
    slug: "fast",
    name: "农民",
    description: "Fast Claude worker",
    revisionId: second.latestRevision.id,
  });
  const now = Date.now();
  const isoNow = new Date(now).toISOString();
  db.db
    .insert(schema.users)
    .values({
      id: "user_alice",
      agentId: alice.agentId,
      kind: "human",
      displayName: "Alice",
      status: "active",
      createdAt: isoNow,
      updatedAt: isoNow,
    })
    .run();
  db.db
    .insert(schema.tasks)
    .values({
      id: "task_role_cross_agent_type",
      agent_id: alice.agentId,
      shadow_id: alice.shadowId,
      type: "question",
      task_role_id: role.id,
      task_role_slug: role.slug,
      title: "查询广州天气",
      summary: "查询广州当前天气",
      status: "new",
      creator_user_id: "user_alice",
      created_at: now,
      updated_at: now,
      last_activity_at: now,
    })
    .run();

  const { kernel } = await import("@/kernel/kernel");
  const k = kernel as any;
  const origDb = k._database;
  const origActive = k._activeAgentConfig;
  const origSupervisor = k._taskRunSupervisor;
  try {
    k._database = db;
    k._activeAgentConfig = active;
    k._initTaskRunSupervisor();
    const resolveRunnerType: (taskId: string, taskRunId?: string) => string =
      k._taskRunSupervisor._options.resolveRunnerType;

    // Task role (claude) overrides agent default (codex)
    expect(resolveRunnerType("task_role_cross_agent_type")).toBe("claude");

    // Start a run via TaskRunSupervisor using Kernel's resolveRunnerType and verify
    // task_runs.runner_context_id matches the claude invocation context in requireScope.
    let scopeValidated = false;
    const supervisor = new TaskRunSupervisor({
      db: db.db,
      runnerType: "unconfigured",
      resolveRunnerType,
      executeRun: async (input) => {
        expect(input.runnerType).toBe("claude");
        const runRow = db.db
          .select()
          .from(schema.taskRuns)
          .where(eq(schema.taskRuns.id, input.taskRunId))
          .get();
        expect(runRow?.runner_type).toBe("claude");
        expect(runRow?.runner_context_id).toBe(input.runnerContext.id);

        const claudeContext = new RunnerContextStore(db.db).resolveForTask(input.taskId, "claude");
        expect(runRow?.runner_context_id).toBe(claudeContext.id);

        const invocationId = randomUUID();
        new InvocationStore(db.db).register({
          id: invocationId,
          runnerKind: "task",
          actorUserId: "user_alice",
          runnerContextId: claudeContext.id,
          sessionId: null,
          taskId: input.taskId,
          taskRunId: input.taskRunId,
          originId: input.taskRunId,
          inputSnapshot: encodeInvocation("task", {
            taskId: input.taskId,
            taskRunId: input.taskRunId,
            runnerContextId: claudeContext.id,
          }),
          contextPackIds: [],
        });
        expect(() => new InvocationService(db.db).requireScope(invocationId)).not.toThrow();
        scopeValidated = true;
        return { kind: "waiting", pauseReason: "done_checking" };
      },
    });

    supervisor.startInitialRun({
      taskId: "task_role_cross_agent_type",
      inputSnapshot: { operation: "task.create" },
    });
    await supervisor.waitForIdle();
    expect(scopeValidated).toBe(true);

    // Priority fallback: disabling role falls back to shadow fixed model, then agent default
    roles.update("alice", alice.agentId, role.id, { enabled: false });
    expect(resolveRunnerType("task_role_cross_agent_type")).toBe("codex");

    new ShadowModelSelectionStore(db.db).save("alice", alice, {
      mode: "fixed",
      revisionId: second.latestRevision.id,
    });
    expect(resolveRunnerType("task_role_cross_agent_type")).toBe("claude");
  } finally {
    k._database = origDb;
    k._activeAgentConfig = origActive;
    k._taskRunSupervisor = origSupervisor;
  }
});
