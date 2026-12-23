import {and, asc, eq, inArray} from "drizzle-orm";
import {agentShadows, teams} from "@/data/schema";
import {resourceOwnerOf} from "@/agents/agent-store";
import {TeamAgentService} from "@/teams/team-agent-service";
import {createAgentContainerRoutes} from "./agent-containers";
import {createAgentTaskRoleRoutes} from "./agent-task-roles";
import {createShadowPlacementRoutes} from "./workers";
import {createShadowRootAccessRoutes} from "./shadow-root-access";
import { createAgentKnowledgeSourceRoutes } from "./agent-knowledge-source";
import {createAgentMemoryRoutes} from "./agent-memories";
import {createAgentLineageRoutes} from "./agent-lineages";
import {createAccountLinkRoutes} from "./account-links";
import {DEFAULT_SESSION_CONFIG} from "@/shared";
import {AgentLifecycleStore, type AgentLifecycleJob} from "@/agents/agent-lifecycle-store";
import { HTTPException } from "hono/http-exception";
import { Hono, type Context } from "hono";
import { z } from "zod";
import type { DrizzleDB } from "@/data";
import { AgentError, AgentStore } from "@/agents/agent-store";
import { AGENT_ADMIN_PERMISSION_CATALOG, AGENT_ADMIN_PERMISSION_IDS } from "@/agents/agent-admin-permissions";
import { loadDashboardUserRows } from "@/dashboard-api/user-display";
import { PlacementStore, WorkerStore } from "@/workers";
import { ShadowModelSelectionStore } from "@/agents/shadow-model-selection-store";
import { AuthorizationRuleStore } from "../policy/authorization-rule-store";
import { AgentSettingsStore, messageDefaults } from "@/agents/agent-settings-store";
import { PlatformSettingsStore } from "@/platform/platform-settings-store";
import { ChatListeningStore } from "@/sessions/chat-listening-store";
import { isGuardResponse, requireDashboardOnly } from "../auth/guards";
import { getKernel } from "./kernel";

const statusInput = z.object({status: z.enum(["active", "disabled", "deleted"])}).strict();
const nameInput = z.object({name: z.string().trim().min(1).max(100)}).strict();
const createInput = z.object({name: z.string().trim().min(1).max(100), teamId: z.string().min(1).max(128).nullable().optional()}).strict();
const moveInput = z.object({teamId: z.string().min(1).max(128).nullable(), purge: z.boolean().optional()}).strict();
const transferInput = z.object({accountId: z.string().min(1).max(128)}).strict();
const adminPermissionsInput = z.object({permissions: z.array(z.enum(AGENT_ADMIN_PERMISSION_IDS)).min(1)}).strict();
const modelSelectionInput = z.discriminatedUnion("mode",[
  z.object({mode:z.literal("inherit")}).strict(),
  z.object({mode:z.literal("fixed"),revisionId:z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)}).strict(),
]);
const cursorInput = z.object({createdAt: z.number().int().nonnegative(), id: z.string().min(1)}).strict();
const grantInput = z.object({subjectType: z.enum(["user", "group"]), subjectId: z.string().min(1),
  target: z.string().min(1).max(200), matchType: z.enum(["exact", "prefix"]),
  effect: z.enum(["allow", "deny"]), expiresAt: z.number().int().positive().optional()}).strict();

/** Agent self-service routes. Existing deployments must pass the offline-conversion startup gate. */
export function createPlatformAgentRoutes(db: DrizzleDB, resumeChannels?: (job: AgentLifecycleJob) => Promise<void>) {
  const store = new AgentStore(db);
  const actor = (c: Context) => {
    const auth = requireDashboardOnly(c);
    if (isGuardResponse(auth)) throw new Error("authenticated middleware required");
    return auth.account.id;
  };
  /**
   * The Agent as the signed-in account sees it: `access` is `owner` or `member` (a member of its team),
   * and `teamName` names its team. The owner's user is what acts and is recorded as the owner inside it.
   */
  const teamNames = (ids: readonly (string | null)[]) => {
    const wanted = [...new Set(ids.filter((id): id is string => Boolean(id)))];
    return new Map(wanted.length ? db.select({id: teams.id, name: teams.name}).from(teams).where(inArray(teams.id, wanted)).all().map(row => [row.id, row.name]) : []);
  };
  const view = (agent: ReturnType<AgentStore["get"]>, accountId: string, names = teamNames([agent.teamId])) => ({
    ...agent,
    ownerUserId: store.ownerUserId(agent.id),
    access: store.accessOf(accountId, agent.id) ?? (agent.ownerAccountId === accountId ? "owner" : "member"),
    permissions: store.permissionsOf(accountId, agent.id),
    teamName: agent.teamId ? names.get(agent.teamId) ?? null : null,
  });
  return new Hono()
    .route("/",createAgentMemoryRoutes(db))
    .route("/",createAgentLineageRoutes(db))
    .route("/",createAgentKnowledgeSourceRoutes(db))
    .route("/",createAccountLinkRoutes(db))
    .route("/",createAgentContainerRoutes(db))
    .route("/",createShadowPlacementRoutes(db))
    .route("/",createShadowRootAccessRoutes(db))
    .route("/",createAgentTaskRoleRoutes(db))
    .use("*", async (c, next) => {
      const auth = requireDashboardOnly(c);
      if (isGuardResponse(auth)) return auth;
      await next();
    })
    .onError((error, c) => {
      if (error instanceof HTTPException) return c.json({status: "error", code: "authorization_request_rejected", message: error.message}, error.status);
      if (error instanceof AgentError) return c.json({status: "error", code: error.code}, error.status);
      if (error instanceof z.ZodError || error instanceof SyntaxError) return c.json({status: "error", code: "invalid_request"}, 400);
      throw error;
    })
    .get("/", c => {
      const limit = z.coerce.number().int().min(1).max(100).parse(c.req.query("limit") ?? 50);
      const rawCursor = c.req.query("cursor");
      const cursor = rawCursor ? cursorInput.parse(JSON.parse(rawCursor)) : undefined;
      const accountId = actor(c);
      const agents = store.list(accountId, limit, cursor);
      const last = agents.at(-1);
      const names = teamNames(agents.map(agent => agent.teamId));
      return c.json({agents: agents.map(agent => view(agent, accountId, names)), nextCursor: agents.length === limit && last ? JSON.stringify({createdAt: last.createdAt, id: last.id}) : null});
    })
    .post("/", async c => {
      const accountId = actor(c);
      const agent = store.create(accountId, createInput.parse(await c.req.json()), c.req.header("Idempotency-Key") ?? "");
      return c.json({agent: view(agent, accountId)}, 201);
    })
    // Team members may open a team Agent; management stays with its owner and delegated admins.
    .get("/:agentId", c => {
      const accountId = actor(c);
      const {agent} = store.requireUsable(accountId, c.req.param("agentId"));
      return c.json({agent: view(agent, accountId), permissionCatalog: AGENT_ADMIN_PERMISSION_CATALOG});
    })
    .get("/:agentId/admins", c => {
      const accountId = actor(c), agentId = c.req.param("agentId");
      return c.json({admins: store.listAdmins(accountId, agentId), permissionCatalog: AGENT_ADMIN_PERMISSION_CATALOG});
    })
    .put("/:agentId/admins/:accountId", async c => {
      const {agentId, accountId: targetAccountId} = c.req.param();
      const input = adminPermissionsInput.parse(await c.req.json());
      const admin = store.setAdmin(actor(c), agentId, targetAccountId, input.permissions);
      return c.json({admin});
    })
    .delete("/:agentId/admins/:accountId", c => {
      const {agentId, accountId: targetAccountId} = c.req.param();
      store.removeAdmin(actor(c), agentId, targetAccountId);
      return c.json({status: "ok"});
    })
    .patch("/:agentId", async c => {
      const accountId = actor(c);
      const agent = store.rename(accountId, c.req.param("agentId"), nameInput.parse(await c.req.json()));
      return c.json({agent: view(agent, accountId)});
    })
    // Moves the Agent into a team or back to its owner; it then needs a model of its new library.
    .put("/:agentId/team", async c => {
      const accountId = actor(c);
      const input = moveInput.parse(await c.req.json());
      const agent = new TeamAgentService(db).move(accountId, c.req.param("agentId"), input.teamId, {purge: input.purge ?? false});
      return c.json({agent: view(agent, accountId)});
    })
    .put("/:agentId/owner", async c => {
      const accountId = actor(c);
      const agent = new TeamAgentService(db).transferOwner(accountId, c.req.param("agentId"), transferInput.parse(await c.req.json()).accountId);
      return c.json({agent: view(agent, accountId)});
    })
    .get("/:agentId/lifecycle/:jobId", c => {
      const job = new AgentLifecycleStore(db).getStatus(actor(c), c.req.param("agentId"), c.req.param("jobId"));
      return c.json({job});
    })
    .put("/:agentId/status", async c => {
      const input = statusInput.parse(await c.req.json());
      const job = new AgentLifecycleStore(db).request(actor(c), {agentId: c.req.param("agentId")}, input.status, c.req.header("Idempotency-Key") ?? "");
      if (job.targetStatus === "active") await resumeChannels?.(job);
      return c.json({job}, job.status === "pending" ? 202 : 200);
    })
    .put("/:agentId/shadows/:shadowId/status", async c => {
      const input = statusInput.parse(await c.req.json());
      const job = new AgentLifecycleStore(db).request(actor(c), {agentId: c.req.param("agentId"), shadowId: c.req.param("shadowId")}, input.status, c.req.header("Idempotency-Key") ?? "");
      if (job.targetStatus === "active") await resumeChannels?.(job);
      return c.json({job}, job.status === "pending" ? 202 : 200);
    })
    .patch("/:agentId/shadows/:shadowId", async c => {
      const {agentId, shadowId} = c.req.param();
      // An empty name makes a bot-bound Shadow follow its bot's name again.
      const shadow = store.renameShadow(actor(c), {agentId, shadowId}, z.object({name: z.string().trim().max(100)}).strict().parse(await c.req.json()));
      return c.json({shadow});
    })
    // `messageDefaults` and `proactivityDefaults` are what settings the Agent leaves unset follow.
    .get("/:agentId/settings", c => c.json({
      settings: new AgentSettingsStore(db).read(actor(c), c.req.param("agentId")),
      messageDefaults: messageDefaults(DEFAULT_SESSION_CONFIG),
      proactivityDefaults: new PlatformSettingsStore(db).get().proactivity,
    }))
    .put("/:agentId/settings", async c => {
      const accountId = actor(c);
      const agentId = c.req.param("agentId");
      const saved = new AgentSettingsStore(db).save(accountId, agentId, await c.req.json(), DEFAULT_SESSION_CONFIG);
      // Best-effort live push of updated PTY idle timeout to online assigned Workers.
      void (async () => {
        try {
          const gateway = getKernel().executionRuntime?.gateway;
          if (!gateway) return;
          const assigned = new Set([
            ...new WorkerStore(db).allowedFor(resourceOwnerOf(store.get(agentId)), { includePaused: true }),
            ...new PlacementStore(db).agentWorkerIds(agentId),
          ]);
          const idleTimeoutMs = saved.pty.idleTimeoutMinutes * 60_000;
          const idleStopMs = saved.container.idleStopMinutes * 60_000;
          const online = gateway.list().filter(w => assigned.has(w.workerId) && w.connected && !w.revoked);
          await Promise.all(online.flatMap(w => [
            gateway.scheduler.workers.client(w.workerId)
              .call("POST", "/v1/pty-sessions/idle-timeout", { agentId, idleTimeoutMs }, AbortSignal.timeout(3000))
              .catch(() => {}),
            gateway.scheduler.workers.client(w.workerId)
              .call("POST", "/v1/containers/idle-stop", { agentId, idleStopMs }, AbortSignal.timeout(3000))
              .catch(() => {}),
          ]));
        } catch { /* runtime detached or uninitialized in standalone unit tests */ }
      })();
      return c.json({
        settings: saved,
        messageDefaults: messageDefaults(DEFAULT_SESSION_CONFIG),
        proactivityDefaults: new PlatformSettingsStore(db).get().proactivity,
      });
    })
    // Listening for the group chat of one session, on its Dashboard page; `listening: null` when the session has no group chat.
    .get("/:agentId/sessions/:sessionId/listening", c => {
      const {agentId, sessionId} = c.req.param();
      store.requirePermission(actor(c), agentId, "settings");
      return c.json({listening: new ChatListeningStore(db).forSession(agentId, sessionId)?.listening ?? null});
    })
    .put("/:agentId/sessions/:sessionId/listening", async c => {
      const {agentId, sessionId} = c.req.param();
      store.requirePermission(actor(c), agentId, "settings");
      const {enabled} = z.object({enabled: z.boolean()}).strict().parse(await c.req.json());
      const listening = new ChatListeningStore(db);
      const chat = listening.forSession(agentId, sessionId);
      if (!chat) throw new AgentError("chat_not_found", 404);
      listening.set(chat.shadowId, chat.chatId, enabled, store.ownerUserId(agentId));
      return c.json({listening: enabled});
    })
    .get("/:agentId/shadows/:shadowId/model-selection",c=>c.json({selection:new ShadowModelSelectionStore(db).read(actor(c),c.req.param())}))
    .put("/:agentId/shadows/:shadowId/model-selection",async c=>{
      const selection=new ShadowModelSelectionStore(db).save(actor(c),c.req.param(),modelSelectionInput.parse(await c.req.json()));
      return c.json({selection});
    })
    .get("/:agentId/shadows", c => {
      const accountId = actor(c), agentId = c.req.param("agentId");
      const shadowUsers = new Map(loadDashboardUserRows(db, agentId).map(user => [user.id, user]));
      if (store.accessOf(accountId, agentId) === "member") {
        // Team members pick a Shadow to talk to; placement and model choices stay with the owner.
        return c.json({shadows: db.select().from(agentShadows).where(and(eq(agentShadows.agentId, agentId), eq(agentShadows.status, "active")))
          .orderBy(asc(agentShadows.createdAt), asc(agentShadows.id)).all()
          .map(shadow => ({id: shadow.id, agentId: shadow.agentId, name: shadow.name, status: shadow.status, replyUserId: shadow.replyUserId,
            createdAt: shadow.createdAt, updatedAt: shadow.updatedAt, avatarUrl: shadowUsers.get(shadow.replyUserId)?.avatarUrl ?? null,
            placement: null, modelSelection: null}))});
      }
      const placements = new PlacementStore(db);
      return c.json({shadows: store.listShadows(accountId, agentId).map(shadow => ({
        ...shadow,
        avatarUrl: shadowUsers.get(shadow.replyUserId)?.avatarUrl ?? null,
        placement: placements.openForShadow(shadow.id) ?? null,
        modelSelection: new ShadowModelSelectionStore(db).view({agentId:shadow.agentId,shadowId:shadow.id}),
      }))});
    })
    .post("/:agentId/shadows", async c => {
      const shadow = store.createShadow(actor(c), c.req.param("agentId"), nameInput.parse(await c.req.json()), c.req.header("Idempotency-Key") ?? "");
      return c.json({shadow}, 201);
    })
    .get("/:agentId/authorization-rules", c => {
      const agentId = c.req.param("agentId");
      store.requirePermission(actor(c), agentId, "channels_access");
      return c.json({grants: new AuthorizationRuleStore(db, {kind: "agent", agentId}).listGrants()});
    })
    .post("/:agentId/authorization-rules", async c => {
      const agentId = c.req.param("agentId");
      store.requirePermission(actor(c), agentId, "channels_access");
      const input = grantInput.parse(await c.req.json());
      if (input.target === "system.admin" || input.target.startsWith("system.")) throw new AgentError("platform_operation_requires_platform_scope", 403);
      const {expiresAt, ...rule} = input;
      const grant = new AuthorizationRuleStore(db, {kind: "agent", agentId}).addGrant({...rule, ...(expiresAt === undefined ? {} : {expiresAt})});
      return c.json({grant}, 201);
    })
    .delete("/:agentId/authorization-rules/:ruleId", c => {
      const agentId = c.req.param("agentId");
      store.requirePermission(actor(c), agentId, "channels_access");
      const grant = new AuthorizationRuleStore(db, {kind: "agent", agentId}).deleteGrant(c.req.param("ruleId"));
      if (!grant) throw new AgentError("authorization_rule_not_found", 404);
      return c.json({grant});
    });
}
