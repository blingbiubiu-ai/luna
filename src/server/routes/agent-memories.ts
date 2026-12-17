import {Hono, type Context} from "hono";
import {HTTPException} from "hono/http-exception";
import {inArray} from "drizzle-orm";
import {z} from "zod";
import type {DrizzleDB} from "@/data";
import {agentShadows, channelSurfaces, MEMORY_CORE_SCOPES, MEMORY_ORIGIN_KINDS, MEMORY_STATUSES, MEMORY_TYPES, users} from "@/data/schema";
import {PlatformSettingsStore} from "@/platform/platform-settings-store";
import {AgentError, AgentStore} from "@/agents/agent-store";
import {AgentMemoryStore, MemoryConflictError, type MemoryRecord, type MemoryViewer, type MemoryWriter, MemoryTypeFactsError} from "@/agents/agent-memory-store";
import {isGuardResponse, requireDashboardOnly} from "../auth/guards";

const fields = {
  type: z.enum(MEMORY_TYPES), title: z.string(), description: z.string(), body: z.string(),
  subjectId: z.string().min(1).max(128).nullable().optional(),
  visibility: z.enum(["agent", "shadow"]).optional(),
  core: z.boolean().optional(),
  coreScopes: z.array(z.enum(MEMORY_CORE_SCOPES)).nullable().optional(),
  expiresAt: z.number().int().positive().nullable().optional(),
};
const listQuery = z.object({
  status: z.enum(MEMORY_STATUSES).optional(), type: z.enum(MEMORY_TYPES).optional(), excludeType: z.enum(MEMORY_TYPES).optional(),
  originKind: z.enum(MEMORY_ORIGIN_KINDS).optional(),
  originShadowId: z.string().min(1).optional(), core: z.enum(["true", "false"]).optional(), trusted: z.enum(["true", "false"]).optional(), query: z.string().max(200).optional(),
  sort: z.enum(["updatedAt", "createdAt"]).optional(), limit: z.coerce.number().int().min(1).max(200).default(50), offset: z.coerce.number().int().min(0).default(0),
});
/** `shadowId` names the Shadow a new persona or shadow-private entry belongs to. */
const addBody = z.object({...fields, shadowId: z.string().min(1).max(128).nullable().optional()}).strict();
const revision = z.number().int().positive();
/** The owner may say why; a revert without one records which revision it went back to. */
const reason = z.string().max(1000).optional();
const replaceField = z.array(z.object({old: z.string().min(1), new: z.string()}).strict()).min(1).max(50).optional();
const updateBody = z.object(fields).partial().extend({expectedRevision: revision, reason, replace: replaceField, shadowId: z.string().min(1).max(128).nullable().optional()}).strict()
  .refine(value => value.body === undefined || value.replace === undefined, {message: "Use either body or replace, not both."});
const revertBody = z.object({revision, expectedRevision: revision, reason}).strict();

/** Mounted under /api/agents. The Agent owner reviews, corrects and restores every memory entry. */
export function createAgentMemoryRoutes(db: DrizzleDB) {
  const store = new AgentMemoryStore(db);
  /** Owner edits are trusted and are not tied to a Shadow or session. */
  const owner = (c: Context): {viewer: MemoryViewer; writer: MemoryWriter} => {
    const auth = requireDashboardOnly(c);
    if (isGuardResponse(auth)) throw new HTTPException(auth.status as 401 | 403, {res: auth});
    const agentId = c.req.param("agentId")!;
    const agents = new AgentStore(db);
    agents.requirePermission(auth.account.id, agentId, "memory");
    const userId = agents.ownerUserId(agentId);
    agents.requireAccess(userId, agentId);
    return {viewer: {agentId, all: true}, writer: {agentId, kind: "owner", trusted: true, owner: true, userId, shadowId: null}};
  };
  /** Adds the names the audit view shows instead of raw ids. */
  const named = (rows: readonly MemoryRecord[]) => {
    const userIds = [...new Set(rows.flatMap(row => [row.originUserId, row.type === "person" ? row.subjectId : null]).filter((id): id is string => id !== null))];
    const chatIds = [...new Set(rows.flatMap(row => row.type === "chat" && row.subjectId ? [row.subjectId] : []))];
    const shadowIds = [...new Set(rows.flatMap(row => row.originShadowId ? [row.originShadowId] : []))];
    const userNames = new Map(userIds.length ? db.select({id: users.id, name: users.displayName}).from(users).where(inArray(users.id, userIds)).all().map(row => [row.id, row.name]) : []);
    const chatNames = new Map(chatIds.length ? db.select({id: channelSurfaces.externalId, name: channelSurfaces.displayName}).from(channelSurfaces)
      .where(inArray(channelSurfaces.externalId, chatIds)).all().flatMap(row => row.name ? [[row.id, row.name] as const] : []) : []);
    const shadowNames = new Map(shadowIds.length ? db.select({id: agentShadows.id, name: agentShadows.name}).from(agentShadows).where(inArray(agentShadows.id, shadowIds)).all().map(row => [row.id, row.name]) : []);
    return rows.map(row => ({
      ...row,
      originUserName: row.originUserId ? userNames.get(row.originUserId) ?? null : null,
      subjectName: !row.subjectId ? null : (row.type === "chat" ? chatNames : userNames).get(row.subjectId) ?? null,
      originShadowName: row.originShadowId ? shadowNames.get(row.originShadowId) ?? null : null,
    }));
  };
  return new Hono().use("/:agentId/memories", async (c, next) => {
    const auth = requireDashboardOnly(c); if (isGuardResponse(auth)) return auth; await next();
  }).use("/:agentId/memories/*", async (c, next) => {
    const auth = requireDashboardOnly(c); if (isGuardResponse(auth)) return auth; await next();
  }).onError((error, c) => {
    if (error instanceof MemoryConflictError) return c.json({status: "error", code: error.code, currentRevision: error.currentRevision}, 409);
    if (error instanceof MemoryTypeFactsError) return c.json({status: "error", code: error.code, message: error.hint}, 400);
    if (error instanceof AgentError) return c.json({status: "error", code: error.code}, error.status);
    if (error instanceof z.ZodError || error instanceof SyntaxError) return c.json({status: "error", code: "invalid_request"}, 400);
    if (error instanceof HTTPException) return error.getResponse();
    throw error;
  })
    .get("/:agentId/memories", c => {
      const {viewer} = owner(c);
      const {core, trusted, ...filters} = listQuery.parse(c.req.query());
      const flag = (value: string | undefined) => value === undefined ? undefined : value === "true";
      const {entries, total} = store.page(viewer.agentId, {...filters, core: flag(core), trusted: flag(trusted)});
      const {personaByShadow, ...stats} = store.counts(viewer.agentId);
      const memorySettings = new PlatformSettingsStore(db).get().memory;
      return c.json({
        memories: named(entries), total, stats,
        core: {used: store.coreUsed(viewer.agentId, null), limit: memorySettings.coreLimit, shadowLimit: memorySettings.shadowCoreLimit},
        persona: {limit: memorySettings.personaLimit, byShadow: personaByShadow},
      });
    })
    .post("/:agentId/memories/:id/restore", async c => {
      const {viewer, writer} = owner(c);
      const input = z.object({expectedRevision: revision}).strict().parse(await c.req.json());
      return c.json({memory: named([store.restore(writer, viewer, c.req.param("id"), input.expectedRevision)])[0]});
    })
    .post("/:agentId/memories/:id/confirm", async c => {
      const {viewer, writer} = owner(c);
      const input = z.object({expectedRevision: revision}).strict().parse(await c.req.json());
      return c.json({memory: named([store.confirm(writer, viewer, c.req.param("id"), input.expectedRevision)])[0]});
    })
    .get("/:agentId/memories/:id/history", c => { const {viewer} = owner(c); return c.json({revisions: store.history(viewer.agentId, c.req.param("id"))}); })
    .post("/:agentId/memories", async c => {
      const {writer} = owner(c);
      const {shadowId, ...input} = addBody.parse(await c.req.json());
      const resolveShadow = (code: string) => {
        const shadow = shadowId ? new AgentStore(db).shadow(shadowId) : undefined;
        if (!shadow || shadow.agentId !== writer.agentId || shadow.status === "deleted") throw new AgentError(code, 400);
        return shadow;
      };
      if (input.type === "persona") {
        const shadow = resolveShadow("invalid_memory_persona");
        return c.json({memory: named([store.add({...writer, shadowId: shadow.id}, input)])[0]}, 201);
      }
      if (input.visibility === "shadow") {
        const shadow = resolveShadow("invalid_memory_visibility");
        return c.json({memory: named([store.add({...writer, shadowId: shadow.id}, input)])[0]}, 201);
      }
      return c.json({memory: named([store.add(writer, input)])[0]}, 201);
    })
    .put("/:agentId/memories/:id", async c => {
      const {viewer, writer} = owner(c);
      const {reason, shadowId, ...input} = updateBody.parse(await c.req.json());
      let originShadowId: string | undefined;
      if (shadowId !== undefined && shadowId !== null) {
        const shadow = new AgentStore(db).shadow(shadowId);
        if (!shadow || shadow.agentId !== writer.agentId || shadow.status === "deleted") throw new AgentError("invalid_memory_visibility", 400);
        originShadowId = shadow.id;
      }
      return c.json({memory: named([store.update({...writer, reason}, viewer, c.req.param("id"), {...input, ...(originShadowId !== undefined ? {originShadowId} : {})})])[0]});
    })
    .delete("/:agentId/memories/:id", c => {
      const {viewer, writer} = owner(c);
      const expectedRevision = z.coerce.number().int().positive().parse(c.req.query("expectedRevision"));
      return c.json({memory: named([store.remove({...writer, reason: reason.parse(c.req.query("reason"))}, viewer, c.req.param("id"), expectedRevision)])[0]});
    })
    .post("/:agentId/memories/:id/revert", async c => {
      const {writer} = owner(c);
      const input = revertBody.parse(await c.req.json());
      return c.json({memory: named([store.revert({...writer, reason: input.reason}, c.req.param("id"), input.revision, input.expectedRevision)])[0]});
    });
}
