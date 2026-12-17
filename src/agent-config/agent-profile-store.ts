import {runnerInvocations} from "@/data/schema";
import { ModelProviderReference } from "@luna/runner-protocol";
import {AgentError, AgentStore, resourceOwnerKey, resourceOwnerOf, type ResourceOwner} from "@/agents/agent-store";
import { createHash } from "node:crypto";
import { and, desc, eq, isNull, ne } from "drizzle-orm";

import type { DrizzleDB } from "@/data";
import {
  activeAgentConfig,
  agentProfileRevisions,
  agentProfiles,
  agentProfileSecrets,
  agentShadows,
  agentTaskDefaultModels,
  agentTaskRoles,
  lunaAgents,
  shadowModelSelections,
  spaceDefaultModels,
} from "@/data/schema";
import { uuid } from "@/shared";
import { validateAgentProfileInput } from "./profile-validation";
import { isAgentType } from "./type-registry";
import { isExecutionDriver, type AgentProfileInput, type AgentType, type ExecutionDriver, type SecretUpdate } from "./types";
import type { AgentSecretCipher, EncryptedSecret } from "./secret-cipher";

type ProfileRow = typeof agentProfiles.$inferSelect;
type RevisionRow = typeof agentProfileRevisions.$inferSelect;
type SecretRow = typeof agentProfileSecrets.$inferSelect;
type TransactionExecutor = Parameters<Parameters<DrizzleDB["transaction"]>[0]>[0];
type DatabaseExecutor = DrizzleDB | TransactionExecutor;

export interface SecretSummary {
  readonly configured: true;
  readonly updatedAt: number;
}

export interface AgentProfileRevisionView {
  readonly modelProvider?: ModelProviderReference;
  readonly id: string;
  readonly revisionNumber: number;
  readonly model: string;
  readonly executionDriver: ExecutionDriver;
  readonly resumeOnModelChange: boolean;
  readonly env: Record<string, string>;
  readonly configFiles: Record<string, string>;
  readonly secrets: Record<string, SecretSummary>;
  readonly configFingerprint: string;
  readonly validationState: string;
  readonly validationResult: unknown;
  readonly validatedAt: number | null;
  readonly createdAt: number;
}

export interface AgentProfileView {
  readonly id: string;
  /** For a personal profile, its owner; for a team profile, the account that created it. */
  readonly accountId: string;
  /** Set for a profile of a team's library. */
  readonly teamId: string | null;
  readonly name: string;
  readonly agentType: AgentType;
  readonly deletedAt: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly latestRevision: AgentProfileRevisionView;
}

interface CreateProfileInput extends AgentProfileInput {
  readonly name: string;
  readonly actorId?: string;
}

interface CreateRevisionInput extends Omit<AgentProfileInput, "agentType"> {
  readonly name?: string;
  readonly actorId?: string;
}

/**
 * One model profile library: an account's personal library, used by the account's personal Agents,
 * or a team's library, used by the team's Agents. Callers authorize who may read or change it.
 */
export class AgentProfileStore {
  readonly owner: ResourceOwner;
  constructor(
    private readonly db: DrizzleDB,
    private readonly cipher: AgentSecretCipher | undefined,
    owner: string | ResourceOwner,
  ) {
    this.owner = typeof owner === "string" ? {kind: "account", id: owner} : owner;
  }

  /** Profiles of this library. */
  private inLibrary() {
    return this.owner.kind === "team"
      ? eq(agentProfiles.team_id, this.owner.id)
      : and(eq(agentProfiles.account_id, this.owner.id), isNull(agentProfiles.team_id));
  }

  /** The space-level default model of this library (personal account or team). */
  spaceStatus(): { status: "setup_required"; active: null } | { status: "ready"; active: AgentProfileView; revision: AgentProfileRevisionView; source: "space" } {
    const spaceDefault = this.db.select().from(spaceDefaultModels)
      .where(eq(spaceDefaultModels.owner_key, resourceOwnerKey(this.owner))).get();
    if (spaceDefault === undefined || !isAgentType(spaceDefault.agent_type)) {
      return { status: "setup_required", active: null };
    }
    const profile = this.getProfile(spaceDefault.profile_id);
    if (profile === undefined) return { status: "setup_required", active: null };
    const revision = this.getRevision(spaceDefault.revision_id);
    if (!revision) return { status: "setup_required", active: null };
    return { status: "ready", active: profile, revision, source: "space" };
  }

  /** The effective default model of an Agent (per-Agent override, falling back to space default). */
  status(agentId: string): { status: "setup_required"; active: null } | { status: "ready"; active: AgentProfileView; revision: AgentProfileRevisionView; source: "agent" | "space" } {
    const agent = new AgentStore(this.db).get(agentId);
    const owner = resourceOwnerOf(agent);
    if (agent.status === "deleted" || owner.kind !== this.owner.kind || owner.id !== this.owner.id) throw new AgentError("agent_access_denied", 403);
    const active = this.db.select().from(activeAgentConfig).where(eq(activeAgentConfig.agent_id, agentId)).get();
    if (active !== undefined && isAgentType(active.agent_type)) {
      const profile = this.getProfile(active.profile_id);
      const revision = profile ? this.getRevision(active.revision_id) : undefined;
      if (profile && revision) return { status: "ready", active: profile, revision, source: "agent" };
    }
    return this.spaceStatus();
  }

  listProfiles(): AgentProfileView[] {
    return this.db.select().from(agentProfiles)
      .where(and(this.inLibrary(), isNull(agentProfiles.deleted_at))).all()
      .map((profile) => this.profileView(profile));
  }

  getProfile(profileId: string): AgentProfileView | undefined {
    const row = this.db.select().from(agentProfiles)
      .where(and(eq(agentProfiles.id, profileId), this.inLibrary())).get();
    return row === undefined ? undefined : this.profileView(row);
  }

  createProfile(input: CreateProfileInput): AgentProfileView {
    const validated = validateAgentProfileInput(input);
    const name = input.name.trim();
    if (name.length === 0) throw new Error("Agent profile name is required");
    const profileId = uuid();
    const now = Date.now();
    const creator = this.owner.kind === "account" ? this.owner.id : input.actorId;
    if (!creator) throw new AgentError("actor_required", 400);
    const conflict = this.db.select({ id: agentProfiles.id }).from(agentProfiles)
      .where(and(this.inLibrary(), eq(agentProfiles.agent_type, validated.agentType), eq(agentProfiles.name, name))).get();
    if (conflict) throw new AgentError("agent_profile_name_taken", 409);
    const profile = {
      id: profileId,
      account_id: creator,
      team_id: this.owner.kind === "team" ? this.owner.id : null,
      name,
      agent_type: validated.agentType,
      deleted_at: null,
      created_by_account_id: input.actorId ?? null,
      created_at: now,
      updated_at: now,
    } satisfies ProfileRow;
    this.db.transaction((tx) => {
      tx.insert(agentProfiles).values(profile).run();
      this.insertRevision(tx, profile, validated, input.actorId, 1);
    });
    return this.getProfile(profileId)!;
  }

  createRevision(profileId: string, input: CreateRevisionInput): AgentProfileRevisionView {
    const profile = this.db.select().from(agentProfiles)
      .where(and(eq(agentProfiles.id, profileId), this.inLibrary(), isNull(agentProfiles.deleted_at))).get();
    if (profile === undefined) throw new Error(`Agent profile not found: ${profileId}`);
    const latest = this.latestRevisionRow(profileId);
    if (latest === undefined) throw new Error(`Agent profile has no revision: ${profileId}`);
    let nextName = profile.name;
    if (input.name !== undefined) {
      nextName = input.name.trim();
      if (nextName.length === 0) throw new Error("Agent profile name is required");
      if (nextName !== profile.name) {
        const conflict = this.db.select({ id: agentProfiles.id }).from(agentProfiles)
          .where(and(
            this.inLibrary(),
            eq(agentProfiles.agent_type, profile.agent_type),
            eq(agentProfiles.name, nextName),
            ne(agentProfiles.id, profileId),
          )).get();
        if (conflict) throw new AgentError("agent_profile_name_taken", 409);
      }
    }
    const source = input.modelProvider === undefined && latest.model_provider_json ? ModelProviderReference.parse(JSON.parse(latest.model_provider_json)) : input.modelProvider;
    const validated = validateAgentProfileInput({ ...input, ...(source === undefined ? {} : { modelProvider: source }), agentType: profile.agent_type });
    const revision = this.db.transaction((tx) => {
      const created = this.insertRevision(
        tx,
        profile,
        validated,
        input.actorId,
        latest.revision_number + 1,
        latest,
      );
      tx.update(agentProfiles).set({ ...(nextName !== profile.name ? { name: nextName } : {}), updated_at: Date.now() })
        .where(eq(agentProfiles.id, profileId)).run();
      return created;
    });
    return this.revisionView(revision);
  }

  getRevision(revisionId: string): AgentProfileRevisionView | undefined {
    const revision = this.db.select().from(agentProfileRevisions).where(eq(agentProfileRevisions.id, revisionId)).get();
    if (!revision || !this.getProfile(revision.profile_id)) return undefined;
    return this.revisionView(revision);
  }

  recordValidation(
    revisionId: string,
    result: { readonly success: boolean; readonly message: string },
  ): AgentProfileRevisionView {
    const existing = this.db.select().from(agentProfileRevisions)
      .where(eq(agentProfileRevisions.id, revisionId)).get();
    if (existing === undefined || !this.getProfile(existing.profile_id)) throw new Error(`Agent profile revision not found: ${revisionId}`);
    this.db.update(agentProfileRevisions).set({
      validation_state: result.success ? "validated" : "invalid",
      validation_result_json: JSON.stringify({ message: result.message }),
      validated_at: Date.now(),
    }).where(eq(agentProfileRevisions.id, revisionId)).run();
    const updated = this.db.select().from(agentProfileRevisions)
      .where(eq(agentProfileRevisions.id, revisionId)).get();
    return this.revisionView(updated!);
  }

  deleteProfile(profileId: string, _actorId?: string): void {
    if (!this.getProfile(profileId)) throw new Error(`Agent profile not found: ${profileId}`);
    const active = this.db.select({ agentId: activeAgentConfig.agent_id }).from(activeAgentConfig)
      .innerJoin(lunaAgents, eq(lunaAgents.id, activeAgentConfig.agent_id))
      .where(and(eq(activeAgentConfig.profile_id, profileId), ne(lunaAgents.status, "deleted"))).get();
    if (active !== undefined) throw new Error("Cannot delete the active Agent profile");
    const spaceDefault = this.db.select().from(spaceDefaultModels)
      .where(eq(spaceDefaultModels.profile_id, profileId)).get();
    if (spaceDefault !== undefined) throw new Error("Cannot delete the active Agent profile");
    const selected=this.db.select({id:shadowModelSelections.shadowId}).from(shadowModelSelections)
      .innerJoin(agentShadows,eq(agentShadows.id,shadowModelSelections.shadowId))
      .where(and(eq(shadowModelSelections.profileId,profileId),ne(agentShadows.status,"deleted"))).get();
    if(selected)throw new AgentError("agent_profile_in_use",409);
    const taskRole = this.db.select({ id: agentTaskRoles.id }).from(agentTaskRoles)
      .innerJoin(lunaAgents, eq(lunaAgents.id, agentTaskRoles.agentId))
      .where(and(eq(agentTaskRoles.profileId, profileId), ne(lunaAgents.status, "deleted"))).get();
    if (taskRole) throw new AgentError("agent_profile_in_use", 409);
    const taskDefault = this.db.select({ agentId: agentTaskDefaultModels.agentId }).from(agentTaskDefaultModels)
      .innerJoin(lunaAgents, eq(lunaAgents.id, agentTaskDefaultModels.agentId))
      .where(and(eq(agentTaskDefaultModels.profileId, profileId), ne(lunaAgents.status, "deleted"))).get();
    if (taskDefault) throw new AgentError("agent_profile_in_use", 409);
    const retained=this.db.select({config:runnerInvocations.agentConfig,settledAt:runnerInvocations.settledAt}).from(runnerInvocations)
      .where(isNull(runnerInvocations.settledAt)).all();
    if(retained.some(row=>row.settledAt===null && row.config?.profileId===profileId)) throw new Error("Cannot delete an Agent profile used by an unsettled invocation");
    this.db.update(agentProfiles).set({ deleted_at: Date.now(), updated_at: Date.now() })
      .where(eq(agentProfiles.id, profileId)).run();
  }

  private profileView(profile: ProfileRow): AgentProfileView {
    const latest = this.latestRevisionRow(profile.id);
    if (latest === undefined) throw new Error(`Agent profile has no revision: ${profile.id}`);
    return {
      id: profile.id,
      accountId: profile.account_id,
      teamId: profile.team_id,
      name: profile.name,
      agentType: profile.agent_type as AgentType,
      deletedAt: profile.deleted_at,
      createdAt: profile.created_at,
      updatedAt: profile.updated_at,
      latestRevision: this.revisionView(latest),
    };
  }

  private revisionView(revision: RevisionRow): AgentProfileRevisionView {
    const secrets = this.db.select().from(agentProfileSecrets)
      .where(eq(agentProfileSecrets.revision_id, revision.id)).all();
    return {
      ...(revision.model_provider_json ? { modelProvider: ModelProviderReference.parse(JSON.parse(revision.model_provider_json)) } : {}),
      id: revision.id,
      revisionNumber: revision.revision_number,
      model: revision.model,
      executionDriver: isExecutionDriver(revision.execution_driver) ? revision.execution_driver : "stdio",
      resumeOnModelChange: revision.resume_on_model_change,
      env: parseObject(revision.env_json),
      configFiles: revision.config_files_json ? parseObject(revision.config_files_json) : {},
      secrets: Object.fromEntries(
        secrets.map((secret) => [secret.env_key, { configured: true as const, updatedAt: secret.updated_at }]),
      ),
      configFingerprint: revision.config_fingerprint,
      validationState: revision.validation_state,
      validationResult: revision.validation_result_json === null
        ? null
        : JSON.parse(revision.validation_result_json),
      validatedAt: revision.validated_at,
      createdAt: revision.created_at,
    };
  }

  private latestRevisionRow(profileId: string): RevisionRow | undefined {
    return this.db.select().from(agentProfileRevisions)
      .where(eq(agentProfileRevisions.profile_id, profileId))
      .orderBy(desc(agentProfileRevisions.revision_number)).get();
  }

  private insertRevision(
    db: DatabaseExecutor,
    profile: ProfileRow,
    input: ReturnType<typeof validateAgentProfileInput>,
    actorId: string | undefined,
    revisionNumber: number,
    previous?: RevisionRow,
  ): RevisionRow {
    const revisionId = uuid();
    const now = Date.now();
    const previousSecrets = previous === undefined
      ? []
      : db.select().from(agentProfileSecrets)
        .where(eq(agentProfileSecrets.revision_id, previous.id)).all();
    const plaintextSecrets = this.resolveSecrets(profile.id, previous, previousSecrets, input.secrets);
    if (input.modelProvider && (
      (input.agentType === "codex" && plaintextSecrets.OPENAI_API_KEY)
      || (input.agentType === "claude" && (plaintextSecrets.ANTHROPIC_API_KEY || plaintextSecrets.ANTHROPIC_AUTH_TOKEN))
    )) throw new Error("Worker plugin models cannot retain a gateway API key; clear it explicitly");
    if (
      input.agentType === "codex" && input.env.CODEX_PROVIDER_MODE === "gateway" &&
      !plaintextSecrets.OPENAI_API_KEY?.trim()
    ) {
      throw new Error("Codex gateway requires an OPENAI_API_KEY secret");
    }
    const fingerprint = configFingerprint(
      input.agentType,
      input.model,
      input.executionDriver,
      input.resumeOnModelChange,
      input.env,
      Object.fromEntries(
        Object.entries(plaintextSecrets).map(([key, value]) => [
          key,
          this.secretCipher().credentialIdentity(key, value),
        ]),
      ),
      input.modelProvider,
    );
    const revision = {
      id: revisionId,
      profile_id: profile.id,
      revision_number: revisionNumber,
      model: input.model,
      execution_driver: input.executionDriver,
      resume_on_model_change: input.resumeOnModelChange,
      env_json: JSON.stringify(sortRecord(input.env)),
      config_files_json: Object.keys(input.configFiles).length > 0 ? JSON.stringify(sortRecord(input.configFiles)) : null,
      model_provider_json: input.modelProvider ? JSON.stringify(input.modelProvider) : null,
      config_fingerprint: fingerprint,
      validation_state: "draft",
      validation_result_json: null,
      validated_at: null,
      created_by_account_id: actorId ?? null,
      created_at: now,
    } satisfies RevisionRow;
    db.insert(agentProfileRevisions).values(revision).run();
    for (const [key, plaintext] of Object.entries(plaintextSecrets)) {
      const encrypted = this.secretCipher().encrypt({ profileId: profile.id, revisionId, key, plaintext });
      db.insert(agentProfileSecrets).values(toSecretRow(revisionId, key, encrypted, actorId, now)).run();
    }
    return revision;
  }

  private resolveSecrets(
    profileId: string,
    previous: RevisionRow | undefined,
    previousSecrets: SecretRow[],
    updates: Record<string, SecretUpdate>,
  ): Record<string, string> {
    const values: Record<string, string> = {};
    if (previous !== undefined) {
      for (const secret of previousSecrets) {
        values[secret.env_key] = this.secretCipher().decrypt({
          profileId,
          revisionId: previous.id,
          key: secret.env_key,
          ciphertext: secret.ciphertext,
          nonce: secret.nonce,
          authTag: secret.auth_tag,
          algorithm: secret.algorithm as "aes-256-gcm",
          keyVersion: secret.key_version,
          credentialIdentity: secret.credential_identity,
        });
      }
    }
    for (const [key, update] of Object.entries(updates)) {
      if ("clear" in update) delete values[key];
      else values[key] = update.set;
    }
    return values;
  }

  private secretCipher(): AgentSecretCipher {
    if (this.cipher === undefined) {
      const error = new Error("Agent configuration secret key is unavailable");
      error.name = "AgentSecretKeyUnavailableError";
      throw error;
    }
    return this.cipher;
  }
}

function toSecretRow(
  revisionId: string,
  key: string,
  encrypted: EncryptedSecret,
  actorId: string | undefined,
  now: number,
): SecretRow {
  return {
    revision_id: revisionId,
    env_key: key,
    ciphertext: encrypted.ciphertext,
    nonce: encrypted.nonce,
    auth_tag: encrypted.authTag,
    algorithm: encrypted.algorithm,
    key_version: encrypted.keyVersion,
    credential_identity: encrypted.credentialIdentity,
    updated_by_account_id: actorId ?? null,
    updated_at: now,
  };
}

function configFingerprint(
  agentType: string,
  model: string,
  executionDriver: ExecutionDriver,
  resume: boolean,
  env: Record<string, string>,
  secretIdentities: Record<string, string>,
  modelProvider?: ModelProviderReference,
): string {
  return createHash("sha256").update(JSON.stringify({
    agentType,
    model,
    ...(executionDriver === "stdio" ? {} : { executionDriver }),
    resume,
    env: sortRecord(env),
    secretIdentities: sortRecord(secretIdentities),
    ...(modelProvider ? { modelProvider } : {}),
  })).digest("hex");
}

function sortRecord(values: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(values).toSorted(([a], [b]) => a.localeCompare(b)));
}

function parseObject(value: string): Record<string, string> {
  const parsed = JSON.parse(value) as unknown;
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  return parsed as Record<string, string>;
}
