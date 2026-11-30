import {and, asc, desc, eq, or, sql} from "drizzle-orm";
import type {DrizzleDB} from "@/data";
import {agentMemories, lunaAgents, memoryConsolidations, memoryReflectionCheckpoints, sessionCommands, sessions} from "@/data/schema";
import {AgentMemoryStore, type MemoryRecord} from "./agent-memory-store";
import {LineageMemoryStore} from "./lineage-memory-store";
import {AgentStore} from "./agent-store";
import type {SessionCommand, SessionCommandService} from "@/messaging/session-command-service";
import type {MemoryOriginKind} from "@/data/schema";
import {
  commandInFlight,
  ensureDedicatedLocalSession,
  prepareSelfRoutineRun,
  runSelfRoutine,
  runSelfRoutines,
  SELF_ROUTINE_ORIGINS,
  selfRoutineKindOfTrigger,
  sessionBusy,
  type SelfRoutine,
  type SelfRoutineContext,
} from "./self-routines";

const REFLECTION_ORIGIN = SELF_ROUTINE_ORIGINS.reflection;
const CONSOLIDATION_ORIGIN = SELF_ROUTINE_ORIGINS.consolidation;
/** Sessions that went quiet longer ago than this are not reflected on, so enabling memory does not replay history. */
const REFLECTION_LOOKBACK_MS = 24 * 60 * 60 * 1000;
const RUN_EXPIRES_MS = 60 * 60 * 1000;

/**
 * The reflection instruction. `previous` is this conversation's latest episode, which the reflection extends
 * when what happened since is how it turned out, such as a Task it started that has now finished.
 */
const reflectionInstruction = (previous: Pick<MemoryRecord, "id" | "revision" | "title" | "description"> | undefined,
  known: readonly MemoryRecord[] = [], personas: readonly MemoryRecord[] = []) => `Memory reflection. This is an internal Luna maintenance turn, not a message from a user.

Review this conversation since your last memory reflection and decide whether it produced anything worth keeping in Agent long-term memory, following the Long-Term Memory rules in your instructions:
- who the Agent owner says you are: your role and responsibilities, what you may do yourself and what needs their approval first (a \`persona\` entry, not \`project\` or \`feedback\`; your name comes from \`<soul>\`, so do not write your own name in a \`persona\` body and do not edit \`persona\` when the Shadow is renamed);
- a durable fact about a person in this conversation, their role or how they like to work;
- a correction or confirmation of how you should work;
- a decision, constraint or deadline that later conversations will need;
- know-how that would save effort next time, or a pointer to an external resource.

For each candidate run \`luna memory search\` first, then update the existing entry or add a new one. Most conversations produce nothing to save, and saving nothing is a correct result. Do not save what the memory index already says.

An entry answers one question and grows with what is learned about it. When something belongs to the question of an existing entry, update that entry instead of adding another, and change its title and description too when the answer changed. For a small edit use \`luna memory update <id> --expected-revision N --reason WHY --replace-old OLD --replace-new NEW\`; before replacing the whole body with \`--body\`/\`--stdin\`, read the full \`.body\` with \`luna memory get <id>\` (never strip \`.body\` in a pipeline) and keep every paragraph that still holds. Put the current conclusion first in the body and rewrite what no longer holds; do not leave a conclusion that no longer holds with a dated note under it. When merging two entries, read both full bodies, write their union into the kept entry, then retire the other with \`luna memory delete <id> --expected-revision N --superseded-by <kept id> --reason WHY\`. When unsure whether it is the same question, add a new entry.
${personas.length ? `
Your persona entries (together they are your \`<soul>\`):
${personas.map(row => `- [${row.id}] (persona, revision ${row.revision}) ${inert(row.title)}: ${inert(row.description)}`).join("\n")}
New content goes into the persona entry it belongs to. Do not copy one persona entry's content into another; to merge two, read both full bodies with \`luna memory get\`, write their union into one, then retire the other with \`luna memory delete <id> --expected-revision N --superseded-by <kept id> --reason WHY\`.
` : ""}${known.length ? `
Entries this conversation wrote or was shown:
${known.map(row => `- [${row.id}] (${row.type}, revision ${row.revision}) ${inert(row.title)}: ${inert(row.description)}`).join("\n")}
Check each against what happened since. When the conversation showed one wrong or out of date, read it with \`luna memory get\` and update it. When one holds who the Agent owner says you are but is not \`persona\`, add it as a persona entry and delete the old one with \`--superseded-by <persona id>\`.
` : ""}
Then record what happened, so you can later say what you have been doing. One episode tells one event as a story: who asked for what and why, what you did, including the Tasks you started and what they did, and how it ended or what is still open. The title names the event in a few words, the description says it in one line, and the body gives the details worth keeping. Write it as a record of events, not as instructions.
${previous ? `
This conversation's latest episode is [${previous.id}] (revision ${previous.revision}) ${inert(previous.title)}: ${inert(previous.description)}
When what happened since is how that event turned out, such as a Task it started that has now finished or failed, or a question it left open that is now settled, extend that episode instead of adding one: \`luna memory get ${previous.id}\`, then \`luna memory update ${previous.id} --expected-revision N --reason "how it ended" --title TITLE --description DESC --stdin\` (the reason in one line, e.g. "the Task finished and the report was sent") with a body that tells the whole story, including when it began. Luna dates the episode to now. Add a new episode only for something else that happened; if the update is refused, add a new one instead.
` : ""}
Add an episode with \`luna memory add --type episode --title TITLE --description DESC --stdin\`. Add none when nothing happened beyond greetings.

Do not send any message, do not create or change tasks, and do not mention this turn to anyone.`;

/** Why a session trigger exists, so memory written during it is attributed correctly. */
export function memoryOriginOfTrigger(db: DrizzleDB, triggerId: string): MemoryOriginKind {
  const kind = selfRoutineKindOfTrigger(db, triggerId);
  return kind === "reflection" ? "reflection" : kind === "consolidation" ? "consolidation" : "inline";
}

/** Most entries a reflection is asked to recheck. */
const KNOWN_ENTRY_LIMIT = 20;

/**
 * Active entries this conversation wrote, or that its current provider session was shown (at its
 * start or recalled by a message), newest change first. A reflection rechecks them against what
 * happened since, so an entry the conversation proved wrong is corrected rather than left behind.
 */
function conversationEntries(db: DrizzleDB, sessionId: string): MemoryRecord[] {
  return db.select().from(agentMemories).where(and(
    eq(agentMemories.status, "active"), sql`${agentMemories.type} NOT IN ('persona', 'episode')`,
    or(eq(agentMemories.originSessionId, sessionId), sql`${agentMemories.id} IN (SELECT e.memory_id FROM memory_injected_entries e
      JOIN runner_contexts r ON r.id = e.runner_context_id WHERE r.owner_type = 'session' AND r.owner_id = ${sessionId})`),
  )).orderBy(desc(agentMemories.updatedAt)).limit(KNOWN_ENTRY_LIMIT).all();
}

/** Active persona entries of the session's Shadow, in `<soul>` order, shown only to owner-triggered reflection. */
function shadowPersonas(db: DrizzleDB, sessionId: string): MemoryRecord[] {
  const session = db.select({agentId: sessions.agent_id, shadowId: sessions.shadow_id}).from(sessions).where(eq(sessions.id, sessionId)).get();
  if (!session) return [];
  return db.select().from(agentMemories).where(and(
    eq(agentMemories.agentId, session.agentId),
    eq(agentMemories.originShadowId, session.shadowId),
    eq(agentMemories.type, "persona"),
    eq(agentMemories.status, "active"),
  )).orderBy(asc(agentMemories.createdAt), asc(agentMemories.id)).all();
}

/**
 * Memory text is shown to a Runner inside a Service-queued instruction. A
 * Service instruction's `artifact:` references are authorized as context and
 * allowlisted for download, so memory text must never form one: an untrusted
 * entry could otherwise hand its reader an Artifact or stop the turn from
 * being queued at all.
 */
export const inert = (text: string) => text.replace(/artifact:/g, "artifact\u2236");

interface ReflectionCandidate {
  readonly sessionId: string;
  readonly actorUserId: string;
  readonly isOwner: boolean;
  readonly latestMessageId: string;
  readonly latestCreatedAt: number;
}

export function createMemoryReflectionRoutine(idleMs: number): SelfRoutine<ReflectionCandidate> {
  return {
    kind: "reflection",
    originPrefix: REFLECTION_ORIGIN,
    commandKey: "reflect",
    expiresMs: RUN_EXPIRES_MS,
    enabled: () => idleMs > 0,
    findDue({db, now}: SelfRoutineContext): readonly ReflectionCandidate[] {
      const rows = db.all<{sessionId: string; ownerUserId: string; messageId: string; senderUserId: string; createdAt: number}>(sql`
        SELECT m.id AS messageId, s.id AS sessionId, m.sender_user_id AS senderUserId, m.created_at AS createdAt, ou.id AS ownerUserId
        FROM messages m
        JOIN sessions s ON s.id = m.owner_session_id
        JOIN luna_agents a ON a.id = s.agent_id
        JOIN users ou ON ou.agent_id = a.id AND ou.account_id = a.owner_account_id
        JOIN users u ON u.id = m.sender_user_id
        LEFT JOIN memory_reflection_checkpoints c ON c.session_id = s.id
        WHERE s.status = 'active' AND s.kind = 'main' AND a.status = 'active'
          AND m.role = 'user' AND m.deleted_at IS NULL AND u.kind = 'human' AND u.status = 'active'
          AND m.created_at > ${now - REFLECTION_LOOKBACK_MS} AND m.created_at > coalesce(c.reflected_through, 0)
          AND (
            EXISTS (SELECT 1 FROM session_timeline_entries te
              JOIN session_turn_entries ste ON ste.entry_id = te.id
              JOIN session_turns t ON t.id = ste.turn_id
              WHERE te.message_id = m.id AND t.session_id = s.id AND t.turn_kind = 'execution' AND t.status = 'completed'
                AND ste.role IN ('trigger', 'coalesced_input', 'context', 'launch_context'))
            OR EXISTS (SELECT 1 FROM context_pack_items i
              JOIN context_packs p ON p.id = i.context_pack_id
              JOIN session_turns t ON t.id = p.created_for_invocation_id
              LEFT JOIN session_commands sc ON sc.id = t.id
              WHERE i.source_message_id = m.id AND p.owner_type = 'session' AND p.owner_id = s.id
                AND t.session_id = s.id AND t.status = 'completed'
                AND (sc.origin_id IS NULL OR (
                  sc.origin_id NOT LIKE ${`${SELF_ROUTINE_ORIGINS.reflection}%`}
                  AND sc.origin_id NOT LIKE ${`${SELF_ROUTINE_ORIGINS.consolidation}%`}
                  AND sc.origin_id NOT LIKE ${`${SELF_ROUTINE_ORIGINS.heartbeat}%`}
                  AND sc.origin_id NOT LIKE ${`${SELF_ROUTINE_ORIGINS.request_expiry}%`}
                )))
          )
        ORDER BY m.created_at`);
      // A Task result handled in the session is part of its story too; the Task's creator stands for who asked.
      const results = db.all<{sessionId: string; ownerUserId: string; messageId: string; senderUserId: string; createdAt: number}>(sql`
        SELECT tr.id AS messageId, s.id AS sessionId, coalesce(cu.id, ou.id) AS senderUserId, tr.updated_at AS createdAt, ou.id AS ownerUserId
        FROM session_triggers tr
        JOIN sessions s ON s.id = tr.session_id
        JOIN luna_agents a ON a.id = s.agent_id
        JOIN users ou ON ou.agent_id = a.id AND ou.account_id = a.owner_account_id
        LEFT JOIN tasks tk ON tk.id = json_extract(tr.payload_json, '$.result.taskId')
        LEFT JOIN users cu ON cu.id = tk.creator_user_id AND cu.kind = 'human' AND cu.status = 'active'
        LEFT JOIN memory_reflection_checkpoints c ON c.session_id = s.id
        WHERE tr.kind = 'task_result' AND tr.status = 'completed'
          AND s.status = 'active' AND s.kind = 'main' AND a.status = 'active'
          AND tr.updated_at > ${now - REFLECTION_LOOKBACK_MS} AND tr.updated_at > coalesce(c.reflected_through, 0)`);
      const bySession = new Map<string, typeof rows>();
      for (const row of [...rows, ...results].sort((x, y) => x.createdAt - y.createdAt)) {
        bySession.set(row.sessionId, [...bySession.get(row.sessionId) ?? [], row]);
      }
      const candidates: ReflectionCandidate[] = [];
      for (const [sessionId, unreflected] of bySession) {
        const latest = unreflected.at(-1)!;
        if (now - latest.createdAt < idleMs || sessionBusy(db, sessionId)) continue;
        const actorUserId = unreflected.findLast(row => row.senderUserId !== latest.ownerUserId)?.senderUserId ?? latest.ownerUserId;
        candidates.push({sessionId, actorUserId, isOwner: actorUserId === latest.ownerUserId, latestMessageId: latest.messageId, latestCreatedAt: latest.createdAt});
      }
      return candidates;
    },
    resolveSessionId: (_ctx, candidate) => candidate.sessionId,
    actorUserId: (_ctx, candidate) => candidate.actorUserId,
    originId: (_ctx, candidate) => `${REFLECTION_ORIGIN}${candidate.latestMessageId}`,
    instruction({db}, candidate) {
      const previous = db.select({id: agentMemories.id, revision: agentMemories.revision, title: agentMemories.title, description: agentMemories.description})
        .from(agentMemories).where(and(eq(agentMemories.type, "episode"), eq(agentMemories.status, "active"), eq(agentMemories.originSessionId, candidate.sessionId)))
        .orderBy(desc(agentMemories.occurredAt)).get();
      return reflectionInstruction(previous, conversationEntries(db, candidate.sessionId), candidate.isOwner ? shadowPersonas(db, candidate.sessionId) : []);
    },
    onFailed(_ctx, candidate, error) {
      console.warn("memory reflection was not queued", {sessionId: candidate.sessionId, error: String(error)});
    },
    onFinally({db, now}, candidate) {
      // An unavailable session or actor must not block the others; the checkpoint still advances so it is not retried every tick.
      db.insert(memoryReflectionCheckpoints).values({sessionId: candidate.sessionId, reflectedThrough: candidate.latestCreatedAt, updatedAt: now})
        .onConflictDoUpdate({target: memoryReflectionCheckpoints.sessionId, set: {reflectedThrough: candidate.latestCreatedAt, updatedAt: now}}).run();
    },
  };
}

/**
 * Queues one silent reflection turn for each Main or Work session whose latest
 * reflectable human message or handled Task result is older than `idleMs` and
 * has not been reflected on.
 */
export function scheduleMemoryReflections(db: DrizzleDB, commands: Pick<SessionCommandService, "accept">, idleMs: number, now = Date.now()): string[] {
  return runSelfRoutine({db, commands, now}, createMemoryReflectionRoutine(idleMs));
}

/** Changed entries handed to one consolidation turn; the rest follow in the next turn. */
const CONSOLIDATION_BATCH = 100;
const CONSOLIDATION_BACKLOG_RETRY_MS = 10 * 60 * 1000;
/**
 * Share of the shorter entry's terms that must appear in the other for an
 * existing entry to be shown next to a changed one. Deliberately loose for CJK
 * bigram tokenization: related Chinese entries typically overlap 0.20-0.35, and
 * a missed candidate is never merged.
 */
const RELATED_OVERLAP = 0.2;
const RELATED_LIMIT = 4;

const LONG_BODY_BYTES = 1500;
const day = (time: number) => new Date(time).toISOString().slice(0, 10);
const bodySizeTag = (body: string) => {
  const bytes = Buffer.byteLength(body);
  return bytes >= LONG_BODY_BYTES ? [`${(bytes / 1024).toFixed(1)}KB`] : [];
};
const describe = (row: MemoryRecord) => `[${row.id}] (${[row.type, row.trusted ? "trusted" : "untrusted", `origin ${row.originKind}`, `revision ${row.revision}`,
  `updated ${day(row.updatedAt)}`, ...(row.useCount > 0 ? [`used ${row.useCount}x`] : []), ...bodySizeTag(row.body), ...(row.core ? ["core"] : []), ...(row.visibility === "shadow" ? ["Shadow-private"] : []),
  ...(row.expiresAt ? [`expires ${day(row.expiresAt)}`] : [])].join(", ")}) ${inert(row.title)}: ${inert(row.description)}`;

const consolidationInstruction = (
  today: string,
  groups: readonly {entry: MemoryRecord; related: readonly MemoryRecord[]}[],
  lineage?: {name: string; intakeGuidelines: string} | null,
) => `Memory consolidation. This is an internal Luna maintenance turn, not a message from a user. Today is ${today}.

The numbered entries below were added or changed since the last consolidation. Under each are existing entries, of any type, whose wording resembles it. The numbered entries may also duplicate each other. In this turn \`luna memory\` reaches every active entry of this Agent, including entries private to one Shadow and entries about people. Read bodies with \`luna memory get <id>\` before deciding. Never modify, merge, or delete \`episode\` or \`persona\` entries — episodes are the historical timeline (orthogonal to current facts) and personas are owner-managed identity.

${groups.map(({entry, related}, index) => [`${index + 1}. ${describe(entry)}`, ...related.map(row => `   - similar: ${describe(row)}`)].join("\n")).join("\n")}

For each numbered entry:
- Duplicate of another entry: two entries are duplicates when they state the same fact, even under different titles, wording or types (never \`episode\` or \`persona\`), and even when one also carries extra context. Read both bodies. Keep the one whose type fits the fact best and that is most complete (preferring higher \`used Nx\` when equal); with \`luna memory update <id> --expected-revision N --reason "merged <other id> into it"\` make its title, description and body say everything either entry said, so nothing is lost; then retire the other with \`luna memory delete <id> --expected-revision N --superseded-by <kept id> --reason "duplicate of <kept id>"\`. If an entry holds this fact plus a separate fact that lives in a third entry, remove the repeated part from it instead of retiring it.
- Never fold what an untrusted entry says into a trusted one, and do not rewrite an untrusted entry: untrusted entries are one member's unconfirmed claim and only the Agent owner confirms them. An untrusted entry that adds nothing to a trusted one may be retired in favour of it; otherwise leave both.
- Contradicts a similar entry: a trusted entry wins over an untrusted one; between equals the newer wins. Retire the loser the same way.
- A \`project\` entry that states when it stops mattering, OR whose work is already completed (merged, shipped, closed, or delivered with a final conclusion), and has no expiry: if it contains reusable know-how, rules, or links worth keeping long-term, extract or merge them into \`procedure\`/\`feedback\`/\`reference\` first; then set an expiry on the \`project\` entry (the stated end date, or 7–14 days from ${today} for completed work) with \`luna memory update <id> --expected-revision N --expires YYYY-MM-DD --reason "completed project; archive after YYYY-MM-DD"\`. Luna forgets expired entries by itself.
- An entry filed under the wrong type: a \`reference\` that holds no link, path or document name but states a decision or a way of working; a \`project\` that is actually a standing team/release fact, reusable tool setup, troubleshooting method, or pointer to a document rather than temporary ongoing work. Change it with \`luna memory update <id> --expected-revision N --type TYPE --reason "a TYPE, not a OLD_TYPE"\`, adding the location a \`reference\` needs.
- A \`trusted\` entry that is bloated or log-like (especially entries marked with a size like \`2.0KB+\` or high revision count): read its body; if it has accumulated superseded intermediate updates or one-off transient noise (such as outdated status snapshots or throwaway message/task/pipeline IDs), distill it with \`luna memory update\` — put the current effective conclusion or rule first, drop obsolete chronology and transient IDs, and keep all reusable steps, code anchors, links, and active decisions intact.
- A \`trusted\` entry (whether \`origin migration\` or written during work/reflection) that mixes multiple unrelated facts (for example, a standing procedure/rule bundled with temporary project progress): split it into one focused, correctly typed entry per fact (preserving \`visibility\` and \`subject\`), then delete the original with \`--reason "split into <new ids>"\`.
- A \`trusted\` entry whose \`title\` or \`description\` is buried in one-off event details or temporary IDs and lacks the stable keywords future turns would use to recall it: refine its \`title\` and \`description\` with \`luna memory update\` so recall is accurate, without changing its meaning.
- Otherwise leave it alone.

Every update and delete takes \`--reason\`: one line on why, which the Agent owner reads in the entry's history. Do not invent facts or change what an entry means. Keep each entry's subject and visibility, never turn a Shadow-private entry into a shared one, and do not change which entries are core. Changing nothing is a correct result.${lineage ? `

Inherited lineage contribution check:
This Agent subscribes to the inherited lineage "${inert(lineage.name)}".${lineage.intakeGuidelines ? `\nIntake guidelines: ${inert(lineage.intakeGuidelines)}` : ""}
After finishing private memory consolidation above, inspect the numbered **trusted** entries of type \`procedure\`, \`feedback\`, \`reference\`, or \`project\`. If an entry captures broadly reusable team knowledge that fits the intake guidelines:
1. Search existing lineage memory with \`luna memory search <keywords>\` to check whether a matching lineage entry (\`lmem_...\`) already exists.
2. Remove personal preferences, private names, and confidential details so the wording is clean and team-ready.
3. Propose at most 3 high-value contributions using \`luna memory contribute --kind add|update [--target <lmem_id>] --type TYPE --title TITLE --description DESC --source-memory <mem_id> --rationale WHY --body BODY\`.
These proposals go to the Agent owner for approval first and never write directly to the lineage.` : ""}

Do not send any message and do not create or change tasks.`;

interface ConsolidationCandidate {
  readonly agent: typeof lunaAgents.$inferSelect;
  readonly state: typeof memoryConsolidations.$inferSelect | null;
  readonly after: number;
  readonly batch: readonly MemoryRecord[];
  readonly hasBacklog: boolean;
  readonly groups: readonly {entry: MemoryRecord; related: readonly MemoryRecord[]}[];
}

export function createMemoryConsolidationRoutine(intervalMs: number): SelfRoutine<ConsolidationCandidate> {
  return {
    kind: "consolidation",
    originPrefix: CONSOLIDATION_ORIGIN,
    commandKey: "consolidate",
    freshProviderContext: true,
    expiresMs: RUN_EXPIRES_MS,
    enabled: () => intervalMs > 0,
    findDue({db, now}: SelfRoutineContext): readonly ConsolidationCandidate[] {
      const due = db.select({agent: lunaAgents, state: memoryConsolidations}).from(lunaAgents)
        .leftJoin(memoryConsolidations, eq(memoryConsolidations.agentId, lunaAgents.id))
        .where(and(eq(lunaAgents.status, "active"), sql`coalesce(${memoryConsolidations.ranAt}, 0) <= ${now - intervalMs}`)).all();
      const store = new AgentMemoryStore(db);
      const candidates: ConsolidationCandidate[] = [];
      for (const {agent, state} of due) {
        if (commandInFlight(db, state?.commandId)) continue;
        const previous = state?.commandId ? db.select({status: sessionCommands.status}).from(sessionCommands).where(eq(sessionCommands.id, state.commandId)).get()?.status : undefined;
        const after = previous !== undefined && previous !== "completed" ? state!.coveredFrom : state?.changeSeq ?? 0;
        const changed = store.changedSince(agent.id, after, CONSOLIDATION_BATCH + 1);
        if (!changed.length) continue;
        const batch = changed.slice(0, CONSOLIDATION_BATCH);
        const viewer = {agentId: agent.id, all: true as const};
        const groups = batch.map(entry => ({
          entry,
          related: store.similar(viewer, entry, {limit: RELATED_LIMIT, anyType: true})
            .filter(candidate => candidate.overlap >= RELATED_OVERLAP)
            .map(candidate => candidate.row),
        }));
        candidates.push({agent, state, after, batch, hasBacklog: changed.length > batch.length, groups});
      }
      return candidates;
    },
    resolveSessionId({db}, candidate) {
      const ownerUserId = new AgentStore(db).ownerUserId(candidate.agent.id);
      const session = ensureDedicatedLocalSession(db, {
        agentId: candidate.agent.id,
        shadowId: candidate.agent.defaultShadowId,
        ownerUserId,
        existingSessionId: candidate.state?.sessionId,
        title: "记忆整理",
        onCreated: sessionId => {
          // Record the session before queueing, so a turn that cannot be queued does not leave a new session behind on every pass.
          db.insert(memoryConsolidations).values({
            agentId: candidate.agent.id,
            sessionId,
            changeSeq: candidate.state?.changeSeq ?? 0,
            coveredFrom: candidate.state?.coveredFrom ?? 0,
            commandId: candidate.state?.commandId ?? null,
            ranAt: candidate.state?.ranAt ?? 0,
          }).onConflictDoUpdate({target: memoryConsolidations.agentId, set: {sessionId}}).run();
        },
      });
      return session.id;
    },
    actorUserId: ({db}, candidate) => new AgentStore(db).ownerUserId(candidate.agent.id),
    originId: ({now}, candidate) => `${CONSOLIDATION_ORIGIN}${candidate.agent.id}:${now}`,
    instruction: ({db, now}, candidate) => {
      const sub = new LineageMemoryStore(db).getActiveSubscription(candidate.agent.id);
      const lineage = sub && sub.subscription.status === "active"
        ? {name: sub.lineage.name, intakeGuidelines: sub.lineage.intakeGuidelines}
        : null;
      return consolidationInstruction(day(now), candidate.groups, lineage);
    },
    onQueued({db, now}, candidate, command) {
      // With a backlog left, the next batch does not wait a whole interval.
      const ranAt = candidate.hasBacklog ? now - intervalMs + CONSOLIDATION_BACKLOG_RETRY_MS : now;
      const covered = candidate.batch.at(-1)!.changeSeq;
      db.insert(memoryConsolidations).values({
        agentId: candidate.agent.id,
        sessionId: command.sessionId,
        changeSeq: covered,
        coveredFrom: candidate.after,
        commandId: command.id,
        ranAt,
      }).onConflictDoUpdate({
        target: memoryConsolidations.agentId,
        set: {sessionId: command.sessionId, changeSeq: covered, coveredFrom: candidate.after, commandId: command.id, ranAt},
      }).run();
    },
    onFailed(_ctx, candidate, error) {
      console.warn("memory consolidation was not queued", {agentId: candidate.agent.id, error: String(error)});
    },
  };
}

/**
 * Queues a consolidation turn for each Agent whose memory was changed by
 * something other than consolidation since its last run, at most once per `intervalMs`.
 */
export function scheduleMemoryConsolidations(db: DrizzleDB, commands: Pick<SessionCommandService, "accept">, intervalMs: number, now = Date.now()): string[] {
  return runSelfRoutine({db, commands, now}, createMemoryConsolidationRoutine(intervalMs));
}

/**
 * Each consolidation run starts from an empty provider context, so earlier
 * runs' entries do not pile up in it.
 */
export function prepareMemoryConsolidationRun(db: DrizzleDB, command: Pick<SessionCommand, "id" | "sessionId">, recovering: boolean): void {
  prepareSelfRoutineRun(db, command, recovering);
}

export interface MemoryMaintenanceSettings {
  /** Idle time before a session is reflected on; 0 disables reflection. */
  reflectionIdleMs: number;
  /** Minimum time between consolidation runs of one Agent; 0 disables consolidation. */
  consolidationIntervalMs: number;
  /** Time after which an unused non-core entry is archived; 0 keeps unused entries. Expired entries are always archived. */
  forgetUnusedMs: number;
  /** Age after which an episode nobody read since is archived; 0 or unset keeps episodes. */
  episodeRetentionMs?: number;
}

/** One pass of everything Service does to memory by itself: forget, then queue reflection and consolidation. */
export function maintainMemory(
  db: DrizzleDB,
  commands: Pick<SessionCommandService, "accept">,
  settings: MemoryMaintenanceSettings,
  now = Date.now(),
  extraRoutines: readonly SelfRoutine<any>[] = [],
): void {
  new AgentMemoryStore(db).forget(settings.forgetUnusedMs, now, settings.episodeRetentionMs ?? 0);
  runSelfRoutines({db, commands, now}, [
    createMemoryReflectionRoutine(settings.reflectionIdleMs),
    createMemoryConsolidationRoutine(settings.consolidationIntervalMs),
    ...extraRoutines,
  ]);
}
