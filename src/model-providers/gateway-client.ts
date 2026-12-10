import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { ExecutionError } from "@luna/execution-store";
import { config } from "@/shared/config";
import { ModelGatewayOriginUrl } from "@/shared/config/schema";

/** The gateway's container-facing model API lives under this prefix on its model listener. */
export const MODEL_GATEWAY_ROUTE_PREFIX = "/model/v1";

export interface ModelGatewayClient {
  call<T = unknown>(method: "GET" | "POST", path: string, body?: unknown, signal?: AbortSignal): Promise<T>;
}

function adminToken(home: string): string {
  const path = join(home, "admin.token");
  try {
    if ((statSync(path).mode & 0o077) !== 0) throw new ExecutionError(503, "model_gateway_token_insecure");
    return readFileSync(path, "utf8").trim();
  } catch (error) {
    if (error instanceof ExecutionError) throw error;
    throw new ExecutionError(503, "model_gateway_unavailable");
  }
}

/**
 * Loopback management client for the model gateway. The token file is read per call so a
 * gateway that starts after Service (and creates the token) is picked up without a restart.
 */
export function modelGatewayClient(options: { adminUrl?: string; home?: string } = {}): ModelGatewayClient {
  const adminUrl = (options.adminUrl ?? config.modelGateway.adminUrl).replace(/\/$/, "");
  const home = options.home ?? config.modelGateway.home ?? join(config.paths.home, "model-gateway");
  return {
    async call<T>(method: "GET" | "POST", path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
      let response: Response;
      try {
        response = await fetch(`${adminUrl}${path}`, { method, redirect: "error", signal: signal ?? AbortSignal.timeout(35_000),
          headers: { authorization: `Bearer ${adminToken(home)}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      } catch (error) {
        if (error instanceof ExecutionError) throw error;
        signal?.throwIfAborted();
        throw new ExecutionError(503, "model_gateway_unavailable");
      }
      const payload = await response.json().catch(() => null) as { code?: unknown } | null;
      if (!response.ok) {
        const code = typeof payload?.code === "string" && /^[a-z_]+$/.test(payload.code) ? payload.code : "model_gateway_request_failed";
        throw new ExecutionError(response.status, code);
      }
      return payload as T;
    },
  };
}

/**
 * The model base URL a container should use: the Worker-reported gateway address when the Worker
 * configures one, otherwise the Service-host gateway for the same-host Worker, or the Service's
 * default `modelGateway.publicUrl` (or `LUNA_MODEL_GATEWAY_PUBLIC_URL`) for remote Workers.
 * Loopback addresses are rewritten to Docker's host gateway, which Worker containers map.
 */
export function containerModelBaseUrl(
  prepared: { env: Record<string, string>; local: boolean } | undefined,
  options: { publicUrl?: string } = {},
): string {
  const reported = prepared?.env.LUNA_MODEL_GATEWAY_URL;
  const envPublicUrl = process.env.LUNA_MODEL_GATEWAY_PUBLIC_URL?.trim();
  const publicUrl = options.publicUrl
    ?? config.modelGateway.publicUrl
    ?? (envPublicUrl ? ModelGatewayOriginUrl.parse(envPublicUrl) : undefined);
  const base = reported ?? (prepared ? (prepared.local ? config.modelGateway.modelUrl : publicUrl) : undefined);
  if (!base) throw new ExecutionError(409, "model_gateway_not_configured_for_worker");
  const url = new URL(base);
  if (["127.0.0.1", "localhost", "0.0.0.0", "[::1]", "::1"].includes(url.hostname)) url.hostname = "host.docker.internal";
  return `${url.origin}${url.pathname.replace(/\/$/, "")}${MODEL_GATEWAY_ROUTE_PREFIX}`;
}
