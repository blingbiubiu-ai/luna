import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import { Hono } from "hono";

import * as schema from "../../src/data/schema";
import { PlacementStore, WorkerSpecStore, WorkerStore } from "../../src/workers";
import { DashboardAuthService, createDashboardAuthMiddleware } from "../../src/server/auth";
import { AuthorizationRuleStore } from "../../src/server/policy/authorization-rule-store";
import {
  createPlatformOverviewRoutes,
  type PlatformOverviewResponse,
} from "../../src/server/routes/platform-overview";
import { fixtureNamedSession, fixtureScope } from "../helpers/platform-fixtures";

test("platform overview requires platform admin and aggregates platform-wide runtime and scale metrics", async () => {
  const sqlite = new Database(":memory:");
  try {
    const db = drizzle(sqlite, { schema });
    migrate(db, { migrationsFolder: "src/data/drizzle" });

    const now = 1_750_000_000_000;
    const adminFixture = fixtureScope(db, "admin");
    const memberFixture = fixtureScope(db, "member");

    new AuthorizationRuleStore(db, { kind: "platform" }).addGrant({
      subjectType: "user",
      subjectId: "admin",
      target: "system.admin",
      effect: "allow",
    });

    // Seed sessions, messages, tasks, plugins, and hosted container capacity/pending approval.
    fixtureNamedSession(db, "s-1", "member");
    sqlite.prepare("UPDATE sessions SET last_activity_at = ? WHERE id = ?").run(now - 30 * 60 * 1000, "s-1");

    db.insert(schema.messages)
      .values({
        id: "m-1",
        agentId: memberFixture.agentId,
        shadowId: memberFixture.shadowId,
        ownerSessionId: "s-1",
        channelType: "dashboard",
        channelId: "dashboard",
        externalMessageId: "ext-1",
        senderUserId: memberFixture.ownerUserId,
        role: "user",
        contentKind: "text",
        presentationKind: "message",
        contentJson: { text: "hello" },
        occurredAt: now - 10 * 60 * 1000,
        createdAt: now - 10 * 60 * 1000,
      })
      .run();

    db.insert(schema.tasks)
      .values([
        {
          id: "t-running",
          agent_id: memberFixture.agentId,
          shadow_id: memberFixture.shadowId,
          type: "general",
          title: "Running task",
          status: "running",
          priority: "medium",
          created_at: now - 60 * 60 * 1000,
          updated_at: now - 5 * 60 * 1000,
          last_activity_at: now - 5 * 60 * 1000,
        },
        {
          id: "t-failed",
          agent_id: adminFixture.agentId,
          shadow_id: adminFixture.shadowId,
          type: "general",
          title: "Failed task",
          status: "failed",
          priority: "high",
          created_at: now - 2 * 60 * 60 * 1000,
          updated_at: now - 20 * 60 * 1000,
          last_activity_at: now - 20 * 60 * 1000,
        },
      ])
      .run();

    db.insert(schema.pluginInstallations)
      .values({
        plugin_id: "demo-plugin",
        desired_state: "enabled",
        active_state: "enabled",
        pending_action: "upgrade",
      })
      .run();

    const specStore = new WorkerSpecStore(db);
    const workerStore = new WorkerStore(db);
    const placementStore = new PlacementStore(db);
    const spec = specStore.create("admin", {
      name: "small",
      cpus: 2,
      memoryMib: 4096,
      diskGib: 20,
      systemDiskGib: 10,
      maxInstances: 10,
    });
    workerStore.bind({ accountId: "admin", manager: "platform" }, "wk-hosted-1");
    workerStore.update("admin", "wk-hosted-1", {
      capacity: { cpus: 8, memoryMib: 16384, diskGib: 200 },
    });
    placementStore.request(
      "member",
      { agentId: memberFixture.agentId, shadowId: memberFixture.shadowId },
      { manager: "platform", specId: spec.id },
    );

    const auth = new DashboardAuthService({
      sessionSecret: "test-session-secret",
      provider: { id: "test", authenticateToken: async (id) => ({ id, name: id, provider: "test" }) },
    });

    const app = new Hono()
      .use("*", createDashboardAuthMiddleware(auth, { db }))
      .route(
        "/api/platform/overview",
        createPlatformOverviewRoutes(db, {
          now: () => now,
          getChannelStatuses: () => [
            { id: "dashboard" },
            { id: "ch-1", inbound: { state: "connected" } },
            { id: "ch-2", inbound: { state: "disconnected" } },
          ],
          getWorkers: () => [
            {
              workerId: "wk-hosted-1",
              connected: true,
              revoked: false,
              draining: false,
              lastHeartbeatAt: now - 5_000,
              health: { ready: true, workerVersion: "1.2.3" },
            },
            {
              workerId: "wk-account-1",
              connected: true,
              revoked: false,
              draining: false,
              lastHeartbeatAt: now - 10_000,
              health: { ready: true, workerVersion: "1.2.2" },
            },
          ],
        }),
      );

    const as = async (id: string) => ({
      cookie: "luna_dashboard_session=" + (await auth.login(id))!.sessionToken,
    });

    // Unauthenticated rejected
    expect((await app.request("/api/platform/overview")).status).toBe(401);
    // Regular member rejected
    expect((await app.request("/api/platform/overview", { headers: await as("member") })).status).toBe(403);

    // Platform administrator receives full overview
    const res = await app.request("/api/platform/overview", { headers: await as("admin") });
    expect(res.status).toBe(200);
    const body = (await res.json()) as PlatformOverviewResponse;

    expect(body.scale.accounts.total).toBe(2);
    expect(body.scale.accounts.admins).toBe(1);
    expect(body.scale.agents.total).toBe(2);
    expect(body.scale.shadows.total).toBe(2);
    expect(body.scale.sessions.total).toBe(1);
    expect(body.scale.sessions.active24h).toBe(1);
    expect(body.scale.messages.last24h).toBe(1);
    expect(body.scale.tasks.running).toBe(1);
    expect(body.scale.tasks.failed).toBe(1);
    expect(body.scale.tasks.failed24h).toBe(1);

    expect(body.runtime.channels).toEqual({ total: 3, connected: 2, disconnected: 1 });
    expect(body.runtime.workers.total).toBe(2);
    expect(body.runtime.workers.connected).toBe(2);
    expect(body.runtime.workers.hostedTotal).toBe(1);
    expect(body.runtime.workers.hostedConnected).toBe(1);

    expect(body.hosted.pendingApprovals).toBe(1);
    expect(body.hosted.capacity.totalCpus).toBe(8);
    expect(body.hosted.capacity.totalMemoryMib).toBe(16384);

    expect(body.plugins.installedTotal).toBe(1);
    expect(body.plugins.runningCount).toBe(1);
    expect(body.plugins.pendingRestartCount).toBe(1);

    expect(body.topAgents.length).toBe(2);
    expect(body.topAgents[0]?.id).toBe(memberFixture.agentId);
    expect(body.workerPool.map((w) => w.workerId)).toEqual(["wk-hosted-1", "wk-account-1"]);

    const attentionIds = body.attention.map((a) => a.id);
    expect(attentionIds).toContain("hosted-pending-approvals");
    expect(attentionIds).toContain("channels-disconnected");
    expect(attentionIds).toContain("plugins-pending-restart");
    expect(attentionIds).toContain("tasks-failed-24h");
  } finally {
    sqlite.close();
  }
});
