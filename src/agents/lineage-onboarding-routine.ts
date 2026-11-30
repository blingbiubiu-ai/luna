import {and, eq} from "drizzle-orm";
import type {DrizzleDB} from "@/data";
import {
  activeAgentConfig,
  agentLineages,
  agentShadows,
  channelConfigs,
  lineageSubscriptions,
  lunaAgents,
  sessions,
  shadowBotBindings,
  shadowOnboardings,
} from "@/data/schema";
import {resolveMessageTarget} from "@/messaging/delivery-target";
import type {SessionCommandService} from "@/messaging/session-command-service";
import {HostedContainerStore} from "@/hosted/hosted-container-store";
import {AccountWorkerStore} from "./account-worker-store";
import {AgentError, AgentStore} from "./agent-store";

/** Whether an Agent can run work: an unpaused Worker of its owner account, or a Shadow's hosted container. */
export function agentHasWorker(db: DrizzleDB, agentId: string): boolean {
  return new AccountWorkerStore(db).allowed(agentId).length > 0 || new HostedContainerStore(db).agentWorkerIds(agentId).length > 0;
}
import {ensureDedicatedLocalSession, SELF_ROUTINE_ORIGINS} from "./self-routines";
import type {LineageRecord, LineageSubscriptionRecord} from "./lineage-memory-store";

export interface LineageOnboardingCandidate {
  readonly scopeKey: string;
  readonly agent: typeof lunaAgents.$inferSelect;
  readonly shadow: typeof agentShadows.$inferSelect;
  readonly subscription: LineageSubscriptionRecord | null;
  readonly lineage: LineageRecord | null;
}

export interface LaunchOnboardingResult {
  readonly shadowId: string;
  readonly shadowName: string;
  readonly sessionId: string;
  readonly channelType: "feishu" | "dashboard";
  readonly alreadyLaunched: boolean;
}

export function onboardingScopeKey(subscriptionId?: string | null): string {
  return subscriptionId ? `lineage:${subscriptionId}` : "default";
}

export function buildProactiveOnboardingInstruction(candidate: LineageOnboardingCandidate): string {
  const {lineage, shadow} = candidate;
  const guideMarkdown = lineage?.template.onboarding?.guideMarkdown?.trim();
  const lines: string[] = [
    lineage ? "[系统触发 · 传承主动初始化]" : "[系统触发 · 主动初始化]",
    lineage
      ? `你是「${shadow.name}」，刚刚接收了「${lineage.name}」传承记忆，且你的模型与执行环境已就绪。这是你上岗后的首次主动初始化流程，请立即主动向你的 Owner 打招呼，并分步引导完成以下事项：`
      : `你是「${shadow.name}」，你的模型与执行环境刚刚就绪。这是你上岗后的首次主动初始化，请立即主动向你的 Owner 打招呼，并与对方对齐以下事项：`,
    "",
    "1. **对齐工作定位与授权边界（写入 persona）**：",
    "   - 主动询问 Owner 希望你承担什么具体工作定位与职责；",
    "   - 明确哪些日常事项你可以自主完成（例如只读排查、资料整理、跑测试），哪些敏感操作必须先请示 Owner（例如改线上配置、发版、对外发消息）；",
    "   - 在 Owner 确认后，使用 `luna memory add --type persona` 将定位与原则沉淀为分身人格。",
  ];

  if (lineage && guideMarkdown) {
    lines.push(
      "",
      "2. **传承初始化指引（请严格按以下 Markdown 清单逐项探测、引导并与 Owner 确认）**：",
      "",
      guideMarkdown,
      "",
      "行动建议：第一条消息先做简短自我介绍，能自行探测的初始化项先自行检查一遍，再把需要 Owner 回答的工作定位问题和需要 Owner 协助的步骤分点发给 Owner，避免一次性抛出冗长命令墙。",
    );
  } else {
    lines.push(
      "",
      "行动建议：第一条消息先做简短友好的自我介绍，然后用 2~3 个简洁问题请 Owner 明确你的工作定位、可自主处理的范围以及需要提前请示的边界，确认后再写入 persona 记忆。",
    );
  }
  return lines.join("\n");
}

function resolveOnboardingSession(
  db: DrizzleDB,
  candidate: LineageOnboardingCandidate,
  ownerUserId: string,
): { readonly sessionId: string; readonly channelType: "feishu" | "dashboard" } {
  // Prefer Feishu DM if this Shadow has an active enabled Feishu bot binding and Owner is resolvable.
  const feishuBinding = db.select({channelId: shadowBotBindings.channelConfigId})
    .from(shadowBotBindings)
    .innerJoin(channelConfigs, and(
      eq(channelConfigs.id, shadowBotBindings.channelConfigId),
      eq(channelConfigs.enabled, true),
      eq(channelConfigs.type, "feishu"),
    ))
    .where(and(
      eq(shadowBotBindings.shadowId, candidate.shadow.id),
      eq(shadowBotBindings.status, "active"),
    ))
    .get();

  if (feishuBinding) {
    try {
      const sessionId = resolveMessageTarget(
        db,
        {kind: "user", userId: ownerUserId, channelId: feishuBinding.channelId},
        undefined,
        true,
      );
      return {sessionId, channelType: "feishu"};
    } catch {
      // Feishu DM target not yet resolvable (e.g. Owner hasn't linked open_id or messaged bot yet); fall back to Dashboard.
    }
  }

  const session = ensureDedicatedLocalSession(db, {
    agentId: candidate.agent.id,
    shadowId: candidate.shadow.id,
    ownerUserId,
    title: candidate.lineage
      ? `传承初始化引导（${candidate.shadow.name}）`
      : `初始化引导（${candidate.shadow.name}）`,
  });
  return {sessionId: session.id, channelType: "dashboard"};
}

/**
 * Explicitly launches onboarding for an Agent's active Shadow(s) once Model + Worker are ready.
 * Routes to Feishu DM when the Shadow has an active Feishu bot binding and resolvable Owner identity,
 * otherwise creates a dedicated Dashboard local session.
 */
export function launchAgentOnboarding(
  db: DrizzleDB,
  commands: SessionCommandService,
  agentId: string,
  options: { readonly shadowId?: string | undefined; readonly now?: number | undefined } = {},
): readonly LaunchOnboardingResult[] {
  const now = options.now ?? Date.now();
  const agent = new AgentStore(db).get(agentId);
  if (agent.status !== "active") {
    throw new AgentError("agent_disabled", 409);
  }

  const hasModel = Boolean(db.select({agentId: activeAgentConfig.agent_id}).from(activeAgentConfig)
    .where(eq(activeAgentConfig.agent_id, agentId)).get());
  const hasWorker = agentHasWorker(db, agentId);
  if (!hasModel || !hasWorker) {
    throw new AgentError("onboarding_prerequisites_missing", 409);
  }

  const subRow = db.select({
    subscription: lineageSubscriptions,
    lineage: agentLineages,
  }).from(lineageSubscriptions)
    .innerJoin(agentLineages, eq(agentLineages.id, lineageSubscriptions.lineageId))
    .where(and(
      eq(lineageSubscriptions.agentId, agentId),
      eq(lineageSubscriptions.status, "active"),
      eq(agentLineages.status, "active"),
    ))
    .get() ?? null;

  const scopeKey = onboardingScopeKey(subRow?.subscription.id);
  const ownerUserId = new AgentStore(db).ownerUserId(agentId);
  const allActiveShadows = db.select().from(agentShadows)
    .where(and(eq(agentShadows.agentId, agentId), eq(agentShadows.status, "active")))
    .all();
  const targetShadows = options.shadowId
    ? allActiveShadows.filter(s => s.id === options.shadowId)
    : allActiveShadows;

  const existingRecords = new Map(
    db.select().from(shadowOnboardings)
      .where(eq(shadowOnboardings.scopeKey, scopeKey)).all()
      .map(r => [r.shadowId, r]),
  );

  const results: LaunchOnboardingResult[] = [];
  let queuedAny = false;

  for (const shadow of targetShadows) {
    const existing = existingRecords.get(shadow.id);
    if (existing) {
      const sess = db.select({channelType: sessions.channel_type}).from(sessions)
        .where(eq(sessions.id, existing.sessionId)).get();
      results.push({
        shadowId: shadow.id,
        shadowName: shadow.name,
        sessionId: existing.sessionId,
        channelType: sess?.channelType === "feishu" ? "feishu" : "dashboard",
        alreadyLaunched: true,
      });
      continue;
    }

    const candidate: LineageOnboardingCandidate = {
      scopeKey,
      agent,
      shadow,
      subscription: subRow?.subscription ?? null,
      lineage: subRow?.lineage ?? null,
    };
    const {sessionId, channelType} = resolveOnboardingSession(db, candidate, ownerUserId);
    const originId = `${SELF_ROUTINE_ORIGINS.lineage_onboarding}${scopeKey}:${shadow.id}`;
    const instruction = buildProactiveOnboardingInstruction(candidate);

    commands.accept(
      {
        userId: ownerUserId,
        sourceSessionId: sessionId,
        originId,
      },
      sessionId,
      "session.invoke",
      "lineage-onboarding",
      {
        content: instruction,
        purpose: "notification",
      },
    );

    db.insert(shadowOnboardings).values({
      scopeKey,
      shadowId: shadow.id,
      sessionId,
      triggeredAt: now,
    }).onConflictDoNothing().run();

    queuedAny = true;
    results.push({
      shadowId: shadow.id,
      shadowName: shadow.name,
      sessionId,
      channelType,
      alreadyLaunched: false,
    });
  }

  if (queuedAny) {
    void commands.tick(now);
  }
  return results;
}
