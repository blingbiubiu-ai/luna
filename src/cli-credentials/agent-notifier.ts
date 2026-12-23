import { sql } from "drizzle-orm";

import { AgentStore } from "@/agents/agent-store";
import type { DrizzleDB } from "@/data";
import { resolveLunaAddress } from "@/messaging/luna-address";
import type { SessionCommandService } from "@/messaging/session-command-service";
import { createLogger } from "@/shared";

const logger = createLogger("cli-credentials-notifier");

interface CandidateShadowRow {
  readonly agentId: string;
  readonly shadowId: string;
  readonly isFeishu: number;
  readonly lastMessageAt: number | null;
}

export interface NotifyAgentCliCredentialInput {
  readonly agentId: string;
  readonly originId: string;
  readonly text: string;
  readonly preferredScope?: { readonly agentId: string; readonly shadowId: string };
}

/**
 * Selects the best single Shadow of a specific Agent to deliver CLI credential notices:
 * 1. Explicit preferredScope (e.g. the Shadow chat where auth was just initiated)
 * 2. Most recently active Feishu-bound Shadow of this Agent
 * 3. First enabled Feishu-bound Shadow of this Agent
 * 4. Most recently active Dashboard Shadow of this Agent
 */
export function selectAgentNotificationShadow(
  db: DrizzleDB,
  agentId: string,
  preferredScope?: { readonly agentId: string; readonly shadowId: string },
): { readonly agentId: string; readonly shadowId: string } | undefined {
  const rows = db.all<CandidateShadowRow>(sql`
    SELECT
      a.id AS agentId,
      sh.id AS shadowId,
      CASE
        WHEN EXISTS (
          SELECT 1
          FROM shadow_bot_bindings b
          JOIN channel_configs c ON c.id = b.channel_config_id
          WHERE b.shadow_id = sh.id
            AND b.agent_id = a.id
            AND b.status = 'active'
            AND c.type = 'feishu'
            AND c.enabled = 1
        ) THEN 1 ELSE 0
      END AS isFeishu,
      (
        SELECT MAX(m.created_at)
        FROM messages m
        WHERE m.agent_id = a.id
          AND m.shadow_id = sh.id
          AND m.deleted_at IS NULL
      ) AS lastMessageAt
    FROM luna_agents a
    JOIN agent_shadows sh ON sh.agent_id = a.id
    WHERE a.id = ${agentId}
      AND a.status = 'active'
      AND sh.status = 'active'
    ORDER BY isFeishu DESC, coalesce(lastMessageAt, 0) DESC, sh.created_at ASC
  `);

  if (preferredScope && preferredScope.agentId === agentId) {
    const matched = rows.find((r) => r.shadowId === preferredScope.shadowId);
    if (matched) return { agentId: matched.agentId, shadowId: matched.shadowId };
  }

  const best = rows[0];
  return best ? { agentId: best.agentId, shadowId: best.shadowId } : undefined;
}

export function notifyAgentCliCredential(
  db: DrizzleDB,
  commands: Pick<SessionCommandService, "accept">,
  input: NotifyAgentCliCredentialInput,
): { readonly delivered: boolean; readonly agentId?: string; readonly shadowId?: string; readonly commandId?: string } {
  const scope = selectAgentNotificationShadow(db, input.agentId, input.preferredScope);
  if (!scope) {
    logger.info({ agentId: input.agentId }, "No active Shadow available to deliver Agent CLI credential notification");
    return { delivered: false };
  }
  try {
    const agents = new AgentStore(db);
    const ownerUserId = agents.ownerUserId(scope.agentId);
    const ownerDirect = resolveLunaAddress(db, scope, `user:${ownerUserId}`, { create: true });
    const cmd = commands.accept(
      {
        userId: ownerUserId,
        sourceSessionId: ownerDirect.sessionId,
        originId: input.originId,
      },
      ownerDirect.sessionId,
      "message.send",
      "notify-owner",
      { content: input.text, purpose: "notification" },
    );
    return { delivered: true, agentId: scope.agentId, shadowId: scope.shadowId, commandId: cmd.id };
  } catch (error) {
    logger.warn({ agentId: input.agentId, scope, error: String(error) }, "Failed to deliver Agent CLI credential notification");
    return { delivered: false, agentId: scope.agentId, shadowId: scope.shadowId };
  }
}
