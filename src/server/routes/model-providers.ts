import { Hono } from "hono";
import { z } from "zod";
import { Id, ModelProviderReference } from "@luna/runner-protocol";
import { ExecutionError } from "@luna/execution-store";
import { AgentError } from "@/agents/agent-store";
import type { ModelProviderService } from "@/model-providers/service";
import type { DrizzleDB } from "@/data";
import { TeamStore } from "@/teams/team-store";
import type { Context } from "hono";
import { isGuardResponse, requireDashboardOnly } from "../auth/guards";

const target = z.object({ pluginId: Id, providerId: Id }).strict();
export function createModelProviderCallbackRoutes(service: ModelProviderService) {
  const routes = new Hono().onError((error, c) => {
    const code = error instanceof AgentError || error instanceof ExecutionError ? error.code : "model_provider_request_invalid";
    c.header("Referrer-Policy", "no-referrer"); c.header("Cache-Control", "no-store");
    return c.redirect(`/?modelLoginError=${encodeURIComponent(code)}`, 303);
  });
  for (const path of service.callbackPaths()) routes.get(path, async c => {
    c.header("Cache-Control", "no-store"); c.header("Referrer-Policy", "no-referrer");
    const auth = requireDashboardOnly(c); if (isGuardResponse(auth)) return c.redirect("/login?next=%2F", 303);
    const url = new URL(c.req.url); if (url.search.length > 65536) return c.text("授权回调过大", 413);
    if (url.searchParams.getAll("flowId").length !== 1) return c.text("授权回调无效", 400);
    const flowId = Id.parse(url.searchParams.get("flowId")); const params: Record<string, string> = {};
    for (const [key, value] of url.searchParams) { if (key === "flowId") continue; if (Object.hasOwn(params, key)) return c.text("授权回调无效", 400); params[key] = value; }
    const result = await service.loginCallback(auth.account.id, flowId, params, c.req.path);
    const query = new URLSearchParams({ modelLogin: flowId, modelPlugin: result.pluginId, modelProvider: result.providerId });
    // A team login returns to the team's model page, a personal one to the account's.
    if (result.owner.startsWith("team:")) return c.redirect(`/teams/${encodeURIComponent(result.owner.slice(5))}?tab=models&${query}`, 303);
    return c.redirect(`/account/models?${query}`, 303);
  });
  return routes;
}
/**
 * Logins and model catalogs of the signed-in account, or with `?teamId=` of a team (owner `team:<id>`);
 * credentials stay in the model gateway. Team members read the team's login; owners and admins change it.
 */
export function createModelProviderRoutes(service: ModelProviderService, db?: DrizzleDB) {
  const ownerOf = (c: Context, accountId: string, change: boolean): string => {
    const teamId = c.req.query("teamId");
    if (!teamId) return accountId;
    if (!db) throw new AgentError("team_not_found", 404);
    const teams = new TeamStore(db);
    if (change) teams.requireManager(accountId, teamId); else teams.requireMember(accountId, teamId);
    return `team:${teamId}`;
  };
  return new Hono().onError((error, c) => {
    const status = error instanceof AgentError || error instanceof ExecutionError ? error.status : 422;
    const code = error instanceof AgentError || error instanceof ExecutionError ? error.code : "model_provider_request_invalid";
    return c.json({ status: "error", code, message: code }, status as 400);
  }).get("/providers", async c => {
    const auth = requireDashboardOnly(c); if (isGuardResponse(auth)) return auth;
    return c.json({ providers: service.providers(), gateway: await service.status() });
  }).post("/account", async c => {
    const auth = requireDashboardOnly(c); if (isGuardResponse(auth)) return auth;
    const input = target.parse(await c.req.json());
    return c.json({ account: await service.account(ownerOf(c, auth.account.id, false), input.pluginId, input.providerId) });
  }).post("/import", async c => {
    const auth = requireDashboardOnly(c); if (isGuardResponse(auth)) return auth;
    if (Number(c.req.header("content-length")) > 65536) return c.json({ code: "request_too_large" }, 413);
    const text = await c.req.text(); if (text.length > 65536) return c.json({ code: "request_too_large" }, 413);
    const input = target.extend({ requestId: Id, expectedRevision: Id.nullable(), credential: z.unknown() }).strict().parse(JSON.parse(text));
    return c.json({ account: await service.importAccount(ownerOf(c, auth.account.id, true), input) });
  }).post("/refresh", async c => {
    const auth = requireDashboardOnly(c); if (isGuardResponse(auth)) return auth;
    const input = z.object({ reference: ModelProviderReference }).strict().parse(await c.req.json());
    return c.json({ models: await service.refresh(ownerOf(c, auth.account.id, true), input.reference) });
  }).post("/login/start", async c => {
    const auth = requireDashboardOnly(c); if (isGuardResponse(auth)) return auth;
    const input = target.extend({ expectedRevision: Id.nullable() }).strict().parse(await c.req.json());
    return c.json(await service.startLogin(ownerOf(c, auth.account.id, true), input, new URL(c.req.url).origin, auth.account.id));
  }).post("/login/poll", async c => {
    const auth = requireDashboardOnly(c); if (isGuardResponse(auth)) return auth; const { flowId } = z.object({ flowId: Id }).strict().parse(await c.req.json());
    return c.json(await service.pollLogin(auth.account.id, flowId));
  }).post("/login/callback", async c => {
    const auth = requireDashboardOnly(c); if (isGuardResponse(auth)) return auth;
    const { flowId, callbackUrl } = z.object({ flowId: Id, callbackUrl: z.string().min(1).max(65536) }).strict().parse(await c.req.json());
    return c.json(await service.submitCallbackUrl(auth.account.id, flowId, callbackUrl));
  }).post("/login/cancel", async c => {
    const auth = requireDashboardOnly(c); if (isGuardResponse(auth)) return auth; const { flowId } = z.object({ flowId: Id }).strict().parse(await c.req.json());
    return c.json(await service.cancelLogin(auth.account.id, flowId));
  }).post("/logout", async c => {
    const auth = requireDashboardOnly(c); if (isGuardResponse(auth)) return auth;
    const input = target.parse(await c.req.json());
    return c.json(await service.logout(ownerOf(c, auth.account.id, true), input.pluginId, input.providerId));
  }).post("/info", async c => {
    const auth = requireDashboardOnly(c); if (isGuardResponse(auth)) return auth; const { reference } = z.object({ reference: ModelProviderReference }).strict().parse(await c.req.json());
    return c.json(await service.info(ownerOf(c, auth.account.id, false), reference));
  });
}
