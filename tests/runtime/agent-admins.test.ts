import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { DataConnection } from "@/data";
import * as schema from "@/data/schema";
import { AgentStore } from "@/agents/agent-store";
import {
  AGENT_ADMIN_PERMISSION_IDS,
  DEFAULT_AGENT_ADMIN_PERMISSIONS,
  normalizeAgentAdminPermissions,
} from "@/agents/agent-admin-permissions";
import { AgentSettingsStore } from "@/agents/agent-settings-store";
import { BotBindingStore } from "@/agents/bot-binding-store";
import { TeamStore } from "@/teams/team-store";
import { TeamAgentService } from "@/teams/team-agent-service";
import { createPlatformAgentRoutes } from "@/server/routes/platform-agents";
import { createTeamRoutes } from "@/server/routes/teams";
import { createSessionsRoutes } from "@/server/routes/sessions";
import { SessionStore } from "@/sessions/session-store";
import { config, setLunaHome } from "@/shared";
import { fixtureAccount } from "../helpers/platform-fixtures";

let home: string;
let previousHome: string;
let connection: DataConnection<typeof schema>;

beforeEach(() => {
  previousHome = config.paths.home;
  home = mkdtempSync(join(tmpdir(), "luna-agent-admins-"));
  setLunaHome(home);
  connection = new DataConnection(schema);
  fixtureAccount(connection.db, "alice");
  fixtureAccount(connection.db, "bob");
  fixtureAccount(connection.db, "carol");
  fixtureAccount(connection.db, "outsider");
});

afterEach(() => {
  connection.close();
  setLunaHome(previousHome);
  rmSync(home, { recursive: true, force: true });
});

function app() {
  const h = new Hono();
  h.use("*", async (c, next) => {
    const accountId = c.req.header("x-test-account");
    if (accountId) {
      (c as any).set("dashboardAuthSession", { authenticated: true, account: { id: accountId, name: accountId, provider: "test" } });
      (c as any).set("lunaRequestAuthKind", "dashboard-cookie");
      (c as any).set("lunaAuthorizationDb", connection.db);
    }
    await next();
  });
  h.route("/agents", createPlatformAgentRoutes(connection.db));
  h.route("/teams", createTeamRoutes(connection.db));
  h.route("/sessions", createSessionsRoutes({ db: connection.db }));
  return h;
}

async function req(h: Hono, accountId: string, path: string, method = "GET", body?: unknown) {
  return h.request(path, {
    method,
    headers: {
      "x-test-account": accountId,
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

function seedTeamAgent() {
  const teams = new TeamStore(connection.db);
  const team = teams.create("alice", { name: "Review Team" });
  teams.addMember("alice", team.id, "bob", "member");
  teams.addMember("alice", team.id, "carol", "member");
  const agents = new AgentStore(connection.db);
  const agent = agents.create("alice", { name: "Review Bot", teamId: team.id }, "seed-agent");
  return { team, agent, agents, teams };
}

describe("Team Agent Administrators", () => {
  test("normalizeAgentAdminPermissions deduplicates and preserves canonical order", () => {
    expect(normalizeAgentAdminPermissions(["memory", "settings", "memory", "unknown"])).toEqual([
      "settings",
      "memory",
    ]);
    expect(normalizeAgentAdminPermissions(JSON.stringify(["container_ops", "settings"]))).toEqual([
      "settings",
      "container_ops",
    ]);
    expect(DEFAULT_AGENT_ADMIN_PERMISSIONS).toEqual(["settings", "memory"]);
  });

  test("owner can grant, update, and revoke delegated admin permissions via API", async () => {
    const { agent } = seedTeamAgent();
    const h = app();

    // Non-member cannot be granted admin
    expect(
      (await req(h, "alice", `/agents/${agent.id}/admins/outsider`, "PUT", { permissions: ["settings"] })).status,
    ).toBe(404);

    // Owner cannot be granted admin
    expect(
      (await req(h, "alice", `/agents/${agent.id}/admins/alice`, "PUT", { permissions: ["settings"] })).status,
    ).toBe(400);

    // Grant bob `settings` and `memory`
    const grantRes = await req(h, "alice", `/agents/${agent.id}/admins/bob`, "PUT", {
      permissions: ["memory", "settings"],
    });
    expect(grantRes.status).toBe(200);
    const grantBody = await grantRes.json() as { admin: { accountId: string; permissions: string[] } };
    expect(grantBody.admin).toMatchObject({ accountId: "bob", permissions: ["settings", "memory"] });

    // Bob now sees access="admin" and his exact permissions
    const bobView = await (await req(h, "bob", `/agents/${agent.id}`)).json() as {
      agent: { access: string; permissions: string[] };
    };
    expect(bobView.agent.access).toBe("admin");
    expect(bobView.agent.permissions).toEqual(["settings", "memory"]);

    // Alice sees access="owner" and all permissions
    const aliceView = await (await req(h, "alice", `/agents/${agent.id}`)).json() as {
      agent: { access: string; permissions: string[] };
    };
    expect(aliceView.agent.access).toBe("owner");
    expect(aliceView.agent.permissions).toEqual([...AGENT_ADMIN_PERMISSION_IDS]);

    // Bob can manage settings (e.g. rename Agent) and memories, but NOT channels_access or owner-only routes
    expect((await req(h, "bob", `/agents/${agent.id}`, "PATCH", { name: "Review Bot v2" })).status).toBe(200);
    expect((await req(h, "bob", `/agents/${agent.id}/memories`)).status).toBe(200);
    expect((await req(h, "bob", `/agents/${agent.id}/authorization-rules`)).status).toBe(403);
    expect(
      (await req(h, "bob", `/agents/${agent.id}/admins/carol`, "PUT", { permissions: ["settings"] })).status,
    ).toBe(403);
    expect(
      (await req(h, "bob", `/agents/${agent.id}/team`, "PUT", { teamId: null })).status,
    ).toBe(403);

    // Upgrade Bob to include `channels_access`, verify route unlocks
    expect(
      (await req(h, "alice", `/agents/${agent.id}/admins/bob`, "PUT", {
        permissions: ["settings", "channels_access"],
      })).status,
    ).toBe(200);
    expect((await req(h, "bob", `/agents/${agent.id}/authorization-rules`)).status).toBe(200);
    expect((await req(h, "bob", `/agents/${agent.id}/memories`)).status).toBe(403);

    // Remove Bob as admin -> back to member
    expect((await req(h, "alice", `/agents/${agent.id}/admins/bob`, "DELETE")).status).toBe(200);
    const bobAfter = await (await req(h, "bob", `/agents/${agent.id}`)).json() as {
      agent: { access: string; permissions: string[] };
    };
    expect(bobAfter.agent.access).toBe("member");
    expect(bobAfter.agent.permissions).toEqual([]);
  });

  test("sessions_audit unlocks group sessions while blocking other users' 1-on-1 direct/private chats", async () => {
    const { agent, agents } = seedTeamAgent();
    const h = app();
    const nowIso = new Date().toISOString();

    // 1. Alice's local Dashboard 1-on-1 private session
    const ownerUserId = agents.ownerUserId(agent.id);
    const localPrivateSession = new SessionStore(connection.db).createLocalSession(ownerUserId, {
      agentId: agent.id,
      shadowId: agent.defaultShadowId,
    });

    // Bind a Feishu channel to this Agent's default shadow so Feishu p2p & group sessions can be created
    const now = Date.now();
    connection.db.insert(schema.channelConfigs).values({
      id: "feishu-bot-1",
      type: "feishu",
      name: "Review Bot Channel",
      appId: "cli_test_review",
      secret: { ciphertext: "x", nonce: "x", authTag: "x", algorithm: "aes-256-gcm", keyVersion: 1, credentialIdentity: "x" },
      chatId: "",
      enabled: true,
      updatedAt: now,
      agentId: agent.id,
    }).run();
    new BotBindingStore(connection.db).bind("alice", agent.defaultShadowId, "feishu-bot-1");

    // 2. Alice's Feishu 1-on-1 (p2p) session
    connection.db.insert(schema.channelSurfaces).values({
      id: "surf_p2p_1",
      channelType: "feishu",
      channelId: "feishu-bot-1",
      externalId: "oc_p2p_alice",
      surfaceKind: "p2p",
      firstSeenAt: nowIso,
      lastSeenAt: nowIso,
      createdAt: nowIso,
      updatedAt: nowIso,
    }).run();
    const p2pSession = new SessionStore(connection.db).resolveByChannelSurface({
      channelType: "feishu",
      channelId: "feishu-bot-1",
      groupId: "oc_p2p_alice",
    });

    // 3. Feishu group session
    connection.db.insert(schema.channelSurfaces).values({
      id: "surf_group_1",
      channelType: "feishu",
      channelId: "feishu-bot-1",
      externalId: "oc_group_review",
      surfaceKind: "group",
      firstSeenAt: nowIso,
      lastSeenAt: nowIso,
      createdAt: nowIso,
      updatedAt: nowIso,
    }).run();
    const groupSession = new SessionStore(connection.db).resolveByChannelSurface({
      channelType: "feishu",
      channelId: "feishu-bot-1",
      groupId: "oc_group_review",
    });

    // Without sessions_audit, Bob cannot see any of the three
    agents.setAdmin("alice", agent.id, "bob", ["settings"]);
    expect((await req(h, "bob", `/sessions/${localPrivateSession.id}?agentId=${agent.id}`)).status).toBe(403);
    expect((await req(h, "bob", `/sessions/${p2pSession.id}?agentId=${agent.id}`)).status).toBe(403);
    expect((await req(h, "bob", `/sessions/${groupSession.id}?agentId=${agent.id}`)).status).toBe(403);

    // With sessions_audit, Bob sees the group session, but STILL cannot see either 1-on-1 chat
    agents.setAdmin("alice", agent.id, "bob", ["settings", "sessions_audit"]);
    expect((await req(h, "bob", `/sessions/${groupSession.id}?agentId=${agent.id}`)).status).toBe(200);
    expect((await req(h, "bob", `/sessions/${localPrivateSession.id}?agentId=${agent.id}`)).status).toBe(403);
    expect((await req(h, "bob", `/sessions/${p2pSession.id}?agentId=${agent.id}`)).status).toBe(403);
  });

  test("leaving team, moving Agent out of team, and transferring ownership clean up admin grants", () => {
    const { team, agent, agents, teams } = seedTeamAgent();
    agents.setAdmin("alice", agent.id, "bob", ["settings"]);
    agents.setAdmin("alice", agent.id, "carol", ["memory"]);

    // Bob leaves team -> Bob's admin grant is cleaned up and access revoked
    teams.removeMember("bob", team.id, "bob");
    expect(agents.accessOf("bob", agent.id)).toBeUndefined();
    expect(agents.listAdmins("alice", agent.id).map((row) => row.accountId)).toEqual(["carol"]);

    // Transfer ownership to Carol -> Carol becomes owner and is removed from agent_admins
    new TeamAgentService(connection.db).transferOwner("alice", agent.id, "carol");
    expect(agents.accessOf("carol", agent.id)).toBe("owner");
    expect(agents.listAdmins("carol", agent.id)).toEqual([]);

    // Grant Alice admin, then Carol moves Agent to personal -> admin cleared
    agents.setAdmin("carol", agent.id, "alice", ["settings"]);
    expect(agents.accessOf("alice", agent.id)).toBe("admin");
    new TeamAgentService(connection.db).move("carol", agent.id, null);
    expect(agents.accessOf("alice", agent.id)).toBeUndefined();
    expect(new AgentSettingsStore(connection.db).read("carol", agent.id)).toBeDefined();
  });
});
