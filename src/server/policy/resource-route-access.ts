import {and,eq,sql} from "drizzle-orm";
import type {Context} from "hono";
import {HTTPException} from "hono/http-exception";
import type {DrizzleDB} from "@/data";
import {sessions,taskSubscriptions,tasks} from "@/data/schema";
import {AgentError,AgentStore} from "@/agents/agent-store";
import {selfRoutineKindOfTrigger} from "@/agents/self-routines";
import {SessionAccessPolicy} from "@/agents/session-access";
import {TaskAccessPolicy} from "@/agents/task-access";
import {InvocationService} from "@/runners/invocation-service";
import type {LunaAccessTokenClaims} from "../auth/access-token-service";
import {requireAuthenticated,requireDashboardOnly,isGuardResponse} from "../auth/guards";
import {actorFor} from "../auth/agent-actor";

type ResourceType="session"|"task";
type RunnerClaims={tokenId?:string;runnerKind?:string;sessionId?:string;taskId?:string};

/** Main acts for a session, so it may read the Tasks bound to it; a Task Runner reads only its own Task. */
function sessionRunner(token:RunnerClaims):string|undefined{
  return token.runnerKind==="main" ? token.sessionId : undefined;
}

export function activeShadowRoutineScope(
  db: DrizzleDB,
  token: RunnerClaims,
): { agentId: string; shadowId: string; kind: "heartbeat" | "consolidation" } | undefined {
  if (!token.tokenId || token.runnerKind !== "main") return undefined;
  try {
    const { invocation, snapshot } = new InvocationService(db).requireActive(
      token as LunaAccessTokenClaims,
      "main",
    );
    const triggerId =
      snapshot.kind === "main" && snapshot.input.input.type === "session_trigger"
        ? snapshot.input.input.triggerId
        : undefined;
    const routine = triggerId ? selfRoutineKindOfTrigger(db, triggerId) : undefined;
    if (routine === "heartbeat" || routine === "consolidation") {
      return { agentId: invocation.agentId, shadowId: invocation.shadowId, kind: routine };
    }
  } catch {
    return undefined;
  }
  return undefined;
}

const tasksOfSession=(sessionId:string)=>sql`${tasks.id} IN (SELECT ${taskSubscriptions.task_id} FROM ${taskSubscriptions} WHERE ${taskSubscriptions.session_id} = ${sessionId})`;

/** Shared HTTP boundary; a Runner never inherits its human owner's broad management view. */
export class ResourceRouteAccess {
  constructor(private readonly db:DrizzleDB){}
  private actor(c:Context){
    const auth=requireAuthenticated(c);
    if(isGuardResponse(auth))throw new HTTPException(401,{message:"authentication required"});
    return auth;
  }
  private policyOptions(
    actorInfo: ReturnType<typeof actorFor>,
    agentId: string,
    options: { readHistory?: boolean },
  ) {
    const agents = new AgentStore(this.db);
    const auditGroupSessions =
      !actorInfo.runner &&
      actorInfo.accountId !== undefined &&
      actorInfo.access === "admin" &&
      agents.hasPermission(actorInfo.accountId, agentId, "sessions_audit");
    return auditGroupSessions ? { ...options, auditGroupSessions: true } : options;
  }

  /**
   * Computes which sessions and tasks a Dashboard account may inspect on `agentId`.
   * Owners see everything; admins see group sessions/tasks (when granted `sessions_audit`)
   * plus their own conversations, never other users' 1-on-1 direct/private chats.
   */
  visibleScopeForAccount(
    accountId: string,
    agentId: string,
    options: { readHistory?: boolean } = { readHistory: true },
  ): { allowAll: true } | { allowAll: false; allowedSessionIds: Set<string>; allowedTaskIds: Set<string> } {
    const agents = new AgentStore(this.db);
    if (agents.accessOf(accountId, agentId) === "owner") return { allowAll: true };
    const userId = agents.accountUserId(accountId, agentId);
    const auditGroupSessions = agents.hasPermission(accountId, agentId, "sessions_audit");
    const policyOpts = { ...options, ...(auditGroupSessions ? { auditGroupSessions: true } : {}) };
    const allowedSessionIds = new Set(
      this.db.select({ id: sessions.id }).from(sessions)
        .where(new SessionAccessPolicy(this.db).listPredicate(userId, agentId, policyOpts))
        .all().map(row => row.id),
    );
    const allowedTaskIds = new Set(
      this.db.select({ id: tasks.id }).from(tasks)
        .where(new TaskAccessPolicy(this.db).listPredicate(userId, agentId, policyOpts))
        .all().map(row => row.id),
    );
    return { allowAll: false, allowedSessionIds, allowedTaskIds };
  }

  require(c:Context,type:ResourceType,id:string){
    const auth=this.actor(c);
    if(auth.authKind==="luna-access-token"&&auth.token.source==="runner"){
      if(!this.runnerMayRead(auth.token,type,id))throw new AgentError("runner_resource_access_denied",403);
    }
    const options = {readHistory: auth.authKind === "dashboard-cookie" && c.req.method === "GET"};
    const agentId = this.agentOf(type, id);
    // Team members reach the sessions and tasks they created or took part in;
    // delegated admins with `sessions_audit` additionally see group sessions/tasks, never others' 1-on-1 chats.
    const actorInfo = actorFor(auth, this.db, agentId, {includeDeleted: options.readHistory, allow: "member"});
    const policyOptions = this.policyOptions(actorInfo, agentId, options);
    const row = type === "session"
      ? new SessionAccessPolicy(this.db).requireAccess(actorInfo.userId, id, policyOptions)
      : new TaskAccessPolicy(this.db).requireAccess(actorInfo.userId, id, policyOptions);
    this.requireAgentMatch(c, type, row.agent_id);
    return row;
  }
  requireDeletion(c: Context, type: ResourceType, id: string) {
    const auth = requireDashboardOnly(c);
    if (isGuardResponse(auth)) throw new HTTPException(auth.status as 401 | 403, { res: auth });
    const rows = type === "session" ? sessions : tasks;
    const row = this.db.select({ agentId: rows.agent_id }).from(rows).where(eq(rows.id, id)).get();
    const tombstone = type === "session"
      ? sql`SELECT agent_id AS agentId FROM session_deletions WHERE session_id=${id}`
      : sql`SELECT agent_id AS agentId FROM task_deletions WHERE task_id=${id}`;
    const agentId = row?.agentId ?? this.db.all<{ agentId: string | null }>(tombstone)[0]?.agentId;
    if (!agentId) throw new AgentError(type === "session" ? "session_not_found" : "task_not_found", 404);
    this.requireAgentMatch(c, type, agentId);
    const agents = new AgentStore(this.db);
    agents.requirePermission(auth.account.id, agentId, "sessions_audit");
    if (agents.accessOf(auth.account.id, agentId) === "admin" && row) {
      const userId = agents.accountUserId(auth.account.id, agentId);
      if (type === "session") {
        new SessionAccessPolicy(this.db).requireAccess(userId, id, { auditGroupSessions: true });
      } else {
        new TaskAccessPolicy(this.db).requireAccess(userId, id, { auditGroupSessions: true });
      }
    }
  }
  /** The Agent of a session or task; a missing one is reported as not found. */
  private agentOf(type: ResourceType, id: string): string {
    const rows = type === "session" ? sessions : tasks;
    const row = this.db.select({ agentId: rows.agent_id }).from(rows).where(eq(rows.id, id)).get();
    if (!row) throw new AgentError(type === "session" ? "session_not_found" : "task_not_found", 404);
    return row.agentId;
  }
  private isRunner(auth: ReturnType<ResourceRouteAccess["actor"]>): boolean {
    return auth.authKind === "luna-access-token" && auth.token.source === "runner";
  }

  private requireAgentMatch(c: Context, type: ResourceType, agentId: string) {
    const requestedAgentId = c.req.query("agentId");
    if (requestedAgentId !== undefined && requestedAgentId !== agentId) {
      throw new AgentError(`${type}_not_found`, 404);
    }
  }

  listPredicate(c:Context,type:ResourceType){
    const auth=this.actor(c),agentId=c.req.query("agentId");
    if(!agentId)throw new AgentError("agent_scope_required",400);
    const options = {readHistory: auth.authKind === "dashboard-cookie"};
    const actorInfo = actorFor(auth,this.db,agentId,{includeDeleted: options.readHistory, allow: "member"});
    const policyOptions = this.policyOptions(actorInfo, agentId, options);
    const predicate=type==="session"?new SessionAccessPolicy(this.db).listPredicate(actorInfo.userId,agentId,policyOptions):new TaskAccessPolicy(this.db).listPredicate(actorInfo.userId,agentId,policyOptions);
    const shadowId=c.req.query("shadowId");
    if(shadowId)new AgentStore(this.db).requireScope(actorInfo.userId,{agentId,shadowId},policyOptions);
    let runnerId:string|undefined,runnerSession:string|undefined,routineShadowId:string|undefined;
    const routineScope = auth.authKind==="luna-access-token"&&auth.token.source==="runner"
      ? activeShadowRoutineScope(this.db, auth.token)
      : undefined;
    if(routineScope){
      if(routineScope.agentId!==agentId)throw new AgentError("scope_mismatch",403);
      if(routineScope.kind==="heartbeat")routineShadowId=routineScope.shadowId;
    }else if(auth.authKind==="luna-access-token"&&auth.token.source==="runner"&&type==="task"&&sessionRunner(auth.token)){
      runnerSession=sessionRunner(auth.token)!;
      const row=this.require(c,"session",runnerSession);
      if(row.agent_id!==agentId)throw new AgentError("scope_mismatch",403);
    }else if(auth.authKind==="luna-access-token"&&auth.token.source==="runner"){
      runnerId=type==="session"?auth.token.sessionId:auth.token.taskId;
      if(!runnerId)throw new AgentError("runner_resource_access_denied",403);
      const row=this.require(c,type,runnerId);
      if(row.agent_id!==agentId)throw new AgentError("scope_mismatch",403);
    }
    return and(predicate,shadowId?eq(type==="session"?sessions.shadow_id:tasks.shadow_id,shadowId):undefined,
      routineShadowId?eq(type==="session"?sessions.shadow_id:tasks.shadow_id,routineShadowId):undefined,
      runnerId?eq(type==="session"?sessions.id:tasks.id,runnerId):undefined,
      runnerSession?tasksOfSession(runnerSession):undefined);
  }
  private runnerMayRead(token:RunnerClaims,type:ResourceType,id:string):boolean{
    if(type==="session" && token.sessionId===id)return true;
    if(type==="task" && token.taskId===id)return true;
    const routineScope = activeShadowRoutineScope(this.db, token);
    if(routineScope){
      if(type==="session"){
        const row = this.db.select({agentId:sessions.agent_id,shadowId:sessions.shadow_id}).from(sessions).where(eq(sessions.id,id)).get();
        return Boolean(row && row.agentId===routineScope.agentId && (routineScope.kind==="consolidation" || row.shadowId===routineScope.shadowId));
      }
      const row = this.db.select({agentId:tasks.agent_id,shadowId:tasks.shadow_id}).from(tasks).where(eq(tasks.id,id)).get();
      return Boolean(row && row.agentId===routineScope.agentId && (routineScope.kind==="consolidation" || row.shadowId===routineScope.shadowId));
    }
    if(type==="session")return false;
    const session=sessionRunner(token);
    return session!==undefined && Boolean(this.db.select({id:tasks.id}).from(tasks).where(and(eq(tasks.id,id),tasksOfSession(session))).get());
  }
}
