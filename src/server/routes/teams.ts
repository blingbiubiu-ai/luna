import { Hono, type Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { and, asc, eq, ne } from "drizzle-orm";
import { z } from "zod";
import type { DrizzleDB } from "@/data";
import { accounts, lunaAgents } from "@/data/schema";
import { AgentError, AgentStore } from "@/agents/agent-store";
import { canAccountCreateTeam, TeamStore } from "@/teams/team-store";
import { isGuardResponse, requireDashboardOnly } from "../auth/guards";

const nameInput = z.object({ name: z.string().trim().min(1).max(100) }).strict();
const roleInput = z.object({ role: z.enum(["owner", "admin", "member"]) }).strict();
const addMemberInput = z.object({
  accountId: z.string().trim().min(1),
  role: z.enum(["admin", "member"]).optional(),
}).strict();
const inviteInput = z.object({
  role: z.enum(["admin", "member"]).optional(),
  label: z.string().max(100).optional(),
  maxUses: z.number().int().positive().nullable().optional(),
  expiresAt: z.number().int().positive().nullable().optional(),
}).strict();

function handleError(error: Error, c: Context) {
  if (error instanceof HTTPException) return error.getResponse();
  if (error instanceof AgentError) return c.json({ status: "error", code: error.code }, error.status);
  if (error instanceof z.ZodError || error instanceof SyntaxError) return c.json({ status: "error", code: "invalid_request" }, 400);
  throw error;
}

function requireAccount(c: Context): string {
  const auth = requireDashboardOnly(c);
  if (isGuardResponse(auth)) throw new HTTPException(auth.status as 401 | 403, { res: auth });
  return auth.account.id;
}

/** Invite metadata safe to show to team managers; the token is the shareable link value. */
function publicInvite(invite: ReturnType<TeamStore["listInvites"]>[number]) {
  return {
    id: invite.id, role: invite.role, label: invite.label, maxUses: invite.maxUses, usedCount: invite.usedCount,
    expiresAt: invite.expiresAt, status: invite.status, createdAt: invite.createdAt, token: invite.token,
  };
}

/** Teams of the signed-in account: membership, invites, and the team's Agents. */
export function createTeamRoutes(db: DrizzleDB) {
  const store = new TeamStore(db);
  return new Hono()
    .onError(handleError)
    .get("/", c => c.json({ teams: store.listForAccount(requireAccount(c)) }))
    .post("/", async c => {
      const accountId = requireAccount(c);
      if (!canAccountCreateTeam(db, accountId)) {
        return c.json({ status: "error", code: "team_create_forbidden", message: "当前账号没有新建团队权限，请联系平台管理员开通。" }, 403);
      }
      const team = store.create(accountId, nameInput.parse(await c.req.json()));
      return c.json({ team: store.summary(accountId, team.id) }, 201);
    })
    .get("/:teamId", c => c.json({ team: store.summary(requireAccount(c), c.req.param("teamId")) }))
    .patch("/:teamId", async c => {
      const accountId = requireAccount(c);
      store.rename(accountId, c.req.param("teamId"), nameInput.parse(await c.req.json()));
      return c.json({ team: store.summary(accountId, c.req.param("teamId")) });
    })
    .delete("/:teamId", c => {
      store.delete(requireAccount(c), c.req.param("teamId"));
      return c.json({ status: "ok" });
    })
    .get("/:teamId/members", c => c.json({ members: store.members(requireAccount(c), c.req.param("teamId")) }))
    .get("/:teamId/member-candidates", c => {
      const query = c.req.query("q") ?? "";
      return c.json({ candidates: store.searchCandidates(requireAccount(c), c.req.param("teamId"), query) });
    })
    .post("/:teamId/members", async c => {
      const input = addMemberInput.parse(await c.req.json());
      const membership = store.addMember(requireAccount(c), c.req.param("teamId"), input.accountId, input.role ?? "member");
      return c.json({ membership: { accountId: membership.accountId, role: membership.role } }, 201);
    })
    .patch("/:teamId/members/:accountId", async c => {
      const membership = store.setRole(requireAccount(c), c.req.param("teamId"), c.req.param("accountId"), roleInput.parse(await c.req.json()).role);
      return c.json({ membership: { accountId: membership.accountId, role: membership.role } });
    })
    .delete("/:teamId/members/:accountId", c => {
      store.removeMember(requireAccount(c), c.req.param("teamId"), c.req.param("accountId"));
      return c.json({ status: "ok" });
    })
    .get("/:teamId/invites", c => c.json({ invites: store.listInvites(requireAccount(c), c.req.param("teamId")).map(publicInvite) }))
    .post("/:teamId/invites", async c => {
      const { invite } = store.createInvite(requireAccount(c), c.req.param("teamId"), inviteInput.parse(await c.req.json()));
      return c.json({ invite: publicInvite(invite) }, 201);
    })
    .delete("/:teamId/invites/:inviteId", c => {
      return c.json({ invite: publicInvite(store.revokeInvite(requireAccount(c), c.req.param("teamId"), c.req.param("inviteId"))) });
    })
    .get("/:teamId/agents", c => {
      const accountId = requireAccount(c), teamId = c.req.param("teamId");
      const { membership } = store.requireMember(accountId, teamId);
      const rows = db.select({ agent: lunaAgents, ownerName: accounts.displayName, ownerAvatar: accounts.avatarUrl }).from(lunaAgents)
        .innerJoin(accounts, eq(accounts.id, lunaAgents.ownerAccountId))
        .where(and(eq(lunaAgents.teamId, teamId), ne(lunaAgents.status, "deleted")))
        .orderBy(asc(lunaAgents.createdAt), asc(lunaAgents.id)).all();
      const agents = new AgentStore(db);
      return c.json({ agents: rows
        // Members see the team's active Agents; owners also see their own disabled ones.
        .filter(row => row.agent.status === "active" || row.agent.ownerAccountId === accountId || membership.role === "owner")
        .map(row => ({
          id: row.agent.id, name: row.agent.name, status: row.agent.status, createdAt: row.agent.createdAt,
          owner: { accountId: row.agent.ownerAccountId, displayName: row.ownerName, avatarUrl: row.ownerAvatar },
          access: agents.accessOf(accountId, row.agent.id) ?? (row.agent.ownerAccountId === accountId ? "owner" : "member"),
          permissions: agents.permissionsOf(accountId, row.agent.id),
        })) });
    });
}

/** Invite links: preview before signing up, and accept once signed in. */
export function createTeamInviteRoutes(db: DrizzleDB) {
  const store = new TeamStore(db);
  return new Hono()
    .onError(handleError)
    .get("/:token", c => c.json({ invite: store.previewInvite(c.req.param("token"), requireAccount(c)) }))
    .post("/:token/accept", c => {
      const accountId = requireAccount(c);
      const membership = store.acceptInvite(accountId, c.req.param("token"));
      return c.json({ team: store.summary(accountId, membership.teamId) });
    });
}
