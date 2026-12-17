import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { PlatformRailView } from "../src/components/platform-rail";
import { agentsLandingHref } from "../src/platform-shell";
import { destinationOfPath, isSpacelessPath, spaceHref, spaceOfPath, teamColor, type DashboardSpace } from "../src/lib/space";
import type { DashboardAgentChoice } from "../src/lib/api/hooks";

const personal: DashboardSpace = { kind: "personal", id: "personal", name: "个人空间", color: { accent: "#748960", ink: "#4f6140" } };
const team = (role: "owner" | "admin" | "member"): DashboardSpace => ({ kind: "team", id: "team_1", name: "研发", role, color: teamColor("team_1") });

test("a page that belongs to a space selects it; other pages keep the current space", () => {
  expect(spaceOfPath("/teams/team_1")).toBe("team_1");
  expect(spaceOfPath("/account/models")).toBe("personal");
  expect(spaceOfPath("/agent/a1/sessions", "team_1")).toBe("team_1");
  expect(spaceOfPath("/agent/a1/sessions", null)).toBe("personal");
  // An Agent still loading does not change the space.
  expect(spaceOfPath("/agent/a1/sessions")).toBeUndefined();
  expect(spaceOfPath("/platform/overview")).toBeUndefined();
  // The team list belongs to the personal space, so switching to a team from it opens that team.
  expect(spaceOfPath("/teams")).toBe("personal");
  // A trailing slash is the same page.
  expect(spaceOfPath("/teams/")).toBe("personal");
  expect(spaceOfPath("/teams/team_1/")).toBe("team_1");
  expect(destinationOfPath("/teams/", "")).toBe("team");
  expect(destinationOfPath("/account/models/", "")).toBe("models");
  expect(isSpacelessPath("/teams")).toBe(false);
  expect(spaceHref(team("admin"), destinationOfPath("/teams", "")!)).toBe("/teams/team_1");
  expect(spaceHref(team("member"), destinationOfPath("/teams", "")!)).toBeNull();
  expect(isSpacelessPath("/teams/team_1")).toBe(false);
});

test("rail entries lead to the current space's pages; team members get no 节点 or 设置 entry", () => {
  expect(spaceHref(personal, "models")).toBe("/account/models");
  expect(spaceHref(team("admin"), "models")).toBe("/teams/team_1?tab=models");
  expect(spaceHref(team("admin"), "workers")).toBe("/teams/team_1?tab=workers");
  expect(spaceHref(team("admin"), "team")).toBe("/teams/team_1");
  expect(spaceHref(team("member"), "workers")).toBeNull();
  expect(spaceHref(team("member"), "team")).toBeNull();
  expect(destinationOfPath("/teams/team_1", "?tab=models")).toBe("models");
  expect(destinationOfPath("/teams/team_1", "")).toBe("team");
  expect(destinationOfPath("/teams/team_1", "?tab=agents")).toBe("agents");
  const memberHtml = renderToStaticMarkup(<QueryClientProvider client={new QueryClient()}>
    <PlatformRailView path="/teams/team_1" search="?tab=models" isAdmin={false} space={team("member")} />
  </QueryClientProvider>);
  expect(memberHtml).toContain('data-testid="space-switcher"');
  expect(memberHtml).toMatch(/href="\/teams\/team_1\?tab=models" aria-current="page"/);
  expect(memberHtml).not.toContain("tab=workers");
  expect(memberHtml).not.toContain('href="/teams/team_1"');
  expect(memberHtml).not.toContain(">设置<");
  expect(memberHtml).not.toContain(">成员<");
  expect(memberHtml).not.toContain(">团队<");

  const adminHtml = renderToStaticMarkup(<QueryClientProvider client={new QueryClient()}>
    <PlatformRailView path="/teams/team_1" search="" isAdmin={false} space={team("admin")} />
  </QueryClientProvider>);
  expect(adminHtml).toMatch(/href="\/teams\/team_1" aria-current="page"/);
  expect(adminHtml).toContain(">设置<");
  expect(adminHtml).toContain("tab=workers");
  expect(adminHtml).not.toContain(">成员<");
});

test("a team keeps its colour, and the Agents entry opens an Agent of the current space", () => {
  expect(teamColor("team_1")).toEqual(teamColor("team_1"));
  const agents = [{ id: "mine", teamId: null }, { id: "shared", teamId: "team_1" }] as DashboardAgentChoice[];
  expect(agentsLandingHref(agents)).toBe("/agent/mine");
  expect(agentsLandingHref(agents, "team_1")).toBe("/agent/shared");
  expect(agentsLandingHref(agents, "team_2", true)).toBe("/teams/team_2?tab=agents");
  expect(agentsLandingHref(agents, "team_2", false)).toBeNull();
});
