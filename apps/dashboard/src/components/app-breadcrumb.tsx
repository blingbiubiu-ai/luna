import { useMatch } from "@tanstack/react-router";
import { useDashboardAgent } from "@/lib/api";
import { Breadcrumb, BreadcrumbItem, BreadcrumbList, BreadcrumbPage, BreadcrumbSeparator } from "@/components/ui/breadcrumb";
import { SpaceMark } from "@/components/space-switcher";
import { teamColor, useSpace } from "@/lib/space";

/** The Agent, after the space it belongs to: the team for a team Agent, the personal space otherwise. */
export function AppBreadcrumb() {
  const detail = useMatch({ from: "/$agentId", shouldThrow: false });
  const agent = useDashboardAgent(detail?.params.agentId);
  const space = useSpace();
  if (!detail) return null;
  const data = agent.data?.agent;
  const team = data?.teamId ? { id: data.teamId, name: data.teamName ?? "团队" } : null;
  const canOpenSettings = Boolean(team && space?.kind === "team" && space.id === team.id && space.role !== "member");

  return <Breadcrumb aria-label="当前智能体" className="min-w-0">
    <BreadcrumbList>
      {data && <>
        <BreadcrumbItem className="shrink-0">
          {team ? (
            canOpenSettings ? (
              <a href={`/teams/${encodeURIComponent(team.id)}`} className="inline-flex items-center gap-1.5 text-muted-foreground hover:text-foreground">
                <SpaceMark kind="team" name={team.name} color={teamColor(team.id).accent} size={18} />{team.name}
              </a>
            ) : (
              <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                <SpaceMark kind="team" name={team.name} color={teamColor(team.id).accent} size={18} />{team.name}
              </span>
            )
          ) : (
            <span className="inline-flex items-center gap-1.5 text-muted-foreground">
              <SpaceMark kind="personal" name="个人空间" color="#748960" size={18} />个人空间
            </span>
          )}
        </BreadcrumbItem>
        <BreadcrumbSeparator />
      </>}
      <BreadcrumbItem className="min-w-0">
        <BreadcrumbPage className="truncate font-semibold">
          {data?.name ?? "智能体"}
        </BreadcrumbPage>
      </BreadcrumbItem>
    </BreadcrumbList>
  </Breadcrumb>;
}
