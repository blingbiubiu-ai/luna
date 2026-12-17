import { Hono } from "hono";
import { modelGatewayClient } from "@/model-providers/gateway-client";

const startTime = Date.now();
const HEALTH_GATEWAY_TIMEOUT_MS = 200;

async function probeModelGateway(): Promise<boolean> {
  try {
    await modelGatewayClient().call(
      "GET",
      "/v1/health",
      undefined,
      AbortSignal.timeout(HEALTH_GATEWAY_TIMEOUT_MS),
    );
    return true;
  } catch {
    return false;
  }
}

export function createHealthRoutes(
  checkModelGateway: () => Promise<boolean> = probeModelGateway,
) {
  return new Hono().get("/health", async (c) => {
    const uptime = Math.floor((Date.now() - startTime) / 1000);
    const gatewayUp = await checkModelGateway().catch(() => false);
    return c.json({
      status: "ok" as const,
      uptime,
      modelGateway: gatewayUp ? ("up" as const) : ("down" as const),
    });
  });
}

/**
 * Health check route group.
 */
export const healthRoutes = createHealthRoutes();
