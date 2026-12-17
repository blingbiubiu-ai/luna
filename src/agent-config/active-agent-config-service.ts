import {executionReference, executionReferenceSchema, type AgentExecutionReference} from "./execution-reference";
import { ModelProviderReference } from "@luna/runner-protocol";
import {AgentError, AgentStore, profileServesAgent, resourceOwnerKey, resourceOwnerOf, type ResourceOwner} from "@/agents/agent-store";
import {AgentTaskDefaultModelStore} from "@/agents/agent-task-default-model-store";
import {ShadowModelSelectionStore} from "@/agents/shadow-model-selection-store";
import {TaskScopeResolver} from "@/agents/task-scope";
import type {AgentScope} from "@/agents/agent-store";
import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";

import type { DrizzleDB } from "@/data";
import {
  activeAgentConfig,
  agentProfileRevisions,
  agentProfiles,
  agentProfileSecrets,
  agentTaskRoles,
  lunaAgents,
  spaceDefaultModels,
  tasks,
} from "@/data/schema";
import { agentTypeDescriptor, isAgentType } from "./type-registry";
import type { AgentSecretCipher } from "./secret-cipher";
import { isExecutionDriver, type AgentType, type ExecutionDriver } from "./types";

export class AgentNotConfiguredError extends Error {
  readonly code = "agent_not_configured";

  constructor() {
    super("No Agent profile is active. Configure one in Dashboard first.");
    this.name = "AgentNotConfiguredError";
  }
}

export interface AgentExecutionSnapshot {
  readonly modelProvider?: ModelProviderReference;
  readonly agentId: string;
  readonly profileId: string;
  readonly revisionId: string;
  readonly activationSequence: number;
  readonly agentType: AgentType;
  readonly model: string;
  readonly executionDriver: ExecutionDriver;
  readonly resumeOnModelChange: boolean;
  readonly env: Readonly<Record<string, string>>;
  readonly configFiles?: Readonly<Record<string, string>>;
  readonly providerFingerprint: string;
  readonly modelFingerprint: string;
  readonly configFingerprint: string;
}

export interface SpaceDefaultSnapshot extends Omit<AgentExecutionSnapshot, "agentId"> {
  readonly ownerKey: string;
}

/** Whether an Agent has a usable default model via either its own override or its owning space's default. */
export function agentHasDefaultModel(db: DrizzleDB, agentId: string): boolean {
  const override = db.select({ agentId: activeAgentConfig.agent_id }).from(activeAgentConfig)
    .where(eq(activeAgentConfig.agent_id, agentId)).get();
  if (override) return true;
  const agent = db.select({ ownerAccountId: lunaAgents.ownerAccountId, teamId: lunaAgents.teamId })
    .from(lunaAgents).where(eq(lunaAgents.id, agentId)).get();
  if (!agent) return false;
  const ownerKey = resourceOwnerKey(resourceOwnerOf(agent));
  return Boolean(db.select({ ownerKey: spaceDefaultModels.owner_key }).from(spaceDefaultModels)
    .where(eq(spaceDefaultModels.owner_key, ownerKey)).get());
}

export class ActiveAgentConfigService {
  constructor(
    private readonly db: DrizzleDB,
    private readonly cipher: AgentSecretCipher | undefined,
  ) {}

  activate(agentId: string, revisionId: string, actorId: string): AgentExecutionSnapshot {
    return this.db.transaction(() => {
      const agent = new AgentStore(this.db).requirePermission(actorId, agentId, "settings");
      const revision = this.db.select().from(agentProfileRevisions)
        .where(eq(agentProfileRevisions.id, revisionId)).get();
      if (revision === undefined) throw new Error(`Agent profile revision not found: ${revisionId}`);
      if (revision.validation_state !== "validated") {
        throw new Error("Agent profile revision must be validated before activation");
      }
      const profile = this.db.select().from(agentProfiles)
        .where(eq(agentProfiles.id, revision.profile_id)).get();
      if (profile === undefined || !profileServesAgent(profile, agent) || profile.deleted_at !== null) {
        throw new Error(`Agent profile not found: ${revision.profile_id}`);
      }
      agentTypeDescriptor(profile.agent_type);
      const current = this.db.select().from(activeAgentConfig)
        .where(eq(activeAgentConfig.agent_id, agentId)).get();
      const values = {
        agent_id: agentId,
        agent_type: profile.agent_type,
        profile_id: profile.id,
        revision_id: revision.id,
        activation_sequence: (current?.activation_sequence ?? 0) + 1,
        activated_by_account_id: actorId,
        activated_at: Date.now(),
      };
      this.db.insert(activeAgentConfig).values(values).onConflictDoUpdate({
        target: activeAgentConfig.agent_id,
        set: values,
      }).run();
      return this.resolveExecutionSnapshot(agentId);
    });
  }

  /** Sets the default model for a personal account or team space (independent of individual Agents). */
  activateSpaceDefault(owner: ResourceOwner, revisionId: string, actorId: string): SpaceDefaultSnapshot {
    return this.db.transaction(() => {
      const revision = this.db.select().from(agentProfileRevisions)
        .where(eq(agentProfileRevisions.id, revisionId)).get();
      if (revision === undefined) throw new Error(`Agent profile revision not found: ${revisionId}`);
      if (revision.validation_state !== "validated") {
        throw new Error("Agent profile revision must be validated before activation");
      }
      const profile = this.db.select().from(agentProfiles)
        .where(eq(agentProfiles.id, revision.profile_id)).get();
      const targetScope = owner.kind === "team"
        ? { ownerAccountId: "", teamId: owner.id }
        : { ownerAccountId: owner.id, teamId: null };
      if (profile === undefined || !profileServesAgent(profile, targetScope) || profile.deleted_at !== null) {
        throw new Error(`Agent profile not found: ${revision.profile_id}`);
      }
      agentTypeDescriptor(profile.agent_type);
      const ownerKey = resourceOwnerKey(owner);
      const current = this.db.select().from(spaceDefaultModels)
        .where(eq(spaceDefaultModels.owner_key, ownerKey)).get();
      const activationSequence = (current?.activation_sequence ?? 0) + 1;
      const values = {
        owner_key: ownerKey,
        account_id: owner.kind === "account" ? owner.id : null,
        team_id: owner.kind === "team" ? owner.id : null,
        agent_type: profile.agent_type,
        profile_id: profile.id,
        revision_id: revision.id,
        activation_sequence: activationSequence,
        activated_by_account_id: actorId,
        activated_at: Date.now(),
      };
      this.db.insert(spaceDefaultModels).values(values).onConflictDoUpdate({
        target: spaceDefaultModels.owner_key,
        set: values,
      }).run();
      return Object.freeze({
        ownerKey,
        activationSequence,
        ...this.resolveAccountRevision(owner, revision.id),
      });
    });
  }

  /** Clears a per-Agent override so the Agent falls back to its owning space's default model. */
  clearAgentOverride(agentId: string, actorId: string): void {
    this.db.transaction(() => {
      new AgentStore(this.db).requirePermission(actorId, agentId, "settings");
      this.db.delete(activeAgentConfig).where(eq(activeAgentConfig.agent_id, agentId)).run();
    });
  }

  resolveExecutionSnapshot(agentId: string): AgentExecutionSnapshot {
    const agent = this.requireActiveAgent(agentId);
    const active = this.db.select().from(activeAgentConfig)
      .where(eq(activeAgentConfig.agent_id, agentId)).get();
    if (active !== undefined) {
      return this.resolveRevisionSnapshot(agentId, active.revision_id, active.activation_sequence);
    }
    const spaceDefault = this.db.select().from(spaceDefaultModels)
      .where(eq(spaceDefaultModels.owner_key, resourceOwnerKey(resourceOwnerOf(agent)))).get();
    if (spaceDefault !== undefined) {
      return this.resolveRevisionSnapshot(agentId, spaceDefault.revision_id, spaceDefault.activation_sequence);
    }
    throw new AgentNotConfiguredError();
  }

  resolveShadowExecutionSnapshot(scope:AgentScope):AgentExecutionSnapshot {
    new TaskScopeResolver(this.db).active(scope);
    const selection=new ShadowModelSelectionStore(this.db).get(scope);
    if(selection.mode==="inherit")return this.resolveExecutionSnapshot(scope.agentId);
    const revision=this.db.select().from(agentProfileRevisions).where(eq(agentProfileRevisions.id,selection.revisionId)).get();
    if(!revision || revision.validation_state!=="validated")throw new AgentError("shadow_model_not_validated",409);
    const snapshot=this.resolveRevisionSnapshot(scope.agentId,selection.revisionId);
    if(snapshot.profileId!==selection.profileId)throw new AgentError("shadow_model_unavailable",409);
    return snapshot;
  }

  resolveTaskExecutionSnapshot(scope: AgentScope, taskId: string): AgentExecutionSnapshot {
    new TaskScopeResolver(this.db).active(scope);
    const task = this.db
      .select({ agentId: tasks.agent_id, taskRoleId: tasks.task_role_id })
      .from(tasks)
      .where(eq(tasks.id, taskId))
      .get();
    if (task?.taskRoleId && task.agentId === scope.agentId) {
      const role = this.db
        .select()
        .from(agentTaskRoles)
        .where(eq(agentTaskRoles.id, task.taskRoleId))
        .get();
      if (role && role.agentId === scope.agentId && role.enabled) {
        const revision = this.db
          .select()
          .from(agentProfileRevisions)
          .where(eq(agentProfileRevisions.id, role.revisionId))
          .get();
        if (!revision || revision.validation_state !== "validated") {
          throw new AgentError("task_role_model_not_validated", 409);
        }
        const snapshot = this.resolveRevisionSnapshot(scope.agentId, role.revisionId);
        if (snapshot.profileId !== role.profileId) {
          throw new AgentError("task_role_model_unavailable", 409);
        }
        return snapshot;
      }
    }
    const taskDefault = new AgentTaskDefaultModelStore(this.db).get(scope.agentId);
    if (taskDefault.mode === "fixed") {
      const revision = this.db
        .select()
        .from(agentProfileRevisions)
        .where(eq(agentProfileRevisions.id, taskDefault.revisionId))
        .get();
      if (!revision || revision.validation_state !== "validated") {
        throw new AgentError("task_default_model_not_validated", 409);
      }
      const snapshot = this.resolveRevisionSnapshot(scope.agentId, taskDefault.revisionId);
      if (snapshot.profileId !== taskDefault.profileId) {
        throw new AgentError("task_default_model_unavailable", 409);
      }
      return snapshot;
    }
    return this.resolveShadowExecutionSnapshot(scope);
  }

  resolveActiveAgentType(agentId: string): AgentType {
    const agent = this.requireActiveAgent(agentId);
    const active = this.db.select().from(activeAgentConfig)
      .where(eq(activeAgentConfig.agent_id, agentId)).get();
    if (active !== undefined && isAgentType(active.agent_type)) return active.agent_type;
    const spaceDefault = this.db.select().from(spaceDefaultModels)
      .where(eq(spaceDefaultModels.owner_key, resourceOwnerKey(resourceOwnerOf(agent)))).get();
    if (spaceDefault !== undefined && isAgentType(spaceDefault.agent_type)) return spaceDefault.agent_type;
    throw new AgentNotConfiguredError();
  }

  resolvePinnedSnapshot(agentId:string, reference:AgentExecutionReference):AgentExecutionSnapshot {
    this.requireActiveAgent(agentId);
    const expected=executionReferenceSchema.parse(reference);
    if(expected.agentId!==agentId) throw new AgentError("execution_config_scope_mismatch",409);
    const snapshot=this.resolveRevisionSnapshot(agentId,expected.revisionId,expected.activationSequence);
    if(JSON.stringify(executionReference(snapshot))!==JSON.stringify(expected)) throw new AgentError("execution_config_changed",409);
    return snapshot;
  }

  private requireActiveAgent(agentId: string) {
    const agent = new AgentStore(this.db).get(agentId);
    if (agent.status !== "active") throw new AgentError("agent_disabled",409);
    return agent;
  }

  resolveRevisionSnapshot(
    agentId: string,
    revisionId: string,
    activationSequence = 0,
  ): AgentExecutionSnapshot {
    const agent = new AgentStore(this.db).get(agentId);
    if (agent.status === "deleted") throw new AgentError("agent_deleted",404);
    return Object.freeze({ agentId, activationSequence, ...this.resolveAccountRevision(resourceOwnerOf(agent), revisionId) });
  }

  /** A revision of an account's or team's profile library, independent of any Agent (connection tests). */
  resolveAccountRevision(library: string | ResourceOwner, revisionId: string): Omit<AgentExecutionSnapshot, "agentId" | "activationSequence"> {
    const owner: ResourceOwner = typeof library === "string" ? {kind: "account", id: library} : library;
    const revision = this.db.select().from(agentProfileRevisions)
      .where(eq(agentProfileRevisions.id, revisionId)).get();
    const profile = revision === undefined ? undefined : this.db.select().from(agentProfiles)
      .where(eq(agentProfiles.id, revision.profile_id)).get();
    if (revision === undefined || profile === undefined || !profileServesAgent(profile, owner.kind === "team" ? {ownerAccountId: "", teamId: owner.id} : {ownerAccountId: owner.id, teamId: null}) || profile.deleted_at !== null ||
      !isAgentType(profile.agent_type)) {
      throw new AgentNotConfiguredError();
    }
    const agentType = profile.agent_type;
    const env = JSON.parse(revision.env_json) as Record<string, string>;
    const secretRows = this.db.select().from(agentProfileSecrets)
      .where(eq(agentProfileSecrets.revision_id, revision.id)).all();
    if (secretRows.length > 0 && this.cipher === undefined) {
      const error = new Error("Agent configuration secret key is unavailable");
      error.name = "AgentSecretKeyUnavailableError";
      throw error;
    }
    for (const secret of secretRows) {
      env[secret.env_key] = this.cipher!.decrypt({
        profileId: profile.id,
        revisionId: revision.id,
        key: secret.env_key,
        ciphertext: secret.ciphertext,
        nonce: secret.nonce,
        authTag: secret.auth_tag,
        algorithm: secret.algorithm as "aes-256-gcm",
        keyVersion: secret.key_version,
        credentialIdentity: secret.credential_identity,
      });
    }

    const descriptor = agentTypeDescriptor(agentType);
    const known = new Map(descriptor.envFields.map((field) => [field.key, field] as const));
    const providerEnv: Record<string, string> = {};
    const modelEnv: Record<string, string> = {};
    for (const [key, value] of Object.entries(env)) {
      const field = known.get(key);
      if (field?.sensitive === true) continue;
      if (field?.affectsProviderIdentity === false) modelEnv[key] = value;
      else providerEnv[key] = value;
    }
    const credentialIdentities = Object.fromEntries(
      secretRows.map((secret) => [secret.env_key, secret.credential_identity]),
    );
    const modelProvider = revision.model_provider_json ? ModelProviderReference.parse(JSON.parse(revision.model_provider_json)) : undefined;
    const configFiles = revision.config_files_json ? JSON.parse(revision.config_files_json) as Record<string, string> : undefined;
    return {
      ...(modelProvider ? { modelProvider } : {}),
      ...(configFiles && Object.keys(configFiles).length > 0 ? { configFiles: Object.freeze({ ...configFiles }) } : {}),
      profileId: profile.id,
      revisionId: revision.id,
      agentType,
      model: revision.model,
      executionDriver: isExecutionDriver(revision.execution_driver) ? revision.execution_driver : "stdio",
      resumeOnModelChange: revision.resume_on_model_change,
      env: Object.freeze({ ...env }),
      providerFingerprint: hash({ agentType, providerEnv, credentialIdentities, ...(modelProvider ? { modelProvider } : {}) }),
      modelFingerprint: hash({ model: revision.model, modelEnv }),
      configFingerprint: revision.config_fingerprint,
    };
  }
}

function hash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
