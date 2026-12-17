import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { DataConnection } from "@/data";
import * as schema from "@/data/schema";
import { AgentStore } from "@/agents/agent-store";
import { ActiveAgentConfigService, AgentProfileStore, agentHasDefaultModel } from "@/agent-config";
import { TeamStore } from "@/teams/team-store";
import { createAgentConfigRoutes } from "@/server/routes/agent-config";
import { config, setLunaHome } from "@/shared";
import { fixtureAccount } from "../helpers/platform-fixtures";

let home: string;
let previousHome: string;
let connection: DataConnection<typeof schema>;

beforeEach(() => {
  previousHome = config.paths.home;
  home = mkdtempSync(join(tmpdir(), "luna-space-defaults-"));
  setLunaHome(home);
  connection = new DataConnection(schema);
  fixtureAccount(connection.db, "alice");
  fixtureAccount(connection.db, "bob");
  fixtureAccount(connection.db, "member");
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
      (c as any).set("dashboardAuthSession", {
        authenticated: true,
        account: { id: accountId, name: accountId, provider: "test" },
      });
      (c as any).set("lunaRequestAuthKind", "dashboard-cookie");
      (c as any).set("lunaAuthorizationDb", connection.db);
    }
    await next();
  });
  h.route("/agent-config", createAgentConfigRoutes({ db: connection.db, cipher: undefined }));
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

function createValidatedProfile(
  owner: { kind: "account"; id: string } | { kind: "team"; id: string },
  actorId: string,
  name: string,
  model: string,
) {
  const store = new AgentProfileStore(connection.db, undefined, owner);
  const profile = store.createProfile({
    name,
    agentType: "claude",
    model,
    executionDriver: "stdio",
    resumeOnModelChange: true,
    env: {},
    secrets: {},
    actorId,
  });
  store.recordValidation(profile.latestRevision.id, { success: true, message: "ok" });
  return profile;
}

describe("Space Default Models", () => {
  test("personal space default works with zero agents and new agents inherit it automatically", async () => {
    const h = app();
    const profile = createValidatedProfile({ kind: "account", id: "alice" }, "alice", "Personal Default", "claude-sonnet-4");

    const before = await req(h, "alice", "/agent-config/status");
    expect(before.status).toBe(200);
    expect(await before.json()).toEqual({ status: "setup_required", active: null });

    const activate = await req(h, "alice", `/agent-config/revisions/${profile.latestRevision.id}/activate`, "POST");
    expect(activate.status).toBe(200);
    const activated = await activate.json() as any;
    expect(activated.active.ownerKey).toBe("alice");
    expect(activated.active.model).toBe("claude-sonnet-4");

    const spaceStatus = await req(h, "alice", "/agent-config/status");
    expect(spaceStatus.status).toBe(200);
    const spaceJson = await spaceStatus.json() as any;
    expect(spaceJson.status).toBe("ready");
    expect(spaceJson.source).toBe("space");
    expect(spaceJson.active.profileId).toBe(profile.id);

    // Create a new personal agent after setting the space default — it inherits automatically.
    const agent = new AgentStore(connection.db).create("alice", { name: "Fresh Personal Agent" }, "k-personal-1");
    expect(agentHasDefaultModel(connection.db, agent.id)).toBe(true);

    const activeService = new ActiveAgentConfigService(connection.db, undefined);
    expect(activeService.resolveExecutionSnapshot(agent.id).model).toBe("claude-sonnet-4");
    expect(activeService.resolveActiveAgentType(agent.id)).toBe("claude");

    const agentStatus = await req(h, "alice", `/agent-config/status?agentId=${agent.id}`);
    expect(agentStatus.status).toBe(200);
    const agentStatusJson = await agentStatus.json() as any;
    expect(agentStatusJson.status).toBe("ready");
    expect(agentStatusJson.source).toBe("space");
    expect(agentStatusJson.active.profileId).toBe(profile.id);

    // Cannot delete a profile that is active as a space default.
    const del = await req(h, "alice", `/agent-config/profiles/${profile.id}`, "DELETE");
    expect(del.status).toBe(409);
  });

  test("team managers can set team default model even when another member owns the team agent", async () => {
    const h = app();
    const teams = new TeamStore(connection.db);
    const team = teams.create("alice", { name: "Platform Team" });
    teams.addMember("alice", team.id, "bob", "admin");
    teams.addMember("alice", team.id, "member", "member");

    // Team agent is owned by `member`, not by `alice` or `bob`.
    const teamAgent = new AgentStore(connection.db).create("member", { name: "Team Bot", teamId: team.id }, "k-team-1");
    const teamProfile = createValidatedProfile({ kind: "team", id: team.id }, "alice", "Team Primary", "deepseek-v4");

    // Regular member cannot set team default.
    const memberTry = await req(
      h,
      "member",
      `/agent-config/revisions/${teamProfile.latestRevision.id}/activate?teamId=${team.id}`,
      "POST",
    );
    expect(memberTry.status).toBe(403);

    // Team admin `bob` (who owns zero agents in the team) CAN set team default.
    const bobActivate = await req(
      h,
      "bob",
      `/agent-config/revisions/${teamProfile.latestRevision.id}/activate?teamId=${team.id}`,
      "POST",
    );
    expect(bobActivate.status).toBe(200);
    const bobJson = await bobActivate.json() as any;
    expect(bobJson.active.ownerKey).toBe(`team:${team.id}`);
    expect(bobJson.active.model).toBe("deepseek-v4");

    // Team status reports the team default for managers.
    const teamStatus = await req(h, "alice", `/agent-config/status?teamId=${team.id}`);
    expect(teamStatus.status).toBe(200);
    expect((await teamStatus.json() as any).active.profileId).toBe(teamProfile.id);

    // The team agent owned by `member` automatically inherits the team default.
    expect(agentHasDefaultModel(connection.db, teamAgent.id)).toBe(true);
    const activeService = new ActiveAgentConfigService(connection.db, undefined);
    expect(activeService.resolveExecutionSnapshot(teamAgent.id).model).toBe("deepseek-v4");
  });

  test("per-agent override takes precedence over space default and can be cleared back to space inheritance", async () => {
    const h = app();
    const p1 = createValidatedProfile({ kind: "account", id: "alice" }, "alice", "Space Primary", "claude-sonnet-4");
    const p2 = createValidatedProfile({ kind: "account", id: "alice" }, "alice", "Agent Special", "claude-opus-4");
    const agents = new AgentStore(connection.db);
    const a1 = agents.create("alice", { name: "Agent One" }, "k-a1");
    const a2 = agents.create("alice", { name: "Agent Two" }, "k-a2");

    await req(h, "alice", `/agent-config/revisions/${p1.latestRevision.id}/activate`, "POST");
    const override = await req(h, "alice", `/agent-config/revisions/${p2.latestRevision.id}/activate?agentId=${a1.id}`, "POST");
    expect(override.status).toBe(200);

    const activeService = new ActiveAgentConfigService(connection.db, undefined);
    expect(activeService.resolveExecutionSnapshot(a1.id).model).toBe("claude-opus-4");
    expect(activeService.resolveExecutionSnapshot(a2.id).model).toBe("claude-sonnet-4");

    const s1 = await (await req(h, "alice", `/agent-config/status?agentId=${a1.id}`)).json() as any;
    const s2 = await (await req(h, "alice", `/agent-config/status?agentId=${a2.id}`)).json() as any;
    expect(s1.source).toBe("agent");
    expect(s2.source).toBe("space");

    // Clear override on a1 -> falls back to space default p1.
    const cleared = await req(h, "alice", `/agent-config/active?agentId=${a1.id}`, "DELETE");
    expect(cleared.status).toBe(200);
    expect(activeService.resolveExecutionSnapshot(a1.id).model).toBe("claude-sonnet-4");
    const s1After = await (await req(h, "alice", `/agent-config/status?agentId=${a1.id}`)).json() as any;
    expect(s1After.source).toBe("space");
  });
});
