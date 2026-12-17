import { eq } from "drizzle-orm";
import { users } from "@/data/schema";
import { TeamStore } from "@/teams/team-store";
import { AgentStore } from "@/agents/agent-store";
import { ShadowRootAccessStore } from "@/agents/shadow-root-access-store";
import type { DrizzleDB } from "@/data";
import type { PeopleResolver, PersonFacts } from "./turn-envelope";

/**
 * Whether each sender is the Agent owner, on a team Agent their role in the team, and, while the
 * Shadow's root switch is on, whether they may authorize root actions (the same answer
 * `luna root status --user` gives).
 */
export function shadowPeople(db: DrizzleDB, scope: { readonly agentId: string; readonly shadowId: string }): PeopleResolver {
  const agents = new AgentStore(db), root = new ShadowRootAccessStore(db);
  const rootOn = root.enabled(scope.shadowId);
  const known = new Map<string, PersonFacts>();
  const teamId = agents.get(scope.agentId).teamId;
  const roles = new Map(teamId ? new TeamStore(db).activeMembers(teamId).map(member => [member.accountId, member.role]) : []);
  const teamRole = (userId: string) => {
    if (!teamId) return undefined;
    const accountId = db.select({ accountId: users.accountId }).from(users).where(eq(users.id, userId)).get()?.accountId;
    return accountId ? roles.get(accountId) : undefined;
  };
  return (userId) => {
    let facts = known.get(userId);
    if (!facts) {
      const team = teamRole(userId);
      facts = { role: agents.isOwnerUser(scope.agentId, userId) ? "owner" : "member", ...(team ? { team } : {}), ...(rootOn ? { trusted: root.trusted(scope, userId) } : {}) };
      known.set(userId, facts);
    }
    return facts;
  };
}
