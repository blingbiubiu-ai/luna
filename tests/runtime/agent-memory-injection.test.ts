import {afterEach, beforeEach, expect, test} from "bun:test";
import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {DataConnection} from "@/data";
import * as schema from "@/data/schema";
import {PlatformSettingsStore} from "@/platform/platform-settings-store";
import {setLunaHome} from "@/shared";
import {AgentStore} from "@/agents/agent-store";
import {AgentMemoryStore, type MemoryWriter} from "@/agents/agent-memory-store";
import {memoryInjection} from "@/agents/agent-memory-injection";
import {memoryChat} from "@/agents/agent-memory-access";
import {eq} from "drizzle-orm";
import {shadowSoul} from "@/agents/shadow-soul";
import {RunnerContextStore} from "@/runners/runner-context-store";
import {AuthorizationRuleStore} from "@/server/policy/authorization-rule-store";
import {fixtureNamedSession, fixtureUser} from "../helpers/platform-fixtures";
import {MessageStore} from "@/sessions/message-store";

let home: string, db: DataConnection<typeof schema>, store: AgentMemoryStore, contexts: RunnerContextStore;
let scope: ReturnType<typeof fixtureNamedSession>, contextId: string, sibling: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "luna-memory-injection-")); setLunaHome(home); db = new DataConnection(schema);
  scope = fixtureNamedSession(db.db, "session", "alice");
  for (const id of ["lisi", "zhangsan", "bob", "carol", "wangwu"]) fixtureUser(db.db, scope.agentId, id);
  sibling = new AgentStore(db.db).createShadow("alice", scope.agentId, {name: "sibling"}, "sibling").id;
  store = new AgentMemoryStore(db.db); contexts = new RunnerContextStore(db.db);
  contextId = contexts.resolveForSession("session", "codex").id;
});
afterEach(() => { db.close(); rmSync(home, {recursive: true, force: true}); });

const here = (): MemoryWriter => ({agentId: scope.agentId, kind: "inline", trusted: true, userId: "user:alice", shadowId: scope.shadowId, sessionId: "session", contextId});
const elsewhere = (): MemoryWriter => ({agentId: scope.agentId, kind: "inline", trusted: true, userId: "user:alice", shadowId: sibling, sessionId: "other-session", contextId: "other-context"});
const all = {get agentId() { return scope.agentId; }, all: true as const};
const inject = (message?: string) => memoryInjection(db.db, {...scope, actorUserId: "user:alice", sessionId: "session", taskId: null, runnerContextId: contextId}, message);
const rule = {type: "feedback" as const, title: "回复语言", description: "对外回复一律用中文", body: "中文", core: true};
const weekly = {type: "feedback" as const, title: "周报格式", description: "周报不要用表格", body: "用列表"};
const freeze = {type: "project" as const, title: "发布冻结", description: "2026-11-20 前冻结发布", body: "2026-11-20 前不合并功能分支"};
/** One completed turn: the provider reports its session id, then the turn is committed. */
const turn = (message?: string, sessionId = "provider-1") => { const injection = inject(message); contexts.persistRunnerSessionId(contextId, sessionId); injection.commit(); return injection.text; };

test("a conversation starts with core entries and entries about the people present, not the whole memory", () => {
  expect(inject("你好").text).toBeUndefined();
  const core = store.add(elsewhere(), rule);
  store.add(elsewhere(), weekly); store.add(elsewhere(), freeze);
  const me = store.add(elsewhere(), {type: "person", title: "Alice", description: "只要结论", body: "b", subjectId: "user:alice"});
  store.add(elsewhere(), {type: "person", title: "张三", description: "d", body: "b", subjectId: "zhangsan"});
  const first = turn("你好")!;
  expect(first).toContain("## Agent memory: always in effect");
  expect(first).toContain(`- [${core.id}] (feedback) 回复语言: 对外回复一律用中文 (from alice, `);
  expect(first).toContain(`[${me.id}] (person) Alice`);
  expect(first).not.toContain("张三");
  expect(first).not.toContain("周报格式");
  expect(first).not.toContain("发布冻结");
  expect(first).not.toContain("possibly relevant");
  expect(turn("你好")).toBeUndefined();
});

test("a chat entry is told in every Main conversation of its chat, thread or not, and in no Work conversation", () => {
  const setSession = (id: string, values: Partial<typeof schema.sessions.$inferInsert>) => db.db.update(schema.sessions).set(values).where(eq(schema.sessions.id, id)).run();
  setSession("session", {group_id: "oc_oncall"});
  expect(memoryChat(db.db, "session")).toBe("oc_oncall");
  const writer: MemoryWriter = {...elsewhere(), shadowId: scope.shadowId, chatId: "oc_oncall"};
  const role = store.add(writer, {type: "chat", title: "oncall 职责", description: "我是这个群的 oncall 负责人", body: "用户反馈问题时排查并解决"});
  const first = turn("你好")!;
  expect(first).toContain("## Agent memory: always in effect");
  expect(first).toContain(`- [${role.id}] (chat) oncall 职责: 我是这个群的 oncall 负责人`);
  // Changed from another conversation of the chat, e.g. a topic thread, it reaches this one on its next turn.
  store.update(writer, all, role.id, {expectedRevision: 1, description: "我是这个群的 oncall 负责人，工作日响应"});
  expect(turn("在吗")).toContain(`[${role.id}] (chat) oncall 职责: 我是这个群的 oncall 负责人，工作日响应`);
  // Another chat, a Work conversation in the same chat, or no chat at all never see it.
  for (const [group, kind] of [["oc_other", "main"], ["oc_oncall", "work"], [null, "main"]] as const) {
    setSession("session", {group_id: group, kind});
    expect(memoryChat(db.db, "session")).toBe(kind === "main" ? group : null);
    db.db.delete(schema.memoryInjectionCursors).run();
    expect(turn("你好", `provider-${group}-${kind}`) ?? "").not.toContain("oncall");
  }
});

test("each turn recalls what the message brings to mind, once per conversation and within the limit", () => {
  const entry = store.add(elsewhere(), weekly);
  store.add(elsewhere(), freeze);
  expect(turn("今天天气怎么样")).toBeUndefined();
  const recalled = turn("帮我按周报格式写一下这周的周报")!;
  expect(recalled).toContain("## Agent memory: possibly relevant");
  expect(recalled).toContain(`[${entry.id}] (feedback) 周报格式`);
  expect(recalled).not.toContain("发布冻结");
  expect(recalled).not.toContain("用列表");
  expect(turn("再按周报格式写一份周报")).toBeUndefined();
  expect(turn()).toBeUndefined();
  const recallLimit = new PlatformSettingsStore(db.db).get().memory.recallLimit;
  for (let i = 0; i < recallLimit + 3; i++) store.add(elsewhere(), {...freeze, title: `冻结安排 ${i}`, description: `第 ${i} 次发布冻结安排`}, );
  expect(turn("发布冻结安排是什么")!.split("\n").filter(line => line.startsWith("- ["))).toHaveLength(recallLimit);
});

test("later turns report changes made elsewhere only for entries this conversation was shown, and for core and person entries", () => {
  const core = store.add(elsewhere(), rule), shown = store.add(elsewhere(), weekly), unseen = store.add(elsewhere(), freeze);
  turn("帮我按周报格式写周报");
  store.update(elsewhere(), all, unseen.id, {expectedRevision: 1, description: "改到 11-25 冻结"});
  store.add(elsewhere(), {type: "reference", title: "看板", description: "项目看板地址", body: "https://board.example/project"});
  store.add(here(), {...freeze, title: "本会话写的", core: true, type: "feedback"});
  expect(turn("继续")).toBeUndefined();
  store.update(elsewhere(), all, shown.id, {expectedRevision: 1, description: "周报改用表格"});
  store.remove(elsewhere(), all, core.id, 1);
  const added = store.add(elsewhere(), {...rule, title: "新规则", description: "线上操作先确认"});
  const person = store.add(elsewhere(), {type: "person", title: "Alice", description: "只要结论", body: "b", subjectId: "user:alice"});
  const delta = turn("继续")!;
  expect(delta).toContain("## Agent memory updates");
  expect(delta).toContain("周报改用表格");
  expect(delta).toContain(`- removed [${core.id}] 回复语言`);
  expect(delta).toContain(`[${added.id}] (feedback) 新规则`);
  expect(delta).toContain(`[${person.id}] (person) Alice`);
  expect(delta).not.toContain("11-25");
  expect(delta).not.toContain("看板");
  expect(delta).not.toContain("本会话写的");
  expect(turn("继续")).toBeUndefined();
  db.db.update(schema.agentMemories).set({expiresAt: 1}).run();
  store.forget(0);
  expect(turn("继续")).toContain(`- removed [${shown.id}] 周报格式`);
});

test("an uncommitted injection is repeated, and a new provider session starts over", () => {
  const core = store.add(elsewhere(), rule), entry = store.add(elsewhere(), weekly);
  expect(inject("写周报格式的周报").text).toContain(core.id);
  expect(inject("写周报格式的周报").text).toContain(entry.id);
  turn("写周报格式的周报");
  expect(inject("写周报格式的周报").text).toBeUndefined();
  contexts.clearRunnerSessionId(contextId);
  const fresh = inject("写周报格式的周报").text!;
  expect(fresh).toContain("## Agent memory: always in effect");
  expect(fresh).toContain(entry.id);
  expect(turn("写周报格式的周报", "provider-2")).toContain(entry.id);
  expect(turn("写周报格式的周报", "provider-2")).toBeUndefined();
});

test("injection respects visibility and an explicit deny of memory.read", () => {
  store.add(elsewhere(), {...rule, title: "分身私有规则", visibility: "shadow"});
  store.add(elsewhere(), {...weekly, visibility: "shadow"});
  expect(inject("写周报格式的周报").text).toBeUndefined();
  store.add(elsewhere(), rule);
  expect(inject("你好").text).toContain("回复语言");
  new AuthorizationRuleStore(db.db, {kind: "agent", agentId: scope.agentId}).addGrant({subjectType: "user", subjectId: "user:alice", target: "memory.read", effect: "deny"});
  expect(inject("你好").text).toBeUndefined();
});

test("persona is never told through memory: the Shadow's instruction files carry it, so a change reaches the next turn", () => {
  const ownerHere: MemoryWriter = {...elsewhere(), shadowId: scope.shadowId, owner: true};
  const soul = store.add(ownerHere, {type: "persona", title: "身份", description: "名字和语气", body: "你叫小黑，语气活泼。\n遇到不确定的事先问清楚。"});
  store.add({...ownerHere, shadowId: sibling}, {type: "persona", title: "身份", description: "别的分身", body: "你叫小白。"});
  store.add(elsewhere(), rule);
  const first = turn("你好")!;
  expect(first.startsWith("## Agent memory: always in effect")).toBe(true);
  expect(first).not.toContain("小黑");
  expect(first).not.toContain("Who you are");
  expect(shadowSoul(db.db, scope)?.persona).toEqual(["你叫小黑，语气活泼。\n遇到不确定的事先问清楚。"]);
  expect(shadowSoul(db.db, scope)?.owner.id).toBe(new AgentStore(db.db).ownerUserId(scope.agentId));
  store.update(ownerHere, all, soul.id, {expectedRevision: 1, body: "你叫大黑。"});
  expect(turn("继续")).toBeUndefined();
  expect(shadowSoul(db.db, scope)?.persona).toEqual(["你叫大黑。"]);
  store.remove(ownerHere, all, soul.id, 2);
  expect(turn("继续")).toBeUndefined();
  expect(shadowSoul(db.db, scope)?.persona).toEqual([]);
});

test("a conversation is told about people who join it later, and that an entry it was shown is no longer visible", () => {
  const shared = store.add(elsewhere(), weekly);
  turn("帮我按周报格式写周报");
  const bob = store.add(elsewhere(), {type: "person", title: "Bob", description: "喜欢先看结论", body: "b", subjectId: "bob"});
  expect(turn("继续")).toBeUndefined();
  // bob speaks in the session: what was known about him before is told now.
  new MessageStore(db.db).appendOnce({sessionId: "session", channelMessageKey: "bob-1", role: "user", senderUserId: "bob",
    content: [{type: "text", text: "我也在"}], channel: {type: "dashboard", id: "dashboard"}});
  expect(turn("继续")).toContain(`[${bob.id}] (person) Bob`);
  expect(turn("继续")).toBeUndefined();
  // Made private to another Shadow: no longer visible here, so the conversation stops relying on it.
  store.update(elsewhere(), all, shared.id, {expectedRevision: 1, visibility: "shadow"});
  expect(turn("继续")).toContain(`- removed [${shared.id}] 周报格式`);
});

test("an entry recalled into a committed turn counts as used; standing entries do not", () => {
  const core = store.add(elsewhere(), rule), entry = store.add(elsewhere(), weekly);
  db.db.update(schema.agentMemories).set({lastUsedAt: 1}).run();
  inject("帮我按周报格式写周报");
  expect(store.page(scope.agentId, {limit: 200}).entries.map(row => row.lastUsedAt)).toEqual([1, 1]);
  turn("帮我按周报格式写周报");
  const used = Object.fromEntries(store.page(scope.agentId, {limit: 200}).entries.map(row => [row.id, row.lastUsedAt]));
  expect(used[entry.id]).toBeGreaterThan(1);
  expect(used[core.id]).toBe(1);
});

test("scoped core entries inject only into matching Main, Task or Heartbeat invocations", () => {
  const hbRule = store.add(elsewhere(), {type: "procedure", title: "心跳专享", description: "只在心跳注入", body: "b", core: true, coreScopes: ["heartbeat"]});
  const taskRule = store.add(elsewhere(), {type: "procedure", title: "任务专享", description: "只在任务注入", body: "b", core: true, coreScopes: ["task"]});
  const globalRule = store.add(elsewhere(), {...rule, title: "全局规则", coreScopes: null});

  // Main session gets only globalRule (not hbRule or taskRule)
  const mainFirst = turn("你好")!;
  expect(mainFirst).toContain(globalRule.title);
  expect(mainFirst).not.toContain(hbRule.title);
  expect(mainFirst).not.toContain(taskRule.title);

  // A later update to a task-only core entry must not be pushed into the resumed Main session
  store.update(elsewhere(), all, taskRule.id, {expectedRevision: 1, title: "任务专享v2"});
  expect(turn("继续")).toBeUndefined();

  // Task invocation gets globalRule + taskRule (not hbRule)
  const ownerId = new AgentStore(db.db).ownerUserId(scope.agentId);
  db.db.insert(schema.tasks).values({
    id: "task-1", agent_id: scope.agentId, shadow_id: scope.shadowId, type: "general", title: "Task 1", status: "running",
    creator_user_id: ownerId, primary_session_id: "session", created_at: 1, updated_at: 1, last_activity_at: 1,
  }).run();
  db.db.insert(schema.runnerContexts).values({
    id: "rc-task", agent_id: scope.agentId, shadow_id: scope.shadowId, owner_type: "task", owner_id: "task-1",
    runner_type: "claude", runner_root_path: "/tmp/rc-task", runner_session_id: "provider-task", created_at: 1, updated_at: 1,
  }).run();
  const taskText = memoryInjection(db.db, {
    agentId: scope.agentId, shadowId: scope.shadowId, actorUserId: ownerId,
    sessionId: "session", taskId: "task-1", runnerContextId: "rc-task",
  }).text!;
  expect(taskText).toContain(globalRule.title);
  expect(taskText).toContain("任务专享v2");
  expect(taskText).not.toContain(hbRule.title);

  // Heartbeat session gets globalRule + hbRule (not taskRule)
  const baseSession = db.db.select().from(schema.sessions).where(eq(schema.sessions.id, "session")).get()!;
  db.db.insert(schema.sessions).values({
    ...baseSession, id: "hb-session", title: "心跳",
  }).run();
  db.db.insert(schema.shadowHeartbeats).values({
    shadowId: scope.shadowId, agentId: scope.agentId, sessionId: "hb-session",
    cursorAt: 0, coveredFrom: 0, lastQueuedAt: 0, updatedAt: 1,
  }).run();
  const hbContextId = contexts.resolveForSession("hb-session", "codex").id;
  const hbText = memoryInjection(db.db, {
    agentId: scope.agentId, shadowId: scope.shadowId, actorUserId: ownerId,
    sessionId: "hb-session", taskId: null, runnerContextId: hbContextId,
  }).text!;
  expect(hbText).toContain(globalRule.title);
  expect(hbText).toContain(hbRule.title);
  expect(hbText).not.toContain("任务专享v2");
});
