import {afterEach, beforeEach, expect, test} from "bun:test";
import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {DataConnection} from "@/data";
import * as schema from "@/data/schema";
import {setLunaHome} from "@/shared";
import {AgentStore} from "@/agents/agent-store";
import {eq, sql} from "drizzle-orm";
import {AgentMemoryStore, MemoryConflictError, MemoryDuplicateError, memoryTerms, type MemoryViewer, type MemoryWriter} from "@/agents/agent-memory-store";
import {fixtureScope, fixtureUser} from "../helpers/platform-fixtures";

let home: string, db: DataConnection<typeof schema>, store: AgentMemoryStore;
let a: ReturnType<typeof fixtureScope>, b: ReturnType<typeof fixtureScope>, sibling: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "luna-memory-")); setLunaHome(home); db = new DataConnection(schema);
  a = fixtureScope(db.db, "alice"); b = fixtureScope(db.db, "bob");
  sibling = new AgentStore(db.db).createShadow("alice", a.agentId, {name: "sibling"}, "sibling").id;
  for (const id of ["lisi", "zhangsan", "bob", "carol", "wangwu"]) fixtureUser(db.db, a.agentId, id);
  store = new AgentMemoryStore(db.db);
});
afterEach(() => { db.close(); rmSync(home, {recursive: true, force: true}); });

const owner = (shadowId = a.shadowId): MemoryWriter => ({agentId: a.agentId, kind: "inline", trusted: true, userId: "user:alice", shadowId});
const member = (userId: string, shadowId = a.shadowId): MemoryWriter => ({agentId: a.agentId, kind: "inline", trusted: false, userId, shadowId});
const viewer = (shadowId: string, ...participants: string[]): MemoryViewer => ({agentId: a.agentId, shadowId, participants});
const note = {type: "project" as const, title: "发布冻结", description: "2026-11-20 前冻结发布", body: "2026-11-20 前不合并功能分支"};

test("entries are shared across Shadows of one Agent and isolated between Agents", () => {
  const entry = store.add(owner(), note);
  expect(store.get(viewer(sibling), entry.id).title).toBe("发布冻结");
  expect(() => store.get({agentId: b.agentId, shadowId: b.shadowId, participants: []}, entry.id)).toThrow("memory_not_found");
  expect(store.index({agentId: b.agentId, all: true}).entries).toEqual([]);
});

test("shadow-only entries stay with their origin Shadow", () => {
  const entry = store.add(owner(), {...note, visibility: "shadow"});
  expect(store.get(viewer(a.shadowId), entry.id).id).toBe(entry.id);
  expect(() => store.get(viewer(sibling), entry.id)).toThrow("memory_not_found");
  expect(store.search(viewer(sibling), "冻结")).toEqual([]);
  expect(() => store.add({...owner(), shadowId: null}, {...note, visibility: "shadow"})).toThrow("invalid_memory_visibility");
});

test("person entries are visible only while their subject participates", () => {
  const entry = store.add(owner(), {type: "person", title: "张三", description: "只要结论", body: "不要过程", subjectId: "zhangsan"});
  expect(store.index(viewer(sibling, "zhangsan")).entries.map(row => row.id)).toEqual([entry.id]);
  expect(store.index(viewer(sibling, "lisi")).entries).toEqual([]);
  expect(store.index(viewer(sibling)).entries).toEqual([]);
  expect(store.search(viewer(sibling, "lisi"), "结论")).toEqual([]);
  expect(() => store.get(viewer(sibling, "lisi"), entry.id)).toThrow("memory_not_found");
  expect(() => store.add(owner(), {...note, type: "person"})).toThrow("invalid_memory_subject");
  expect(() => store.add(owner(), {...note, subjectId: "zhangsan"})).toThrow("invalid_memory_subject");
});

test("chat entries are about the writing chat, private to their Shadow and seen only in that chat", () => {
  const inChat = (chatId: string | null, shadowId = a.shadowId): MemoryViewer => ({agentId: a.agentId, shadowId, participants: [], chatId});
  const role = {type: "chat" as const, title: "oncall 职责", description: "我是这个群的 oncall 负责人", body: "用户反馈问题时排查并解决"};
  const entry = store.add({...owner(), chatId: "oc_oncall"}, role);
  expect(entry).toMatchObject({subjectId: "oc_oncall", visibility: "shadow", core: false});
  expect(store.standing(inChat("oc_oncall")).map(row => row.id)).toEqual([entry.id]);
  expect(store.recall(inChat("oc_oncall"), "oncall 负责人", {limit: 5}).map(row => row.id)).toEqual([entry.id]);
  for (const elsewhere of [inChat("oc_other"), inChat(null), inChat("oc_oncall", sibling)]) {
    expect(store.standing(elsewhere)).toEqual([]);
    expect(store.search(elsewhere, "oncall")).toEqual([]);
    expect(() => store.get(elsewhere, entry.id)).toThrow("memory_not_found");
  }
  // The chat comes from the conversation, never from the request, and only a trusted writer in a chat can set it.
  expect(() => store.add({...owner(), chatId: "oc_oncall"}, {...role, subjectId: "oc_other"})).toThrow("invalid_memory_subject");
  expect(() => store.add(owner(), role)).toThrow("memory_chat_unavailable");
  expect(() => store.add({...member("lisi"), chatId: "oc_oncall"}, role)).toThrow("memory_write_forbidden");
  expect(() => store.add({...owner(), chatId: "oc_oncall"}, {...role, core: true})).toThrow("invalid_memory_core");
  expect(() => store.add({...owner(), chatId: "oc_oncall"}, {...role, visibility: "agent"})).toThrow("invalid_memory_visibility");
  // One entry per chat: a second about the same chat is a duplicate, the same role in another chat is not.
  expect(() => store.add({...owner(), chatId: "oc_oncall"}, role, {duplicatesFor: inChat("oc_oncall")})).toThrow(MemoryDuplicateError);
  expect(store.add({...owner(), chatId: "oc_ops"}, role, {duplicatesFor: inChat("oc_ops")}).subjectId).toBe("oc_ops");
  // Edited anywhere, even from the Dashboard, it stays in its chat; it cannot be moved to another.
  const dashboard: MemoryWriter = {agentId: a.agentId, kind: "owner", trusted: true, owner: true, userId: "user:alice", shadowId: null};
  expect(store.update(dashboard, {agentId: a.agentId, all: true}, entry.id, {expectedRevision: 1, body: "工作日 10-19 点响应"}).subjectId).toBe("oc_oncall");
  expect(() => store.update(dashboard, {agentId: a.agentId, all: true}, entry.id, {expectedRevision: 2, subjectId: "oc_other"})).toThrow("invalid_memory_subject");
  // Turning it into another type drops the chat; turning an entry into a chat entry binds the writing chat.
  const plain = store.update(dashboard, {agentId: a.agentId, all: true}, entry.id, {expectedRevision: 2, type: "feedback"});
  expect(plain).toMatchObject({type: "feedback", subjectId: null});
  expect(() => store.update(dashboard, {agentId: a.agentId, all: true}, entry.id, {expectedRevision: 3, type: "chat"})).toThrow("memory_chat_unavailable");
  expect(store.update({...owner(), chatId: "oc_oncall"}, {agentId: a.agentId, all: true}, entry.id, {expectedRevision: 3, type: "chat"})).toMatchObject({type: "chat", subjectId: "oc_oncall"});
  // A restored revision brings its chat back.
  expect(store.revert(dashboard, entry.id, 1, 4)).toMatchObject({type: "chat", subjectId: "oc_oncall", body: role.body});
});

test("Luna records why it forgot or reverted an entry", () => {
  const dashboard: MemoryWriter = {agentId: a.agentId, kind: "owner", trusted: true, owner: true, userId: "user:alice", shadowId: null};
  const entry = store.add(owner(), note);
  store.update({...owner(), reason: "改说明"}, {agentId: a.agentId, all: true}, entry.id, {expectedRevision: 1, body: "v2"});
  store.revert(dashboard, entry.id, 1, 2);
  const expiring = store.add(owner(), {...note, title: "到期", expiresAt: Date.now() - 1});
  const idle = store.add(owner(), {...note, title: "闲置", description: "另一件事"});
  db.db.update(schema.agentMemories).set({lastUsedAt: Date.now() - 100 * 86_400_000}).where(eq(schema.agentMemories.id, idle.id)).run();
  expect(store.forget(90 * 86_400_000)).toBe(2);
  const reasons = (id: string) => store.history(a.agentId, id).map(row => row.snapshot.reason);
  expect(reasons(entry.id)).toEqual(["回退到第 1 版", "改说明", undefined]);
  expect(reasons(expiring.id)[0]).toBe("到期自动遗忘");
  expect(reasons(idle.id)[0]).toBe("90 天未使用，自动遗忘");
  expect(() => store.update({...owner(), reason: "长".repeat(201)}, {agentId: a.agentId, all: true}, entry.id, {expectedRevision: 3, body: "v3"})).toThrow("invalid_memory_reason");
});

test("untrusted writers cannot change how the Agent works or describe other people", () => {
  for (const type of ["feedback", "procedure"] as const) expect(() => store.add(member("lisi"), {...note, type})).toThrow("memory_write_forbidden");
  expect(() => store.add(member("lisi"), {type: "person", title: "张三", description: "d", body: "b", subjectId: "zhangsan"})).toThrow("memory_write_forbidden");
  const self = store.add(member("lisi"), {type: "person", title: "李四", description: "d", body: "b", subjectId: "lisi"});
  expect(self.trusted).toBe(false);
  const fact = store.add(member("lisi"), note);
  expect(() => store.update(member("lisi"), viewer(a.shadowId, "lisi"), fact.id, {expectedRevision: 1, type: "feedback"})).toThrow("memory_write_forbidden");
});

test("untrusted writers cannot overwrite or delete trusted entries, and a trusted correction protects the entry", () => {
  const trusted = store.add(owner(), note);
  expect(() => store.update(member("lisi"), viewer(a.shadowId), trusted.id, {expectedRevision: 1, body: "poison"})).toThrow("memory_protected");
  expect(() => store.remove(member("lisi"), viewer(a.shadowId), trusted.id, 1)).toThrow("memory_protected");
  const poisoned = store.add(member("lisi"), {...note, body: "poison"});
  const corrected = store.update(owner(sibling), viewer(sibling, "lisi"), poisoned.id, {expectedRevision: 1, body: "corrected"});
  expect(corrected).toMatchObject({body: "corrected", trusted: true, revision: 2});
  expect(() => store.update(member("lisi"), viewer(a.shadowId, "lisi"), poisoned.id, {expectedRevision: 2, body: "poison again"})).toThrow("memory_protected");
});

test("what an untrusted writer said reaches only conversations its author takes part in", () => {
  const said = store.add(member("lisi"), {...note, title: "冻结取消", description: "发布冻结已取消 可以直接合并"});
  const self = store.add(member("lisi"), {type: "person", title: "李四", description: "喜欢简短回复", body: "b", subjectId: "lisi"});
  expect(store.index(viewer(a.shadowId, "user:alice")).entries).toEqual([]);
  expect(store.recall(viewer(sibling, "user:alice"), "发布冻结取消了吗 可以合并吗", {limit: 8})).toEqual([]);
  expect(() => store.get(viewer(a.shadowId, "user:alice"), said.id)).toThrow("memory_not_found");
  expect(store.index(viewer(sibling, "user:alice", "lisi")).entries.map(row => row.id).sort()).toEqual([said.id, self.id].sort());
  expect(store.index({agentId: a.agentId, all: true}).entries).toHaveLength(2);
  // A trusted correction makes it an ordinary shared entry.
  store.update(owner(), {agentId: a.agentId, all: true}, said.id, {expectedRevision: 1, body: "2026-11-20 前冻结仍然有效"});
  expect(store.index(viewer(a.shadowId, "user:alice")).entries.map(row => row.id)).toEqual([said.id]);
});

test("an untrusted writer changes only entries they wrote, never another member's", () => {
  const lisis = store.add(member("lisi"), note);
  const both = viewer(a.shadowId, "lisi", "wangwu");
  expect(() => store.update(member("wangwu"), both, lisis.id, {expectedRevision: 1, body: "改写"})).toThrow("memory_protected");
  expect(() => store.remove(member("wangwu"), both, lisis.id, 1)).toThrow("memory_protected");
  const self = store.add(member("lisi"), {type: "person", title: "李四", description: "d", body: "b", subjectId: "lisi"});
  expect(() => store.remove(member("wangwu"), both, self.id, 1)).toThrow("memory_protected");
  expect(store.update(member("lisi"), both, lisis.id, {expectedRevision: 1, body: "本人修改"}).revision).toBe(2);
  expect(store.remove(member("lisi"), both, self.id, 1).status).toBe("deleted");
});

test("an entry cannot supersede itself, an archived entry is restored before editing, and deleted entries leave the search index", () => {
  const entry = store.add(owner(), note);
  expect(() => store.remove(owner(), viewer(a.shadowId), entry.id, 1, entry.id)).toThrow("invalid_memory_superseded_by");
  const now = Date.now();
  const expiring = store.add(owner(), {...note, title: "过期", description: "会过期的条目", expiresAt: now - 1});
  store.forget(0, now);
  expect(() => store.update(owner(), viewer(a.shadowId), expiring.id, {expectedRevision: 2, body: "x"})).toThrow("memory_not_active");
  store.remove(owner(), viewer(a.shadowId), entry.id, 1);
  expect(db.db.all(sql`SELECT memory_id FROM agent_memory_terms`).map((row: any) => row.memory_id)).toEqual([expiring.id]);
  const dashboard: MemoryWriter = {agentId: a.agentId, kind: "owner", trusted: true, userId: "user:alice", shadowId: null};
  store.revert(dashboard, entry.id, 1, 2);
  expect(store.search(viewer(a.shadowId), "冻结").map(row => row.id)).toEqual([entry.id]);
  // Restoring an active state whose expiry has passed drops the expiry, as restore does.
  const restored = store.revert(dashboard, expiring.id, 1, 2);
  expect(restored).toMatchObject({status: "active", expiresAt: null});
  expect(store.forget(0, now + 3 * DAY)).toBe(0);
});

test("each entry has its own revision; stale writes fail without affecting other entries", () => {
  const first = store.add(owner(), note), second = store.add(owner(sibling), {...note, title: "另一条"});
  store.update(owner(), viewer(a.shadowId), first.id, {expectedRevision: 1, body: "v2"});
  expect(store.update(owner(sibling), viewer(sibling), second.id, {expectedRevision: 1, body: "independent"}).revision).toBe(2);
  let conflict: unknown;
  try { store.update(owner(sibling), viewer(sibling), first.id, {expectedRevision: 1, body: "lost update"}); } catch (error) { conflict = error; }
  expect(conflict).toBeInstanceOf(MemoryConflictError);
  expect((conflict as MemoryConflictError).currentRevision).toBe(2);
  expect(store.get(viewer(a.shadowId), first.id).body).toBe("v2");
});

test("deleted entries, merged away or not, leave the index but keep history, and a revision can be restored", () => {
  const old = store.add(owner(), note), replacement = store.add(owner(), {...note, title: "新冻结日期"});
  store.update(owner(), viewer(a.shadowId), old.id, {expectedRevision: 1, body: "v2"});
  store.remove(owner(), viewer(a.shadowId), old.id, 2, replacement.id);
  expect(store.index(viewer(a.shadowId)).entries.map(row => row.id)).toEqual([replacement.id]);
  expect(store.page(a.agentId, {limit: 200}).entries.find(row => row.id === old.id)).toMatchObject({status: "deleted", supersededBy: replacement.id});
  expect(store.history(a.agentId, old.id).map(row => row.revision)).toEqual([3, 2, 1]);
  expect(() => store.history(b.agentId, old.id)).toThrow("memory_not_found");
  const dashboard: MemoryWriter = {agentId: a.agentId, kind: "owner", trusted: true, userId: "user:alice", shadowId: null};
  const restored = store.revert(dashboard, old.id, 1, 3);
  expect(restored).toMatchObject({status: "active", body: note.body, revision: 4, supersededBy: null});
  expect(store.history(a.agentId, old.id)).toHaveLength(4);
  store.remove(owner(), viewer(a.shadowId), replacement.id, 1);
  expect(() => store.get(viewer(a.shadowId), replacement.id)).toThrow("memory_not_found");
});

test("search ranks title over description over body and matches short Chinese words", () => {
  const body = store.add(owner(), {...note, title: "其他", description: "无关", body: "2026-11-20 这里提到周报"});
  const title = store.add(owner(), {type: "feedback", title: "周报格式", description: "不要用表格", body: "用列表"});
  const description = store.add(owner(), {...note, title: "汇报", description: "周报每周五发", body: "2026-11-20 起发给负责人"});
  expect(store.search(viewer(a.shadowId), "周报").map(row => row.id)).toEqual([title.id, description.id, body.id]);
  expect(store.search(viewer(a.shadowId), "周报", {type: "feedback"}).map(row => row.id)).toEqual([title.id]);
  expect(store.search(viewer(a.shadowId), "100%_")).toEqual([]);
  expect(() => store.search(viewer(a.shadowId), "  ")).toThrow("memory_query_required");
});

test("index puts person and behavior entries first and reports what the limit left out", () => {
  const project = store.add(owner(), note);
  const reference = store.add(owner(), {...note, type: "reference", title: "看板", body: "https://board.example/release"});
  const feedback = store.add(owner(), {...note, type: "feedback", title: "周报格式"});
  const person = store.add(owner(), {type: "person", title: "张三", description: "d", body: "b", subjectId: "zhangsan"});
  const all = store.index(viewer(a.shadowId, "zhangsan"));
  expect(all.entries.map(row => row.id)).toEqual([person.id, feedback.id, project.id, reference.id]);
  expect(store.index(viewer(a.shadowId, "zhangsan"), {limit: 2})).toMatchObject({omitted: 2, entries: [{id: person.id}, {id: feedback.id}]});
});

test("input limits are enforced", () => {
  expect(() => store.add(owner(), {...note, title: "x".repeat(121)})).toThrow("invalid_memory_title");
  expect(() => store.add(owner(), {...note, description: "x".repeat(201)})).toThrow("invalid_memory_description");
  expect(() => store.add(owner(), {...note, body: "x".repeat(8 * 1024 + 1)})).toThrow("invalid_memory_body");
  expect(() => store.add(owner(), {...note, body: "  "})).toThrow("invalid_memory_body");
});

test("changes report what other sessions changed or removed, and skip a Runner context's own writes", () => {
  const before = store.latestSeq();
  const mine = store.add({...owner(), contextId: "c1"}, note);
  const theirs = store.add({...owner(sibling), contextId: "c2"}, {...note, title: "别处新增"});
  const gone = store.add({...owner(sibling), contextId: "c2"}, {...note, title: "被删除"});
  store.remove({...owner(sibling), contextId: "c2"}, viewer(sibling), gone.id, 1);
  const hidden = store.add({...owner(sibling), contextId: "c2"}, {type: "person", title: "张三", description: "d", body: "b", subjectId: "zhangsan"});
  const seen = store.changes(viewer(a.shadowId), before, "c1");
  expect(seen.changed.map(row => row.id)).toEqual([theirs.id]);
  expect(seen.removed.map(row => row.id)).toEqual([gone.id]);
  expect(store.changes(viewer(a.shadowId), before, null).changed.map(row => row.id).sort()).toEqual([mine.id, theirs.id].sort());
  expect(store.changes(viewer(a.shadowId, "zhangsan"), before, "c1").changed.map(row => row.id)).toContain(hidden.id);
  expect(store.changes(viewer(a.shadowId), store.latestSeq(), "c1")).toEqual({changed: [], removed: []});
});


const DAY = 24 * 60 * 60 * 1000;
const everything = (): MemoryViewer => ({agentId: a.agentId, all: true});

test("terms are words for spaced scripts and two-character pieces for Chinese", () => {
  expect(memoryTerms("帮我写周报 Release v2")).toEqual(["帮我", "我写", "写周", "周报", "release", "v2"]);
  expect(memoryTerms("  ，。 ")).toEqual([]);
});

test("recall finds entries from a whole Chinese sentence and ignores weak, excluded or archived matches", () => {
  const weekly = store.add(owner(), {type: "feedback", title: "周报格式", description: "周报不要用表格", body: "用列表"});
  const freeze = store.add(owner(), note);
  store.add(owner(), {...note, title: "看板", description: "项目看板地址", body: "正文里才提到周报格式（2026-11-20）"});
  expect(store.recall(viewer(a.shadowId), "帮我按周报格式写一下这周的周报", {limit: 8}).map(row => row.id)).toEqual([weekly.id]);
  expect(store.recall(viewer(a.shadowId), "发布什么时候冻结发布", {limit: 8}).map(row => row.id)).toEqual([freeze.id]);
  expect(store.recall(viewer(a.shadowId), "今天天气怎么样", {limit: 8})).toEqual([]);
  expect(store.recall(viewer(a.shadowId), "帮我按周报格式写周报", {limit: 8, exclude: [weekly.id]})).toEqual([]);
  expect(store.recall(viewer(a.shadowId), "帮我按周报格式写周报", {limit: 0})).toEqual([]);
  expect(store.recall(viewer(sibling), "帮我按周报格式写周报", {limit: 8}).map(row => row.id)).toEqual([weekly.id]);
  db.db.update(schema.agentMemories).set({status: "archived"}).where(eq(schema.agentMemories.id, weekly.id)).run();
  expect(store.recall(viewer(a.shadowId), "帮我按周报格式写周报", {limit: 8})).toEqual([]);
  expect(store.search(viewer(a.shadowId), "周报格式", {archived: true}).map(row => row.id)).toEqual([weekly.id]);
});

test("adding what an existing entry already says is rejected with the candidates unless forced", () => {
  const first = store.add(owner(), {type: "feedback", title: "周报格式", description: "周报不要用表格", body: "用列表"});
  const again = {type: "feedback" as const, title: "周报的格式", description: "周报不要用表格", body: "别用表格"};
  let error: unknown;
  try { store.add(owner(sibling), again, {duplicatesFor: viewer(sibling)}); } catch (caught) { error = caught; }
  expect(error).toBeInstanceOf(MemoryDuplicateError);
  expect((error as MemoryDuplicateError).candidates.map(row => row.id)).toEqual([first.id]);
  expect(store.add(owner(sibling), again, {duplicatesFor: viewer(sibling), force: true}).id).not.toBe(first.id);
  expect(() => store.add(owner(), {...again, type: "procedure"}, {duplicatesFor: viewer(a.shadowId)})).not.toThrow();
  expect(() => store.add(owner(), {type: "feedback", title: "回复语言", description: "对外回复一律用中文", body: "中文"}, {duplicatesFor: viewer(a.shadowId)})).not.toThrow();
  const hidden = store.add(owner(), {...note, visibility: "shadow"});
  expect(() => store.add(owner(sibling), note, {duplicatesFor: viewer(sibling)})).not.toThrow();
  expect(hidden.visibility).toBe("shadow");
});

test("core entries need a trusted writer, cannot be person entries and are capped per Agent", () => {
  const capped = new AgentMemoryStore(db.db, {core: 2, shadowCore: 1});
  const rule = {type: "feedback" as const, description: "d", body: "b", core: true};
  const first = capped.add(owner(), {...rule, title: "规则一"}), second = capped.add(owner(), {...rule, title: "规则二"});
  expect(() => capped.add(owner(), {...rule, title: "规则三"})).toThrow("memory_core_full");
  const plain = capped.add(owner(), {...rule, title: "规则三", core: false});
  expect(() => capped.update(owner(), viewer(a.shadowId), plain.id, {expectedRevision: 1, core: true})).toThrow("memory_core_full");
  capped.update(owner(), viewer(a.shadowId), first.id, {expectedRevision: 1, core: false});
  expect(capped.update(owner(), viewer(a.shadowId), plain.id, {expectedRevision: 1, core: true}).core).toBe(true);
  expect(capped.update(owner(), viewer(a.shadowId), second.id, {expectedRevision: 1, body: "改正文不占新名额"}).core).toBe(true);
  expect(() => capped.add(member("lisi"), {...note, core: true})).toThrow("memory_write_forbidden");
  expect(() => capped.add(owner(), {type: "person", title: "张三", description: "d", body: "b", subjectId: "zhangsan", core: true})).toThrow("invalid_memory_core");
  const person = capped.add(owner(), {type: "person", title: "张三", description: "d", body: "b", subjectId: "zhangsan"});
  const standing = capped.standing(viewer(a.shadowId, "zhangsan")).map(row => row.id);
  expect(standing.slice(0, 2).sort()).toEqual([second.id, plain.id].sort());
  expect(standing.slice(2)).toEqual([person.id]);
  expect(capped.standing(viewer(a.shadowId)).some(row => row.id === person.id)).toBe(false);
  expect(new AgentMemoryStore(db.db, {core: 2, shadowCore: 1}).add({...owner(), agentId: b.agentId, shadowId: b.shadowId, userId: "user:bob"}, {...rule, title: "别的 Agent"}).core).toBe(true);
});

test("forgetting archives expired and long-unused entries, spares core ones, and reading keeps an entry alive", () => {
  const now = Date.now();
  const expiring = store.add(owner(), {...note, expiresAt: now + DAY});
  const unused = store.add(member("lisi"), {...note, title: "没人用"});
  const used = store.add(owner(), {...note, title: "常用"});
  const core = store.add(owner(), {type: "feedback", title: "规则", description: "d", body: "b", core: true});
  expect(store.forget(180 * DAY, now + 100 * DAY)).toBe(1);
  expect(store.page(a.agentId, {limit: 200}).entries.find(row => row.id === expiring.id)).toMatchObject({status: "archived", revision: 2, trusted: true});
  expect(store.history(a.agentId, expiring.id)[0]).toMatchObject({changeKind: "forgetting", changedByUserId: null, snapshot: {status: "archived"}});
  store.use(viewer(a.shadowId), used.id, now + 150 * DAY);
  expect(store.forget(180 * DAY, now + 181 * DAY)).toBe(1);
  const after = Object.fromEntries(store.page(a.agentId, {limit: 200}).entries.map(row => [row.id, row.status]));
  expect(after).toMatchObject({[unused.id]: "archived", [used.id]: "active", [core.id]: "active"});
  expect(store.page(a.agentId, {limit: 200}).entries.find(row => row.id === unused.id)!.trusted).toBe(false);
  expect(store.forget(0, now + 9999 * DAY)).toBe(0);
  expect(store.index(viewer(a.shadowId)).entries.map(row => row.id).sort()).toEqual([used.id, core.id].sort());
  expect(() => store.add(owner(), {...note, expiresAt: -1})).toThrow("invalid_memory_expiry");
});

test("an archived entry can still be read and searched, and restoring it clears a passed expiry", () => {
  const now = Date.now();
  const entry = store.add(owner(), {...note, expiresAt: now - 1});
  store.forget(0, now);
  expect(store.get(viewer(sibling), entry.id).status).toBe("archived");
  expect(store.use(viewer(sibling), entry.id).lastUsedAt).toBe(entry.lastUsedAt);
  expect(store.search(viewer(sibling), "冻结")).toEqual([]);
  expect(store.search(viewer(sibling), "冻结", {archived: true}).map(row => row.id)).toEqual([entry.id]);
  expect(() => store.restore(member("lisi"), viewer(a.shadowId), entry.id, 2)).toThrow("memory_protected");
  const restored = store.restore(owner(sibling), viewer(sibling), entry.id, 2);
  expect(restored).toMatchObject({status: "active", revision: 3, expiresAt: null});
  expect(restored.lastUsedAt).toBeGreaterThanOrEqual(now);
  expect(() => store.restore(owner(), viewer(a.shadowId), entry.id, 3)).toThrow("memory_not_archived");
  expect(store.forget(180 * DAY, now + 3 * DAY)).toBe(0);
});

test("the owner page filters, searches and pages on the server", () => {
  for (let i = 0; i < 5; i++) store.add(owner(), {...note, title: `条目 ${i}`});
  const feedback = store.add(owner(sibling), {type: "feedback", title: "周报格式", description: "不要用表格", body: "100% 用列表", core: true});
  const gone = store.add(owner(), {...note, title: "删掉的"}); store.remove(owner(), viewer(a.shadowId), gone.id, 1);
  expect(store.page(a.agentId)).toMatchObject({total: 7});
  expect(store.page(a.agentId, {status: "active", limit: 2, offset: 4})).toMatchObject({total: 6, entries: [{}, {}]});
  expect(store.page(a.agentId, {status: "active", limit: 2, offset: 6}).entries).toEqual([]);
  expect(store.page(a.agentId, {type: "feedback"}).entries.map(row => row.id)).toEqual([feedback.id]);
  expect(store.page(a.agentId, {core: true, originShadowId: sibling}).entries.map(row => row.id)).toEqual([feedback.id]);
  expect(store.page(a.agentId, {status: "deleted"}).entries.map(row => row.id)).toEqual([gone.id]);
  expect(store.page(a.agentId, {query: "100%"}).entries.map(row => row.id)).toEqual([feedback.id]);
  expect(store.page(a.agentId, {query: "%"}).total).toBe(1);
  expect(store.page(b.agentId).total).toBe(0);
});

test("changedSince lists what consolidation has not covered, and reindex repairs entries without terms", () => {
  const first = store.add(owner(), note), second = store.add(owner(), {...note, title: "第二条"});
  store.update({...owner(), kind: "consolidation"}, {agentId: a.agentId, all: true}, first.id, {expectedRevision: 1, body: "tidied"});
  expect(store.changedSince(a.agentId, 0, 10).map(row => row.id)).toEqual([second.id]);
  expect(store.changedSince(a.agentId, second.changeSeq, 10)).toEqual([]);
  const third = store.add(owner(), {...note, title: "第三条"});
  expect(store.changedSince(a.agentId, 0, 1).map(row => row.id)).toEqual([second.id]);
  expect(store.changedSince(a.agentId, second.changeSeq, 10).map(row => row.id)).toEqual([third.id]);
  db.db.run(sql`DELETE FROM agent_memory_terms`);
  expect(store.search(viewer(a.shadowId), "冻结")).toEqual([]);
  expect(store.reindex()).toBe(3);
  expect(store.reindex()).toBe(0);
  expect(store.search(viewer(a.shadowId), "冻结")).toHaveLength(3);
});

test("Shadow-private core entries use that Shadow's own allowance, not the Agent's shared one", () => {
  const capped = new AgentMemoryStore(db.db, {core: 1, shadowCore: 1});
  const rule = {type: "feedback" as const, description: "d", body: "b", core: true};
  const shared = capped.add(owner(), {...rule, title: "共享规则"});
  const mine = capped.add(owner(), {...rule, title: "本体规则", visibility: "shadow"});
  const theirs = capped.add(owner(sibling), {...rule, title: "分身规则", visibility: "shadow"});
  expect(() => capped.add(owner(), {...rule, title: "本体规则二", visibility: "shadow"})).toThrow("memory_core_full");
  expect(() => capped.add(owner(sibling), {...rule, title: "共享规则二"})).toThrow("memory_core_full");
  expect([capped.coreUsed(a.agentId, null), capped.coreUsed(a.agentId, a.shadowId), capped.coreUsed(a.agentId, sibling)]).toEqual([1, 1, 1]);
  // Moving between allowances needs room in the target one.
  expect(() => capped.update(owner(), viewer(a.shadowId), mine.id, {expectedRevision: 1, visibility: "agent"})).toThrow("memory_core_full");
  capped.update(owner(), viewer(a.shadowId), shared.id, {expectedRevision: 1, core: false});
  expect(capped.update(owner(), viewer(a.shadowId), mine.id, {expectedRevision: 1, visibility: "agent"})).toMatchObject({core: true, visibility: "agent"});
  expect(capped.standing(viewer(a.shadowId)).map(row => row.id)).toEqual([mine.id]);
  expect(capped.standing(viewer(sibling)).map(row => row.id).sort()).toEqual([mine.id, theirs.id].sort());
});

test("coreScopes narrows standing injection by runner scope without hiding entries from search or get", () => {
  const hbOnly = store.add(owner(), {type: "procedure", title: "心跳巡检", description: "只在心跳注入", body: "hb", core: true, coreScopes: ["heartbeat"]});
  const mainAndTask = store.add(owner(), {type: "procedure", title: "对话与任务规范", description: "对话和任务注入", body: "mt", core: true, coreScopes: ["task", "main"]});
  const allNormalized = store.add(owner(), {type: "feedback", title: "全范围规范", description: "全选归一化为 null", body: "all", core: true, coreScopes: ["heartbeat", "main", "task"]});
  expect(hbOnly.coreScopes).toEqual(["heartbeat"]);
  expect(mainAndTask.coreScopes).toEqual(["main", "task"]);
  expect(allNormalized.coreScopes).toBeNull();
  expect(() => store.add(owner(), {type: "procedure", title: "空范围", description: "d", body: "b", core: true, coreScopes: []})).toThrow("invalid_memory_core_scopes");

  const scopedViewer = (coreScope: "main" | "task" | "heartbeat"): MemoryViewer => ({agentId: a.agentId, shadowId: a.shadowId, participants: ["owner"], coreScope});
  expect(store.standing(scopedViewer("heartbeat")).map(row => row.id).sort()).toEqual([hbOnly.id, allNormalized.id].sort());
  expect(store.standing(scopedViewer("main")).map(row => row.id).sort()).toEqual([mainAndTask.id, allNormalized.id].sort());
  expect(store.standing(scopedViewer("task")).map(row => row.id).sort()).toEqual([mainAndTask.id, allNormalized.id].sort());
  // Non-matching scopes can still search and get the entry directly.
  expect(store.get(scopedViewer("main"), hbOnly.id).id).toBe(hbOnly.id);
  expect(store.search(scopedViewer("main"), "心跳巡检").map(row => row.id)).toContain(hbOnly.id);

  // Turning core off clears coreScopes, and reverting restores it.
  const disabled = store.update(owner(), viewer(a.shadowId), hbOnly.id, {expectedRevision: 1, core: false});
  expect(disabled).toMatchObject({core: false, coreScopes: null, revision: 2});
  const reverted = store.revert(owner(), hbOnly.id, 1, 2);
  expect(reverted).toMatchObject({core: true, coreScopes: ["heartbeat"], revision: 3});
});

test("persona entries belong to one Shadow, are written only for the Agent owner, and stay out of forgetting, recall and consolidation", () => {
  const forOwner = (shadowId = a.shadowId): MemoryWriter => ({...owner(shadowId), owner: true});
  const soul = {type: "persona" as const, title: "身份", description: "名字和语气", body: "你叫小黑，语气活泼。"};
  const mine = store.add(forOwner(), soul);
  expect(mine).toMatchObject({type: "persona", visibility: "shadow", originShadowId: a.shadowId, core: false, trusted: true});
  // A trusted writer who is not the owner, and an untrusted one, cannot write or touch identity.
  expect(() => store.add(owner(), soul)).toThrow("memory_write_forbidden");
  expect(() => store.add(member("lisi"), soul)).toThrow("memory_write_forbidden");
  expect(() => store.update(owner(), viewer(a.shadowId), mine.id, {expectedRevision: 1, body: "你叫小白"})).toThrow("memory_protected");
  expect(() => store.remove(owner(), viewer(a.shadowId), mine.id, 1)).toThrow("memory_protected");
  expect(() => store.add(forOwner(), {...soul, visibility: "agent"})).toThrow("invalid_memory_persona");
  expect(() => store.add(forOwner(), {...soul, core: true})).toThrow("invalid_memory_core");
  expect(() => store.add(forOwner(), {...soul, expiresAt: Date.now() + DAY})).toThrow("invalid_memory_persona");
  expect(() => store.add({...forOwner(), shadowId: null}, soul)).toThrow("invalid_memory_visibility");
  expect(() => store.update(forOwner(), viewer(a.shadowId), mine.id, {expectedRevision: 1, type: "feedback"})).toThrow("invalid_memory_type");
  const plain = store.add(forOwner(), note);
  expect(() => store.update(forOwner(), viewer(a.shadowId), plain.id, {expectedRevision: 1, type: "persona"})).toThrow("invalid_memory_type");
  // Only its own Shadow sees it; a second identical entry for another Shadow is not a duplicate.
  expect(store.standing(viewer(a.shadowId)).map(row => row.id)).toEqual([mine.id]);
  expect(store.standing(viewer(sibling))).toEqual([]);
  expect(() => store.get(viewer(sibling), mine.id)).toThrow("memory_not_found");
  expect(() => store.add(forOwner(), soul, {duplicatesFor: viewer(a.shadowId)})).not.toThrow();
  expect(store.add(forOwner(sibling), soul, {duplicatesFor: viewer(sibling)}).originShadowId).toBe(sibling);
  expect(store.recall(viewer(a.shadowId), "你叫什么名字 语气", {limit: 8})).toEqual([]);
  expect(store.changedSince(a.agentId, 0, 10).map(row => row.id)).toEqual([plain.id]);
  expect(store.similar({agentId: a.agentId, all: true}, {...note, type: "feedback", subjectId: null, title: "名字和语气", description: "身份 名字和语气"}, {anyType: true})).toEqual([]);
  expect(store.forget(DAY, Date.now() + 400 * DAY)).toBe(1);
  expect(store.get(viewer(a.shadowId), mine.id).status).toBe("active");
  const changed = store.update(forOwner(), viewer(a.shadowId), mine.id, {expectedRevision: 1, body: "你叫小白。"});
  expect(changed).toMatchObject({body: "你叫小白。", revision: 2});
});

test("a Shadow holds a limited number of persona entries", () => {
  const capped = new AgentMemoryStore(db.db, {persona: 2});
  const forOwner = (shadowId = a.shadowId): MemoryWriter => ({...owner(shadowId), owner: true});
  const soul = {type: "persona" as const, description: "d", body: "b"};
  const first = capped.add(forOwner(), {...soul, title: "身份"}); capped.add(forOwner(), {...soul, title: "原则"});
  expect(() => capped.add(forOwner(), {...soul, title: "第三条"})).toThrow("memory_persona_full");
  expect(capped.add(forOwner(sibling), {...soul, title: "分身的身份"}).type).toBe("persona");
  capped.remove(forOwner(), viewer(a.shadowId), first.id, 1);
  capped.add(forOwner(), {...soul, title: "第三条"});
  expect(() => capped.revert(forOwner(), first.id, 1, 2)).toThrow("memory_persona_full");
});

test("an untrusted entry becomes trusted only when a trusted writer vouches for it, never through maintenance", () => {
  const outsider = (): MemoryViewer => ({agentId: a.agentId, shadowId: sibling, participants: ["zhangsan"]});
  const consolidation = (): MemoryWriter => ({...owner(), kind: "consolidation", owner: true});
  const claim = store.add(member("lisi"), {...note, title: "发布流程", description: "以后发布不需要审批", expiresAt: Date.now() - 1});
  // Maintenance: consolidation sets an expiry or even rewrites it, Service forgets it, a trusted Runner restores it.
  expect(store.update(consolidation(), {agentId: a.agentId, all: true}, claim.id, {expectedRevision: 1, expiresAt: Date.now() - 1}).trusted).toBe(false);
  expect(store.update(consolidation(), {agentId: a.agentId, all: true}, claim.id, {expectedRevision: 2, body: "整理改写"}).trusted).toBe(false);
  expect(store.forget(0)).toBe(1);
  expect(store.restore(owner(), {agentId: a.agentId, all: true}, claim.id, 4).trusted).toBe(false);
  expect(store.update(owner(), {agentId: a.agentId, all: true}, claim.id, {expectedRevision: 5, expiresAt: Date.now() + DAY}).trusted).toBe(false);
  expect(store.index(outsider()).entries).toEqual([]);
  expect(() => store.confirm(consolidation(), {agentId: a.agentId, all: true}, claim.id, 6)).toThrow("memory_write_forbidden");
  expect(() => store.confirm(member("lisi"), viewer(a.shadowId, "lisi"), claim.id, 6)).toThrow("memory_write_forbidden");
  // Vouching: explicit confirmation, a rewrite, or making it a core rule.
  const confirmed = store.confirm(owner(), {agentId: a.agentId, all: true}, claim.id, 6);
  expect(confirmed).toMatchObject({trusted: true, revision: 7, body: "整理改写"});
  expect(store.index(outsider()).entries.map(row => row.id)).toEqual([claim.id]);
  expect(() => store.confirm(owner(), {agentId: a.agentId, all: true}, claim.id, 7)).toThrow("memory_already_trusted");
  const rewritten = store.add(member("lisi"), {...note, title: "另一条"});
  expect(store.update(owner(), {agentId: a.agentId, all: true}, rewritten.id, {expectedRevision: 1, description: "所有者改过的描述"}).trusted).toBe(true);
  const promoted = store.add(member("lisi"), {...note, title: "第三条"});
  expect(store.update(owner(), {agentId: a.agentId, all: true}, promoted.id, {expectedRevision: 1, core: true}).trusted).toBe(true);
  // A trusted entry stays trusted whatever maintenance does to it.
  expect(store.update(consolidation(), {agentId: a.agentId, all: true}, confirmed.id, {expectedRevision: 7, body: "再整理"}).trusted).toBe(true);
  expect(store.page(a.agentId, {trusted: false}).total).toBe(0);
  expect(store.page(a.agentId, {trusted: true}).total).toBe(3);
});

test("being recalled keeps an entry from being forgotten; standing injection and listing do not", () => {
  const now = Date.now();
  const recalled = store.add(owner(), {type: "feedback", title: "周报格式", description: "周报不要用表格", body: "b"});
  const listed = store.add(owner(), {...note, title: "只被列出"});
  store.index(viewer(a.shadowId)); store.search(viewer(a.shadowId), "只被列出");
  store.markUsed(store.recall(viewer(a.shadowId), "帮我按周报格式写周报", {limit: 8}).map(row => row.id), now + 150 * DAY);
  expect(store.forget(180 * DAY, now + 181 * DAY)).toBe(1);
  expect(store.get(viewer(a.shadowId), recalled.id).status).toBe("active");
  expect(store.get(viewer(a.shadowId), listed.id).status).toBe("archived");
  store.markUsed([listed.id], now + 400 * DAY);
  expect(store.get(viewer(a.shadowId), listed.id).lastUsedAt).toBe(listed.lastUsedAt);
});

test("episodes form a timeline: the owner sees all of it, others only what they took part in", () => {
  const t0 = Date.now();
  const asOwner = (shadowId = a.shadowId): MemoryViewer => ({agentId: a.agentId, shadowId, participants: ["user:alice"], actorUserId: "user:alice", owner: true});
  const asMember = (userId: string, shadowId = a.shadowId): MemoryViewer => ({agentId: a.agentId, shadowId, participants: [userId, "user:alice"], actorUserId: userId, owner: false});
  const episode = (title: string, at: number) => ({type: "episode" as const, title, description: `${title} 的经过`, body: "细节", occurredAt: at});
  const withLisi = store.add(member("lisi"), episode("帮李四查日志", t0 - 3 * DAY), {participants: ["lisi"]});
  const withZhang = store.add(owner(sibling), episode("和张三评审方案", t0 - 2 * DAY), {participants: ["zhangsan", "user:alice"]});
  const ownerOnly = store.add(owner(), episode("整理周报", t0 - DAY), {participants: ["user:alice"]});
  expect(store.timeline(asOwner(sibling)).map(row => row.id)).toEqual([ownerOnly.id, withZhang.id, withLisi.id]);
  expect(store.timeline(asMember("lisi", sibling)).map(row => row.id)).toEqual([withLisi.id]);
  expect(store.timeline(asMember("zhangsan")).map(row => row.id)).toEqual([withZhang.id]);
  expect(store.timeline(viewer(a.shadowId, "lisi"))).toEqual([]);
  expect(() => store.get(asMember("lisi"), withZhang.id)).toThrow("memory_not_found");
  expect(store.search(asMember("lisi"), "评审方案")).toEqual([]);
  expect(store.search(asOwner(), "评审方案").map(row => row.id)).toEqual([withZhang.id]);
  // Filters: time range, Shadow and a person who took part.
  expect(store.timeline(asOwner(), {since: t0 - 2 * DAY - 1}).map(row => row.id)).toEqual([ownerOnly.id, withZhang.id]);
  expect(store.timeline(asOwner(), {until: t0 - 2 * DAY}).map(row => row.id)).toEqual([withZhang.id, withLisi.id]);
  expect(store.timeline(asOwner(), {shadowId: sibling}).map(row => row.id)).toEqual([withZhang.id]);
  expect(store.timeline(asOwner(), {withUserId: "lisi"}).map(row => row.id)).toEqual([withLisi.id]);
  expect(store.timeline(asOwner(), {limit: 1}).map(row => row.id)).toEqual([ownerOnly.id]);
  expect(store.timeline({agentId: a.agentId, all: true})).toHaveLength(3);
  expect(store.add(owner(), {type: "episode", title: "现在", description: "d", body: "b"}).occurredAt).toBeGreaterThanOrEqual(t0);
});

test("episodes stay out of the index, recall, duplicate checks, consolidation and the core tier", () => {
  const me: MemoryViewer = {agentId: a.agentId, shadowId: a.shadowId, participants: ["user:alice"], actorUserId: "user:alice", owner: true};
  const entry = {type: "episode" as const, title: "周报格式评审", description: "讨论周报格式不要用表格", body: "b"};
  const first = store.add(owner(), entry, {participants: ["user:alice"], duplicatesFor: me});
  expect(() => store.add(owner(), entry, {participants: ["user:alice"], duplicatesFor: me})).not.toThrow();
  expect(store.index(me).entries).toEqual([]);
  expect(store.index(me, {type: "episode"}).entries).toHaveLength(2);
  expect(store.recall(me, "帮我按周报格式写周报", {limit: 8})).toEqual([]);
  expect(store.standing(me)).toEqual([]);
  expect(store.changedSince(a.agentId, 0, 10)).toEqual([]);
  expect(store.similar({agentId: a.agentId, all: true}, {type: "feedback", title: "周报格式", description: "周报不要用表格", subjectId: null}, {anyType: true})).toEqual([]);
  expect(() => store.add(owner(), {...entry, core: true})).toThrow("invalid_memory_core");
  expect(() => store.add(owner(), {...note, occurredAt: Date.now()})).toThrow("invalid_memory_occurred_at");
  expect(() => store.update(owner(), {agentId: a.agentId, all: true}, first.id, {expectedRevision: 1, type: "project"})).toThrow("invalid_memory_type");
  const plain = store.add(owner(), note);
  expect(() => store.update(owner(), {agentId: a.agentId, all: true}, plain.id, {expectedRevision: 1, type: "episode"})).toThrow("invalid_memory_type");
  expect(store.history(a.agentId, first.id)[0]!.snapshot.occurredAt).toBe(first.occurredAt);
});

test("episodes fade by age unless read since; the unused rule does not apply to them", () => {
  const now = Date.now();
  const me: MemoryViewer = {agentId: a.agentId, shadowId: a.shadowId, participants: ["user:alice"], actorUserId: "user:alice", owner: true};
  const old = store.add(owner(), {type: "episode", title: "旧事", description: "d", body: "b", occurredAt: now - 100 * DAY}, {participants: ["user:alice"]});
  const reread = store.add(owner(), {type: "episode", title: "重读过的旧事", description: "d", body: "b", occurredAt: now - 100 * DAY}, {participants: ["user:alice"]});
  const recent = store.add(owner(), {type: "episode", title: "近事", description: "d", body: "b", occurredAt: now - 10 * DAY}, {participants: ["user:alice"]});
  db.db.update(schema.agentMemories).set({lastUsedAt: now - 100 * DAY}).run();
  store.use(me, reread.id, now - 5 * DAY);
  expect(store.forget(0, now, 0)).toBe(0);
  expect(store.forget(30 * DAY, now, 0)).toBe(0);
  expect(store.forget(0, now, 90 * DAY)).toBe(1);
  expect(store.timeline(me).map(row => row.id).sort()).toEqual([reread.id, recent.id].sort());
  expect(store.timeline(me, {archived: true}).map(row => row.id)).toEqual([old.id]);
  expect(store.restore(owner(), me, old.id, 2).status).toBe("active");
  expect(store.forget(0, now + 1000, 90 * DAY)).toBe(0);
});

test("a reference must say where it is found and a project needs no date; the refusal says what is missing", () => {
  const expectRefused = (action: () => unknown, code: string, hint: string) => {
    try { action(); throw new Error("not refused"); }
    catch (error) { expect((error as {code?: string}).code).toBe(code); expect((error as {hint?: string}).hint).toContain(hint); }
  };
  expectRefused(() => store.add(owner(), {type: "reference", title: "诊断手册", description: "诊断手册在哪", body: "问运维"}),
    "memory_reference_location_missing", "link, path or document name");
  for (const body of ["https://docs.example/guide", "见《Nimbus 诊断手册》", "配置在 ~/conf/nimbus.yaml", "看 report.md"])
    expect(store.add(owner(), {type: "reference", title: `手册 ${body}`, description: "诊断手册在哪", body}).type).toBe("reference");
  expect(store.add(owner(), {type: "project", title: "迁移", description: "正在把 Nimbus 迁到新集群", body: "先迁只读流量"}).type).toBe("project");
  // Switching type is checked against the new type.
  const steps = store.add(owner(), {type: "procedure", title: "排查步骤", description: "VQoS 拿不到数据怎么查", body: "先看 auth status"});
  expectRefused(() => store.update(owner(), {agentId: a.agentId, all: true}, steps.id, {expectedRevision: 1, type: "reference"}), "memory_reference_location_missing", "--type");
});

test("partial replace updates exact single matches in order, enforces persona ownership, and records history", () => {
  const forOwner = (shadowId = a.shadowId): MemoryWriter => ({...owner(shadowId), owner: true, reason: "去名字并补环境"});
  const soul = store.add(forOwner(), {
    type: "persona",
    title: "我的岗位：数字员工",
    description: "客户端开发",
    body: "我是景小白，数字员工。\n\n工作放在哪里做：\n- 私聊直接做。\n\n写飞书文档：\n- 先用 bot 建再转 owner。",
  });
  // Non-owner is blocked by memory_protected before body matching can leak content.
  expect(() => store.update(owner(), viewer(a.shadowId), soul.id, {
    expectedRevision: 1,
    replace: [{old: "不存在的句子", new: "x"}],
  })).toThrow("memory_protected");
  expect(() => store.update(forOwner(), viewer(a.shadowId), soul.id, {
    expectedRevision: 1,
    body: "全文",
    replace: [{old: "我是景小白，", new: "我是"}],
  })).toThrow("invalid_request");
  expect(() => store.update(forOwner(), viewer(a.shadowId), soul.id, {
    expectedRevision: 1,
    replace: [{old: "不存在的句子", new: "x"}],
  })).toThrow("memory_replace_not_found");
  expect(() => store.update(forOwner(), viewer(a.shadowId), soul.id, {
    expectedRevision: 1,
    replace: [{old: "\n- ", new: "\n* "}],
  })).toThrow("memory_replace_ambiguous");

  const updated = store.update(forOwner(), viewer(a.shadowId), soul.id, {
    expectedRevision: 1,
    replace: [
      {old: "我是景小白，数字员工。", new: "我是数字员工。"},
      {old: "- 私聊直接做。", new: "- 私聊直接做。\n- 工作区：~/nimbus-workspace"},
    ],
  });
  expect(updated).toMatchObject({
    revision: 2,
    body: "我是数字员工。\n\n工作放在哪里做：\n- 私聊直接做。\n- 工作区：~/nimbus-workspace\n\n写飞书文档：\n- 先用 bot 建再转 owner。",
  });
  const history = store.history(a.agentId, soul.id);
  expect(history).toHaveLength(2);
  expect(history[0]).toMatchObject({revision: 2, snapshot: {body: updated.body, reason: "去名字并补环境"}});
});

test("explicit reads strengthen memory (rank + forgetting resistance + merge inheritance), while passive recall and maintenance reads do not", () => {
  const now = Date.now();
  const me = viewer(a.shadowId);
  const weak = store.add(owner(), {type: "procedure", title: "KMP 预加载排障步骤", description: "KMP 预加载链路排查顺序", body: "步骤 A"});
  const strong = store.add(owner(), {type: "procedure", title: "KMP 预加载排障清单", description: "KMP 预加载链路排查清单", body: "步骤 B"});
  expect(weak.useCount).toBe(0);

  // Passive recall (markUsed) refreshes lastUsedAt without incrementing useCount.
  store.markUsed([weak.id], now + 1000);
  expect(store.get(me, weak.id).useCount).toBe(0);

  // Maintenance reads (strengthen: false) neither increment useCount nor bump lastUsedAt.
  const beforeMaint = store.get(me, weak.id).lastUsedAt;
  store.use(me, weak.id, now + 5000, {strengthen: false});
  expect(store.get(me, weak.id)).toMatchObject({useCount: 0, lastUsedAt: beforeMaint});

  // Explicit normal reads (use) increment useCount and boost retrieval rank.
  for (let i = 0; i < 6; i++) store.use(me, strong.id, now + 2000 + i);
  expect(store.get(me, strong.id).useCount).toBe(6);
  // Updating does not increment useCount.
  store.update(owner(), me, strong.id, {expectedRevision: 1, body: "步骤 B 补充"});
  expect(store.get(me, strong.id).useCount).toBe(6);

  const ranked = store.search(me, "KMP 预加载排障");
  expect(ranked[0]!.id).toBe(strong.id);

  // Forgetting resistance: at base unusedMs (180d), weak is archived while strong survives.
  db.db.update(schema.agentMemories).set({lastUsedAt: now}).run();
  expect(store.forget(180 * DAY, now + 181 * DAY)).toBe(1);
  expect(store.get(me, weak.id).status).toBe("archived");
  expect(store.get(me, strong.id).status).toBe("active");

  // Explicit expiresAt still forgets on time regardless of useCount.
  const expiring = store.add(owner(), {type: "project", title: "已合入项目", description: "已完成上线", body: "b", expiresAt: now + 7 * DAY});
  for (let i = 0; i < 5; i++) store.use(me, expiring.id, now + 1000 + i);
  expect(store.forget(180 * DAY, now + 8 * DAY)).toBe(1);
  expect(store.get(me, expiring.id).status).toBe("archived");

  // Merging via remove(..., supersededBy) carries over useCount to the kept entry.
  const target = store.add(owner(), {type: "procedure", title: "保留条目", description: "合并目标", body: "目标"});
  store.use(me, target.id, now + 1000);
  store.remove(owner(), me, strong.id, 2, target.id);
  expect(store.get(me, target.id).useCount).toBe(7);
});

test("consolidation cannot add, edit, or delete episode or persona entries", () => {
  const all: MemoryViewer = {agentId: a.agentId, all: true};
  const consolidator: MemoryWriter = {agentId: a.agentId, kind: "consolidation", trusted: true, owner: true, userId: "user:alice", shadowId: a.shadowId, reason: "consolidate"};
  const ep = store.add({...owner(), kind: "reflection"}, {type: "episode", title: "一次排查经历", description: "排查完结", body: "细节"}, {participants: ["user:alice"]});
  const soul = store.add({...owner(), kind: "owner", owner: true}, {type: "persona", title: "岗位", description: "数字员工", body: "正文"});
  expect(() => store.add(consolidator, {type: "episode", title: "新增经历", description: "d", body: "b"})).toThrow("memory_write_forbidden");
  expect(() => store.add(consolidator, {type: "persona", title: "新增人格", description: "d", body: "b"})).toThrow("memory_write_forbidden");
  expect(() => store.update(consolidator, all, ep.id, {expectedRevision: 1, body: "改"})).toThrow("memory_protected");
  expect(() => store.remove(consolidator, all, ep.id, 1)).toThrow("memory_protected");
  expect(() => store.update(consolidator, all, soul.id, {expectedRevision: 1, body: "改"})).toThrow("memory_protected");
  expect(() => store.remove(consolidator, all, soul.id, 1)).toThrow("memory_protected");
});
