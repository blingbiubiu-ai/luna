import { inArray } from "drizzle-orm";
import type { ModelProviderReference } from "@luna/runner-protocol";
import type { DrizzleDB } from "@/data";
import { runnerJobs } from "@/data/schema";
import { AgentStore, resourceOwnerKey, resourceOwnerOf } from "@/agents/agent-store";
import { resolveModelGatewayPublicUrl } from "@/platform/platform-settings-store";
import { containerModelBaseUrl, modelGatewayClient, type ModelGatewayClient } from "./gateway-client";
import { gatewayModelEnv } from "./service";

/**
 * Per-Job model keys. The grant ID is the Runtime Job ID; its key names the login of the Agent's
 * resource owner (owner account or team),
 * the selected model and the runner context's session. The gateway checks only its own records,
 * so the key keeps working while Service restarts.
 */
export class ModelJobGrants {
  constructor(private readonly db: DrizzleDB, private readonly gateway: ModelGatewayClient = modelGatewayClient()) {}

  async issue(input: { jobId: string; agentId: string; runnerContextId: string; reference: ModelProviderReference; model: string;
    agentType?: "codex" | "claude";
    expiresAt: number; prepared: { env: Record<string, string>; local: boolean } | undefined }): Promise<Record<string, string>> {
    const publicUrl = resolveModelGatewayPublicUrl(this.db);
    const baseUrl = containerModelBaseUrl(input.prepared, ...(publicUrl ? [{ publicUrl }] : []));
    // The login of whoever holds the Agent's models: its owner's account, or its team.
    const ownerId = resourceOwnerKey(resourceOwnerOf(new AgentStore(this.db).get(input.agentId)));
    const issued = await this.gateway.call<{ apiKey: string }>("POST", "/v1/grants", {
      grantId: input.jobId, ownerId, reference: input.reference, model: input.model,
      sessionId: `${input.agentId}:${input.runnerContextId}`, expiresAt: input.expiresAt,
    });
    return gatewayModelEnv(baseUrl, issued.apiKey, input.agentType ?? "codex");
  }

  /** Best effort: an unreachable gateway is reconciled at the next Service start, and keys expire anyway. */
  async revoke(jobId: string): Promise<void> {
    await this.gateway.call("POST", "/v1/grants/revoke", { grantId: jobId }, AbortSignal.timeout(5000)).catch(() => {});
  }

  /** Revoke keys of Jobs that ended (or were deleted) while Service was away. */
  async reconcile(): Promise<{ revoked: number }> {
    const { grantIds } = await this.gateway.call<{ grantIds: string[] }>("GET", "/v1/grants", undefined, AbortSignal.timeout(5000));
    if (!grantIds.length) return { revoked: 0 };
    const live = new Set(this.db.select({ id: runnerJobs.id, state: runnerJobs.state }).from(runnerJobs)
      .where(inArray(runnerJobs.id, grantIds)).all().filter(row => row.state === "pending" || row.state === "active").map(row => row.id));
    const ended = grantIds.filter(id => !live.has(id));
    for (const id of ended) await this.revoke(id);
    return { revoked: ended.length };
  }
}
