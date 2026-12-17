import { timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { ExecutionError } from "@luna/execution-store";
import { AccountId, Id, ModelProviderReference } from "@luna/runner-protocol";
import type { ModelGatewayManager } from "./manager";

const MAX_BODY = 24 * 1024 * 1024;
const ownerPlugin = z.object({ ownerId: AccountId, pluginId: Id }).strict();

function authorized(request: Request, token: string): boolean {
  const value = request.headers.get("authorization") ?? "";
  const expected = Buffer.from(`Bearer ${token}`);
  const actual = Buffer.from(value);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/**
 * Loopback-only management API for Service: plugin releases, logins, accounts and per-Job keys.
 * It never serves model traffic; containers use the separate model listener.
 */
export function adminHandler(manager: ModelGatewayManager, token: string) {
  return async (request: Request): Promise<Response> => {
    try {
      if (!authorized(request, token)) throw new ExecutionError(401, "gateway_admin_unauthorized");
      const path = new URL(request.url).pathname;
      if (request.method === "GET" && path === "/v1/health") return Response.json({ status: "ok" });
      if (request.method === "GET" && path === "/v1/grants") return Response.json({ grantIds: manager.grantIds() });
      if (request.method === "GET" && path === "/v1/plugins") return Response.json({ pluginIds: manager.accounts.enabledPluginIds() });
      if (request.method !== "POST") throw new ExecutionError(404, "route_not_found");
      if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY) throw new ExecutionError(413, "request_too_large");
      const body = await request.json() as unknown;
      switch (path) {
        case "/v1/install": return Response.json(manager.install(body));
        case "/v1/import": return Response.json(await manager.importAccount(body));
        case "/v1/login/start": return Response.json(await manager.logins.start(body));
        case "/v1/login/poll":
        case "/v1/login/callback":
        case "/v1/login/cancel": {
          const input = z.object({ ownerId: AccountId, flowId: Id, params: z.record(z.string(), z.string()).optional() }).strict().parse(body);
          if (path.endsWith("/poll")) return Response.json(await manager.logins.poll(input.flowId, input.ownerId));
          if (path.endsWith("/callback")) return Response.json(await manager.logins.callback(input.flowId, input.ownerId, input.params ?? {}));
          await manager.logins.cancel(input.flowId, input.ownerId); return Response.json({ cancelled: true });
        }
        case "/v1/account": {
          const input = z.object({ ownerId: AccountId, pluginId: Id, providerId: Id }).strict().parse(body);
          return Response.json(manager.accounts.current(input.ownerId, input.pluginId, input.providerId));
        }
        case "/v1/summary": {
          const input = z.object({ ownerId: AccountId, reference: ModelProviderReference }).strict().parse(body);
          manager.accounts.credential(input.ownerId, input.reference);
          return Response.json(manager.accounts.summary(input.reference.credentialRevision));
        }
        case "/v1/check": {
          const input = z.object({ ownerId: AccountId, reference: ModelProviderReference, model: z.string().min(1) }).strict().parse(body);
          manager.check(input.ownerId, input.reference, input.model); return Response.json({ valid: true });
        }
        case "/v1/refresh": {
          const input = z.object({ ownerId: AccountId, reference: ModelProviderReference }).strict().parse(body);
          return Response.json(await manager.refresh(input.ownerId, input.reference));
        }
        case "/v1/disable": {
          const input = ownerPlugin.parse(body); manager.disable(input.ownerId, input.pluginId); return Response.json({ disabled: true });
        }
        case "/v1/disable-plugin": {
          manager.disablePlugin(z.object({ pluginId: Id }).strict().parse(body).pluginId); return Response.json({ disabled: true });
        }
        case "/v1/grants": return Response.json(manager.grant(body));
        case "/v1/grants/revoke": return Response.json(manager.revoke(z.object({ grantId: Id }).strict().parse(body).grantId));
        default: throw new ExecutionError(404, "route_not_found");
      }
    } catch (error) {
      const status = error instanceof ExecutionError ? error.status : error instanceof z.ZodError || error instanceof SyntaxError ? 400 : 500;
      const code = error instanceof ExecutionError ? error.code : status === 400 ? "invalid_request" : "gateway_internal_error";
      if (status === 500) console.error(JSON.stringify({ level: "error", msg: "model gateway admin request failed", error: String(error) }));
      return Response.json({ status: "error", code }, { status });
    }
  };
}

export interface GatewayListeners { model: ReturnType<typeof Bun.serve>; admin: ReturnType<typeof Bun.serve> }

/**
 * Model streams can stay silent while the upstream reasons, so the model listener has no idle timeout.
 * Request body size on the model path is left to the upstream provider rather than capped in the gateway.
 */
export function startGateway(manager: ModelGatewayManager, token: string, options: { modelHost: string; modelPort: number; adminPort: number }): GatewayListeners {
  const model = Bun.serve({ hostname: options.modelHost, port: options.modelPort, idleTimeout: 0, maxRequestBodySize: Number.MAX_SAFE_INTEGER,
    fetch: request => manager.fetch(request) });
  const admin = Bun.serve({ hostname: "127.0.0.1", port: options.adminPort, idleTimeout: 120, maxRequestBodySize: MAX_BODY,
    fetch: adminHandler(manager, token) });
  return { model, admin };
}
