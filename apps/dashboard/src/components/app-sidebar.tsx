import { useTranslation } from "@/lib/i18n";
import { Link, useMatch, useMatchRoute } from "@tanstack/react-router";
import Avatar from "boring-avatars";
import {
  SlidersHorizontalIcon,
  LayoutDashboardIcon,
  CalendarClockIcon,
  BookOpenIcon,
  BrainCircuitIcon,
  BriefcaseBusinessIcon,
  CheckIcon,
  ChevronsUpDownIcon,
  HeartPulseIcon,
  KeyRoundIcon,
  LayersIcon,
  MessagesSquareIcon,
  PlusIcon,
  BotIcon,
  SparklesIcon,
  TerminalSquareIcon,
  UsersIcon,
} from "lucide-react";

import {
  Sidebar,
  SidebarContent,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarSeparator,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarRail,
} from "@/components/ui/sidebar";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useState, type CSSProperties } from "react";
import { CreateAgentDialog } from "@/components/create-agent-dialog";
import { useDashboardAgent, useDashboardAgents } from "@/lib/api";
import type { DashboardAgentChoice } from "@/lib/api/hooks";
import { SpaceMark } from "@/components/space-switcher";
import { teamColor, useSpace } from "@/lib/space";

const navGroups = [
  { title: "Operate", items: [
    { title: "Overview", icon: LayoutDashboardIcon, to: "/$agentId/" },
    { title: "Proactivity", icon: HeartPulseIcon, to: "/$agentId/proactivity" },
    { title: "Sessions", icon: MessagesSquareIcon, to: "/$agentId/sessions" },
    { title: "Terminals", icon: TerminalSquareIcon, to: "/$agentId/terminals" },
    { title: "Tasks", icon: BriefcaseBusinessIcon, to: "/$agentId/tasks" },
    { title: "Schedules", icon: CalendarClockIcon, to: "/$agentId/schedules" },
  ] },
  { title: "Workspace", items: [
    { title: "Knowledge", icon: BookOpenIcon, to: "/$agentId/knowledge" },
    { title: "Skills", icon: SparklesIcon, to: "/$agentId/skills" },
    { title: "Memory", icon: BrainCircuitIcon, to: "/$agentId/memory" },
  ] },
  { title: "Access", items: [
    { title: "Users", icon: UsersIcon, to: "/$agentId/users" },
    { title: "Groups", icon: UsersIcon, to: "/$agentId/groups" },
    { title: "Tokens", icon: KeyRoundIcon, to: "/$agentId/settings/tokens" },
  ] },
  { title: "Runtime", items: [
    { title: "Agent Settings", icon: SlidersHorizontalIcon, to: "/$agentId/settings/general" },
    { title: "Digital Shadows", icon: BotIcon, to: "/$agentId/settings/channels" },
    { title: "CLI Credentials", icon: KeyRoundIcon, to: "/$agentId/settings/credentials" },
    { title: "Task Roles", icon: LayersIcon, to: "/$agentId/task-roles" },
  ] },
] as const;

/** Which capability pack(s) unlock each management route (empty = all team members). */
const ROUTE_PERMISSIONS: Readonly<Record<string, readonly ("settings" | "memory" | "channels_access" | "sessions_audit" | "container_ops" | "owner")[]>> = {
  "/$agentId/": ["settings", "memory", "channels_access", "sessions_audit", "container_ops"],
  "/$agentId/proactivity": ["settings"],
  "/$agentId/sessions": [],
  "/$agentId/terminals": ["sessions_audit", "container_ops"],
  "/$agentId/tasks": [],
  "/$agentId/schedules": ["settings"],
  "/$agentId/knowledge": ["memory"],
  "/$agentId/skills": ["settings", "memory"],
  "/$agentId/memory": ["memory"],
  "/$agentId/users": ["channels_access"],
  "/$agentId/groups": ["channels_access"],
  "/$agentId/settings/tokens": ["owner"],
  "/$agentId/settings/general": ["settings", "memory"],
  "/$agentId/settings/channels": ["channels_access", "settings", "container_ops"],
  "/$agentId/settings/credentials": ["settings"],
  "/$agentId/task-roles": ["settings"],
};

/** Router path (under the `/agent` basepath) for an Agent page. */
function agentPath(route: string, agentId: string): string {
  return route.replace("$agentId", encodeURIComponent(agentId));
}

function canSeeNavRoute(
  route: string,
  access: "owner" | "admin" | "member" | undefined,
  permissions: readonly string[] | undefined,
): boolean {
  if (!access || access === "owner") return true;
  const required = ROUTE_PERMISSIONS[route];
  if (!required || required.length === 0) return true;
  if (access === "member") return false;
  const granted = new Set(permissions ?? []);
  return required.some((perm) => perm !== "owner" && granted.has(perm));
}

function NavSidebarGroup({
  agentId,
  access,
  permissions,
}: {
  readonly agentId: string;
  readonly access?: "owner" | "admin" | "member";
  readonly permissions?: readonly string[];
}) {
  const { t } = useTranslation();
  const matchRoute = useMatchRoute();
  const groups = navGroups
    .map(group => ({ ...group, items: group.items.filter(item => canSeeNavRoute(item.to, access, permissions)) }))
    .filter(group => group.items.length > 0);
  return (
    <>
      {groups.map((group) => (
        <SidebarGroup key={group.title}>
          <SidebarGroupLabel>{t(group.title)}</SidebarGroupLabel>
          <SidebarGroupContent>
            <SidebarMenu>
              {group.items.map((item) => {
                const to = agentPath(item.to, agentId);
                return (
                <SidebarMenuItem key={item.to}>
                  <SidebarMenuButton
                    asChild
                    isActive={Boolean(matchRoute({ to, fuzzy: item.to !== "/$agentId/" }))}
                    tooltip={t(item.title)}
                  >
                    <Link to={to}>
                      <item.icon />
                      <span>{t(item.title)}</span>
                    </Link>
                  </SidebarMenuButton>
                </SidebarMenuItem>
                );
              })}
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>
      ))}
    </>
  );
}

function AgentMark({ name, size }: { readonly name: string; readonly size: number }) {
  return (
    <span className="flex shrink-0 overflow-hidden rounded-md ring-1 ring-black/5" aria-hidden="true">
      <Avatar name={name} variant="marble" size={size} square />
    </span>
  );
}

function AgentSwitcher({ agentId }: { readonly agentId: string }) {
  const agent = useDashboardAgent(agentId);
  const agents = useDashboardAgents();
  return <AgentSwitcherView
    current={agent.data?.agent}
    agentId={agentId}
    agents={agents.data?.agents ?? []}
  />;
}

/**
 * The Agents of one space, for the switcher: the team's for a team Agent, the personal ones
 * otherwise. Other spaces are reached through the space switcher on the Luna brand.
 */
export function agentsInSpace(agents: readonly DashboardAgentChoice[], teamId: string | null | undefined): DashboardAgentChoice[] {
  return agents.filter(agent => (agent.teamId ?? null) === (teamId ?? null));
}

export function AgentSwitcherView({ current, agentId, agents }: {
  readonly current: DashboardAgentChoice | undefined;
  readonly agentId: string;
  readonly agents: readonly DashboardAgentChoice[];
}) {
  const { t } = useTranslation();
  const [creating, setCreating] = useState(false);
  const name = current?.name ?? "智能体";
  return (
    <SidebarMenuItem>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <SidebarMenuButton size="lg" tooltip={name} aria-label={t("Switch Agent")}
            className="border border-sidebar-border bg-background group-data-[collapsible=icon]:border-0 group-data-[collapsible=icon]:bg-transparent">
            <AgentMark name={agentId} size={28} />
            <span className="min-w-0 flex-1 truncate text-left font-semibold">{name}</span>
            <ChevronsUpDownIcon className="text-muted-foreground" />
          </SidebarMenuButton>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-(--radix-dropdown-menu-trigger-width) min-w-56 rounded-xl p-1.5" sideOffset={6}>
          <DropdownMenuLabel className="text-xs text-muted-foreground">
            {current?.teamId ? `${current.teamName ?? "团队"}的智能体` : current ? "个人智能体" : t("Switch Agent")}
          </DropdownMenuLabel>
          {(current ? agentsInSpace(agents, current.teamId) : agents).map(item => (
                <DropdownMenuItem key={item.id} asChild>
                  <Link to={agentPath(item.access === "member" ? "/$agentId/sessions" : "/$agentId/", item.id)}>
                    <AgentMark name={item.id} size={20} />
                    <span className="min-w-0 flex-1 truncate">{item.name}</span>
                    {item.id === agentId && <CheckIcon className="text-muted-foreground" />}
                  </Link>
                </DropdownMenuItem>
          ))}
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={() => setCreating(true)}>
            <PlusIcon /><span>{t("New Agent")}</span>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <CreateAgentDialog open={creating} onOpenChange={setCreating} />
    </SidebarMenuItem>
  );
}

function AgentNav({ agentId }: { readonly agentId: string }) {
  const agent = useDashboardAgent(agentId);
  if (!agent.data) return null;
  return (
    <NavSidebarGroup
      agentId={agentId}
      access={agent.data.agent.access}
      permissions={agent.data.agent.permissions}
    />
  );
}

/**
 * Which space this Agent belongs to, at the top of its sidebar: a band in the team's colour for a
 * team Agent (linking to the team), a neutral one for a personal Agent.
 */
function AgentSpaceBand({ agentId }: { readonly agentId: string }) {
  const agent = useDashboardAgent(agentId).data?.agent;
  const space = useSpace();
  if (!agent) return null;
  if (agent.teamId) {
    const name = agent.teamName ?? "团队";
    const canOpenSettings = space?.kind === "team" && space.id === agent.teamId && space.role !== "member";
    const content = (
      <>
        <SpaceMark kind="team" name={name} color={teamColor(agent.teamId).accent} size={18} />
        <span className="min-w-0 flex-1 truncate font-medium">{name}</span>
        <span className="shrink-0 text-[11px] opacity-75">
          {agent.access === "owner" ? "负责人" : agent.access === "admin" ? "管理员" : "成员"}
        </span>
      </>
    );
    const style = { "--band": teamColor(agent.teamId).accent } as CSSProperties;
    return canOpenSettings ? (
      <a href={`/teams/${encodeURIComponent(agent.teamId)}`} className="luna-space-band" data-kind="team" title={`${name} · 团队设置`} style={style}>
        {content}
      </a>
    ) : (
      <div className="luna-space-band" data-kind="team" title={`${name} · 团队空间`} style={style}>
        {content}
      </div>
    );
  }
  return (
    <div className="luna-space-band" data-kind="personal" title="个人空间">
      <SpaceMark kind="personal" name="个人空间" color="#748960" size={18} />
      <span className="min-w-0 flex-1 truncate font-medium">个人空间</span>
      <span className="shrink-0 text-[11px] opacity-70">仅你可见</span>
    </div>
  );
}

/** Agent-level sidebar, shown beside the platform rail on Agent pages. */
export function AppSidebar({ className }: { readonly className?: string } = {}) {
  const agent = useMatch({ from: "/$agentId", shouldThrow: false });
  const agentId = agent?.params.agentId;
  return (
    <Sidebar collapsible="icon" className={className}>
      <SidebarHeader className="py-3">
        {agentId && <AgentSpaceBand agentId={agentId} />}
        <SidebarMenu>
          {agentId && <AgentSwitcher agentId={agentId} />}
        </SidebarMenu>
      </SidebarHeader>
      <SidebarSeparator className="data-[orientation=horizontal]:w-auto" />

      <SidebarContent>
        {agentId && <AgentNav agentId={agentId} />}
      </SidebarContent>

      <SidebarRail />
    </Sidebar>
  );
}
