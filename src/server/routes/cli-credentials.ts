import { Hono } from "hono";
import { z } from "zod";
import { Id } from "@luna/runner-protocol";
import { ExecutionError } from "@luna/execution-store";
import { AgentError, AgentStore } from "@/agents/agent-store";
import type { CliCredentialService } from "@/cli-credentials";
import type { DrizzleDB } from "@/data";
import type { LunaAccessTokenClaims } from "../auth/access-token-service";
import { isGuardResponse, requireDashboardOnly } from "../auth/guards";

const target = z.object({ pluginId: Id, providerId: Id }).strict();

export function createCliCredentialCallbackRoutes(service: CliCredentialService, db?: DrizzleDB) {
  const routes = new Hono().onError((error, c) => {
    const code = error instanceof AgentError || error instanceof ExecutionError ? error.code : "cli_credential_callback_failed";
    c.header("Referrer-Policy", "no-referrer");
    c.header("Cache-Control", "no-store");
    return c.redirect(`/?cliAuthError=${encodeURIComponent(code)}`, 303);
  });

  for (const path of service.callbackPaths()) {
    routes.get(path, async (c) => {
      c.header("Cache-Control", "no-store");
      c.header("Referrer-Policy", "no-referrer");
      const url = new URL(c.req.url);
      if (url.search.length > 65536) return c.text("授权回调过大", 413);
      if (url.searchParams.getAll("flowId").length !== 1) return c.text("授权回调无效", 400);
      const flowId = Id.parse(url.searchParams.get("flowId"));
      const flowToken = url.searchParams.get("flowToken") ?? undefined;
      const auth = requireDashboardOnly(c);
      const accountId = isGuardResponse(auth) ? null : auth.account.id;
      const flowAgentId = service.getFlowAgentId(flowId);
      let authorizedBySession = false;
      if (accountId !== null && flowAgentId && db) {
        try {
          new AgentStore(db).requirePermission(accountId, flowAgentId, "settings");
          authorizedBySession = true;
        } catch {
          authorizedBySession = false;
        }
      }
      if (!authorizedBySession && !flowToken) {
        return c.redirect("/login", 303);
      }
      const params: Record<string, string> = {};
      for (const [key, value] of url.searchParams) {
        if (key === "flowId" || key === "flowToken") continue;
        if (Object.hasOwn(params, key)) return c.text("授权回调无效", 400);
        params[key] = value;
      }
      const result = await service.completeCallback(flowId, params, c.req.path, flowToken, authorizedBySession);
      if (accountId === null || result.fromChat) {
        const safeName = result.displayName.replace(/[<>&"]/g, "");
        return c.html(
          `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>授权成功</title></head><body style="font-family:system-ui,-apple-system,sans-serif;padding:3rem 1.5rem;max-width:480px;margin:0 auto;text-align:center"><h2>✅ ${safeName} 授权成功</h2><p style="color:#555">短期凭据已自动同步到该智能体的运行中分身容器，可以关闭此页面并返回飞书继续对话。</p></body></html>`,
        );
      }
      const query = new URLSearchParams({
        cliAuthOk: "1",
        pluginId: result.pluginId,
        providerId: result.providerId,
      });
      return c.redirect(`/agent/${encodeURIComponent(result.agentId)}/settings/credentials?${query}`, 303);
    });
  }

  return routes;
}

/**
 * Agent-scoped Dashboard CLI credential routes, mounted at `/api/platform/agents/:agentId/cli-credentials`.
 * Both personal Agents and Team Agents share this exact path; access requires the Agent's `settings` permission.
 */
export function createAgentCliCredentialRoutes(service: CliCredentialService, db: DrizzleDB) {
  const agents = new AgentStore(db);
  const requireAgentSettings = (c: Parameters<typeof requireDashboardOnly>[0]) => {
    const auth = requireDashboardOnly(c);
    if (isGuardResponse(auth)) return auth;
    const agentId = c.req.param("agentId");
    if (!agentId) throw new AgentError("agent_not_found", 404);
    const agent = agents.requirePermission(auth.account.id, agentId, "settings");
    return { accountId: auth.account.id, agentId: agent.id };
  };

  return new Hono()
    .onError((error, c) => {
      const status = error instanceof AgentError || error instanceof ExecutionError ? error.status : 422;
      const code = error instanceof AgentError || error instanceof ExecutionError ? error.code : "cli_credential_request_invalid";
      const message = error instanceof Error ? error.message : code;
      return c.json({ status: "error", code, message }, status as 400);
    })
    .get("/accounts", (c) => {
      const access = requireAgentSettings(c);
      if (isGuardResponse(access)) return access;
      return c.json({ providers: service.listAccounts(access.agentId) });
    })
    .post("/auth/start", async (c) => {
      const access = requireAgentSettings(c);
      if (isGuardResponse(access)) return access;
      const input = target.parse(await c.req.json());
      return c.json(await service.startAuth(access.agentId, input.pluginId, input.providerId, new URL(c.req.url).origin));
    })
    .post("/auth/poll", async (c) => {
      const access = requireAgentSettings(c);
      if (isGuardResponse(access)) return access;
      const { flowId } = z.object({ flowId: Id }).strict().parse(await c.req.json());
      return c.json(await service.pollAuth(access.agentId, flowId));
    })
    .post("/auth/cancel", async (c) => {
      const access = requireAgentSettings(c);
      if (isGuardResponse(access)) return access;
      const { flowId } = z.object({ flowId: Id }).strict().parse(await c.req.json());
      return c.json(service.cancelAuth(access.agentId, flowId));
    })
    .post("/refresh", async (c) => {
      const access = requireAgentSettings(c);
      if (isGuardResponse(access)) return access;
      const input = target.parse(await c.req.json());
      const refreshed = await service.refreshAccount(access.agentId, input.pluginId, input.providerId, { force: true });
      return c.json({
        account: refreshed
          ? {
              id: refreshed.id,
              agentId: refreshed.agentId,
              pluginId: refreshed.pluginId,
              providerId: refreshed.providerId,
              status: refreshed.status,
              accountLabel: refreshed.accountLabel,
              materialExpiresAt: refreshed.materialExpiresAt,
              lastRefreshedAt: refreshed.lastRefreshedAt,
              lastError: refreshed.lastError,
              updatedAt: refreshed.updatedAt,
            }
          : null,
      });
    })
    .post("/logout", async (c) => {
      const access = requireAgentSettings(c);
      if (isGuardResponse(access)) return access;
      const input = target.parse(await c.req.json());
      return c.json(await service.logout(access.agentId, input.pluginId, input.providerId));
    })
    .post("/ssh-key/generate", async (c) => {
      const access = requireAgentSettings(c);
      if (isGuardResponse(access)) return access;
      const rawBody = await c.req.text();
      const input = z
        .object({ label: z.string().trim().max(64).optional() })
        .strict()
        .parse(rawBody ? JSON.parse(rawBody) : {});
      return c.json(await service.generateGitSshKey(access.agentId, input.label));
    })
    .post("/ssh-key/import", async (c) => {
      const access = requireAgentSettings(c);
      if (isGuardResponse(access)) return access;
      const input = z
        .object({
          privateKey: z.string().min(1).max(16 * 1024),
          label: z.string().trim().max(64).optional(),
        })
        .strict()
        .parse(await c.req.json());
      return c.json(await service.importGitSshKey(access.agentId, input.privateKey, input.label));
    });
}

/**
 * Runner-scoped CLI credential endpoints (`luna credentials status|auth <providerId>`).
 * Scoped strictly to the calling Runner's Agent; never returns any secrets or tokens.
 */
export function createRunnerCliCredentialRoutes(service: CliCredentialService) {
  return new Hono<{ Variables: { lunaAccessTokenClaims: LunaAccessTokenClaims | undefined } }>()
    .onError((error, c) => {
      const status = error instanceof AgentError || error instanceof ExecutionError ? error.status : 422;
      const code = error instanceof AgentError || error instanceof ExecutionError ? error.code : "cli_credential_request_invalid";
      const message = error instanceof Error ? error.message : code;
      return c.json({ status: "error", code, message }, status as 400);
    })
    .get("/credentials/status", (c) => {
      const claims = c.get("lunaAccessTokenClaims");
      if (claims?.source !== "runner" || claims.role !== "runner" || !claims.agentId || !claims.shadowId) {
        return c.json({ error: "runner_token_required" }, 403);
      }
      return c.json({ providers: service.listAccounts(claims.agentId) });
    })
    .post("/credentials/auth/start", async (c) => {
      const claims = c.get("lunaAccessTokenClaims");
      if (claims?.source !== "runner" || claims.role !== "runner" || !claims.agentId || !claims.shadowId) {
        return c.json({ error: "runner_token_required" }, 403);
      }
      const input = z
        .object({ providerId: Id, pluginId: Id.optional() })
        .strict()
        .parse(await c.req.json());
      const matches = service.listProviders().filter(
        (p) => p.provider.id === input.providerId && (!input.pluginId || p.pluginId === input.pluginId),
      );
      if (matches.length === 0) throw new AgentError("cli_credential_provider_not_found", 404);
      if (matches.length > 1) throw new AgentError("cli_credential_provider_ambiguous", 409);
      const chosen = matches[0]!;
      return c.json(
        await service.startAuth(claims.agentId, chosen.pluginId, chosen.provider.id, new URL(c.req.url).origin, {
          autoPoll: true,
          notifyScope: { agentId: claims.agentId, shadowId: claims.shadowId },
        }),
      );
    });
}
