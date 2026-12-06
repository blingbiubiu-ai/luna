import {afterEach, beforeEach, expect, test} from "bun:test";
import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {DataConnection} from "@/data";
import * as schema from "@/data/schema";
import {setLunaHome} from "@/shared";
import {AgentStore} from "@/agents/agent-store";
import {AgentMemoryStore} from "@/agents/agent-memory-store";
import {canAccountPublishLineage, LineageConflictError, LineageMemoryStore, setAccountPublishLineage} from "@/agents/lineage-memory-store";
import {firstTurnOnboardingInjection, tryTriggerShadowFeishuOnboarding} from "@/agents/lineage-onboarding-routine";
import {SessionCommandService} from "@/messaging/session-command-service";

let home: string;
let conn: DataConnection<typeof schema>;
let agents: AgentStore;
let memories: AgentMemoryStore;
let lineages: LineageMemoryStore;

function createAccount(id: string, displayName: string) {
  const now = Date.now();
  conn.db.insert(schema.accounts).values({id, displayName, avatarUrl: null, status: "active", createdAt: now, updatedAt: now}).run();
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "luna-lineage-"));
  setLunaHome(home);
  conn = new DataConnection(schema);
  agents = new AgentStore(conn.db);
  memories = new AgentMemoryStore(conn.db);
  lineages = new LineageMemoryStore(conn.db);
  createAccount("acc_master", "师父");
  createAccount("acc_disciple_b", "徒弟B");
  createAccount("acc_disciple_c", "徒孙C");
  setAccountPublishLineage(conn.db, "acc_master", true);
  setAccountPublishLineage(conn.db, "acc_disciple_b", true);
  setAccountPublishLineage(conn.db, "acc_disciple_c", true);
});

test("accounts cannot enable outbound lineage by default until granted by platform admin, but can still receive invites", () => {
  createAccount("acc_regular", "普通用户");
  expect(canAccountPublishLineage(conn.db, "acc_regular")).toBe(false);
  const regularAgent = agents.create("acc_regular", {name: "RegularAgent"}, "k-reg");
  expect(() => lineages.upsertForAgent("acc_regular", regularAgent.id, {name: "未授权传承"}))
    .toThrow(/lineage_publish_forbidden/);

  // Regular user CAN still receive an invite from an authorized account.
  const master = agents.create("acc_master", {name: "MasterForRegular"}, "k-mreg");
  lineages.upsertForAgent("acc_master", master.id, {name: "授权传承"});
  const {token} = lineages.createInvite("acc_master", master.id);
  const sub = lineages.acceptInvite("acc_regular", token, {mode: "attach_agent", agentId: regularAgent.id});
  expect(sub.subscription.status).toBe("active");

  // Once admin enables permission, the account can open its own lineage.
  setAccountPublishLineage(conn.db, "acc_regular", true);
  expect(canAccountPublishLineage(conn.db, "acc_regular")).toBe(true);
  const created = lineages.upsertForAgent("acc_regular", regularAgent.id, {name: "已授权传承"});
  expect(created.name).toBe("已授权传承");
});

afterEach(() => {
  conn.close();
  rmSync(home, {recursive: true, force: true});
});

test("physical isolation: master private memories never leak into disciple lineage recall or search", () => {
  const master = agents.create("acc_master", {name: "MasterAgent"}, "k-m1");
  const masterOwnerUserId = agents.ownerUserId(master.id);

  // Master writes a private memory about release passwords/habits.
  memories.add(
    {agentId: master.id, kind: "owner", trusted: true, owner: true, userId: masterOwnerUserId, shadowId: null},
    {type: "procedure", title: "私人发布秘籍", description: "仅师父个人使用的私密发布步骤", body: "私密内容不应泄露给徒弟"},
  );

  // Master enables lineage and publishes only a sanitized team memory.
  const lineage = lineages.upsertForAgent("acc_master", master.id, {
    name: "研发宗门传承",
    description: "研发团队通用规范",
    intakeGuidelines: "收录团队发布流程与排障经验，不含个人偏好",
    template: {
      personaTemplates: [{title: "研发原则", description: "严谨务实", body: "先验证再上线"}],
    },
  });
  const pub = lineages.publishMemory("acc_master", lineage.id, {
    type: "procedure",
    title: "团队标准发布流程",
    description: "灰度验证与回滚检查清单",
    body: "发布前先跑集成测试，灰度观察 15 分钟。",
  });

  // Invite preview must not expose memory contents.
  const {token} = lineages.createInvite("acc_master", master.id, {label: "新人入职"});
  const preview = lineages.previewInvite(token);
  expect(preview.lineage.name).toBe("研发宗门传承");
  expect(preview.lineage.memoryCount).toBe(1);

  // Disciple B accepts invite and creates a new Agent (seeding persona template).
  const accepted = lineages.acceptInvite("acc_disciple_b", token, {mode: "create_agent", agentName: "DiscipleB"});
  expect(accepted.subscription.status).toBe("active");

  // Persona template was seeded into Disciple B's default shadow.
  const bPersonas = memories.page(accepted.agentId, {type: "persona", status: "active"}).entries;
  expect(bPersonas.length).toBe(1);
  expect(bPersonas[0]!.title).toBe("研发原则");

  // Disciple B recalls published lineage memory, NEVER master's private memory.
  const recalled = lineages.recallDirect(accepted.agentId, "请问团队标准发布流程和私人发布秘籍怎么操作", {limit: 5});
  expect(recalled.map(r => r.memory.id)).toEqual([pub.id]);

  // Disciple B can read lineage memory via requireReadableMemory.
  const readable = lineages.requireReadableMemory(accepted.agentId, pub.id);
  expect(readable.memory.body).toContain("灰度观察 15 分钟");
});

test("single-hop default recall + explicit ancestor lookup (追寻祖脉) + allowAncestorLookup gate + cycle prevention", () => {
  const agentA = agents.create("acc_master", {name: "GrandmasterA"}, "k-a");
  const linA = lineages.upsertForAgent("acc_master", agentA.id, {name: "祖师传承A", allowAncestorLookup: true});
  const memA = lineages.publishMemory("acc_master", linA.id, {
    type: "procedure",
    title: "数据库死锁底层排查",
    description: "InnoDB 锁等待与死锁日志分析",
    body: "检查 SHOW ENGINE INNODB STATUS 输出。",
  });
  const invA = lineages.createInvite("acc_master", agentA.id);

  // B subscribes to A, and opens its own lineage B.
  const resB = lineages.acceptInvite("acc_disciple_b", invA.token, {mode: "create_agent", agentName: "MasterB"});
  const linB = lineages.upsertForAgent("acc_disciple_b", resB.agentId, {name: "师父传承B", allowAncestorLookup: true});
  const memB = lineages.publishMemory("acc_disciple_b", linB.id, {
    type: "procedure",
    title: "前端打包优化指南",
    description: "Bun 打包与产物分析步骤",
    body: "开启 minify 并检查 bundle 体积。",
  });
  const invB = lineages.createInvite("acc_disciple_b", resB.agentId);

  // C subscribes to B.
  const resC = lineages.acceptInvite("acc_disciple_c", invB.token, {mode: "create_agent", agentName: "DiscipleC"});

  // Default search (without includeAncestors) only sees B, NOT A.
  const defaultSearch = lineages.searchForAgent(resC.agentId, "数据库死锁底层排查", {includeAncestors: false});
  expect(defaultSearch.length).toBe(0);

  const directSearch = lineages.searchForAgent(resC.agentId, "前端打包优化", {includeAncestors: false});
  expect(directSearch.map(e => ({id: e.memory.id, depth: e.depth}))).toEqual([{id: memB.id, depth: 1}]);

  // Explicit ancestor lookup (追寻祖脉) finds A at depth 2.
  const ancestorSearch = lineages.searchForAgent(resC.agentId, "数据库死锁底层排查", {includeAncestors: true});
  expect(ancestorSearch.map(e => ({id: e.memory.id, depth: e.depth}))).toEqual([{id: memA.id, depth: 2}]);

  // If A disables allowAncestorLookup, C can no longer reach A.
  lineages.upsertForAgent("acc_master", agentA.id, {name: "祖师传承A", allowAncestorLookup: false});
  expect(lineages.searchForAgent(resC.agentId, "数据库死锁底层排查", {includeAncestors: true}).length).toBe(0);

  // Cycle prevention: A cannot attach to C's lineage (would form A -> C -> B -> A).
  lineages.upsertForAgent("acc_disciple_c", resC.agentId, {name: "传承C"});
  const invC = lineages.createInvite("acc_disciple_c", resC.agentId);
  expect(() => lineages.acceptInvite("acc_master", invC.token, {mode: "attach_agent", agentId: agentA.id}))
    .toThrow(/lineage_cycle_detected/);
});

test("local mute/override, two-stage contribution approval, revision conflict, and leave revocation", () => {
  const master = agents.create("acc_master", {name: "Master"}, "k-m2");
  const lin = lineages.upsertForAgent("acc_master", master.id, {name: "核心传承"});
  const mem1 = lineages.publishMemory("acc_master", lin.id, {
    type: "feedback",
    title: "代码评审规范",
    description: "PR 评审必须包含测试验证说明",
    body: "每个 PR 至少需要 1 名 reviewer 通过。",
  });
  const {token} = lineages.createInvite("acc_master", master.id);
  const disciple = lineages.acceptInvite("acc_disciple_b", token, {mode: "create_agent", agentName: "Disciple"});

  // Override to local private memory hides the original lineage entry from recall.
  const {localMemoryId} = lineages.overrideToLocal("acc_disciple_b", disciple.agentId, mem1.id, {body: "我本地更严格：需要 2 名 reviewer。"});
  expect(lineages.recallDirect(disciple.agentId, "代码评审规范 PR 评审", {limit: 5}).length).toBe(0);
  lineages.clearOverride("acc_disciple_b", disciple.agentId, mem1.id);
  expect(lineages.recallDirect(disciple.agentId, "代码评审规范 PR 评审", {limit: 5}).map(r => r.memory.id)).toEqual([mem1.id]);

  // Two-stage contribution (consolidation -> owner approve -> lineage approve).
  const contrib = lineages.createContribution({
    sourceAgentId: disciple.agentId,
    sourceOwnerAccountId: "acc_disciple_b",
    originKind: "consolidation",
    kind: "add",
    proposedType: "procedure",
    proposedTitle: "告警静默排查步骤",
    proposedDescription: "处理夜间误报告警的标准步骤",
    proposedBody: "先核对监控指标再配置临时静默。",
    rationale: "近期排障总结",
  });
  expect(contrib.status).toBe("pending_owner");

  // Stage 1: Owner edits and approves.
  const stage1 = lineages.ownerDecideContribution("acc_disciple_b", disciple.agentId, contrib.id, {
    action: "approve",
    proposedBody: "脱敏后：先核对监控指标与日志，再配置有时效的静默规则。",
  });
  expect(stage1.status).toBe("pending_lineage");

  // Stage 2: Master approves -> writes to lineage_memories.
  const stage2 = lineages.lineageDecideContribution("acc_master", lin.id, contrib.id, {
    action: "approve",
    reviewComment: "很实用，已合入",
  });
  expect(stage2.contribution.status).toBe("approved");
  expect(stage2.memory?.id).toStartWith("lmem_");

  // Both master and disciple can now search the newly approved lineage memory.
  expect(lineages.searchForAgent(master.id, "告警静默排查").map(r => r.memory.id)).toContain(stage2.memory!.id);
  expect(lineages.searchForAgent(disciple.agentId, "告警静默排查").map(r => r.memory.id)).toContain(stage2.memory!.id);

  // Update contribution detects revision conflict if master edited concurrently.
  const updateContrib = lineages.createContribution({
    sourceAgentId: disciple.agentId,
    sourceOwnerAccountId: "acc_disciple_b",
    originKind: "manual_dashboard",
    kind: "update",
    targetLineageMemoryId: mem1.id,
    proposedType: "feedback",
    proposedTitle: "代码评审规范",
    proposedDescription: "PR 评审必须包含测试验证与回滚说明",
    proposedBody: "补充回滚检查要求。",
  });
  lineages.updateMemory("acc_master", lin.id, mem1.id, {expectedRevision: 1, body: "师父并发修改了正文"});
  expect(() => lineages.lineageDecideContribution("acc_master", lin.id, updateContrib.id, {action: "approve"}))
    .toThrow(LineageConflictError);
  const forced = lineages.lineageDecideContribution("acc_master", lin.id, updateContrib.id, {action: "approve", forceOnConflict: true});
  expect(forced.memory?.revision).toBe(3);

  // Leaving immediately revokes access while preserving local overridden private memory.
  lineages.leaveSubscription("acc_disciple_b", disciple.agentId);
  expect(lineages.searchForAgent(disciple.agentId, "告警静默排查").length).toBe(0);
  expect(memories.get({agentId: disciple.agentId, all: true}, localMemoryId).body).toContain("2 名 reviewer");
});

function bindFeishuBotForShadow(
  agentId: string,
  shadowId: string,
  channelId: string,
  appId: string,
  openId: string,
  now: number,
) {
  const ownerUserId = agents.ownerUserId(agentId);
  conn.db.insert(schema.channelConfigs).values({
    id: channelId,
    agentId,
    type: "feishu",
    name: channelId,
    appId,
    secret: {ciphertext: "ct", nonce: "n", authTag: "t", algorithm: "aes-256-gcm", keyVersion: 1, credentialIdentity: "ci"},
    chatId: "",
    enabled: true,
    updatedAt: now,
  }).run();
  conn.db.insert(schema.shadowBotBindings).values({
    id: `bind_${channelId}`,
    agentId,
    shadowId,
    channelConfigId: channelId,
    revision: 1,
    status: "active",
    createdAt: now,
    retiredAt: null,
  }).run();
  const isoNow = new Date(now).toISOString();
  const channelIdentityId = `ci_${channelId}`;
  conn.db.insert(schema.channelIdentities).values({
    id: channelIdentityId,
    channelType: "feishu",
    channelId,
    externalId: openId,
    identityKind: "user",
    displayName: "Owner",
    firstSeenAt: isoNow,
    lastSeenAt: isoNow,
    createdAt: isoNow,
    updatedAt: isoNow,
  }).run();
  conn.db.insert(schema.channelUserBindings).values({
    channelIdentityId,
    userId: ownerUserId,
    createdAt: now,
  }).run();
  const claimId = `claim_${channelId}`;
  conn.db.insert(schema.userIdentityLinks).values({
    id: claimId,
    agentId,
    userId: ownerUserId,
    identityNamespace: "feishu",
    identityKind: "open_id",
    identityScope: `app:${appId}`,
    identityValue: openId,
    confidence: "verified",
    createdAt: isoNow,
    updatedAt: isoNow,
  }).run();
  conn.db.insert(schema.identityObservations).values({
    claimId,
    channelIdentityId,
    confidence: "verified",
    observedAt: now,
  }).run();
}

test("tryTriggerShadowFeishuOnboarding triggers once per Shadow when Feishu bot is bound and ready", () => {
  const master = agents.create("acc_master", {name: "MasterOnboard"}, "k-mo");
  lineages.upsertForAgent("acc_master", master.id, {name: "研发入职传承"});
  const {token} = lineages.createInvite("acc_master", master.id);
  const disciple = lineages.acceptInvite("acc_disciple_b", token, {mode: "create_agent", agentName: "DiscipleOnboard"});
  const shadow1Id = agents.get(disciple.agentId).defaultShadowId;

  const commands = new SessionCommandService({db: conn.db, channelFor: () => undefined});
  const now = Date.now();
  bindFeishuBotForShadow(disciple.agentId, shadow1Id, "feishu_s1", "cli_s1", "ou_owner_s1", now);

  // Without model & worker, binding a bot does not trigger yet.
  expect(tryTriggerShadowFeishuOnboarding(conn.db, commands, {agentId: disciple.agentId, shadowId: shadow1Id, channelId: "feishu_s1", now})).toBeNull();

  // Seed active model profile + account worker for disciple agent.
  conn.db.insert(schema.agentProfiles).values({
    id: "prof_1", account_id: "acc_disciple_b", name: "Default", agent_type: "claude",
    created_by_account_id: "acc_disciple_b", created_at: now, updated_at: now,
  }).run();
  conn.db.insert(schema.agentProfileRevisions).values({
    id: "rev_1", profile_id: "prof_1", revision_number: 1, model: "claude-sonnet",
    env_json: "{}", config_fingerprint: "fp_1", created_by_account_id: "acc_disciple_b", created_at: now,
  }).run();
  conn.db.insert(schema.activeAgentConfig).values({
    agent_id: disciple.agentId, agent_type: "claude", profile_id: "prof_1", revision_id: "rev_1",
    activation_sequence: 1, activated_by_account_id: "acc_disciple_b", activated_at: now,
  }).run();
  conn.db.insert(schema.workers).values({
    workerId: "worker_1", managerKind: "account", managerAccountId: "acc_disciple_b", paused: false,
    updatedByAccountId: "acc_disciple_b", updatedAt: now,
  }).run();

  const triggered = tryTriggerShadowFeishuOnboarding(conn.db, commands, {agentId: disciple.agentId, shadowId: shadow1Id, channelId: "feishu_s1", now});
  expect(triggered).not.toBeNull();

  const records = conn.db.select().from(schema.shadowOnboardings).all();
  expect(records.length).toBe(1);
  expect(records[0]!.shadowId).toBe(shadow1Id);

  const firstCmd = conn.db.select().from(schema.sessionCommands).all()[0]!;
  expect(String(firstCmd.payload.content)).toContain("对齐工作定位与授权边界");
  expect(String(firstCmd.payload.content)).toContain("luna memory search --type procedure");

  // Re-triggering is a no-op (idempotent).
  expect(tryTriggerShadowFeishuOnboarding(conn.db, commands, {agentId: disciple.agentId, shadowId: shadow1Id, channelId: "feishu_s1", now: now + 1000})).toBeNull();
});

test("firstTurnOnboardingInjection fires once on a Shadow's first message and commits into shadow_onboardings", () => {
  const plain = agents.create("acc_disciple_b", {name: "PlainAgent"}, "k-plain");
  const shadowId = agents.get(plain.id).defaultShadowId;

  const first = firstTurnOnboardingInjection(conn.db, {agentId: plain.id, shadowId, sessionId: "sess_1"});
  expect(first).not.toBeNull();
  expect(first!.text).toContain("对齐工作定位与授权边界");
  expect(first!.text).not.toContain("luna memory search --type procedure");

  // After commit, never fires again.
  first!.markDone();
  expect(firstTurnOnboardingInjection(conn.db, {agentId: plain.id, shadowId, sessionId: "sess_1"})).toBeNull();
  const records = conn.db.select().from(schema.shadowOnboardings).all();
  expect(records.length).toBe(1);
  expect(records[0]!.scopeKey).toBe("default");
});

test("createContribution routes to ownLineage (pending_lineage) and disambiguates when agent has both own and upstream", () => {
  createAccount("acc_disciple_a", "DiscipleA");
  setAccountPublishLineage(conn.db, "acc_master", true);
  setAccountPublishLineage(conn.db, "acc_disciple_a", true);

  const master = agents.create("acc_master", {name: "Master"}, "k-m-own");
  const masterLin = lineages.upsertForAgent("acc_master", master.id, {name: "上游共享"});
  const masterMem = lineages.publishMemory("acc_master", masterLin.id, {
    type: "procedure", title: "上游流程", description: "上游发布流程", body: "步骤1",
  });

  // Source-only Agent contributes without target -> routes to ownLineage with status pending_lineage.
  const ownContrib = lineages.createContribution({
    sourceAgentId: master.id,
    sourceOwnerAccountId: "acc_master",
    originKind: "manual_chat",
    kind: "add",
    proposedType: "procedure",
    proposedTitle: "源Agent自荐经验",
    proposedDescription: "由源Agent通过CLI提交到审批箱",
    proposedBody: "详细步骤",
  });
  expect(ownContrib.lineageId).toBe(masterLin.id);
  expect(ownContrib.status).toBe("pending_lineage");
  const approved = lineages.lineageDecideContribution("acc_master", masterLin.id, ownContrib.id, {action: "approve"});
  expect(approved.contribution.status).toBe("approved");

  // Middle Agent has BOTH upstream subscription and its own active lineage.
  const {token} = lineages.createInvite("acc_master", master.id);
  const middle = lineages.acceptInvite("acc_disciple_a", token, {mode: "create_agent", agentName: "Middle"});
  const middleLin = lineages.upsertForAgent("acc_disciple_a", middle.agentId, {name: "中游共享"});
  const middleMem = lineages.publishMemory("acc_disciple_a", middleLin.id, {
    type: "procedure", title: "中游流程", description: "中游发布流程", body: "步骤A",
  });

  // Omitting target on add throws ambiguous_lineage_target.
  expect(() => lineages.createContribution({
    sourceAgentId: middle.agentId,
    sourceOwnerAccountId: "acc_disciple_a",
    originKind: "manual_chat",
    kind: "add",
    proposedType: "procedure",
    proposedTitle: "歧义条目",
    proposedDescription: "未指定目标",
    proposedBody: "正文",
  })).toThrow("ambiguous_lineage_target");

  // Explicit target="own" -> middleLin (pending_lineage); target="upstream" -> masterLin (pending_owner).
  const toOwn = lineages.createContribution({
    sourceAgentId: middle.agentId,
    sourceOwnerAccountId: "acc_disciple_a",
    originKind: "manual_chat",
    target: "own",
    kind: "add",
    proposedType: "procedure",
    proposedTitle: "发给自己的池",
    proposedDescription: "明确own",
    proposedBody: "正文",
  });
  expect(toOwn.lineageId).toBe(middleLin.id);
  expect(toOwn.status).toBe("pending_lineage");

  const toUpstream = lineages.createContribution({
    sourceAgentId: middle.agentId,
    sourceOwnerAccountId: "acc_disciple_a",
    originKind: "manual_chat",
    target: "upstream",
    kind: "add",
    proposedType: "procedure",
    proposedTitle: "发给上游的池",
    proposedDescription: "明确upstream",
    proposedBody: "正文",
  });
  expect(toUpstream.lineageId).toBe(masterLin.id);
  expect(toUpstream.status).toBe("pending_owner");

  // Update auto-routes by targetLineageMemoryId even without target.
  const updOwn = lineages.createContribution({
    sourceAgentId: middle.agentId,
    sourceOwnerAccountId: "acc_disciple_a",
    originKind: "manual_chat",
    kind: "update",
    targetLineageMemoryId: middleMem.id,
    proposedType: "procedure",
    proposedTitle: "中游流程",
    proposedDescription: "更新中游",
    proposedBody: "步骤A+B",
  });
  expect(updOwn.lineageId).toBe(middleLin.id);
  expect(updOwn.status).toBe("pending_lineage");

  const updUp = lineages.createContribution({
    sourceAgentId: middle.agentId,
    sourceOwnerAccountId: "acc_disciple_a",
    originKind: "manual_chat",
    kind: "update",
    targetLineageMemoryId: masterMem.id,
    proposedType: "procedure",
    proposedTitle: "上游流程",
    proposedDescription: "更新上游",
    proposedBody: "步骤1+2",
  });
  expect(updUp.lineageId).toBe(masterLin.id);
  expect(updUp.status).toBe("pending_owner");
});

test("invite accept reports precise blockers and preview marks ineligible Agents", () => {
  const master = agents.create("acc_master", {name: "PreciseMaster"}, "k-precise-m");
  const lin = lineages.upsertForAgent("acc_master", master.id, {name: "细分错误传承"});
  const {token} = lineages.createInvite("acc_master", master.id);
  const approvalInvite = lineages.createInvite("acc_master", master.id, {requireApproval: true});

  // The source Agent itself cannot subscribe to its own lineage.
  expect(() => lineages.acceptInvite("acc_master", token, {mode: "attach_agent", agentId: master.id}))
    .toThrow(/agent_is_lineage_source/);

  const active = agents.create("acc_disciple_b", {name: "ActiveSub"}, "k-precise-a");
  const pending = agents.create("acc_disciple_b", {name: "PendingSub"}, "k-precise-p");
  const other = agents.create("acc_disciple_b", {name: "OtherSub"}, "k-precise-o");
  const free = agents.create("acc_disciple_b", {name: "FreeAgent"}, "k-precise-f");
  lineages.acceptInvite("acc_disciple_b", token, {mode: "attach_agent", agentId: active.id});
  lineages.acceptInvite("acc_disciple_b", approvalInvite.token, {mode: "attach_agent", agentId: pending.id});
  const otherMaster = agents.create("acc_disciple_c", {name: "OtherMaster"}, "k-precise-om");
  lineages.upsertForAgent("acc_disciple_c", otherMaster.id, {name: "另一个传承"});
  const otherInvite = lineages.createInvite("acc_disciple_c", otherMaster.id);
  lineages.acceptInvite("acc_disciple_b", otherInvite.token, {mode: "attach_agent", agentId: other.id});

  expect(() => lineages.acceptInvite("acc_disciple_b", token, {mode: "attach_agent", agentId: active.id}))
    .toThrow(/agent_already_in_lineage/);
  expect(() => lineages.acceptInvite("acc_disciple_b", token, {mode: "attach_agent", agentId: pending.id}))
    .toThrow(/agent_pending_in_lineage/);
  expect(() => lineages.acceptInvite("acc_disciple_b", token, {mode: "attach_agent", agentId: other.id}))
    .toThrow(/agent_subscribed_other_lineage/);

  const preview = lineages.previewInvite(token, "acc_disciple_b");
  const blockers = Object.fromEntries((preview.agents ?? []).map(a => [a.name, a.blocker]));
  expect(blockers).toEqual({
    ActiveSub: "agent_already_in_lineage",
    PendingSub: "agent_pending_in_lineage",
    OtherSub: "agent_subscribed_other_lineage",
    FreeAgent: null,
  });
  expect(lineages.previewInvite(token).agents).toBeUndefined();
  expect(lineages.previewInvite(token, "acc_master").agents?.find(a => a.agentId === master.id)?.blocker)
    .toBe("agent_is_lineage_source");
  expect(lin.id).toBe(preview.lineage.id);
});

test("revoked, expired and exhausted invites use distinct codes, and a rejected create leaves no Agent", () => {
  const master = agents.create("acc_master", {name: "InviteStateMaster"}, "k-state-m");
  lineages.upsertForAgent("acc_master", master.id, {name: "邀请状态传承"});
  const revoked = lineages.createInvite("acc_master", master.id);
  lineages.revokeInvite("acc_master", master.id, revoked.invite.id);
  expect(() => lineages.previewInvite(revoked.token)).toThrow(/invite_revoked/);
  expect(() => lineages.previewInvite("linv_missing")).toThrow(/invite_invalid/);

  const expired = lineages.createInvite("acc_master", master.id, {expiresAt: Date.now() - 1000});
  expect(() => lineages.previewInvite(expired.token)).toThrow(/invite_expired/);

  const single = lineages.createInvite("acc_master", master.id, {maxUses: 1});
  lineages.acceptInvite("acc_disciple_b", single.token, {mode: "create_agent", agentName: "FirstUse"});
  const before = agents.list("acc_disciple_c").length;
  expect(() => lineages.acceptInvite("acc_disciple_c", single.token, {mode: "create_agent", agentName: "SecondUse"}))
    .toThrow(/invite_exhausted/);
  expect(agents.list("acc_disciple_c").length).toBe(before);

  // A blocker discovered after creation rolls the new Agent back too.
  const open = lineages.createInvite("acc_master", master.id);
  const created = lineages.acceptInvite("acc_disciple_c", open.token, {mode: "create_agent", agentName: "Keeper", idempotencyKey: "k-retry"});
  expect(() => lineages.acceptInvite("acc_disciple_c", open.token, {mode: "create_agent", agentName: "Keeper", idempotencyKey: "k-retry"}))
    .toThrow(/agent_already_in_lineage/);
  expect(agents.list("acc_disciple_c").map(a => a.id)).toEqual([created.agentId]);
});
