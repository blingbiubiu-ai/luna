import { randomUUID } from "node:crypto";
import { and, asc, eq } from "drizzle-orm";
import type { DrizzleDB } from "@/data";
import {
  agentProfileRevisions,
  agentProfiles,
  agentTaskRoles,
} from "@/data/schema";
import {AgentError, AgentStore, profileServesAgent, type AgentRecord} from "./agent-store";

const SLUG_PATTERN = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const MAX_NAME_LENGTH = 80;
const MAX_DESCRIPTION_LENGTH = 500;
const MAX_PROMPT_INSTRUCTIONS_LENGTH = 8000;

export interface AgentTaskRoleView {
  readonly id: string;
  readonly agentId: string;
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly profileId: string;
  readonly revisionId: string;
  readonly profileName: string | null;
  readonly agentType: string | null;
  readonly model: string | null;
  readonly executionDriver: string | null;
  readonly available: boolean;
  readonly promptInstructions: string | null;
  readonly enabled: boolean;
  readonly sortOrder: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface CreateAgentTaskRoleInput {
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly revisionId: string;
  readonly promptInstructions?: string | null | undefined;
  readonly enabled?: boolean | undefined;
  readonly sortOrder?: number | undefined;
}

export interface UpdateAgentTaskRoleInput {
  readonly slug?: string | undefined;
  readonly name?: string | undefined;
  readonly description?: string | undefined;
  readonly revisionId?: string | undefined;
  readonly promptInstructions?: string | null | undefined;
  readonly enabled?: boolean | undefined;
  readonly sortOrder?: number | undefined;
}

function normalizeSlug(raw: string): string {
  const slug = raw.trim().toLowerCase();
  if (!SLUG_PATTERN.test(slug)) {
    throw new AgentError("invalid_task_role_slug", 400);
  }
  return slug;
}

function normalizeRequiredText(raw: string, maxLength: number, errorCode: string): string {
  const value = raw.trim();
  if (value.length === 0 || value.length > maxLength) {
    throw new AgentError(errorCode, 400);
  }
  return value;
}

function normalizePromptInstructions(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > MAX_PROMPT_INSTRUCTIONS_LENGTH) {
    throw new AgentError("invalid_task_role_prompt", 400);
  }
  return trimmed;
}

/** Agent-scoped task role presets binding a named capability/model to a validated account profile revision. */
export class AgentTaskRoleStore {
  constructor(private readonly db: DrizzleDB) {}

  list(agentId: string, options?: { readonly enabledOnly?: boolean }): AgentTaskRoleView[] {
    const conditions = options?.enabledOnly
      ? and(eq(agentTaskRoles.agentId, agentId), eq(agentTaskRoles.enabled, true))
      : eq(agentTaskRoles.agentId, agentId);
    const rows = this.db
      .select()
      .from(agentTaskRoles)
      .where(conditions)
      .orderBy(asc(agentTaskRoles.sortOrder), asc(agentTaskRoles.createdAt))
      .all();
    return rows.map((row) => this.toView(row));
  }

  listForOwner(actorAccountId: string, agentId: string): AgentTaskRoleView[] {
    new AgentStore(this.db).requirePermission(actorAccountId, agentId, "settings");
    return this.list(agentId);
  }

  get(agentId: string, roleId: string): AgentTaskRoleView | undefined {
    const row = this.db
      .select()
      .from(agentTaskRoles)
      .where(and(eq(agentTaskRoles.agentId, agentId), eq(agentTaskRoles.id, roleId)))
      .get();
    return row ? this.toView(row) : undefined;
  }

  findBySlug(agentId: string, slug: string): AgentTaskRoleView | undefined {
    const normalized = slug.trim().toLowerCase();
    if (!normalized) return undefined;
    const row = this.db
      .select()
      .from(agentTaskRoles)
      .where(and(eq(agentTaskRoles.agentId, agentId), eq(agentTaskRoles.slug, normalized)))
      .get();
    return row ? this.toView(row) : undefined;
  }

  resolveForDispatch(agentId: string, slugOrId: string): AgentTaskRoleView | undefined {
    const trimmed = slugOrId.trim();
    if (!trimmed) return undefined;
    const bySlug = this.findBySlug(agentId, trimmed);
    const candidate = bySlug ?? this.get(agentId, trimmed);
    if (!candidate || !candidate.enabled || !candidate.available) return undefined;
    return candidate;
  }

  create(actorAccountId: string, agentId: string, input: CreateAgentTaskRoleInput): AgentTaskRoleView {
    return this.db.transaction(() => {
      const agents = new AgentStore(this.db);
      const agent = agents.requirePermission(actorAccountId, agentId, "settings");
      const slug = normalizeSlug(input.slug);
      const name = normalizeRequiredText(input.name, MAX_NAME_LENGTH, "invalid_task_role_name");
      const description = normalizeRequiredText(
        input.description,
        MAX_DESCRIPTION_LENGTH,
        "invalid_task_role_description",
      );
      const promptInstructions = normalizePromptInstructions(input.promptInstructions);
      const existing = this.db
        .select({ id: agentTaskRoles.id })
        .from(agentTaskRoles)
        .where(and(eq(agentTaskRoles.agentId, agentId), eq(agentTaskRoles.slug, slug)))
        .get();
      if (existing) throw new AgentError("task_role_slug_conflict", 409);

      const { profileId, revisionId } = this.requireValidatedRevision(
        agent,
        input.revisionId,
      );
      const now = Date.now();
      const id = `tr_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
      this.db
        .insert(agentTaskRoles)
        .values({
          id,
          agentId,
          slug,
          name,
          description,
          profileId,
          revisionId,
          promptInstructions,
          enabled: input.enabled ?? true,
          sortOrder: Number.isFinite(input.sortOrder) ? Math.trunc(input.sortOrder!) : 0,
          updatedByAccountId: actorAccountId,
          createdAt: now,
          updatedAt: now,
        })
        .run();
      return this.get(agentId, id)!;
    });
  }

  update(
    actorAccountId: string,
    agentId: string,
    roleId: string,
    input: UpdateAgentTaskRoleInput,
  ): AgentTaskRoleView {
    return this.db.transaction(() => {
      const agents = new AgentStore(this.db);
      const agent = agents.requirePermission(actorAccountId, agentId, "settings");
      const current = this.db
        .select()
        .from(agentTaskRoles)
        .where(and(eq(agentTaskRoles.agentId, agentId), eq(agentTaskRoles.id, roleId)))
        .get();
      if (!current) throw new AgentError("task_role_not_found", 404);

      const slug = input.slug !== undefined ? normalizeSlug(input.slug) : current.slug;
      if (slug !== current.slug) {
        const conflict = this.db
          .select({ id: agentTaskRoles.id })
          .from(agentTaskRoles)
          .where(and(eq(agentTaskRoles.agentId, agentId), eq(agentTaskRoles.slug, slug)))
          .get();
        if (conflict && conflict.id !== roleId) {
          throw new AgentError("task_role_slug_conflict", 409);
        }
      }

      const name =
        input.name !== undefined
          ? normalizeRequiredText(input.name, MAX_NAME_LENGTH, "invalid_task_role_name")
          : current.name;
      const description =
        input.description !== undefined
          ? normalizeRequiredText(
              input.description,
              MAX_DESCRIPTION_LENGTH,
              "invalid_task_role_description",
            )
          : current.description;
      const promptInstructions =
        input.promptInstructions !== undefined
          ? normalizePromptInstructions(input.promptInstructions)
          : current.promptInstructions;

      let profileId = current.profileId;
      let revisionId = current.revisionId;
      if (input.revisionId !== undefined && input.revisionId !== current.revisionId) {
        const resolved = this.requireValidatedRevision(agent, input.revisionId);
        profileId = resolved.profileId;
        revisionId = resolved.revisionId;
      }

      const enabled = input.enabled !== undefined ? input.enabled : current.enabled;
      const sortOrder =
        input.sortOrder !== undefined && Number.isFinite(input.sortOrder)
          ? Math.trunc(input.sortOrder)
          : current.sortOrder;

      this.db
        .update(agentTaskRoles)
        .set({
          slug,
          name,
          description,
          profileId,
          revisionId,
          promptInstructions,
          enabled,
          sortOrder,
          updatedByAccountId: actorAccountId,
          updatedAt: Date.now(),
        })
        .where(and(eq(agentTaskRoles.agentId, agentId), eq(agentTaskRoles.id, roleId)))
        .run();
      return this.get(agentId, roleId)!;
    });
  }

  delete(actorAccountId: string, agentId: string, roleId: string): void {
    this.db.transaction(() => {
      new AgentStore(this.db).requirePermission(actorAccountId, agentId, "settings");
      const current = this.db
        .select({ id: agentTaskRoles.id })
        .from(agentTaskRoles)
        .where(and(eq(agentTaskRoles.agentId, agentId), eq(agentTaskRoles.id, roleId)))
        .get();
      if (!current) throw new AgentError("task_role_not_found", 404);
      this.db
        .delete(agentTaskRoles)
        .where(and(eq(agentTaskRoles.agentId, agentId), eq(agentTaskRoles.id, roleId)))
        .run();
    });
  }

  private requireValidatedRevision(
    agent: Pick<AgentRecord, "ownerAccountId" | "teamId">,
    revisionId: string,
  ): { readonly profileId: string; readonly revisionId: string } {
    const revision = this.db
      .select()
      .from(agentProfileRevisions)
      .where(eq(agentProfileRevisions.id, revisionId))
      .get();
    const profile = revision
      ? this.db
          .select()
          .from(agentProfiles)
          .where(eq(agentProfiles.id, revision.profile_id))
          .get()
      : undefined;
    if (!revision || !profile || !profileServesAgent(profile, agent) || profile.deleted_at !== null) {
      throw new AgentError("task_role_model_unavailable", 409);
    }
    if (revision.validation_state !== "validated") {
      throw new AgentError("task_role_model_not_validated", 409);
    }
    return { profileId: profile.id, revisionId: revision.id };
  }

  private toView(row: typeof agentTaskRoles.$inferSelect): AgentTaskRoleView {
    const profile = this.db
      .select()
      .from(agentProfiles)
      .where(eq(agentProfiles.id, row.profileId))
      .get();
    const revision = this.db
      .select()
      .from(agentProfileRevisions)
      .where(eq(agentProfileRevisions.id, row.revisionId))
      .get();
    return {
      id: row.id,
      agentId: row.agentId,
      slug: row.slug,
      name: row.name,
      description: row.description,
      profileId: row.profileId,
      revisionId: row.revisionId,
      profileName: profile?.name ?? null,
      agentType: profile?.agent_type ?? null,
      model: revision?.model ?? null,
      executionDriver: revision?.execution_driver ?? null,
      available:
        Boolean(profile) &&
        profile?.deleted_at === null &&
        revision?.validation_state === "validated",
      promptInstructions: row.promptInstructions ?? null,
      enabled: row.enabled,
      sortOrder: row.sortOrder,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }
}
