import { expect, test } from "bun:test";
import { agentsInSpace } from "../src/components/app-sidebar";
import type { DashboardAgentChoice } from "../src/lib/api/hooks";

const agent = (id: string, teamId: string | null = null): DashboardAgentChoice =>
  ({ id, name: id, ownerAccountId: "me", ownerUserId: "u", defaultShadowId: "s", status: "active", access: teamId ? "member" : "owner", teamId, teamName: teamId });

test("the Agent switcher lists only the Agents of the current Agent's space", () => {
  const all = [agent("mine"), agent("t1", "team_1"), agent("other"), agent("t2", "team_2"), agent("t3", "team_1")];
  expect(agentsInSpace(all, null).map(item => item.id)).toEqual(["mine", "other"]);
  expect(agentsInSpace(all, undefined).map(item => item.id)).toEqual(["mine", "other"]);
  expect(agentsInSpace(all, "team_1").map(item => item.id)).toEqual(["t1", "t3"]);
});
