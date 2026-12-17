import { createHash, randomBytes, randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, ne } from "drizzle-orm";
import type { DrizzleDB } from "@/data";
import { accounts, agentAdmins, authorizationRules, lunaAgents, teamInvites, teamMemberships, teams, workers, type TeamInviteRole, type TeamRole } from "@/data/schema";
import { AgentError } from "@/agents/agent-store";
import { isPlatformAdministrator } from "@/server/policy/platform-administrator";

export const TEAM_CREATE_TARGET = "system.team.create";

/**
 * Whether an account may create a new team. Platform administrators are always allowed;
 * other accounts require an explicit platform grant (`system.team.create`).
 */
export function canAccountCreateTeam(db: DrizzleDB, accountId: string, now = Date.now()): boolean {
  if (isPlatformAdministrator(db, accountId)) return true;
  const rows = db.select({
    effect: authorizationRules.effect,
    expiresAt: authorizationRules.expiresAt,
  }).from(authorizationRules)
    .where(and(
      eq(authorizationRules.scopeType, "platform"),
      eq(authorizationRules.subjectType, "user"),
      eq(authorizationRules.subjectId, accountId),
      eq(authorizationRules.target, TEAM_CREATE_TARGET),
    )).all();
  let allowed = false;
  for (const row of rows) {
    if (row.expiresAt !== null && row.expiresAt <= now) continue;
    if (row.effect === "deny") return false;
    if (row.effect === "allow") allowed = true;
  }
  return allowed;
}

/** Platform administrator helper to grant or revoke an account's team creation permission. */
export function setAccountCreateTeam(db: DrizzleDB, accountId: string, enabled: boolean): void {
  const iso = new Date().toISOString();
  db.transaction(tx => {
    tx.delete(authorizationRules).where(and(
      eq(authorizationRules.scopeType, "platform"),
      eq(authorizationRules.subjectType, "user"),
      eq(authorizationRules.subjectId, accountId),
      eq(authorizationRules.target, TEAM_CREATE_TARGET),
    )).run();
    if (enabled) {
      tx.insert(authorizationRules).values({
        id: `ar_${randomUUID()}`,
        scopeType: "platform",
        agentId: null,
        subjectType: "user",
        subjectId: accountId,
        target: TEAM_CREATE_TARGET,
        matchType: "exact",
        effect: "allow",
        expiresAt: null,
        createdAt: iso,
        updatedAt: iso,
      }).run();
    }
  });
}

export type TeamRecord = typeof teams.$inferSelect;
export type TeamMembershipRecord = typeof teamMemberships.$inferSelect;
export type TeamInviteRecord = typeof teamInvites.$inferSelect;
export interface TeamSummary extends TeamRecord { readonly role: TeamRole; readonly memberCount: number; readonly agentCount: number }
export interface TeamMember {
  readonly accountId: string;
  readonly displayName: string;
  readonly avatarUrl: string | null;
  readonly role: TeamRole;
  readonly joinedAt: number;
  /** Team Agents this member is the owner of; they must be transferred before the member leaves. */
  readonly ownedAgentCount: number;
}
export interface TeamMemberCandidate {
  readonly accountId: string;
  readonly displayName: string;
  readonly avatarUrl: string | null;
}

const MANAGERS: readonly TeamRole[] = ["owner", "admin"];
const hashToken = (raw: string) => createHash("sha256").update(raw).digest("hex");

function validName(value: string): string {
  const name = value.trim();
  if (!name || name.length > 100) throw new AgentError("invalid_name", 400);
  return name;
}

/**
 * Teams, memberships and invites. Team roles govern the team itself (members, invites, the team's
 * models and Workers); what a member may do inside a team Agent is derived from active membership.
 */
export class TeamStore {
  constructor(private readonly db: Pick<DrizzleDB, "select" | "insert" | "update" | "transaction">) {}

  create(accountId: string, input: { name: string }): TeamRecord {
    const name = validName(input.name);
    return this.db.transaction(tx => {
      const store = new TeamStore(tx);
      store.requireAccount(accountId);
      const now = Date.now(), id = `team_${randomUUID()}`;
      tx.insert(teams).values({ id, name, avatarUrl: null, status: "active", createdByAccountId: accountId, createdAt: now, updatedAt: now }).run();
      tx.insert(teamMemberships).values({ teamId: id, accountId, role: "owner", status: "active", inviteId: null, createdAt: now, updatedAt: now }).run();
      return store.get(id);
    });
  }

  get(teamId: string): TeamRecord {
    const team = this.db.select().from(teams).where(eq(teams.id, teamId)).get();
    if (!team || team.status === "deleted") throw new AgentError("team_not_found", 404);
    return team;
  }

  /** The account's active membership; a non-member sees the team as missing. */
  membership(accountId: string, teamId: string): TeamMembershipRecord | undefined {
    return this.db.select().from(teamMemberships).where(and(eq(teamMemberships.teamId, teamId),
      eq(teamMemberships.accountId, accountId), eq(teamMemberships.status, "active"))).get();
  }

  requireMember(accountId: string, teamId: string): { team: TeamRecord; membership: TeamMembershipRecord } {
    const team = this.get(teamId);
    const membership = this.membership(accountId, teamId);
    if (!membership) throw new AgentError("team_not_found", 404);
    return { team, membership };
  }

  /** Owner or admin of the team: manages members, invites, the team's models and Workers. */
  requireManager(accountId: string, teamId: string): { team: TeamRecord; membership: TeamMembershipRecord } {
    const result = this.requireMember(accountId, teamId);
    if (!MANAGERS.includes(result.membership.role)) throw new AgentError("team_manager_required", 403);
    return result;
  }

  isManager(accountId: string, teamId: string): boolean {
    const membership = this.membership(accountId, teamId);
    return Boolean(membership && MANAGERS.includes(membership.role) && this.db.select({ id: teams.id }).from(teams)
      .where(and(eq(teams.id, teamId), eq(teams.status, "active"))).get());
  }

  listForAccount(accountId: string): TeamSummary[] {
    const rows = this.db.select({ team: teams, role: teamMemberships.role }).from(teamMemberships)
      .innerJoin(teams, eq(teams.id, teamMemberships.teamId))
      .where(and(eq(teamMemberships.accountId, accountId), eq(teamMemberships.status, "active"), eq(teams.status, "active")))
      .orderBy(asc(teams.createdAt), asc(teams.id)).all();
    return rows.map(row => ({ ...row.team, role: row.role, ...this.counts(row.team.id) }));
  }

  summary(accountId: string, teamId: string): TeamSummary {
    const { team, membership } = this.requireMember(accountId, teamId);
    return { ...team, role: membership.role, ...this.counts(teamId) };
  }

  private counts(teamId: string): { memberCount: number; agentCount: number } {
    const memberCount = this.db.select({ id: teamMemberships.accountId }).from(teamMemberships)
      .where(and(eq(teamMemberships.teamId, teamId), eq(teamMemberships.status, "active"))).all().length;
    const agentCount = this.db.select({ id: lunaAgents.id }).from(lunaAgents)
      .where(and(eq(lunaAgents.teamId, teamId), ne(lunaAgents.status, "deleted"))).all().length;
    return { memberCount, agentCount };
  }

  rename(accountId: string, teamId: string, input: { name: string }): TeamRecord {
    const name = validName(input.name);
    this.requireManager(accountId, teamId);
    this.db.update(teams).set({ name, updatedAt: Date.now() }).where(eq(teams.id, teamId)).run();
    return this.get(teamId);
  }

  /** Only an owner deletes a team, and only once it has no Agents and no Workers left. */
  delete(accountId: string, teamId: string): void {
    this.db.transaction(tx => {
      const store = new TeamStore(tx);
      const { membership } = store.requireMember(accountId, teamId);
      if (membership.role !== "owner") throw new AgentError("team_owner_required", 403);
      if (tx.select({ id: lunaAgents.id }).from(lunaAgents).where(and(eq(lunaAgents.teamId, teamId), ne(lunaAgents.status, "deleted"))).get())
        throw new AgentError("team_has_agents", 409);
      if (tx.select({ id: workers.workerId }).from(workers).where(eq(workers.managerTeamId, teamId)).get())
        throw new AgentError("team_has_workers", 409);
      const now = Date.now();
      tx.update(teamInvites).set({ status: "revoked" }).where(eq(teamInvites.teamId, teamId)).run();
      tx.update(teamMemberships).set({ status: "removed", updatedAt: now }).where(eq(teamMemberships.teamId, teamId)).run();
      tx.update(teams).set({ status: "deleted", updatedAt: now }).where(eq(teams.id, teamId)).run();
    });
  }

  members(accountId: string, teamId: string): TeamMember[] {
    this.requireMember(accountId, teamId);
    const rows = this.db.select({ membership: teamMemberships, account: accounts }).from(teamMemberships)
      .innerJoin(accounts, eq(accounts.id, teamMemberships.accountId))
      .where(and(eq(teamMemberships.teamId, teamId), eq(teamMemberships.status, "active")))
      .orderBy(asc(teamMemberships.createdAt), asc(teamMemberships.accountId)).all();
    const agents = this.db.select({ owner: lunaAgents.ownerAccountId }).from(lunaAgents)
      .where(and(eq(lunaAgents.teamId, teamId), ne(lunaAgents.status, "deleted"))).all();
    const rank: Record<TeamRole, number> = { owner: 0, admin: 1, member: 2 };
    return rows.map(row => ({
      accountId: row.account.id, displayName: row.account.displayName, avatarUrl: row.account.avatarUrl,
      role: row.membership.role, joinedAt: row.membership.createdAt,
      ownedAgentCount: agents.filter(agent => agent.owner === row.account.id).length,
    })).sort((a, b) => rank[a.role] - rank[b.role] || a.joinedAt - b.joinedAt);
  }

  /**
   * Lists active platform accounts not currently in the team, filtered by display name or account id.
   * Only team owners and admins may search candidates.
   */
  searchCandidates(actorAccountId: string, teamId: string, query = "", limit = 20): TeamMemberCandidate[] {
    this.requireManager(actorAccountId, teamId);
    const activeIds = new Set(
      this.db.select({ accountId: teamMemberships.accountId }).from(teamMemberships)
        .where(and(eq(teamMemberships.teamId, teamId), eq(teamMemberships.status, "active"))).all()
        .map(row => row.accountId),
    );
    const needle = query.trim().toLowerCase();
    const max = Math.max(1, Math.min(limit, 50));
    const rows = this.db.select({ id: accounts.id, displayName: accounts.displayName, avatarUrl: accounts.avatarUrl })
      .from(accounts)
      .where(eq(accounts.status, "active"))
      .orderBy(asc(accounts.displayName), asc(accounts.id))
      .all();
    const matched: TeamMemberCandidate[] = [];
    for (const row of rows) {
      if (activeIds.has(row.id)) continue;
      if (needle && !row.displayName.toLowerCase().includes(needle) && !row.id.toLowerCase().includes(needle)) continue;
      matched.push({ accountId: row.id, displayName: row.displayName, avatarUrl: row.avatarUrl });
      if (matched.length >= max) break;
    }
    return matched;
  }

  /**
   * Directly adds an existing active account to the team. Admins may add members; only owners may
   * add admins. Re-activates a previously removed membership row if one exists.
   */
  addMember(actorAccountId: string, teamId: string, targetAccountId: string, role: TeamInviteRole = "member"): TeamMembershipRecord {
    return this.db.transaction(tx => {
      const store = new TeamStore(tx);
      const { membership: actor } = store.requireManager(actorAccountId, teamId);
      if (role === "admin" && actor.role !== "owner") throw new AgentError("team_owner_required", 403);
      store.requireAccount(targetAccountId);
      if (store.membership(targetAccountId, teamId)) throw new AgentError("already_member", 409);
      const now = Date.now();
      tx.insert(teamMemberships).values({ teamId, accountId: targetAccountId, role, status: "active", inviteId: null, createdAt: now, updatedAt: now })
        .onConflictDoUpdate({ target: [teamMemberships.teamId, teamMemberships.accountId], set: { role, status: "active", inviteId: null, createdAt: now, updatedAt: now } }).run();
      return store.membership(targetAccountId, teamId)!;
    });
  }

  /**
   * Owners and admins change roles; only an owner grants or takes away the owner role, an admin
   * never changes an owner, and the team always keeps an owner.
   */
  setRole(actorAccountId: string, teamId: string, targetAccountId: string, role: TeamRole): TeamMembershipRecord {
    return this.db.transaction(tx => {
      const store = new TeamStore(tx);
      const { membership: actor } = store.requireManager(actorAccountId, teamId);
      const target = store.membership(targetAccountId, teamId);
      if (!target) throw new AgentError("team_member_not_found", 404);
      if ((role === "owner" || target.role === "owner") && actor.role !== "owner") throw new AgentError("team_owner_required", 403);
      if (target.role === "owner" && role !== "owner") store.requireAnotherOwner(teamId, targetAccountId);
      tx.update(teamMemberships).set({ role, updatedAt: Date.now() })
        .where(and(eq(teamMemberships.teamId, teamId), eq(teamMemberships.accountId, targetAccountId))).run();
      return store.membership(targetAccountId, teamId)!;
    });
  }

  /**
   * Removes a member, or lets a member leave. An admin never removes an owner. The team keeps an
   * owner, and a member who still owns team Agents transfers them first.
   */
  removeMember(actorAccountId: string, teamId: string, targetAccountId: string): void {
    this.db.transaction(tx => {
      const store = new TeamStore(tx);
      const self = actorAccountId === targetAccountId;
      const { membership: actor } = self ? store.requireMember(actorAccountId, teamId) : store.requireManager(actorAccountId, teamId);
      const target = self ? actor : store.membership(targetAccountId, teamId);
      if (!target) throw new AgentError("team_member_not_found", 404);
      if (!self && target.role === "owner" && actor.role !== "owner") throw new AgentError("team_owner_required", 403);
      if (target.role === "owner") store.requireAnotherOwner(teamId, targetAccountId);
      if (tx.select({ id: lunaAgents.id }).from(lunaAgents).where(and(eq(lunaAgents.teamId, teamId),
        eq(lunaAgents.ownerAccountId, targetAccountId), ne(lunaAgents.status, "deleted"))).get())
        throw new AgentError("team_member_owns_agents", 409);
      tx.update(teamMemberships).set({ status: "removed", updatedAt: Date.now() })
        .where(and(eq(teamMemberships.teamId, teamId), eq(teamMemberships.accountId, targetAccountId))).run();
      const teamAgents = tx.select({ id: lunaAgents.id }).from(lunaAgents).where(eq(lunaAgents.teamId, teamId));
      tx.delete(agentAdmins).where(and(eq(agentAdmins.accountId, targetAccountId), inArray(agentAdmins.agentId, teamAgents))).run();
    });
  }

  private requireAnotherOwner(teamId: string, accountId: string): void {
    const other = this.db.select({ id: teamMemberships.accountId }).from(teamMemberships).innerJoin(accounts, eq(accounts.id, teamMemberships.accountId))
      .where(and(eq(teamMemberships.teamId, teamId), eq(teamMemberships.status, "active"), eq(teamMemberships.role, "owner"),
        ne(teamMemberships.accountId, accountId), eq(accounts.status, "active"))).get();
    if (!other) throw new AgentError("team_last_owner", 409);
  }

  createInvite(accountId: string, teamId: string, input: { role?: TeamInviteRole | undefined; label?: string | undefined; maxUses?: number | null | undefined; expiresAt?: number | null | undefined } = {}):
    { invite: TeamInviteRecord; token: string } {
    const { membership } = this.requireManager(accountId, teamId);
    const role = input.role ?? "member";
    if (role === "admin" && membership.role !== "owner") throw new AgentError("team_owner_required", 403);
    if (input.maxUses !== undefined && input.maxUses !== null && (!Number.isInteger(input.maxUses) || input.maxUses < 1)) throw new AgentError("invalid_max_uses", 400);
    if (input.expiresAt !== undefined && input.expiresAt !== null && input.expiresAt <= Date.now()) throw new AgentError("invalid_expires_at", 400);
    const token = `tinv_${randomBytes(18).toString("base64url")}`;
    const invite: TeamInviteRecord = {
      id: `tinv_${randomUUID()}`, teamId, tokenHash: hashToken(token), token, label: (input.label ?? "").trim().slice(0, 100), role,
      maxUses: input.maxUses ?? null, usedCount: 0, expiresAt: input.expiresAt ?? null, status: "active", createdByAccountId: accountId, createdAt: Date.now(),
    };
    this.db.insert(teamInvites).values(invite).run();
    return { invite, token };
  }

  listInvites(accountId: string, teamId: string): TeamInviteRecord[] {
    this.requireManager(accountId, teamId);
    return this.db.select().from(teamInvites).where(eq(teamInvites.teamId, teamId)).orderBy(desc(teamInvites.createdAt)).all();
  }

  revokeInvite(accountId: string, teamId: string, inviteId: string): TeamInviteRecord {
    this.requireManager(accountId, teamId);
    const invite = this.db.select().from(teamInvites).where(and(eq(teamInvites.id, inviteId), eq(teamInvites.teamId, teamId))).get();
    if (!invite) throw new AgentError("invite_not_found", 404);
    this.db.update(teamInvites).set({ status: "revoked" }).where(eq(teamInvites.id, inviteId)).run();
    return { ...invite, status: "revoked" };
  }

  /** What an invite link shows before joining; any signed-in account may look. */
  previewInvite(rawToken: string, accountId?: string) {
    const invite = this.inviteByToken(rawToken);
    const team = this.db.select().from(teams).where(eq(teams.id, invite.teamId)).get();
    const inviter = this.db.select({ displayName: accounts.displayName, avatarUrl: accounts.avatarUrl }).from(accounts)
      .where(eq(accounts.id, invite.createdByAccountId)).get();
    return {
      team: team ? { id: team.id, name: team.name, avatarUrl: team.avatarUrl, memberCount: this.counts(team.id).memberCount } : null,
      inviter: inviter ?? null, role: invite.role, label: invite.label, expiresAt: invite.expiresAt,
      state: this.inviteState(invite, team), alreadyMember: accountId ? Boolean(this.membership(accountId, invite.teamId)) : false,
    };
  }

  acceptInvite(accountId: string, rawToken: string): TeamMembershipRecord {
    return this.db.transaction(tx => {
      const store = new TeamStore(tx);
      store.requireAccount(accountId);
      const invite = store.inviteByToken(rawToken);
      const team = tx.select().from(teams).where(eq(teams.id, invite.teamId)).get();
      const state = store.inviteState(invite, team);
      if (state !== "active") throw new AgentError(state, 409);
      if (store.membership(accountId, invite.teamId)) throw new AgentError("already_member", 409);
      const now = Date.now();
      tx.insert(teamMemberships).values({ teamId: invite.teamId, accountId, role: invite.role, status: "active", inviteId: invite.id, createdAt: now, updatedAt: now })
        .onConflictDoUpdate({ target: [teamMemberships.teamId, teamMemberships.accountId], set: { role: invite.role, status: "active", inviteId: invite.id, createdAt: now, updatedAt: now } }).run();
      tx.update(teamInvites).set({ usedCount: invite.usedCount + 1 }).where(eq(teamInvites.id, invite.id)).run();
      return store.membership(accountId, invite.teamId)!;
    });
  }

  /** Accounts in every team where `accountId` is active, other than itself; used to resolve team identity. */
  teamIdsOf(accountId: string): string[] {
    return this.db.select({ id: teamMemberships.teamId }).from(teamMemberships).innerJoin(teams, eq(teams.id, teamMemberships.teamId))
      .where(and(eq(teamMemberships.accountId, accountId), eq(teamMemberships.status, "active"), eq(teams.status, "active"))).all().map(row => row.id);
  }

  /** Active member accounts of a team, with their roles. */
  activeMembers(teamId: string): { accountId: string; role: TeamRole }[] {
    return this.db.select({ accountId: teamMemberships.accountId, role: teamMemberships.role }).from(teamMemberships)
      .innerJoin(accounts, eq(accounts.id, teamMemberships.accountId))
      .where(and(eq(teamMemberships.teamId, teamId), eq(teamMemberships.status, "active"), eq(accounts.status, "active"))).all();
  }

  /** Marks an account's memberships removed when the account is deleted; refuses to orphan a team. */
  removeAccount(accountId: string): void {
    const memberships = this.db.select().from(teamMemberships)
      .where(and(eq(teamMemberships.accountId, accountId), eq(teamMemberships.status, "active"))).all();
    for (const membership of memberships) if (membership.role === "owner") this.requireAnotherOwner(membership.teamId, accountId);
    if (memberships.length) this.db.update(teamMemberships).set({ status: "removed", updatedAt: Date.now() })
      .where(and(eq(teamMemberships.accountId, accountId), inArray(teamMemberships.teamId, memberships.map(m => m.teamId)))).run();
  }

  private inviteByToken(rawToken: string): TeamInviteRecord {
    const invite = this.db.select().from(teamInvites).where(eq(teamInvites.tokenHash, hashToken(rawToken.trim()))).get();
    if (!invite) throw new AgentError("invite_not_found", 404);
    return invite;
  }

  private inviteState(invite: TeamInviteRecord, team: TeamRecord | undefined): "active" | "invite_revoked" | "invite_expired" | "invite_exhausted" | "team_not_active" {
    if (!team || team.status !== "active") return "team_not_active";
    if (invite.status !== "active") return "invite_revoked";
    if (invite.expiresAt !== null && invite.expiresAt <= Date.now()) return "invite_expired";
    if (invite.maxUses !== null && invite.usedCount >= invite.maxUses) return "invite_exhausted";
    return "active";
  }

  private requireAccount(id: string) {
    const account = this.db.select().from(accounts).where(eq(accounts.id, id)).get();
    if (account?.status !== "active") throw new AgentError("active_account_required", 403);
    return account;
  }
}
