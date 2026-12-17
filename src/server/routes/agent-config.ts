import {AgentError, AgentStore, resourceOwnerKey, resourceOwnerOf, type ResourceOwner} from "@/agents/agent-store";
import {TeamStore} from "@/teams/team-store";
import { Hono, type Context } from "hono";

import {
  ActiveAgentConfigService,
  AgentProfileConnectionTester,
  AgentProfileStore,
  agentTypeDescriptors,
  type AgentConnectionTestExecutor,
  type AgentSecretCipher,
} from "@/agent-config";
import type { DrizzleDB } from "@/data";
import type {ModelProviderService} from "@/model-providers/service";
import {ExecutionError} from "@luna/execution-store";
import { isGuardResponse, requireDashboardOnly } from "../auth/guards";

export interface AgentConfigRouteOptions {
  readonly db: DrizzleDB;
  readonly cipher: AgentSecretCipher | undefined;
  readonly connectionExecutor?: AgentConnectionTestExecutor;
  readonly modelProviders?: ModelProviderService;
}

/**
 * Which model library a request acts on, and how much of it the caller may see or change.
 * `?agentId=` selects the library that Agent uses (its owner's, or its team's); `?teamId=` selects a
 * team's library directly; otherwise it is the signed-in account's personal library.
 */
interface LibraryAccess {
  readonly owner: ResourceOwner;
  /** Create, edit, test and delete profiles. */
  readonly manage: boolean;
  /** Read profile details; a team member who is not a manager sees profile names only. */
  readonly details: boolean;
}

export function createAgentConfigRoutes(options: AgentConfigRouteOptions) {
  const actor = (c: Context) => (c as any).get("agentConfigActorId") as string;
  const library = (c: Context) => (c as any).get("agentConfigLibrary") as LibraryAccess;
  /** The gateway login owner of the library: the account, or `team:<id>`. */
  const libraryKey = (c: Context) => resourceOwnerKey(library(c).owner);
  const profiles = (c: Context) => new AgentProfileStore(options.db, options.cipher, library(c).owner);
  const requireManage = (c: Context) => { if (!library(c).manage) throw new AgentError("team_manager_required", 403); };
  const requireDetails = (c: Context) => { if (!library(c).details) throw new AgentError("team_manager_required", 403); };
  /** Activation and status act on one owned Agent; the profile library itself is account-level. */
  const agentOf = (c: Context) => {
    const agentId = (c as any).get("agentConfigAgentId") as string | undefined;
    if (!agentId) throw new AgentError("agent_scope_required", 400);
    return agentId;
  };
  const active = new ActiveAgentConfigService(options.db, options.cipher);
  const tester = new AgentProfileConnectionTester(options.connectionExecutor);
  const validate = async(c:Context, source:unknown, model:string) => {
    if(source == null)return;
    if(!options.modelProviders)throw new AgentError("model_provider_unsupported",409);
    await options.modelProviders.validateReference(libraryKey(c),source,model);
  };

  return new Hono()
    .use("*", async (c, next) => {
      const admin = requireDashboardOnly(c);
      if (isGuardResponse(admin)) return admin;
      const accountId = admin.account.id, agentId = c.req.query("agentId"), teamId = c.req.query("teamId");
      const teams = new TeamStore(options.db);
      let access: LibraryAccess = {owner: {kind: "account", id: accountId}, manage: true, details: true};
      if (agentId) {
        // Activation and status act on one owned Agent, which uses its owner's or its team's library.
        const agent = new AgentStore(options.db).requirePermission(accountId, agentId, "settings");
        if (teamId !== undefined && teamId !== (agent.teamId ?? "")) throw new AgentError("scope_mismatch", 409);
        (c as any).set("agentConfigAgentId",agentId);
        const owner = resourceOwnerOf(agent);
        if (owner.kind === "team") {
          const manage = teams.isManager(accountId, owner.id);
          access = {owner, manage, details: true};
        }
      } else if (teamId) {
        const {membership} = teams.requireMember(accountId, teamId);
        const manage = membership.role === "owner" || membership.role === "admin";
        access = {owner: {kind: "team", id: teamId}, manage, details: manage};
      }
      (c as any).set("agentConfigLibrary", access);
      (c as any).set("agentConfigActorId", accountId);
      await next();
    })
    .onError((error,c) => {
      if (error instanceof AgentError) return c.json({status:"error",code:error.code},error.status);
      throw error;
    })
    .get("/status", (c) => {
      const agentId = (c as any).get("agentConfigAgentId") as string | undefined;
      const status = agentId ? profiles(c).status(agentId) : profiles(c).spaceStatus();
      if (status.status === "setup_required") return c.json(status);
      return c.json({
        status: "ready",
        source: status.source,
        active: {
          profileId: status.active.id,
          revisionId: status.revision.id,
          name: status.active.name,
          agentType: status.active.agentType,
          model: status.revision.model,
          executionDriver: status.revision.executionDriver,
          resumeOnModelChange: status.revision.resumeOnModelChange,
        },
      });
    })
    .get("/types", (c) => c.json({ types: agentTypeDescriptors }))
    .get("/profiles", (c) => {
      const list = profiles(c).listProfiles();
      if (library(c).details) return c.json({ profiles: list });
      // Team members see which models the team has, never their connection settings.
      return c.json({ profiles: list.map(profile => ({ id: profile.id, name: profile.name, agentType: profile.agentType,
        teamId: profile.teamId, model: profile.latestRevision.model, validationState: profile.latestRevision.validationState })) });
    })
    .post("/profiles", async (c) => {
      try {
        requireManage(c);
        const body = await c.req.json<Record<string, unknown>>();
        await validate(c,body.modelProvider,body.model as string);
        const profile = profiles(c).createProfile({
          ...body,
          actorId: actor(c),
        } as never);
        return c.json({ profile }, 201);
      } catch (error) {
        return domainError(c, error);
      }
    })
    .get("/profiles/:id", (c) => {
      requireDetails(c);
      const profile = profiles(c).getProfile(c.req.param("id"));
      return profile === undefined
        ? c.json({ status: "error", code: "not_found", message: "Agent profile not found" }, 404)
        : c.json({ profile });
    })
    .post("/profiles/:id/revisions", async (c) => {
      try {
        requireManage(c);
        const body = await c.req.json<Record<string, unknown>>();
        await validate(c,body.modelProvider === undefined ? profiles(c).getProfile(c.req.param("id"))?.latestRevision.modelProvider : body.modelProvider,body.model as string);
        const revision = profiles(c).createRevision(c.req.param("id"), {
          ...body,
          actorId: actor(c),
        } as never);
        return c.json({ revision }, 201);
      } catch (error) {
        return domainError(c, error);
      }
    })
    .post("/revisions/:id/test", async (c) => {
      try {
        requireManage(c);
        const revisionId = c.req.param("id");
        if (!profiles(c).getRevision(revisionId)) return c.json({status:"error",code:"not_found"},404);
        const snapshot = active.resolveAccountRevision(library(c).owner, revisionId);
        // A plugin model is tested like any gateway model, with a short-lived gateway key.
        const result = snapshot.modelProvider
          ? await options.modelProviders!.test(libraryKey(c),snapshot.modelProvider,snapshot.model,
            env=>tester.testSnapshot({...snapshot,env:{...snapshot.env,...env}}),snapshot.agentType)
          : await tester.testSnapshot(snapshot);
        await validate(c,snapshot.modelProvider,snapshot.model);
        const revision = profiles(c).recordValidation(revisionId, result);
        return c.json({ result, revision }, result.success ? 200 : 422);
      } catch (error) {
        return domainError(c, error);
      }
    })
    .post("/revisions/:id/activate", async (c) => {
      try {
        if (!profiles(c).getRevision(c.req.param("id"))) return c.json({status:"error",code:"not_found"},404);
        const revision=profiles(c).getRevision(c.req.param("id"))!;
        await validate(c,revision.modelProvider,revision.model);
        const agentId = (c as any).get("agentConfigAgentId") as string | undefined;
        if (agentId) {
          const snapshot = active.activate(agentId, c.req.param("id"), actor(c));
          return c.json({ status: "ok", active: publicSnapshot(snapshot) });
        }
        requireManage(c);
        const snapshot = active.activateSpaceDefault(library(c).owner, c.req.param("id"), actor(c));
        return c.json({ status: "ok", active: publicSpaceSnapshot(snapshot) });
      } catch (error) {
        return domainError(c, error);
      }
    })
    .delete("/active", (c) => {
      try {
        active.clearAgentOverride(agentOf(c), actor(c));
        return c.json({ status: "ok" });
      } catch (error) {
        return domainError(c, error);
      }
    })
    .delete("/profiles/:id", (c) => {
      try {
        requireManage(c);
        profiles(c).deleteProfile(c.req.param("id"), actor(c));
        return c.json({ status: "ok" });
      } catch (error) {
        return domainError(c, error);
      }
    });
}

function publicSnapshot(snapshot: ReturnType<ActiveAgentConfigService["resolveExecutionSnapshot"]>) {
  return {
    agentId: snapshot.agentId,
    profileId: snapshot.profileId,
    revisionId: snapshot.revisionId,
    agentType: snapshot.agentType,
    model: snapshot.model,
    executionDriver: snapshot.executionDriver,
    resumeOnModelChange: snapshot.resumeOnModelChange,
    activationSequence: snapshot.activationSequence,
  };
}

function publicSpaceSnapshot(snapshot: ReturnType<ActiveAgentConfigService["activateSpaceDefault"]>) {
  return {
    ownerKey: snapshot.ownerKey,
    profileId: snapshot.profileId,
    revisionId: snapshot.revisionId,
    agentType: snapshot.agentType,
    model: snapshot.model,
    executionDriver: snapshot.executionDriver,
    resumeOnModelChange: snapshot.resumeOnModelChange,
    activationSequence: snapshot.activationSequence,
  };
}

function domainError(c: Parameters<Parameters<Hono["onError"]>[0]>[1], error: unknown) {
  if(error instanceof AgentError && error.code==="agent_profile_in_use")return c.json({status:"error",code:error.code,message:"该模型配置正在被分身使用，请先在分身设置中改为跟随激活配置或选择其他模型。"},409);
  if(error instanceof AgentError && error.code==="agent_profile_name_taken")return c.json({status:"error",code:error.code,message:"同类型下已存在同名模型配置，请更换配置名称。"},409);
  if (error instanceof AgentError) return c.json({status:"error",code:error.code},error.status);
  if (error instanceof ExecutionError) return c.json({status:"error",code:error.code},error.status as 400);
  const message = error instanceof Error ? error.message : String(error);
  const conflict = /validated before activation|active Agent profile/i.test(message);
  return c.json({
    status: "error",
    code: conflict ? "agent_profile_not_validated" : "agent_profile_invalid",
    message,
  }, conflict ? 409 : 400);
}
