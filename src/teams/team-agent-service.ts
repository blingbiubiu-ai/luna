import { randomUUID } from "node:crypto";
import { and, eq, inArray, isNull } from "drizzle-orm";
import type { DrizzleDB } from "@/data";
import {
  activeAgentConfig, agentAdmins, agentOwnerTransfers, agentShadows, agentTaskDefaultModels, agentTaskRoles, lunaAgents,
  memoryConsolidations, runnerInvocations, sessionCommands, sessionSchedules, sessions, shadowHeartbeats,
  shadowModelSelections, shadowOnboardings,
} from "@/data/schema";
import { AgentError, AgentStore, type AgentRecord } from "@/agents/agent-store";
import { PlacementStore } from "@/workers/placement-store";
import { TeamStore } from "./team-store";

/**
 * Moving Agents between a person and a team, and handing a team Agent to another member. Both change
 * whose models and Workers an Agent uses or who manages it, so they refuse while work is running.
 */
export class TeamAgentService {
  constructor(private readonly db: DrizzleDB) {}

  /**
   * Moves an Agent into a team (`teamId`) or back to its owner (`null`). Model choices of the old
   * library are cleared, so the Agent needs a model of its new library before it runs again, and
   * placements on Workers of the old kind are released. Files on old Workers are not moved.
   */
  move(actorAccountId: string, agentId: string, teamId: string | null, options: { purge?: boolean } = {}): AgentRecord {
    const agents = new AgentStore(this.db);
    const agent = agents.requireOwner(actorAccountId, agentId);
    if ((agent.teamId ?? null) === teamId) return agent;
    if (teamId) agents.requireTeamManager(actorAccountId, teamId);
    this.requireIdle(agentId);
    // Placements on the previous kind of Worker no longer apply; platform placements stay.
    const releasedKind = agent.teamId ? "team" : "account";
    const placements = new PlacementStore(this.db);
    for (const shadow of this.db.select({ id: agentShadows.id }).from(agentShadows).where(eq(agentShadows.agentId, agentId)).all()) {
      const open = placements.openForShadow(shadow.id);
      if (open && open.managerKind === releasedKind && open.status !== "releasing") {
        placements.release(actorAccountId, open.id, { purge: Boolean(options.purge && open.workerId) });
      }
    }
    return this.db.transaction(tx => {
      this.clearModelChoices(tx, agentId);
      tx.delete(agentAdmins).where(eq(agentAdmins.agentId, agentId)).run();
      tx.update(lunaAgents).set({ teamId, updatedAt: Date.now() }).where(eq(lunaAgents.id, agentId)).run();
      return new AgentStore(tx).get(agentId);
    });
  }

  /**
   * Hands a team Agent to another active member. The current owner or a team owner may do it; the
   * new owner sees every conversation, so team admins cannot. Owner-derived behaviour (background
   * routines, notifications, approvals, trust) follows `owner_account_id`; records that persisted the
   * old owner's user as the acting user are rewritten here.
   */
  transferOwner(actorAccountId: string, agentId: string, toAccountId: string): AgentRecord {
    const agents = new AgentStore(this.db);
    const teams = new TeamStore(this.db);
    const agent = agents.get(agentId);
    if (agent.status === "deleted") throw new AgentError("agent_deleted", 409);
    if (!agent.teamId) throw new AgentError("agent_transfer_unsupported", 409);
    const actorRole = teams.membership(actorAccountId, agent.teamId)?.role;
    if (agent.ownerAccountId !== actorAccountId && actorRole !== "owner") throw new AgentError("agent_access_denied", 403);
    if (toAccountId === agent.ownerAccountId) return agent;
    if (!teams.membership(toAccountId, agent.teamId)) throw new AgentError("team_member_not_found", 404);
    this.requireIdle(agentId);
    return this.db.transaction(tx => {
      const store = new AgentStore(tx);
      const fromUserId = store.ownerUserId(agentId);
      const toUserId = store.accountUserId(toAccountId, agentId);
      tx.update(lunaAgents).set({ ownerAccountId: toAccountId, updatedAt: Date.now() }).where(eq(lunaAgents.id, agentId)).run();
      const agentSessions = tx.select({ id: sessions.id }).from(sessions).where(eq(sessions.agent_id, agentId));
      // Schedules and queued commands are re-authorized as their stored actor when they fire.
      tx.update(sessionSchedules).set({ actorUserId: toUserId })
        .where(and(eq(sessionSchedules.actorUserId, fromUserId), inArray(sessionSchedules.targetSessionId, agentSessions))).run();
      tx.update(sessionCommands).set({ actorUserId: toUserId })
        .where(and(eq(sessionCommands.actorUserId, fromUserId), eq(sessionCommands.status, "pending"),
          inArray(sessionCommands.sessionId, agentSessions))).run();
      // Routine sessions gather what the Agent saw across conversations; they belong to the owner.
      const routineSessions = [
        ...tx.select({ id: shadowHeartbeats.sessionId }).from(shadowHeartbeats).where(eq(shadowHeartbeats.agentId, agentId)).all(),
        ...tx.select({ id: memoryConsolidations.sessionId }).from(memoryConsolidations).where(eq(memoryConsolidations.agentId, agentId)).all(),
        ...tx.select({ id: shadowOnboardings.sessionId }).from(shadowOnboardings).innerJoin(agentShadows, eq(agentShadows.id, shadowOnboardings.shadowId))
          .where(eq(agentShadows.agentId, agentId)).all(),
      ].map(row => row.id);
      if (routineSessions.length) {
        tx.update(sessions).set({ created_by_user_id: toUserId })
          .where(and(eq(sessions.agent_id, agentId), inArray(sessions.id, routineSessions))).run();
      }
      tx.delete(agentAdmins).where(and(eq(agentAdmins.agentId, agentId), eq(agentAdmins.accountId, toAccountId))).run();
      tx.insert(agentOwnerTransfers).values({ id: `aot_${randomUUID()}`, agentId, fromAccountId: agent.ownerAccountId,
        toAccountId, actorAccountId, createdAt: Date.now() }).run();
      return store.get(agentId);
    });
  }

  /** Work in flight carries the Agent's current models and owner; it finishes before either changes. */
  private requireIdle(agentId: string): void {
    const running = this.db.select({ id: runnerInvocations.id }).from(runnerInvocations)
      .where(and(eq(runnerInvocations.agentId, agentId), isNull(runnerInvocations.settledAt))).get();
    if (running) throw new AgentError("agent_busy", 409);
  }

  private clearModelChoices(tx: Pick<DrizzleDB, "delete">, agentId: string): void {
    tx.delete(activeAgentConfig).where(eq(activeAgentConfig.agent_id, agentId)).run();
    tx.delete(shadowModelSelections).where(eq(shadowModelSelections.agentId, agentId)).run();
    tx.delete(agentTaskDefaultModels).where(eq(agentTaskDefaultModels.agentId, agentId)).run();
    tx.delete(agentTaskRoles).where(eq(agentTaskRoles.agentId, agentId)).run();
  }
}
