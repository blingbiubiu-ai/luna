import { afterEach, beforeEach, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { ActiveAgentConfigService, AgentProfileStore, AgentSecretCipher } from "@/agent-config";
import { AgentTaskRoleStore } from "@/agents/agent-task-role-store";
import { ShadowModelSelectionStore } from "@/agents/shadow-model-selection-store";
import { DataConnection } from "@/data";
import * as schema from "@/data/schema";
import { buildTaskRunPrompt } from "@/kernel/task-run-handler";
import { renderMainRunnerPrompt } from "@/main-runner/main-runner";
import { operationSchemas } from "@/runners/operation-contract";
import { createPlatformAgentRoutes } from "@/server/routes/platform-agents";
import { config, setLunaHome } from "@/shared";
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

test("resolveTaskExecutionSnapshot prioritizes enabled task role over shadow and agent defaults", () => {
  const roles = new AgentTaskRoleStore(db.db);
  const role = roles.create("alice", alice.agentId, {
    slug: "coder",
    name: "Coder",
    description: "Deep coding",
    revisionId: second.latestRevision.id,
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

  const snapshot = active.resolveTaskExecutionSnapshot(alice, "task_role_test");
  expect(snapshot).toMatchObject({
    profileId: second.id,
    revisionId: second.latestRevision.id,
    agentType: "claude",
    model: "claude-opus-4-6",
    env: { ANTHROPIC_API_KEY: "coder-secret" },
  });

  // Disabling the role falls back to shadow/agent default
  roles.update("alice", alice.agentId, role.id, { enabled: false });
  expect(active.resolveTaskExecutionSnapshot(alice, "task_role_test").model).toBe("model-general");

  // Shadow fixed selection applies when task role is disabled
  new ShadowModelSelectionStore(db.db).save("alice", alice, {
    mode: "fixed",
    revisionId: second.latestRevision.id,
  });
  expect(active.resolveTaskExecutionSnapshot(alice, "task_role_test").model).toBe("claude-opus-4-6");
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
