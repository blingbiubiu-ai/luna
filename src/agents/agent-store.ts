import { createHash, randomUUID } from "node:crypto";
import { and, asc, desc, eq, gt, inArray, ne, or } from "drizzle-orm";
import type { DrizzleDB } from "@/data";
import { accounts, agentAdmins, agentMutationReceipts, agentShadows, channelIdentities, channelUserBindings, lunaAgents, teamMemberships, teams, users } from "@/data/schema";
import {
  AGENT_ADMIN_PERMISSION_IDS,
  normalizeAgentAdminPermissions,
  type AgentAdminPermission,
} from "./agent-admin-permissions";
import { cleanDisplayName } from "@/identity/display-name";
import { followShadowBotName } from "@/identity/shadow-name";
import { isOwnerUser, ownerUserId } from "@/identity/account-store";

export type AgentRecord = typeof lunaAgents.$inferSelect;
export type ShadowRecord = typeof agentShadows.$inferSelect;
export type AgentAccessOptions = Readonly<{readHistory?: boolean; auditGroupSessions?: boolean}>;
export type AgentScope = Readonly<{agentId: string; shadowId: string}>;
/** How an account relates to an Agent: owner has full control; admin has delegated capability packs; member may use it. */
export type AgentAccess = "owner" | "admin" | "member";
export interface AgentAdminRecord {
  readonly agentId: string;
  readonly accountId: string;
  readonly displayName: string;
  readonly avatarUrl: string | null;
  readonly permissions: AgentAdminPermission[];
  readonly grantedByAccountId: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}
/** Who holds an Agent's models and Workers: its owner's account, or its team. */
export type ResourceOwner = Readonly<{kind: "account"; id: string} | {kind: "team"; id: string}>;

/** A team Agent uses its team's resources; a personal Agent uses its owner's. */
export function resourceOwnerOf(agent: Pick<AgentRecord, "ownerAccountId" | "teamId">): ResourceOwner {
  return agent.teamId ? {kind: "team", id: agent.teamId} : {kind: "account", id: agent.ownerAccountId};
}

/** Whether a model profile is in the library an Agent uses (mirrors the database triggers). */
export function profileServesAgent(profile: {account_id: string; team_id: string | null}, agent: Pick<AgentRecord, "ownerAccountId" | "teamId">): boolean {
  return agent.teamId ? profile.team_id === agent.teamId : profile.team_id === null && profile.account_id === agent.ownerAccountId;
}

/**
 * The owner name used outside the Service database (model gateway logins and keys, Runtime Worker
 * owners): an account id as is, a team as `team:<id>`. Account ids never start with `team:`.
 */
export function resourceOwnerKey(owner: ResourceOwner): string {
  return owner.kind === "team" ? `team:${owner.id}` : owner.id;
}

/** Stable domain errors are translated into HTTP responses at the route boundary. */
export class AgentError extends Error {
  constructor(readonly code: string, readonly status: 400 | 403 | 404 | 409) {
    super(code);
    this.name = "AgentError";
  }
}

/**
 * Owns Agent creation, ownership and Shadow identities in one database transaction.
 * Ownership and configuration take an account id (the Dashboard); access checks
 * take a user of the Agent (everything that runs inside it).
 */
export class AgentStore {
  constructor(private readonly db: Pick<DrizzleDB, "select" | "insert" | "delete" | "transaction">) {}

  /**
   * Creates the Agent with its owner user and default Shadow. With `teamId` it is a team Agent:
   * only a team owner or admin creates one, since it uses the team's models and Workers.
   */
  create(accountId: string, input: {name: string; teamId?: string | null | undefined}, key: string): AgentRecord {
    const name = validName(input.name);
    const teamId = input.teamId ?? null;
    validKey(key);
    return this.db.transaction(tx => {
      const store = new AgentStore(tx);
      const account = store.requireAccount(accountId);
      const hash = requestHash(teamId ? {name, teamId} : {name});
      const prior = store.receipt(accountId, "agent.create", key, hash);
      if (prior) return store.get(prior);
      if (teamId) store.requireTeamMember(accountId, teamId);
      const id = randomUUID(), shadowId = randomUUID(), now = Date.now(), timestamp = new Date(now).toISOString();
      tx.insert(lunaAgents).values({id, ownerAccountId: accountId, teamId, name, defaultShadowId: shadowId, status: "active", createdAt: now, updatedAt: now}).run();
      tx.insert(users).values({id: randomUUID(), agentId: id, accountId, kind: "human", displayName: account.displayName,
        avatarUrl: account.avatarUrl, status: "active", profileSource: "dashboard", createdAt: timestamp, updatedAt: timestamp}).run();
      store.insertShadow(id, shadowId, name, now);
      store.saveReceipt(accountId, "agent.create", key, hash, id, now);
      return store.get(id);
    });
  }

  /** The owner's user inside the Agent. */
  ownerUserId(agentId: string): string {
    return ownerUserId(this.db, agentId);
  }

  isOwnerUser(agentId: string, userId: string): boolean {
    return isOwnerUser(this.db, agentId, userId);
  }

  get(agentId: string): AgentRecord {
    const agent = this.db.select().from(lunaAgents).where(eq(lunaAgents.id, agentId)).get();
    if (!agent) throw new AgentError("agent_not_found", 404);
    return agent;
  }

  /** Agents the account owns and active Agents of its teams. */
  list(accountId: string, limit = 50, cursor?: {createdAt: number; id: string}): AgentRecord[] {
    this.requireAccount(accountId);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new AgentError("invalid_limit", 400);
    const memberTeams = this.db.select({id: teamMemberships.teamId}).from(teamMemberships)
      .innerJoin(teams, eq(teams.id, teamMemberships.teamId))
      .where(and(eq(teamMemberships.accountId, accountId), eq(teamMemberships.status, "active"), eq(teams.status, "active")));
    return this.db.select().from(lunaAgents).where(and(
      ne(lunaAgents.status, "deleted"),
      or(eq(lunaAgents.ownerAccountId, accountId), and(eq(lunaAgents.status, "active"), inArray(lunaAgents.teamId, memberTeams))),
      cursor ? or(gt(lunaAgents.createdAt, cursor.createdAt), and(eq(lunaAgents.createdAt, cursor.createdAt), gt(lunaAgents.id, cursor.id))) : undefined,
    )).orderBy(asc(lunaAgents.createdAt), asc(lunaAgents.id)).limit(limit).all();
  }

  shadow(shadowId: string): ShadowRecord {
    const shadow = this.db.select().from(agentShadows).where(eq(agentShadows.id, shadowId)).get();
    if (!shadow) throw new AgentError("shadow_not_found", 404);
    return shadow;
  }

  /**
   * The account's access to an Agent, derived on every call: `owner` for its owner, `admin` for an
   * active team member with delegated admin permissions, and `member` for any other active team
   * member while the Agent is active. Platform administration grants nothing.
   */
  accessOf(accountId: string, agentId: string): AgentAccess | undefined {
    const agent = this.db.select().from(lunaAgents).where(eq(lunaAgents.id, agentId)).get();
    if (!agent || agent.status === "deleted") return undefined;
    if (agent.ownerAccountId === accountId) return "owner";
    if (!agent.teamId || agent.status !== "active") return undefined;
    const member = this.db.select({id: teamMemberships.accountId}).from(teamMemberships)
      .innerJoin(teams, eq(teams.id, teamMemberships.teamId))
      .where(and(eq(teamMemberships.teamId, agent.teamId), eq(teamMemberships.accountId, accountId),
        eq(teamMemberships.status, "active"), eq(teams.status, "active"))).get();
    if (!member) return undefined;
    const adminRow = this.db.select({permissionsJson: agentAdmins.permissionsJson}).from(agentAdmins)
      .where(and(eq(agentAdmins.agentId, agentId), eq(agentAdmins.accountId, accountId))).get();
    if (adminRow && normalizeAgentAdminPermissions(adminRow.permissionsJson).length > 0) {
      return "admin";
    }
    return "member";
  }

  /** Effective management permissions for an account on an Agent (all for owner, granted packs for admin, empty for member). */
  permissionsOf(accountId: string, agentId: string): AgentAdminPermission[] {
    const agent = this.db.select().from(lunaAgents).where(eq(lunaAgents.id, agentId)).get();
    if (!agent || agent.status === "deleted") return [];
    if (agent.ownerAccountId === accountId) return [...AGENT_ADMIN_PERMISSION_IDS];
    if (!agent.teamId || agent.status !== "active") return [];
    const member = this.db.select({id: teamMemberships.accountId}).from(teamMemberships)
      .innerJoin(teams, eq(teams.id, teamMemberships.teamId))
      .where(and(eq(teamMemberships.teamId, agent.teamId), eq(teamMemberships.accountId, accountId),
        eq(teamMemberships.status, "active"), eq(teams.status, "active"))).get();
    if (!member) return [];
    const adminRow = this.db.select({permissionsJson: agentAdmins.permissionsJson}).from(agentAdmins)
      .where(and(eq(agentAdmins.agentId, agentId), eq(agentAdmins.accountId, accountId))).get();
    return adminRow ? normalizeAgentAdminPermissions(adminRow.permissionsJson) : [];
  }

  hasPermission(accountId: string, agentId: string, permission: AgentAdminPermission): boolean {
    return this.permissionsOf(accountId, agentId).includes(permission);
  }

  /** The owner, or a team admin granted the specific capability pack. */
  requirePermission(accountId: string, agentId: string, permission: AgentAdminPermission, options: {includeDeleted?: boolean} = {}): AgentRecord {
    this.requireAccount(accountId);
    const agent = this.get(agentId);
    if (agent.ownerAccountId === accountId) {
      if (agent.status === "deleted" && !options.includeDeleted) throw new AgentError("agent_deleted", 409);
      return agent;
    }
    if (agent.status === "deleted") throw new AgentError("agent_deleted", 409);
    if (!this.hasPermission(accountId, agentId, permission)) {
      throw new AgentError("agent_access_denied", 403);
    }
    return agent;
  }

  /** The owner, or any delegated admin of the Agent. */
  requireAnyAdmin(accountId: string, agentId: string): AgentRecord {
    this.requireAccount(accountId);
    const agent = this.get(agentId);
    const access = this.accessOf(accountId, agentId);
    if (access !== "owner" && access !== "admin") throw new AgentError("agent_access_denied", 403);
    return agent;
  }

  /** The owner, or a member of the Agent's team; anyone else sees an access error. */
  requireUsable(accountId: string, agentId: string): {agent: AgentRecord; access: AgentAccess} {
    this.requireAccount(accountId);
    const access = this.accessOf(accountId, agentId);
    if (!access) throw new AgentError("agent_access_denied", 403);
    return {agent: this.get(agentId), access};
  }

  /**
   * The account's user inside the Agent, created on first use for a team member. The row stays
   * after the member leaves, so their messages keep their author.
   */
  accountUserId(accountId: string, agentId: string): string {
    const existing = this.db.select({id: users.id}).from(users)
      .where(and(eq(users.agentId, agentId), eq(users.accountId, accountId))).get();
    if (existing) return existing.id;
    const account = this.requireAccount(accountId), timestamp = new Date().toISOString();
    this.db.insert(users).values({id: randomUUID(), agentId, accountId, kind: "human", displayName: account.displayName,
      avatarUrl: account.avatarUrl, status: "active", profileSource: "dashboard", createdAt: timestamp, updatedAt: timestamp})
      .onConflictDoNothing().run();
    return this.db.select({id: users.id}).from(users).where(and(eq(users.agentId, agentId), eq(users.accountId, accountId))).get()!.id;
  }

  /**
   * The user an account acts as inside an Agent for conversations: the owner user for the owner, the
   * member's own user for a team member. Anyone else is refused.
   */
  conversationUser(accountId: string, agentId: string, options: {includeDeleted?: boolean} = {}): {agent: AgentRecord; userId: string; access: AgentAccess} {
    const access = this.accessOf(accountId, agentId);
    if (access === "member" || access === "admin") {
      const {agent} = this.requireUsable(accountId, agentId);
      return {agent, userId: this.accountUserId(accountId, agentId), access};
    }
    const agent = this.requireOwner(accountId, agentId, options);
    return {agent, userId: this.ownerUserId(agentId), access: "owner"};
  }

  /** The account owns the Agent. */
  requireOwner(accountId: string, agentId: string, options: {includeDeleted?: boolean} = {}): AgentRecord {
    this.requireAccount(accountId);
    const agent = this.get(agentId);
    if (agent.ownerAccountId !== accountId) throw new AgentError("agent_access_denied", 403);
    if (agent.status === "deleted" && !options.includeDeleted) throw new AgentError("agent_deleted", 409);
    return agent;
  }

  /** An active user of this Agent may use it. */
  requireAccess(actorUserId: string, agentId: string, options: AgentAccessOptions = {}): AgentRecord {
    const user = this.db.select().from(users).where(eq(users.id, actorUserId)).get();
    if (user?.agentId !== agentId) throw new AgentError("agent_access_denied", 403);
    if (user.status !== "active" || (user.kind !== "human" && user.kind !== "bot" &&
      !(user.kind === "shadow" && this.db.select().from(agentShadows).where(eq(agentShadows.replyUserId, user.id)).get()?.status === "active"))) {
      throw new AgentError("active_user_required", 403);
    }
    const agent = this.get(agentId);
    if (options.readHistory && this.isOwnerUser(agentId, actorUserId)) return agent;
    if (agent.status !== "active") throw new AgentError("agent_disabled", 409);
    return agent;
  }

  requireScope(actorUserId: string, scope: AgentScope, options: AgentAccessOptions = {}): ShadowRecord {
    const agent = this.requireAccess(actorUserId, scope.agentId, options);
    const shadow = this.shadow(scope.shadowId);
    if (shadow.agentId !== scope.agentId) throw new AgentError("scope_mismatch", 409);
    if (shadow.status !== "active" && !(options.readHistory && this.isOwnerUser(agent.id, actorUserId))) throw new AgentError("shadow_disabled", 409);
    return shadow;
  }

  listShadows(accountId: string, agentId: string): ShadowRecord[] {
    this.requireAnyAdmin(accountId, agentId);
    return this.db.select().from(agentShadows).where(eq(agentShadows.agentId, agentId))
      .orderBy(asc(agentShadows.createdAt), asc(agentShadows.id)).all();
  }

  listAdmins(accountId: string, agentId: string): AgentAdminRecord[] {
    const agent = this.requireAnyAdmin(accountId, agentId);
    if (!agent.teamId) return [];
    return this.db.select({
      agentId: agentAdmins.agentId,
      accountId: agentAdmins.accountId,
      displayName: accounts.displayName,
      avatarUrl: accounts.avatarUrl,
      permissionsJson: agentAdmins.permissionsJson,
      grantedByAccountId: agentAdmins.grantedByAccountId,
      createdAt: agentAdmins.createdAt,
      updatedAt: agentAdmins.updatedAt,
    }).from(agentAdmins)
      .innerJoin(accounts, eq(accounts.id, agentAdmins.accountId))
      .innerJoin(teamMemberships, and(
        eq(teamMemberships.teamId, agent.teamId),
        eq(teamMemberships.accountId, agentAdmins.accountId),
        eq(teamMemberships.status, "active"),
      ))
      .where(and(eq(agentAdmins.agentId, agentId), eq(accounts.status, "active")))
      .orderBy(asc(agentAdmins.createdAt), asc(agentAdmins.accountId))
      .all()
      .map(row => ({
        agentId: row.agentId,
        accountId: row.accountId,
        displayName: row.displayName,
        avatarUrl: row.avatarUrl,
        permissions: normalizeAgentAdminPermissions(row.permissionsJson),
        grantedByAccountId: row.grantedByAccountId,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      }))
      .filter(row => row.permissions.length > 0);
  }

  setAdmin(actorAccountId: string, agentId: string, targetAccountId: string, rawPermissions: readonly string[]): AgentAdminRecord {
    const permissions = normalizeAgentAdminPermissions(rawPermissions);
    if (permissions.length === 0) throw new AgentError("invalid_admin_permissions", 400);
    return this.db.transaction(tx => {
      const store = new AgentStore(tx);
      const agent = store.requireOwner(actorAccountId, agentId);
      if (!agent.teamId) throw new AgentError("agent_not_in_team", 409);
      if (targetAccountId === agent.ownerAccountId) throw new AgentError("cannot_grant_owner", 400);
      const member = tx.select({
        accountId: accounts.id,
        displayName: accounts.displayName,
        avatarUrl: accounts.avatarUrl,
      }).from(teamMemberships)
        .innerJoin(teams, eq(teams.id, teamMemberships.teamId))
        .innerJoin(accounts, eq(accounts.id, teamMemberships.accountId))
        .where(and(
          eq(teamMemberships.teamId, agent.teamId),
          eq(teamMemberships.accountId, targetAccountId),
          eq(teamMemberships.status, "active"),
          eq(teams.status, "active"),
          eq(accounts.status, "active"),
        )).get();
      if (!member) throw new AgentError("team_member_not_found", 404);
      const now = Date.now();
      const permissionsJson = JSON.stringify(permissions);
      tx.insert(agentAdmins).values({
        agentId,
        accountId: targetAccountId,
        permissionsJson,
        grantedByAccountId: actorAccountId,
        createdAt: now,
        updatedAt: now,
      }).onConflictDoUpdate({
        target: [agentAdmins.agentId, agentAdmins.accountId],
        set: { permissionsJson, grantedByAccountId: actorAccountId, updatedAt: now },
      }).run();
      const saved = tx.select().from(agentAdmins)
        .where(and(eq(agentAdmins.agentId, agentId), eq(agentAdmins.accountId, targetAccountId))).get()!;
      return {
        agentId,
        accountId: member.accountId,
        displayName: member.displayName,
        avatarUrl: member.avatarUrl,
        permissions,
        grantedByAccountId: saved.grantedByAccountId,
        createdAt: saved.createdAt,
        updatedAt: saved.updatedAt,
      };
    });
  }

  removeAdmin(actorAccountId: string, agentId: string, targetAccountId: string): void {
    this.db.transaction(tx => {
      new AgentStore(tx).requireOwner(actorAccountId, agentId);
      tx.delete(agentAdmins).where(and(eq(agentAdmins.agentId, agentId), eq(agentAdmins.accountId, targetAccountId))).run();
    });
  }

  /**
   * The owner names a Shadow; the name then stays even if its bot is renamed.
   * An empty name hands the name back to the Shadow's bot.
   */
  rename(accountId: string, agentId: string, input: {name: string}): AgentRecord {
    const name = validName(input.name);
    return this.db.transaction(tx => {
      const store = new AgentStore(tx);
      const agent = store.requirePermission(accountId, agentId, "settings");
      if (agent.status === "deleted") throw new AgentError("agent_deleted", 409);
      const now = Date.now();
      tx.update(lunaAgents).set({name, updatedAt: now}).where(eq(lunaAgents.id, agentId)).run();
      return {...agent, name, updatedAt: now};
    });
  }

  renameShadow(accountId: string, scope: AgentScope, input: {name: string}): ShadowRecord {
    const follow = input.name.trim() === "";
    const name = follow ? "" : validName(input.name);
    return this.db.transaction(tx => {
      const store = new AgentStore(tx);
      store.requirePermission(accountId, scope.agentId, "channels_access");
      store.requireAccess(store.ownerUserId(scope.agentId), scope.agentId);
      const shadow = store.shadow(scope.shadowId);
      if (shadow.agentId !== scope.agentId) throw new AgentError("scope_mismatch", 409);
      if (shadow.status === "deleted") throw new AgentError("shadow_deleted", 409);
      const now = Date.now();
      if (follow) {
        const botName = tx.select({name: channelIdentities.displayName}).from(channelUserBindings)
          .innerJoin(channelIdentities, eq(channelIdentities.id, channelUserBindings.channelIdentityId))
          .where(and(eq(channelUserBindings.userId, shadow.replyUserId), eq(channelIdentities.identityKind, "bot")))
          .orderBy(desc(channelIdentities.lastSeenAt)).get()?.name;
        if (!cleanDisplayName(botName)) throw new AgentError("shadow_bot_name_unknown", 409);
        tx.update(users).set({profileSource: "channel", updatedAt: new Date(now).toISOString()}).where(eq(users.id, shadow.replyUserId)).run();
        followShadowBotName(tx, shadow.replyUserId, botName);
        return store.shadow(shadow.id);
      }
      tx.update(agentShadows).set({name, updatedAt: now}).where(eq(agentShadows.id, shadow.id)).run();
      tx.update(users).set({displayName: name, profileSource: "manual", updatedAt: new Date(now).toISOString()})
        .where(eq(users.id, shadow.replyUserId)).run();
      return store.shadow(shadow.id);
    });
  }

  createShadow(accountId: string, agentId: string, input: {name: string}, key: string): ShadowRecord {
    const name = validName(input.name);
    validKey(key);
    return this.db.transaction(tx => {
      const store = new AgentStore(tx);
      store.requirePermission(accountId, agentId, "channels_access");
      store.requireAccess(store.ownerUserId(agentId), agentId);
      const hash = requestHash({agentId, name});
      const prior = store.receipt(accountId, "shadow.create", key, hash);
      if (prior) return store.shadow(prior);
      const id = randomUUID(), now = Date.now();
      store.insertShadow(agentId, id, name, now);
      store.saveReceipt(accountId, "shadow.create", key, hash, id, now);
      return store.shadow(id);
    });
  }

  /** An active member (owner, admin, or member) of an active team. */
  requireTeamMember(accountId: string, teamId: string): void {
    const row = this.db.select({role: teamMemberships.role}).from(teamMemberships).innerJoin(teams, eq(teams.id, teamMemberships.teamId))
      .where(and(eq(teamMemberships.teamId, teamId), eq(teamMemberships.accountId, accountId),
        eq(teamMemberships.status, "active"), eq(teams.status, "active"))).get();
    if (!row) throw new AgentError("team_not_found", 404);
  }

  /** An active owner or admin of an active team. */
  requireTeamManager(accountId: string, teamId: string): void {
    const row = this.db.select({role: teamMemberships.role}).from(teamMemberships).innerJoin(teams, eq(teams.id, teamMemberships.teamId))
      .where(and(eq(teamMemberships.teamId, teamId), eq(teamMemberships.accountId, accountId),
        eq(teamMemberships.status, "active"), eq(teams.status, "active"))).get();
    if (!row) throw new AgentError("team_not_found", 404);
    if (row.role !== "owner" && row.role !== "admin") throw new AgentError("team_manager_required", 403);
  }

  private requireAccount(id: string) {
    const account = this.db.select().from(accounts).where(eq(accounts.id, id)).get();
    if (account?.status !== "active") throw new AgentError("active_account_required", 403);
    return account;
  }

  private insertShadow(agentId: string, id: string, name: string, now: number): void {
    const replyUserId = randomUUID(), timestamp = new Date(now).toISOString();
    this.db.insert(users).values({id: replyUserId, agentId, kind: "shadow", displayName: name, status: "active",
      profileSource: "system", createdAt: timestamp, updatedAt: timestamp}).run();
    this.db.insert(agentShadows).values({id, agentId, name, replyUserId, status: "active", createdAt: now, updatedAt: now}).run();
  }

  private receipt(actor: string, operation: string, key: string, hash: string): string | undefined {
    const row = this.db.select().from(agentMutationReceipts).where(and(eq(agentMutationReceipts.actorAccountId, actor),
      eq(agentMutationReceipts.operation, operation), eq(agentMutationReceipts.key, key))).get();
    if (row && row.requestHash !== hash) throw new AgentError("idempotency_conflict", 409);
    return row?.entityId;
  }

  private saveReceipt(actorAccountId: string, operation: string, key: string, hash: string, entityId: string, now: number): void {
    this.db.insert(agentMutationReceipts).values({actorAccountId, operation, key, requestHash: hash, entityId, createdAt: now}).run();
  }
}

function validName(value: string): string {
  const name = value.trim();
  if (!name || name.length > 100) throw new AgentError("invalid_name", 400);
  return name;
}
function validKey(key: string): void {
  if (!key || key.length > 200 || key.trim() !== key) throw new AgentError("invalid_idempotency_key", 400);
}
function requestHash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
