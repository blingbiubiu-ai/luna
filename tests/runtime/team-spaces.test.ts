import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { DataConnection } from "@/data";
import * as schema from "@/data/schema";
import { setLunaHome } from "@/shared";
import { AgentSecretCipher } from "@/agent-config/secret-cipher";
import { ActiveAgentConfigService, AgentProfileStore } from "@/agent-config";
import { AgentStore, resourceOwnerKey, resourceOwnerOf } from "@/agents/agent-store";
import { SessionAccessPolicy } from "@/agents/session-access";
import { ContextPreparation, WorkerContextPreparation } from "@luna/runner-protocol";
import { shadowSoul } from "@/agents/shadow-soul";
import { IdentityDirectory } from "@/identity/identity-directory";
import { shadowPeople } from "@/runners/shadow-people";
import { SessionStore } from "@/sessions/session-store";
import { createPlatformAgentRoutes } from "@/server/routes/platform-agents";
import { createTeamInviteRoutes, createTeamRoutes } from "@/server/routes/teams";
import { createAgentConfigRoutes } from "@/server/routes/agent-config";
import { TeamAgentService } from "@/teams/team-agent-service";
import { canAccountCreateTeam, setAccountCreateTeam, TeamStore } from "@/teams/team-store";
import { SUPER_ADMIN_ACCOUNT_ID } from "@/identity/account-store";
import { PlacementStore, WorkerStore } from "@/workers";
import { fixtureAccount } from "../helpers/platform-fixtures";

let home: string, connection: DataConnection<typeof schema>;
const cipher = AgentSecretCipher.fromEnvironment({ LUNA_AGENT_CONFIG_MASTER_KEY: Buffer.alloc(32, 7).toString("base64") });
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "luna-team-spaces-")); setLunaHome(home);
  connection = new DataConnection(schema);
  for (const id of ["alice", "bob", "carol", "dave"]) fixtureAccount(connection.db, id);
});
afterEach(() => { connection.close(); rmSync(home, { recursive: true, force: true }); });

/** alice owns the team; bob is a member; carol is an admin. dave is outside. */
function seedTeam() {
  const teams = new TeamStore(connection.db);
  const team = teams.create("alice", { name: "Research" });
  const memberInvite = teams.createInvite("alice", team.id, { role: "member" });
  const adminInvite = teams.createInvite("alice", team.id, { role: "admin" });
  teams.acceptInvite("bob", memberInvite.token);
  teams.acceptInvite("carol", adminInvite.token);
  const agent = new AgentStore(connection.db).create("alice", { name: "Team Luna", teamId: team.id }, "team-agent");
  return { teams, team, agent };
}

function dashboardApp() {
  return new Hono().use("*", async (c, next) => {
    const id = c.req.header("Test-Actor");
    if (id) {
      (c as any).set("dashboardAuthSession", { authenticated: true, account: { id, name: id, provider: "test" } });
      (c as any).set("lunaRequestAuthKind", "dashboard-cookie");
      (c as any).set("lunaAuthorizationDb", connection.db);
    }
    await next();
  })
    .route("/agents", createPlatformAgentRoutes(connection.db))
    .route("/teams", createTeamRoutes(connection.db))
    .route("/team-invites", createTeamInviteRoutes(connection.db))
    .route("/agent-config", createAgentConfigRoutes({ db: connection.db, cipher }));
}
const request = (app: Hono, actor: string, path: string, method = "GET", body?: unknown) => app.request(path, {
  method, headers: { "Test-Actor": actor, "content-type": "application/json", "Idempotency-Key": crypto.randomUUID() },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

test("invites add members with the invited role; roles, leaving and the last owner are guarded", () => {
  const { teams, team, agent } = seedTeam();
  expect(teams.members("bob", team.id).map(m => [m.accountId, m.role])).toEqual([["alice", "owner"], ["carol", "admin"], ["bob", "member"]]);
  expect(() => teams.members("dave", team.id)).toThrow("team_not_found");
  // Only an owner hands out admin invites or changes an owner.
  expect(() => teams.createInvite("carol", team.id, { role: "admin" })).toThrow("team_owner_required");
  expect(() => teams.setRole("carol", team.id, "alice", "member")).toThrow("team_owner_required");
  expect(() => teams.setRole("alice", team.id, "alice", "member")).toThrow("team_last_owner");
  // Members cannot manage; a used single-use invite is exhausted.
  expect(() => teams.createInvite("bob", team.id)).toThrow("team_manager_required");
  const once = teams.createInvite("alice", team.id, { maxUses: 1 });
  teams.acceptInvite("dave", once.token);
  expect(() => teams.acceptInvite("dave", once.token)).toThrow("invite_exhausted");
  // The owner of a team Agent transfers it before leaving; the team keeps an owner.
  expect(() => teams.removeMember("alice", team.id, "alice")).toThrow("team_last_owner");
  teams.setRole("alice", team.id, "carol", "owner");
  expect(() => teams.removeMember("alice", team.id, "alice")).toThrow("team_member_owns_agents");
  expect(() => teams.delete("alice", team.id)).toThrow("team_has_agents");
  teams.removeMember("bob", team.id, "bob");
  expect(teams.membership("bob", team.id)).toBeUndefined();
  expect(agent.teamId).toBe(team.id);
});

test("members see a team Agent and their own conversations; management routes stay with the owner", async () => {
  const { teams, team, agent } = seedTeam();
  const app = dashboardApp();
  const list = await (await request(app, "bob", "/agents")).json() as any;
  expect(list.agents.map((a: any) => [a.name, a.access, a.teamName])).toEqual([["Team Luna", "member", "Research"]]);
  expect((await request(app, "dave", `/agents/${agent.id}`)).status).toBe(403);
  expect((await request(app, "bob", `/agents/${agent.id}`)).status).toBe(200);
  // Shadows are listed without placement or model choices.
  const shadows = await (await request(app, "bob", `/agents/${agent.id}/shadows`)).json() as any;
  expect(shadows.shadows).toHaveLength(1); expect(shadows.shadows[0].placement).toBeNull();
  // Settings, renames and model configuration are the owner's.
  expect((await request(app, "bob", `/agents/${agent.id}/settings`)).status).toBe(403);
  expect((await request(app, "bob", `/agents/${agent.id}`, "PATCH", { name: "x" })).status).toBe(403);
  expect((await request(app, "bob", `/agent-config/status?agentId=${agent.id}`)).status).toBe(403);

  const agents = new AgentStore(connection.db);
  const bobUser = agents.conversationUser("bob", agent.id).userId;
  expect(bobUser).not.toBe(agents.ownerUserId(agent.id));
  const sessions = new SessionStore(connection.db);
  const own = sessions.createLocalSession(bobUser, { agentId: agent.id, shadowId: agent.defaultShadowId });
  const owners = sessions.createLocalSession(agents.ownerUserId(agent.id), { agentId: agent.id, shadowId: agent.defaultShadowId });
  const policy = new SessionAccessPolicy(connection.db);
  expect(() => policy.requireAccess(bobUser, own.id)).not.toThrow();
  expect(() => policy.requireAccess(bobUser, owners.id)).toThrow("session_access_denied");
  // Leaving the team ends access immediately; the user row stays for history.
  teams.removeMember("bob", team.id, "bob");
  expect(agents.accessOf("bob", agent.id)).toBeUndefined();
  expect((await request(app, "bob", `/agents/${agent.id}`)).status).toBe(403);
  expect(connection.db.select().from(schema.users).where(eq(schema.users.id, bobUser)).get()?.status).toBe("active");
});

test("a team Agent only uses the team's model library, enforced by the service and the database", async () => {
  const { team, agent } = seedTeam();
  const personal = new AgentProfileStore(connection.db, cipher, "alice");
  const own = personal.createProfile({ name: "Mine", agentType: "codex", model: "m", env: { CODEX_PROVIDER_MODE: "gateway", OPENAI_BASE_URL: "http://example.test/v1" }, secrets: { OPENAI_API_KEY: { set: "k" } } });
  personal.recordValidation(own.latestRevision.id, { success: true, message: "ok" });
  const teamLibrary = new AgentProfileStore(connection.db, cipher, { kind: "team", id: team.id });
  const shared = teamLibrary.createProfile({ name: "Team quota", agentType: "codex", model: "m", actorId: "carol", env: { CODEX_PROVIDER_MODE: "gateway", OPENAI_BASE_URL: "http://example.test/v1" }, secrets: { OPENAI_API_KEY: { set: "team-key" } } });
  teamLibrary.recordValidation(shared.latestRevision.id, { success: true, message: "ok" });
  expect(personal.listProfiles().map(p => p.name)).toEqual(["Mine"]);
  expect(teamLibrary.listProfiles().map(p => [p.name, p.teamId])).toEqual([["Team quota", team.id]]);

  const active = new ActiveAgentConfigService(connection.db, cipher);
  expect(() => active.activate(agent.id, own.latestRevision.id, "alice")).toThrow();
  // The trigger refuses a personal profile even when the service is bypassed.
  expect(() => connection.db.insert(schema.activeAgentConfig).values({ agent_id: agent.id, agent_type: "codex", profile_id: own.id,
    revision_id: own.latestRevision.id, activation_sequence: 1, activated_at: 1 }).run()).toThrow("profile_scope_mismatch");
  active.activate(agent.id, shared.latestRevision.id, "alice");
  expect(new AgentProfileStore(connection.db, cipher, resourceOwnerOf(agent)).status(agent.id).status).toBe("ready");
  expect(resourceOwnerKey(resourceOwnerOf(agent))).toBe(`team:${team.id}`);

  // Members see profile names; only owners and admins change the library.
  const app = dashboardApp();
  const memberView = await (await request(app, "bob", `/agent-config/profiles?teamId=${team.id}`)).json() as any;
  expect(memberView.profiles).toEqual([expect.objectContaining({ name: "Team quota", model: "m" })]);
  expect(JSON.stringify(memberView)).not.toContain("example.test");
  expect((await request(app, "bob", `/agent-config/profiles?teamId=${team.id}`, "POST", { name: "x", agentType: "codex", model: "m" })).status).toBe(403);
  expect((await request(app, "dave", `/agent-config/profiles?teamId=${team.id}`)).status).toBe(404);
  const adminView = await (await request(app, "carol", `/agent-config/profiles?teamId=${team.id}`)).json() as any;
  expect(adminView.profiles[0].latestRevision.secrets).toBeDefined();
  expect(JSON.stringify(adminView)).not.toContain("team-key");
});

test("a team Agent runs only on its team's Workers or the platform's", () => {
  const { team, agent } = seedTeam();
  const workers = new WorkerStore(connection.db, "local-worker");
  workers.bind({ accountId: "alice", manager: "account" }, "alice-laptop");
  workers.bind({ accountId: "carol", manager: "team", teamId: team.id }, "team-node");
  expect(() => workers.bind({ accountId: "bob", manager: "team", teamId: team.id }, "bob-node")).toThrow("team_manager_required");
  expect(() => workers.bind({ accountId: "alice", manager: "team", teamId: team.id }, "local-worker")).toThrow("local_worker_not_team");
  // A team Worker is not rebound to a person.
  expect(() => workers.bind({ accountId: "carol", manager: "account" }, "team-node")).toThrow("worker_access_denied");
  expect(workers.allowedFor(resourceOwnerOf(agent))).toEqual(["team-node"]);
  const personal = new AgentStore(connection.db).create("alice", { name: "Mine" }, "mine");
  expect(workers.allowedFor(resourceOwnerOf(personal))).toEqual(["alice-laptop"]);
  const placements = new PlacementStore(connection.db, { workerStore: workers });
  const scope = { agentId: agent.id, shadowId: agent.defaultShadowId };
  expect(() => placements.request("alice", scope, { manager: "account", workerId: "alice-laptop" })).toThrow("team_agent_requires_team_worker");
  expect(() => placements.request("alice", scope, { manager: "team", workerId: "alice-laptop" })).toThrow("worker_not_found");
  expect(placements.request("alice", scope, { manager: "team", workerId: "team-node" })?.managerKind).toBe("team");
  // Team owners and admins manage team Workers; members do not.
  expect(() => workers.update("bob", "team-node", { paused: true })).toThrow("worker_access_denied");
  expect(workers.update("carol", "team-node", { paused: true }).paused).toBe(true);
});

test("moving an Agent into or out of a team clears its model choices and refuses while work runs", () => {
  const { team } = seedTeam();
  const agents = new AgentStore(connection.db);
  const agent = agents.create("alice", { name: "Personal" }, "personal");
  const personal = new AgentProfileStore(connection.db, cipher, "alice");
  const profile = personal.createProfile({ name: "Mine", agentType: "codex", model: "m", env: { CODEX_PROVIDER_MODE: "gateway", OPENAI_BASE_URL: "http://example.test/v1" }, secrets: { OPENAI_API_KEY: { set: "k" } } });
  personal.recordValidation(profile.latestRevision.id, { success: true, message: "ok" });
  new ActiveAgentConfigService(connection.db, cipher).activate(agent.id, profile.latestRevision.id, "alice");
  // The database refuses a move that would leave a personal model on a team Agent.
  expect(() => connection.db.update(schema.lunaAgents).set({ teamId: team.id }).where(eq(schema.lunaAgents.id, agent.id)).run()).toThrow("profile_scope_mismatch");
  const service = new TeamAgentService(connection.db);
  expect(() => service.move("bob", agent.id, team.id)).toThrow("agent_access_denied");
  const moved = service.move("alice", agent.id, team.id);
  expect(moved.teamId).toBe(team.id);
  expect(new AgentProfileStore(connection.db, cipher, resourceOwnerOf(moved)).status(agent.id).status).toBe("setup_required");
  expect(agents.accessOf("bob", agent.id)).toBe("member");
  expect(service.move("alice", agent.id, null).teamId).toBeNull();
  expect(agents.accessOf("bob", agent.id)).toBeUndefined();
});

test("transferring a team Agent hands routines, schedules and full visibility to the new owner", () => {
  const { team, agent } = seedTeam();
  const agents = new AgentStore(connection.db);
  const service = new TeamAgentService(connection.db);
  const aliceUser = agents.ownerUserId(agent.id);
  const routine = new SessionStore(connection.db).createLocalSession(aliceUser, { agentId: agent.id, shadowId: agent.defaultShadowId });
  connection.db.insert(schema.memoryConsolidations).values({ agentId: agent.id, sessionId: routine.id, changeSeq: 0, ranAt: 1 }).run();
  connection.db.insert(schema.sessionSchedules).values({ id: "schedule", actorUserId: aliceUser, sourceSessionId: routine.id, targetSessionId: routine.id,
    action: {}, timezone: "UTC", nextAt: 1, intervalMs: null, enabled: true, revision: 1, overlap: "skip", misfire: "skip", expiresAfterMs: 1, createdAt: 1 }).run();
  expect(() => service.transferOwner("carol", agent.id, "bob")).toThrow("agent_access_denied");
  expect(() => service.transferOwner("alice", agent.id, "dave")).toThrow("team_member_not_found");
  const personal = agents.create("alice", { name: "Mine" }, "mine");
  expect(() => service.transferOwner("alice", personal.id, "bob")).toThrow("agent_transfer_unsupported");

  service.transferOwner("alice", agent.id, "bob");
  const bobUser = agents.ownerUserId(agent.id);
  expect(agents.accessOf("bob", agent.id)).toBe("owner");
  expect(agents.accessOf("alice", agent.id)).toBe("member");
  expect(connection.db.select().from(schema.sessionSchedules).get()?.actorUserId).toBe(bobUser);
  // The former owner no longer sees the routine session through having created it.
  expect(connection.db.select().from(schema.sessions).where(eq(schema.sessions.id, routine.id)).get()?.created_by_user_id).toBe(bobUser);
  expect(() => new SessionAccessPolicy(connection.db).requireAccess(aliceUser, routine.id)).toThrow("session_access_denied");
  expect(connection.db.select().from(schema.agentOwnerTransfers).all()).toHaveLength(1);
  // A team owner may take over for an absent owner, and the former owner can now leave.
  service.transferOwner("alice", agent.id, "carol");
  new TeamStore(connection.db).removeMember("bob", team.id, "bob");
});

test("a team Agent knows its team and recognizes members, without granting them anything", () => {
  const { team, agent } = seedTeam();
  const scope = { agentId: agent.id, shadowId: agent.defaultShadowId };
  const soul = shadowSoul(connection.db, scope);
  expect(soul?.team).toEqual({ id: team.id, name: "Research" });
  expect(ContextPreparation.shape.soul.parse(soul)?.team).toEqual({ id: team.id, name: "Research" });
  expect(WorkerContextPreparation.shape.soul.parse(soul)?.team).toEqual({ id: team.id, name: "Research" });
  const agents = new AgentStore(connection.db);
  const bobUser = agents.accountUserId("bob", agent.id);
  const people = shadowPeople(connection.db, scope);
  expect(people(bobUser)).toEqual({ role: "member", team: "member" });
  expect(people(agents.ownerUserId(agent.id))).toEqual({ role: "owner", team: "owner" });
  const personal = agents.create("alice", { name: "Mine" }, "mine");
  expect(shadowSoul(connection.db, { agentId: personal.id, shadowId: personal.defaultShadowId })?.team).toBeUndefined();

  // A Feishu sender whose verified claim matches dave's account joins as dave once dave is a member.
  const claim = { namespace: "lark", kind: "user_id", value: "u-dave", scope: "tenant:t", confidence: "verified" as const };
  connection.db.insert(schema.accountIdentityClaims).values({ accountId: "dave", identityNamespace: "lark", identityKind: "user_id",
    identityValue: "u-dave", identityScope: "tenant:t", createdAt: 1, updatedAt: 1 }).onConflictDoNothing().run();
  const directory = new IdentityDirectory(connection.db);
  const outsider = directory.materializeIdentityClaims({ agentId: agent.id, kind: "human", displayName: "Dave", claims: [claim] });
  expect(connection.db.select().from(schema.users).where(eq(schema.users.id, outsider.id)).get()?.accountId).toBeNull();
  new TeamStore(connection.db).acceptInvite("dave", new TeamStore(connection.db).createInvite("alice", team.id).token);
  const member = directory.materializeIdentityClaims({ agentId: agent.id, kind: "human", displayName: "Dave", claims: [claim] });
  expect(connection.db.select().from(schema.users).where(eq(schema.users.id, member.id)).get()?.accountId).toBe("dave");
  expect(shadowPeople(connection.db, scope)(member.id)).toEqual({ role: "member", team: "member" });
});

test("creating a team requires platform admin or explicit system.team.create grant", async () => {
  fixtureAccount(connection.db, SUPER_ADMIN_ACCOUNT_ID);
  const app = dashboardApp();

  // Regular accounts cannot create teams by default.
  expect(canAccountCreateTeam(connection.db, "alice")).toBe(false);
  expect((await request(app, "alice", "/teams", "POST", { name: "Blocked" })).status).toBe(403);

  // Platform admins can create teams without an explicit grant.
  expect(canAccountCreateTeam(connection.db, SUPER_ADMIN_ACCOUNT_ID)).toBe(true);
  expect((await request(app, SUPER_ADMIN_ACCOUNT_ID, "/teams", "POST", { name: "Admin Team" })).status).toBe(201);

  // Granting system.team.create lets a regular account create a team; revoking blocks it again.
  setAccountCreateTeam(connection.db, "alice", true);
  expect(canAccountCreateTeam(connection.db, "alice")).toBe(true);
  expect((await request(app, "alice", "/teams", "POST", { name: "Alice Team" })).status).toBe(201);

  setAccountCreateTeam(connection.db, "alice", false);
  expect(canAccountCreateTeam(connection.db, "alice")).toBe(false);
  expect((await request(app, "alice", "/teams", "POST", { name: "Blocked Again" })).status).toBe(403);
});

test("managers can search platform accounts and add existing users directly to a team", async () => {
  const { team } = seedTeam();
  const app = dashboardApp();

  // Plain member cannot search candidates or add members.
  expect((await request(app, "bob", `/teams/${team.id}/member-candidates`)).status).toBe(403);
  expect((await request(app, "bob", `/teams/${team.id}/members`, "POST", { accountId: "dave" })).status).toBe(403);

  // Admin sees only active non-members (dave), cannot add as admin, can add as member.
  const search = await request(app, "carol", `/teams/${team.id}/member-candidates?q=dav`);
  expect(search.status).toBe(200);
  expect((await search.json() as { candidates: { accountId: string }[] }).candidates.map(c => c.accountId)).toEqual(["dave"]);
  expect((await request(app, "carol", `/teams/${team.id}/members`, "POST", { accountId: "dave", role: "admin" })).status).toBe(403);
  const added = await request(app, "carol", `/teams/${team.id}/members`, "POST", { accountId: "dave", role: "member" });
  expect(added.status).toBe(201);
  expect((await added.json() as { membership: { accountId: string; role: string } }).membership).toEqual({ accountId: "dave", role: "member" });

  // Duplicate add returns 409; removing then re-adding as admin by owner reactivates cleanly.
  expect((await request(app, "alice", `/teams/${team.id}/members`, "POST", { accountId: "dave" })).status).toBe(409);
  expect((await request(app, "alice", `/teams/${team.id}/members/dave`, "DELETE")).status).toBe(200);
  const readded = await request(app, "alice", `/teams/${team.id}/members`, "POST", { accountId: "dave", role: "admin" });
  expect(readded.status).toBe(201);
  expect((await readded.json() as { membership: { accountId: string; role: string } }).membership).toEqual({ accountId: "dave", role: "admin" });
});

test("regular team members can create team Agents, while outsiders cannot and moving into a team stays manager-only", async () => {
  const { team } = seedTeam();
  const app = dashboardApp();
  const agents = new AgentStore(connection.db);

  // Regular member (bob) can create an Agent in the team and owns it.
  const created = await request(app, "bob", "/agents", "POST", { name: "Bob Team Agent", teamId: team.id });
  expect(created.status).toBe(201);
  const body = await created.json() as { agent: { id: string; teamId: string; ownerAccountId: string; access: string } };
  expect(body.agent.teamId).toBe(team.id);
  expect(body.agent.ownerAccountId).toBe("bob");
  expect(body.agent.access).toBe("owner");

  // Non-member (dave) cannot create an Agent in the team.
  expect((await request(app, "dave", "/agents", "POST", { name: "Outsider Agent", teamId: team.id })).status).toBe(404);

  // Moving a personal Agent into the team still requires team manager role.
  const personal = agents.create("bob", { name: "Bob Personal" }, "bob-personal");
  expect((await request(app, "bob", `/agents/${personal.id}/team`, "PUT", { teamId: team.id })).status).toBe(403);
});
