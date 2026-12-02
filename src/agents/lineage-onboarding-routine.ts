import {and, eq} from "drizzle-orm";
import type {DrizzleDB} from "@/data";
import {
  activeAgentConfig,
  agentLineages,
  agentShadows,
  channelConfigs,
  lineageSubscriptions,
  lunaAgents,
  shadowBotBindings,
  shadowOnboardings,
} from "@/data/schema";
import {resolveMessageTarget} from "@/messaging/delivery-target";
import type {SessionCommandService} from "@/messaging/session-command-service";
import {PlacementStore, WorkerStore} from "@/workers";
import {AgentStore} from "./agent-store";
import {SELF_ROUTINE_ORIGINS} from "./self-routines";

/** Whether an Agent can run work: an unpaused Worker of its owner account, or a Shadow's active placement. */
export function agentHasWorker(db: DrizzleDB, agentId: string): boolean {
  const agent = new AgentStore(db).get(agentId);
  if (agent.status !== "active") return false;
  return new WorkerStore(db).allowedForAccount(agent.ownerAccountId).length > 0 || new PlacementStore(db).agentWorkerIds(agentId).length > 0;
}

export function onboardingScopeKey(subscriptionId?: string | null): string {
  return subscriptionId ? `lineage:${subscriptionId}` : "default";
}

function activeLineageForAgent(db: DrizzleDB, agentId: string) {
  return db.select({
    subscriptionId: lineageSubscriptions.id,
    lineageName: agentLineages.name,
  }).from(lineageSubscriptions)
    .innerJoin(agentLineages, eq(agentLineages.id, lineageSubscriptions.lineageId))
    .where(and(
      eq(lineageSubscriptions.agentId, agentId),
      eq(lineageSubscriptions.status, "active"),
      eq(agentLineages.status, "active"),
    ))
    .get() ?? null;
}

export function buildShadowOnboardingInstruction(input: {
  readonly shadowName: string;
  readonly lineageName: string | null;
  readonly mode: "proactive" | "first_message";
}): string {
  const {shadowName, lineageName, mode} = input;
  const lines: string[] = [
    mode === "proactive"
      ? `[系统触发 · 分身首次初始化]`
      : `## 分身首次初始化引导`,
    mode === "proactive"
      ? `你是「${shadowName}」，刚刚完成渠道机器人绑定且模型与执行环境已就绪。这是你上岗后的首次主动初始化，请立即向你的 Owner 打招呼并引导完成以下事项：`
      : `这是分身「${shadowName}」首次与用户对话。在正常回应本条消息的同时，请顺带完成你的首次初始化引导：`,
    "",
    "1. **对齐工作定位与授权边界（写入 persona）**：",
    "   - 主动询问 Owner 希望你承担什么具体工作定位与职责；",
    "   - 明确哪些日常事项你可以自主完成（例如只读排查、资料整理、跑测试），哪些敏感操作必须先请示 Owner（例如改线上配置、发版、对外发消息）；",
    "   - 在 Owner 确认后，使用 `luna memory add --type persona` 将定位与原则沉淀为分身人格。",
  ];

  if (lineageName) {
    lines.push(
      "",
      `2. **检索共享记忆中的初始化流程（「${lineageName}」）**：`,
      "   - 先调用 `luna memory search --type procedure` 浏览已订阅共享记忆中的流程条目（标题与描述）；",
      "   - 如果其中包含「启动引导 / 入职初始化 / 环境搭建」类流程，用 `luna memory get <id>` 读取正文，先自行探测可检查的环境项，再将需要 Owner 配合的步骤分点发出，逐项引导完成。",
    );
  }

  lines.push(
    "",
    "表达建议：简短友好、分点清晰，避免一次性抛出冗长命令墙。",
  );
  return lines.join("\n");
}

/**
 * First-message onboarding hook for Main Runner (`memoryInjection`).
 * Returns an onboarding prompt block + `markDone()` commit callback when this Shadow has not yet
 * been onboarded under its current scope; returns `null` once recorded.
 */
export function firstTurnOnboardingInjection(
  db: DrizzleDB,
  input: { readonly agentId: string; readonly shadowId: string; readonly sessionId: string },
): { readonly text: string; readonly markDone: () => void } | null {
  const sub = activeLineageForAgent(db, input.agentId);
  const scopeKey = onboardingScopeKey(sub?.subscriptionId);
  const existing = db.select({shadowId: shadowOnboardings.shadowId}).from(shadowOnboardings)
    .where(and(eq(shadowOnboardings.scopeKey, scopeKey), eq(shadowOnboardings.shadowId, input.shadowId)))
    .get();
  if (existing) return null;

  const shadow = db.select({name: agentShadows.name, status: agentShadows.status}).from(agentShadows)
    .where(eq(agentShadows.id, input.shadowId)).get();
  if (!shadow || shadow.status !== "active") return null;

  const text = buildShadowOnboardingInstruction({
    shadowName: shadow.name,
    lineageName: sub?.lineageName ?? null,
    mode: "first_message",
  });
  return {
    text,
    markDone: () => {
      db.insert(shadowOnboardings).values({
        scopeKey,
        shadowId: input.shadowId,
        sessionId: input.sessionId,
        triggeredAt: Date.now(),
      }).onConflictDoNothing().run();
    },
  };
}

/**
 * Event-driven Feishu onboarding hook called when a Feishu bot is bound/enabled on a Shadow.
 * Best-effort: if Model + Worker are ready and Owner's Feishu DM is resolvable, immediately sends
 * the Shadow's onboarding greeting to Feishu and records `shadow_onboardings`. Otherwise returns null
 * so the Shadow will naturally onboard on its first received message.
 */
export function tryTriggerShadowFeishuOnboarding(
  db: DrizzleDB,
  commands: SessionCommandService,
  input: { readonly agentId: string; readonly shadowId: string; readonly channelId: string; readonly now?: number | undefined },
): { readonly sessionId: string } | null {
  const now = input.now ?? Date.now();
  const agent = db.select().from(lunaAgents).where(eq(lunaAgents.id, input.agentId)).get();
  if (!agent || agent.status !== "active") return null;

  const shadow = db.select().from(agentShadows)
    .where(and(eq(agentShadows.id, input.shadowId), eq(agentShadows.agentId, input.agentId), eq(agentShadows.status, "active")))
    .get();
  if (!shadow) return null;

  const hasModel = Boolean(db.select({agentId: activeAgentConfig.agent_id}).from(activeAgentConfig)
    .where(eq(activeAgentConfig.agent_id, input.agentId)).get());
  if (!hasModel || !agentHasWorker(db, input.agentId)) return null;

  const binding = db.select({channelId: shadowBotBindings.channelConfigId}).from(shadowBotBindings)
    .innerJoin(channelConfigs, and(
      eq(channelConfigs.id, shadowBotBindings.channelConfigId),
      eq(channelConfigs.enabled, true),
      eq(channelConfigs.type, "feishu"),
    ))
    .where(and(
      eq(shadowBotBindings.shadowId, input.shadowId),
      eq(shadowBotBindings.channelConfigId, input.channelId),
      eq(shadowBotBindings.status, "active"),
    ))
    .get();
  if (!binding) return null;

  const sub = activeLineageForAgent(db, input.agentId);
  const scopeKey = onboardingScopeKey(sub?.subscriptionId);
  const existing = db.select({shadowId: shadowOnboardings.shadowId}).from(shadowOnboardings)
    .where(and(eq(shadowOnboardings.scopeKey, scopeKey), eq(shadowOnboardings.shadowId, input.shadowId)))
    .get();
  if (existing) return null;

  const ownerUserId = new AgentStore(db).ownerUserId(input.agentId);
  let sessionId: string;
  try {
    sessionId = resolveMessageTarget(
      db,
      {kind: "user", userId: ownerUserId, channelId: input.channelId},
      undefined,
      true,
    );
  } catch {
    return null;
  }

  const originId = `${SELF_ROUTINE_ORIGINS.lineage_onboarding}${scopeKey}:${input.shadowId}`;
  const content = buildShadowOnboardingInstruction({
    shadowName: shadow.name,
    lineageName: sub?.lineageName ?? null,
    mode: "proactive",
  });
  commands.accept(
    {userId: ownerUserId, sourceSessionId: sessionId, originId},
    sessionId,
    "session.invoke",
    "lineage-onboarding",
    {content, purpose: "notification"},
  );
  db.insert(shadowOnboardings).values({
    scopeKey,
    shadowId: input.shadowId,
    sessionId,
    triggeredAt: now,
  }).onConflictDoNothing().run();
  void commands.tick(now);
  return {sessionId};
}
