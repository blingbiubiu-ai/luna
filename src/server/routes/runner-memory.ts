import {Hono} from "hono";
import {inArray} from "drizzle-orm";
import {z} from "zod";
import type {DrizzleDB} from "@/data";
import {LINEAGE_CONTRIBUTION_KINDS, LINEAGE_MEMORY_TYPES, MEMORY_CORE_SCOPES, MEMORY_TYPES, users} from "@/data/schema";
import {AgentError, AgentStore} from "@/agents/agent-store";
import {memoryAccess} from "@/agents/agent-memory-access";
import {memoryOriginOfTrigger} from "@/agents/agent-memory-maintenance";
import {selfRoutineKindOfTrigger} from "@/agents/self-routines";
import {AgentMemoryStore, MemoryConflictError, MemoryDuplicateError, MemoryTypeFactsError, memorySummary, type MemoryRecord, MEMORY_BODY_LIMIT, MEMORY_REASON_LIMIT, memorySources} from "@/agents/agent-memory-store";
import {LineageMemoryStore, MAX_ANCESTOR_LOOKUP_DEPTH} from "@/agents/lineage-memory-store";
import {InvocationService} from "@/runners/invocation-service";
import type {LunaAccessTokenClaims} from "../auth/access-token-service";
import {GatewayError} from "../gateway-error";
import {getKernel} from "./kernel";

const type = z.enum(MEMORY_TYPES);
const fields = {
  type, title: z.string(), description: z.string(), body: z.string(),
  subjectId: z.string().min(1).max(128).nullable().optional(),
  visibility: z.enum(["agent", "shadow"]).optional(),
  core: z.boolean().optional(),
  coreScopes: z.array(z.enum(MEMORY_CORE_SCOPES)).nullable().optional(),
  expiresAt: z.number().int().positive().nullable().optional(),
  occurredAt: z.number().int().positive().nullable().optional(),
};
const reasonField = z.string().max(1000).optional();
const replaceField = z.array(z.object({old: z.string().min(1), new: z.string()}).strict()).min(1).max(50).optional();
const time = z.coerce.number().int().positive();
const addBody = z.object({...fields, force: z.boolean().optional()}).strict();
const updateBody = z.object(fields).partial().extend({expectedRevision: z.number().int().positive(), reason: reasonField, replace: replaceField}).strict()
  .refine(value => value.body === undefined || value.replace === undefined, {message: "Use either body or replace, not both."});
const revision = z.coerce.number().int().positive();
const contributeBody = z.object({
  kind: z.enum(LINEAGE_CONTRIBUTION_KINDS).default("add"),
  target: z.enum(["own", "upstream"]).optional(),
  targetLineageMemoryId: z.string().min(1).max(128).nullable().optional(),
  sourceLocalMemoryId: z.string().min(1).max(128).nullable().optional(),
  type: z.enum(LINEAGE_MEMORY_TYPES),
  title: z.string(),
  description: z.string(),
  body: z.string(),
  rationale: z.string().max(500).optional(),
  batchId: z.string().min(1).max(128).optional(),
}).strict();
/** A Runner says why it changes an entry, so the owner can follow its history; adding needs none, the entry is its own reason. */
const requireReason = (reason: string | undefined) => {
  if (!reason?.trim()) throw new GatewayError("memory_reason_required",
    `Say in one line why you make this change with --reason "...", e.g. "the user moved the launch to 2026-12-05" or "duplicate of <id>, merged into it" (at most ${MEMORY_REASON_LIMIT} characters).`, 400);
  return reason;
};

/** Agent memory for the active invocation. Scope and write authority come from the Runner token only. */
export function createRunnerMemoryRoutes(options: {db?: DrizzleDB} = {}) {
  const db = () => options.db ?? getKernel().database.db;
  const access = (claims: LunaAccessTokenClaims | undefined) => {
    if (claims?.source !== "runner" || !claims.runnerKind) throw new GatewayError("runner_required", "A Runner token is required", 403);
    const {invocation, snapshot} = new InvocationService(db()).requireActive(claims, claims.runnerKind);
    // A Service-queued turn carries its command id as the trigger of a Main turn.
    const trigger = snapshot.kind === "main" && snapshot.input.input.type === "session_trigger" ? snapshot.input.input.triggerId : undefined;
    const originKind = trigger ? memoryOriginOfTrigger(db(), trigger) : "inline";
    return {
      ...memoryAccess(
        db(),
        invocation,
        originKind,
        trigger ? selfRoutineKindOfTrigger(db(), trigger) : undefined,
      ),
      originKind,
    };
  };
  /** Summaries name who said it and when, so the reader can weigh the source. */
  const summaries = (rows: readonly MemoryRecord[]) => {
    const ids = [...new Set(rows.flatMap(row => row.originUserId ? [row.originUserId] : []))];
    const names = new Map(ids.length ? db().select({id: users.id, name: users.displayName}).from(users).where(inArray(users.id, ids)).all().map(user => [user.id, user.name]) : []);
    return rows.map(row => ({...memorySummary(row), originUserName: row.originUserId ? names.get(row.originUserId) ?? null : null}));
  };
  const detail = (row: MemoryRecord) => ({...summaries([row])[0]!, body: row.body});
  return new Hono<{Variables: {lunaAccessTokenClaims: LunaAccessTokenClaims | undefined}}>()
    .onError((error, c) => {
      if (error instanceof MemoryConflictError) return c.json({error: error.code, currentRevision: error.currentRevision}, 409);
      if (error instanceof MemoryDuplicateError) return c.json({error: error.code, candidates: summaries(error.candidates),
        message: "An existing entry already says this. Update a candidate with `luna memory update`, or repeat with --force if this is a different fact."}, 409);
      if (error instanceof MemoryTypeFactsError) return c.json({error: error.code, message: error.hint}, 400);
      if (error instanceof AgentError) {
        const message = error.code === "invalid_memory_body"
          ? `The body must be non-empty and at most ${MEMORY_BODY_LIMIT} bytes. Keep the current conclusion and drop what no longer matters, or split a separate question into its own entry.`
          : error.code === "memory_replace_not_found"
            ? "--replace-old was not found in the current body. Read the full body with `luna memory get <id>` first."
            : error.code === "memory_replace_ambiguous"
              ? "--replace-old matched more than once in the current body. Include surrounding text so it matches once."
              : error.code === "ambiguous_lineage_target"
                ? "This Agent has both its own shared memory pool and an upstream subscription. Specify --to own (submit to own shared pool) or --to upstream (submit to subscribed upstream pool)."
                : undefined;
        return c.json({error: error.code, ...(message ? {message} : {})}, error.status);
      }
      if (error instanceof GatewayError) return c.json({error: error.code, message: error.message}, error.status as 400);
      if (error instanceof z.ZodError) return c.json({error: "invalid_request", details: error.issues}, 400);
      throw error;
    })
    .get("/memory", c => {
      const query = z.object({type: type.optional(), limit: z.coerce.number().int().min(1).max(200).default(150)}).parse(c.req.query());
      const {entries, omitted} = new AgentMemoryStore(db()).index(access(c.get("lunaAccessTokenClaims")).viewer, query);
      return c.json({memories: summaries(entries), omitted});
    })
    .get("/memory/timeline", c => {
      const query = z.object({since: time.optional(), until: time.optional(), shadow: z.string().min(1).optional(), with: z.string().min(1).optional(),
        archived: z.enum(["true", "false"]).optional(), limit: z.coerce.number().int().min(1).max(100).default(30)}).parse(c.req.query());
      const rows = new AgentMemoryStore(db()).timeline(access(c.get("lunaAccessTokenClaims")).viewer,
        {since: query.since, until: query.until, shadowId: query.shadow, withUserId: query.with, limit: query.limit, archived: query.archived === "true"});
      return c.json({episodes: summaries(rows)});
    })
    .get("/memory/lineage", c => {
      const {viewer} = access(c.get("lunaAccessTokenClaims"));
      const chain = new LineageMemoryStore(db()).resolveLineageChain(viewer.agentId);
      return c.json({
        ownLineage: chain.ownLineage ? {id: chain.ownLineage.id, name: chain.ownLineage.name, allowAncestorLookup: chain.ownLineage.allowAncestorLookup} : null,
        ancestors: chain.ancestors.map(a => ({
          lineageId: a.lineage.id,
          name: a.lineage.name,
          sourceAgentName: a.sourceAgentName,
          depth: a.depth,
          intakeGuidelines: a.depth === 1 ? a.lineage.intakeGuidelines : undefined,
        })),
      });
    })
    .post("/memory/contribute", async c => {
      const {viewer, writer} = access(c.get("lunaAccessTokenClaims"));
      const author = writer();
      if (!author.trusted) throw new AgentError("memory_write_forbidden", 403);
      const input = contributeBody.parse(await c.req.json().catch(() => null));
      const agent = new AgentStore(db()).get(viewer.agentId);
      const contribution = new LineageMemoryStore(db()).createContribution({
        sourceAgentId: viewer.agentId,
        sourceOwnerAccountId: agent.ownerAccountId,
        sourceLocalMemoryId: input.sourceLocalMemoryId ?? null,
        originKind: author.kind === "consolidation" ? "consolidation" : "manual_chat",
        batchId: input.batchId ?? null,
        target: input.target,
        kind: input.kind,
        targetLineageMemoryId: input.targetLineageMemoryId ?? null,
        proposedType: input.type,
        proposedTitle: input.title,
        proposedDescription: input.description,
        proposedBody: input.body,
        rationale: input.rationale ?? "",
      });
      return c.json({contribution}, 201);
    })
    .get("/memory/search", c => {
      const query = z.object({
        q: z.string().max(200),
        type: type.optional(),
        subject: z.string().optional(),
        archived: z.enum(["true", "false"]).optional(),
        ancestors: z.enum(["true", "false"]).optional(),
        maxDepth: z.coerce.number().int().min(1).max(MAX_ANCESTOR_LOOKUP_DEPTH).optional(),
        limit: z.coerce.number().int().min(1).max(50).default(10),
      }).parse(c.req.query());
      const {viewer} = access(c.get("lunaAccessTokenClaims"));
      const rows = new AgentMemoryStore(db()).search(viewer, query.q,
        {limit: query.limit, archived: query.archived === "true", ...(query.type ? {type: query.type} : {}), ...(query.subject ? {subjectId: query.subject} : {})});
      const includeLineage = query.archived !== "true" && !query.subject
        && (!query.type || (LINEAGE_MEMORY_TYPES as readonly string[]).includes(query.type));
      const lineageRows = includeLineage
        ? new LineageMemoryStore(db()).searchForAgent(viewer.agentId, query.q, {
            ...(query.type ? {type: query.type as typeof LINEAGE_MEMORY_TYPES[number]} : {}),
            includeAncestors: query.ancestors === "true",
            ...(query.maxDepth !== undefined ? {maxDepth: query.maxDepth} : {}),
            limit: query.limit,
          })
        : [];
      return c.json({
        memories: summaries(rows),
        lineageMemories: lineageRows.map(entry => ({
          id: entry.memory.id,
          type: entry.memory.type,
          title: entry.memory.title,
          description: entry.memory.description,
          revision: entry.memory.revision,
          updatedAt: entry.memory.updatedAt,
          lineageId: entry.memory.lineageId,
          lineageName: entry.lineageName,
          depth: entry.depth,
          readOnly: true,
        })),
      });
    })
    .get("/memory/:id", c => {
      const {viewer, originKind} = access(c.get("lunaAccessTokenClaims"));
      const memoryId = c.req.param("id");
      if (memoryId.startsWith("lmem_")) {
        const entry = new LineageMemoryStore(db()).requireReadableMemory(viewer.agentId, memoryId, true);
        return c.json({
          memory: {
            id: entry.memory.id,
            type: entry.memory.type,
            title: entry.memory.title,
            description: entry.memory.description,
            body: entry.memory.body,
            revision: entry.memory.revision,
            updatedAt: entry.memory.updatedAt,
            lineageId: entry.memory.lineageId,
            lineageName: entry.lineageName,
            depth: entry.depth,
            readOnly: true,
          },
        });
      }
      // Only normal work/chat turns strengthen memory; maintenance turns (reflection/consolidation) read bodies to audit without amplifying useCount.
      const row = new AgentMemoryStore(db()).use(viewer, memoryId, Date.now(), {strengthen: originKind === "inline"});
      // Where each change was made, so the Runner can read the conversation around it.
      const sources = memorySources(db(), row.id).map(({nextEntryId, ...source}) => ({...source, at: new Date(source.at).toISOString(),
        read: `luna sessions timeline --session session:${source.sessionId}${nextEntryId ? ` --before-entry-id ${nextEntryId}` : ""} --limit 20`}));
      return c.json({memory: {...detail(row), sources}});
    })
    .post("/memory", async c => {
      const {viewer, writer} = access(c.get("lunaAccessTokenClaims"));
      const author = writer();
      const {force, ...input} = addBody.parse(await c.req.json().catch(() => null));
      return c.json({memory: detail(new AgentMemoryStore(db()).add(author, input, {duplicatesFor: viewer, force,
        // Who took part in an episode comes from the invocation: its actor and everyone who spoke in its session.
        participants: viewer.all ? [author.userId].filter((id): id is string => id !== null) : viewer.participants}))}, 201);
    })
    .put("/memory/:id", async c => {
      const {viewer, writer} = access(c.get("lunaAccessTokenClaims"));
      const author = writer();
      const {reason, ...input} = updateBody.parse(await c.req.json().catch(() => null));
      // Whoever took part in this conversation also took part in an episode it extends.
      return c.json({memory: detail(new AgentMemoryStore(db()).update({...author, reason: requireReason(reason)}, viewer, c.req.param("id"), input, {participants: viewer.all ? [] : viewer.participants}))});
    })
    .post("/memory/:id/restore", async c => {
      const {viewer, writer} = access(c.get("lunaAccessTokenClaims"));
      const author = writer();
      const input = z.object({expectedRevision: z.number().int().positive(), reason: reasonField}).strict().parse(await c.req.json().catch(() => null));
      return c.json({memory: detail(new AgentMemoryStore(db()).restore({...author, reason: requireReason(input.reason)}, viewer, c.req.param("id"), input.expectedRevision))});
    })
    .delete("/memory/:id", c => {
      const {viewer, writer} = access(c.get("lunaAccessTokenClaims"));
      const author = writer();
      const query = z.object({expectedRevision: revision, supersededBy: z.string().min(1).optional(), reason: reasonField}).parse(c.req.query());
      const row = new AgentMemoryStore(db()).remove({...author, reason: requireReason(query.reason)}, viewer, c.req.param("id"), query.expectedRevision, query.supersededBy);
      return c.json({memory: {id: row.id, status: row.status, revision: row.revision}});
    });
}
