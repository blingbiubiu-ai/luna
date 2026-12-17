import { eq } from "drizzle-orm";
import type { DrizzleDB } from "@/data";
import {
  agentProfileRevisions,
  agentProfiles,
  agentTaskDefaultModels,
} from "@/data/schema";
import {AgentError, AgentStore, profileServesAgent} from "./agent-store";

export type TaskDefaultModelSelection =
  | { readonly mode: "inherit"; readonly profileId: null; readonly revisionId: null }
  | { readonly mode: "fixed"; readonly profileId: string; readonly revisionId: string };

export interface AgentTaskDefaultModelView {
  readonly mode: "inherit" | "fixed";
  readonly profileId: string | null;
  readonly revisionId: string | null;
  readonly profileName: string | null;
  readonly agentType: string | null;
  readonly model: string | null;
  readonly executionDriver: string | null;
  readonly available: boolean;
  readonly updatedAt: number | null;
}

export type SaveTaskDefaultModelInput =
  | { readonly mode: "inherit" }
  | { readonly mode: "fixed"; readonly revisionId: string };

/** Agent-scoped default model selection for Task runs when no enabled Task Role is specified. */
export class AgentTaskDefaultModelStore {
  constructor(private readonly db: DrizzleDB) {}

  get(agentId: string): TaskDefaultModelSelection {
    const row = this.db
      .select()
      .from(agentTaskDefaultModels)
      .where(eq(agentTaskDefaultModels.agentId, agentId))
      .get();
    return row?.mode === "fixed" && row.profileId && row.revisionId
      ? { mode: "fixed", profileId: row.profileId, revisionId: row.revisionId }
      : { mode: "inherit", profileId: null, revisionId: null };
  }

  view(agentId: string): AgentTaskDefaultModelView {
    const row = this.db
      .select()
      .from(agentTaskDefaultModels)
      .where(eq(agentTaskDefaultModels.agentId, agentId))
      .get();
    if (!row || row.mode !== "fixed" || !row.profileId || !row.revisionId) {
      return {
        mode: "inherit",
        profileId: null,
        revisionId: null,
        profileName: null,
        agentType: null,
        model: null,
        executionDriver: null,
        available: true,
        updatedAt: row?.updatedAt ?? null,
      };
    }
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
      mode: "fixed",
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
      updatedAt: row.updatedAt,
    };
  }

  read(actorAccountId: string, agentId: string): AgentTaskDefaultModelView {
    new AgentStore(this.db).requirePermission(actorAccountId, agentId, "settings");
    return this.view(agentId);
  }

  save(
    actorAccountId: string,
    agentId: string,
    input: SaveTaskDefaultModelInput,
  ): AgentTaskDefaultModelView {
    return this.db.transaction(() => {
      const agent = new AgentStore(this.db).requirePermission(actorAccountId, agentId, "settings");
      let selection: TaskDefaultModelSelection = {
        mode: "inherit",
        profileId: null,
        revisionId: null,
      };
      if (input.mode === "fixed") {
        const revision = this.db
          .select()
          .from(agentProfileRevisions)
          .where(eq(agentProfileRevisions.id, input.revisionId))
          .get();
        const profile = revision
          ? this.db
              .select()
              .from(agentProfiles)
              .where(eq(agentProfiles.id, revision.profile_id))
              .get()
          : undefined;
        if (
          !revision ||
          !profile ||
          !profileServesAgent(profile, agent) ||
          profile.deleted_at !== null
        ) {
          throw new AgentError("task_default_model_unavailable", 409);
        }
        if (revision.validation_state !== "validated") {
          throw new AgentError("task_default_model_not_validated", 409);
        }
        selection = { mode: "fixed", profileId: profile.id, revisionId: revision.id };
      }
      const values = {
        agentId,
        mode: selection.mode,
        profileId: selection.profileId,
        revisionId: selection.revisionId,
        updatedByAccountId: actorAccountId,
        updatedAt: Date.now(),
      };
      this.db
        .insert(agentTaskDefaultModels)
        .values(values)
        .onConflictDoUpdate({ target: agentTaskDefaultModels.agentId, set: values })
        .run();
      return this.view(agentId);
    });
  }
}
