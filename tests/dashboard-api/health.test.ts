import { describe, expect, test } from "bun:test";
import { createHealthRoutes } from "@/server/routes/health";

describe("GET /health", () => {
  test("reports modelGateway up when probe succeeds", async () => {
    const app = createHealthRoutes(async () => true);
    const res = await app.request("/health");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      status: "ok",
      modelGateway: "up",
    });
  });

  test("reports modelGateway down when probe fails or throws", async () => {
    const downApp = createHealthRoutes(async () => false);
    const downRes = await downApp.request("/health");
    expect(downRes.status).toBe(200);
    expect(await downRes.json()).toMatchObject({
      status: "ok",
      modelGateway: "down",
    });

    const throwingApp = createHealthRoutes(async () => {
      throw new Error("boom");
    });
    const throwingRes = await throwingApp.request("/health");
    expect(throwingRes.status).toBe(200);
    expect(await throwingRes.json()).toMatchObject({
      status: "ok",
      modelGateway: "down",
    });
  });
});
