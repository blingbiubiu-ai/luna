import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import Avatar from "boring-avatars";
import { ArrowRightLeft, Check, ChevronRight, Link2, Loader2, LogOut, MoreHorizontal, Pencil, Plus, Search, ShieldCheck, Trash2, UserMinus, UserPlus } from "lucide-react";

import { ActionDialog } from "@/components/action-dialog";
import { CreateAgentDialog } from "@/components/create-agent-dialog";
import { InviteLinkList, LatestInviteLink, inviteUsable } from "@/components/invite-link-list";
import { ListCard, ListEmpty, ListRow } from "@/components/list-card";
import { PageHeader } from "@/components/page-header";
import { PersonAvatar } from "@/components/person-avatar";
import { RolePill } from "@/components/role-pill";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { SelectField } from "@/components/ui/select-field";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { useDashboardAgents, useDashboardMe } from "@/lib/api";
import { apiFetch } from "@/lib/api/client";
import {
  TEAM_ROLE_LABELS,
  isTeamManager,
  teamErrorMessage,
  teamInviteUrl,
  useAcceptTeamInvite,
  useAddTeamMember,
  useCreateTeam,
  useCreateTeamInvite,
  useDeleteTeam,
  useRemoveTeamMember,
  useRenameTeam,
  useRevokeTeamInvite,
  useSetTeamRole,
  useTeam,
  useTeamAgents,
  useTeamInvitePreview,
  useTeamInvites,
  useTeamMemberCandidates,
  useTeamMembers,
  useTeams,
  useTransferAgentOwner,
  type DashboardTeam,
  type DashboardTeamAgent,
  type DashboardTeamMember,
  type DashboardTeamRole,
} from "@/lib/api/teams";
import { appHistory, navigateInApp } from "@/lib/app-history";
import { AgentProfiles } from "./settings/agents";
import { AccountWorkers } from "./settings/workers";
import { SpaceMark } from "@/components/space-switcher";
import { selectSpace, teamColor } from "@/lib/space";

type TeamTab = "members" | "agents" | "models" | "workers";
type TeamView = "members" | "agents" | "invites";

/** A team's mark in its space colour, the same one the rail switcher and page headers use. */
function TeamMark({ team, size = 40 }: { readonly team: { id: string; name: string }; readonly size?: number }) {
  return <SpaceMark kind="team" name={team.name} color={teamColor(team.id).accent} size={size} />;
}

function RoleBadge({ role }: { readonly role: DashboardTeamRole }) {
  return <RolePill tone={role === "owner" ? "owner" : role === "admin" ? "admin" : "neutral"}>{TEAM_ROLE_LABELS[role]}</RolePill>;
}

function ErrorText({ error }: { readonly error: unknown }) {
  if (!error) return null;
  return <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">{teamErrorMessage(error)}</p>;
}

/** `/teams`: the personal space's team list, with creating, joining and leaving a team. */
export function TeamsPage() {
  const me = useDashboardMe();
  const canCreateTeam = me.data?.canCreateTeam === true;
  const teams = useTeams();
  const [creating, setCreating] = useState(() => new URLSearchParams(appHistory.location.search).get("create") === "1");
  const [joining, setJoining] = useState(false);
  const [leaving, setLeaving] = useState<DashboardTeam | null>(null);
  const list = teams.data ?? [];
  return (
    <main className="mx-auto w-full min-w-0 max-w-4xl space-y-6 p-6">
      <PageHeader title="团队" description="和同事共用智能体。团队智能体使用团队的模型和节点，不消耗个人额度。"
        actions={<>
          <Button size="sm" variant={canCreateTeam ? "outline" : "default"} onClick={() => setJoining(true)}><Link2 className="size-3.5" />加入团队</Button>
          {canCreateTeam && <Button size="sm" onClick={() => setCreating(true)}><Plus className="size-3.5" />新建团队</Button>}
        </>} />
      <ErrorText error={teams.error} />
      {teams.isPending && <p role="status" className="text-sm text-muted-foreground">正在加载…</p>}
      {teams.isSuccess && (
        <ListCard title="我的团队" count={list.length}
          empty={list.length === 0 ? <ListEmpty>
            {canCreateTeam
              ? "还没有加入任何团队。新建一个团队邀请同事，或粘贴同事发来的邀请链接加入。"
              : "还没有加入任何团队。粘贴同事发来的邀请链接加入，或联系平台管理员创建团队。"}
          </ListEmpty> : undefined}>
          {list.map(team => {
            const manager = isTeamManager(team.role);
            const href = manager ? `/teams/${encodeURIComponent(team.id)}` : "/";
            return (
              <div key={team.id} className="flex items-center gap-2 pr-3 transition-colors hover:bg-muted/40">
                <a href={href}
                  onClick={event => {
                    selectSpace(team.id);
                    navigateInApp(event, href);
                  }}
                  className="flex min-w-0 flex-1 items-center gap-3 py-3.5 pl-5">
                  <TeamMark team={team} size={40} />
                  <div className="min-w-0 flex-1">
                    <div className="flex min-w-0 items-center gap-2 text-sm font-medium">
                      <span className="truncate">{team.name}</span>
                      <RoleBadge role={team.role} />
                    </div>
                    <p className="mt-0.5 truncate text-xs text-muted-foreground">{`${team.memberCount} 位成员 · ${team.agentCount} 个智能体`}</p>
                  </div>
                </a>
                {team.role !== "owner" && (
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button size="icon-xs" variant="ghost" aria-label={`更多操作：${team.name}`}><MoreHorizontal className="size-4" /></Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" className="w-36">
                      <DropdownMenuItem variant="destructive" onSelect={() => setLeaving(team)}><LogOut />退出团队</DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                )}
                <ChevronRight className="pointer-events-none mr-2 size-4 shrink-0 text-muted-foreground" />
              </div>
            );
          })}
        </ListCard>
      )}
      {canCreateTeam && <CreateTeamDialog open={creating} onOpenChange={setCreating} />}
      <JoinTeamDialog open={joining} onOpenChange={setJoining} />
      {leaving && (
        <LeaveTeamRowDialog team={leaving} accountId={me.data?.account?.id ?? ""} onClose={() => setLeaving(null)} />
      )}
    </main>
  );
}

function LeaveTeamRowDialog({ team, accountId, onClose }: { readonly team: DashboardTeam; readonly accountId: string; readonly onClose: () => void }) {
  const leave = useRemoveTeamMember(team.id);
  return (
    <ActionDialog open onOpenChange={open => { if (!open) onClose(); }} title="退出团队" submitLabel="退出团队"
      description="退出后你将看不到团队的智能体。你负责的团队智能体需先转让给其他成员。"
      isSubmitting={leave.isPending} error={leave.error ? teamErrorMessage(leave.error) : undefined}
      onSubmit={() => leave.mutateAsync(accountId)}>
      <p className="text-sm">确认退出「{team.name}」？</p>
    </ActionDialog>
  );
}

function CreateTeamDialog({ open, onOpenChange }: { readonly open: boolean; readonly onOpenChange: (open: boolean) => void }) {
  const create = useCreateTeam();
  const [name, setName] = useState("");
  return (
    <ActionDialog open={open} onOpenChange={value => { onOpenChange(value); if (!value) { setName(""); create.reset(); } }}
      title="新建团队" description="你将成为团队所有者，可以邀请成员、配置团队模型和节点。" submitLabel="创建团队"
      isSubmitting={create.isPending} submitDisabled={!name.trim()} error={create.error ? teamErrorMessage(create.error) : undefined}
      onSubmit={() => create.mutateAsync(name.trim()).then(team => {
        setName(""); selectSpace(team.id); appHistory.push(`/teams/${encodeURIComponent(team.id)}`);
      })}>
      <label className="block space-y-1.5 text-sm">
        团队名称
        <Input value={name} onChange={event => setName(event.target.value)} maxLength={100} autoFocus placeholder="例如：研发团队" />
      </label>
    </ActionDialog>
  );
}

/** The invite token from a pasted link (`…/team-invite/<token>`) or the bare token. */
function inviteTokenOf(value: string): string {
  const text = value.trim();
  const match = /\/team-invite\/([^/?#\s]+)/.exec(text);
  return match ? decodeURIComponent(match[1]!) : text;
}

function JoinTeamDialog({ open, onOpenChange }: { readonly open: boolean; readonly onOpenChange: (open: boolean) => void }) {
  const [value, setValue] = useState("");
  const token = inviteTokenOf(value);
  return (
    <ActionDialog open={open} onOpenChange={value => { onOpenChange(value); if (!value) setValue(""); }}
      title="加入团队" description="粘贴同事发来的邀请链接，确认团队信息后加入。" submitLabel="下一步" submitDisabled={!token}
      onSubmit={() => { setValue(""); appHistory.push(`/team-invite/${encodeURIComponent(token)}`); }}>
      <Input value={value} onChange={event => setValue(event.target.value)} autoFocus placeholder="https://…/team-invite/tinv_…" />
    </ActionDialog>
  );
}

/**
 * `/teams/:teamId`. Without a tab it is the team's settings page (members, the team's Agents and
 * invite links) for owners and admins; the rail's 模型 and 节点 open `?tab=models` and `?tab=workers`.
 */
export function TeamDetailPage({ teamId }: { readonly teamId: string }) {
  const search = useSyncExternalStore(appHistory.subscribe, () => appHistory.location.search, () => "");
  const team = useTeam(teamId);
  const manager = isTeamManager(team.data?.role);
  const tab = new URLSearchParams(search).get("tab") as TeamTab | null;

  if (team.isPending) return <p role="status" className="p-6 text-sm text-muted-foreground">正在加载团队…</p>;
  if (team.isError || !team.data) {
    return (
      <main className="mx-auto w-full max-w-4xl p-6">
        <ListCard title="无法打开此团队" empty={<ListEmpty action={
          <Button size="sm" variant="outline" asChild><a href="/teams" onClick={event => navigateInApp(event, "/teams")}>返回团队列表</a></Button>
        }>团队不存在，或你不是它的成员。</ListEmpty>} />
      </main>
    );
  }
  if (tab === "models") return <main className="w-full min-w-0"><ModelsTab team={team.data} /></main>;
  if (tab === "workers" && manager) return <AccountWorkers teamId={teamId} />;
  if (!manager) return <TeamMemberRedirect teamId={teamId} />;
  return <TeamHome team={team.data} initialView={tab === "agents" ? "agents" : "members"} />;
}

/** Plain team members have no team settings page; direct URLs land on the team's Agents. */
function TeamMemberRedirect({ teamId }: { readonly teamId: string }) {
  useEffect(() => {
    selectSpace(teamId);
    appHistory.replace("/");
  }, [teamId]);
  return <p role="status" className="p-6 text-sm text-muted-foreground">正在打开团队智能体…</p>;
}

function TeamHome({ team, initialView = "members" }: { readonly team: DashboardTeam; readonly initialView?: TeamView }) {
  const me = useDashboardMe();
  const manager = isTeamManager(team.role);
  const rename = useRenameTeam(team.id);
  const remove = useDeleteTeam(team.id);
  const leave = useRemoveTeamMember(team.id);
  const [dialog, setDialog] = useState<"add" | "invite" | "rename" | "delete" | "leave" | null>(null);
  const [name, setName] = useState(team.name);
  const [view, setView] = useState<TeamView>(initialView);
  const [agentOwner, setAgentOwner] = useState(ALL_OWNERS);
  const showAgentsOf = (accountId: string) => { setAgentOwner(accountId); setView("agents"); };
  const invites = useTeamInvites(team.id, manager);
  const usableInvites = invites.data?.filter(invite => inviteUsable(invite)).length;
  const toPersonal = () => { selectSpace("personal"); appHistory.push("/teams"); };
  return (
    <main className="mx-auto w-full min-w-0 max-w-4xl space-y-6 p-6">
      <PageHeader leading={<TeamMark team={team} size={48} />} title={team.name} badge={<RoleBadge role={team.role} />}
        description={`${team.memberCount} 位成员 · ${team.agentCount} 个智能体 · 团队智能体只使用团队的模型和节点`}
        actions={<>
          {manager && <Button size="sm" onClick={() => setDialog("add")}><UserPlus className="size-3.5" />添加成员</Button>}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button size="sm" variant="outline" className="px-2" aria-label="团队操作"><MoreHorizontal className="size-4" /></Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-40">
              {manager && <DropdownMenuItem onSelect={() => { setName(team.name); setDialog("rename"); }}><Pencil />重命名团队</DropdownMenuItem>}
              <DropdownMenuItem onSelect={() => setDialog("leave")}><LogOut />退出团队</DropdownMenuItem>
              {team.role === "owner" && <>
                <DropdownMenuSeparator />
                <DropdownMenuItem variant="destructive" onSelect={() => setDialog("delete")}><Trash2 />删除团队</DropdownMenuItem>
              </>}
            </DropdownMenuContent>
          </DropdownMenu>
        </>} />
      <Tabs value={view} onValueChange={value => setView(value as TeamView)} className="gap-4">
        <TabsList variant="line" className="h-auto w-full justify-start gap-5 rounded-none border-b p-0">
          <TabsTrigger value="members" className="flex-none px-0 pb-2.5">成员<TabCount value={team.memberCount} /></TabsTrigger>
          <TabsTrigger value="agents" className="flex-none px-0 pb-2.5">智能体<TabCount value={team.agentCount} /></TabsTrigger>
          {manager && <TabsTrigger value="invites" className="flex-none px-0 pb-2.5">邀请链接<TabCount value={usableInvites} /></TabsTrigger>}
        </TabsList>
        <TabsContent value="members"><MembersCard team={team} onShowAgents={showAgentsOf} /></TabsContent>
        <TabsContent value="agents"><TeamAgentsCard team={team} owner={agentOwner} onOwnerChange={setAgentOwner} /></TabsContent>
        {manager && <TabsContent value="invites"><InvitesCard team={team} onInvite={() => setDialog("invite")} /></TabsContent>}
      </Tabs>

      {manager && (
        <AddMemberDialog
          team={team}
          open={dialog === "add" || dialog === "invite"}
          initialMode={dialog === "invite" ? "invite" : "add"}
          onOpenChange={value => setDialog(value ? (dialog === "invite" ? "invite" : "add") : null)}
        />
      )}
      <ActionDialog open={dialog === "rename"} onOpenChange={value => setDialog(value ? "rename" : null)} title="重命名团队" submitLabel="保存"
        isSubmitting={rename.isPending} submitDisabled={!name.trim()} error={rename.error ? teamErrorMessage(rename.error) : undefined}
        onSubmit={() => rename.mutateAsync(name.trim())}>
        <Input value={name} onChange={event => setName(event.target.value)} maxLength={100} autoFocus />
      </ActionDialog>
      <ActionDialog open={dialog === "leave"} onOpenChange={value => setDialog(value ? "leave" : null)} title="退出团队" submitLabel="退出团队"
        description="退出后你将看不到团队的智能体。你负责的团队智能体需先转让给其他成员。"
        isSubmitting={leave.isPending} error={leave.error ? teamErrorMessage(leave.error) : undefined}
        onSubmit={() => leave.mutateAsync(me.data?.account?.id ?? "").then(toPersonal)}>
        <p className="text-sm">确认退出「{team.name}」？</p>
      </ActionDialog>
      <ActionDialog open={dialog === "delete"} onOpenChange={value => setDialog(value ? "delete" : null)} title="删除团队" submitLabel="删除团队"
        description="团队下没有智能体、也没有绑定节点时才能删除。删除后成员和邀请链接全部失效。"
        isSubmitting={remove.isPending} error={remove.error ? teamErrorMessage(remove.error) : undefined}
        onSubmit={() => remove.mutateAsync(undefined).then(toPersonal)}>
        <p className="text-sm">确认删除团队「{team.name}」？</p>
      </ActionDialog>
    </main>
  );
}

const MEMBER_PAGE = 20;
const ROLE_FILTERS = [
  { value: "all", label: "全部角色" },
  { value: "owner", label: "所有者" },
  { value: "admin", label: "管理员" },
  { value: "member", label: "成员" },
];

function TabCount({ value }: { readonly value: number | undefined }) {
  if (value === undefined) return null;
  return <span className="ml-1.5 rounded-full bg-muted px-1.5 text-[11px] font-normal tabular-nums text-muted-foreground">{value}</span>;
}

/**
 * The team's members: searchable, filterable by role and shown a page at a time, so a large team
 * stays a short list. A member's Agent count opens the 智能体 tab filtered to them, where they are transferred.
 */
function MembersCard({ team, onShowAgents }: { readonly team: DashboardTeam; readonly onShowAgents: (accountId: string) => void }) {
  const me = useDashboardMe();
  const myId = me.data?.account?.id;
  const members = useTeamMembers(team.id);
  const setRole = useSetTeamRole(team.id);
  const remove = useRemoveTeamMember(team.id);
  const [removing, setRemoving] = useState<DashboardTeamMember | null>(null);
  const [query, setQuery] = useState("");
  const [roleFilter, setRoleFilter] = useState("all");
  const [limit, setLimit] = useState(MEMBER_PAGE);
  const manager = isTeamManager(team.role);
  const all = members.data ?? [];
  const needle = query.trim().toLowerCase();
  const matched = all
    .filter(member => roleFilter === "all" || member.role === roleFilter)
    .filter(member => !needle || member.displayName.toLowerCase().includes(needle) || member.accountId.toLowerCase().includes(needle))
    // You first, then owners, admins and members.
    .sort((a, b) => Number(b.accountId === myId) - Number(a.accountId === myId) || ROLE_ORDER[a.role] - ROLE_ORDER[b.role]);
  const shown = matched.slice(0, limit);
  const filtering = needle !== "" || roleFilter !== "all";
  return (
    <ListCard
      actions={<>
        <div className="relative min-w-0 flex-1">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input value={query} onChange={event => { setQuery(event.target.value); setLimit(MEMBER_PAGE); }}
            placeholder="搜索成员名称" aria-label="搜索成员" className="h-8 pl-8 text-sm" />
        </div>
        <SelectField size="sm" aria-label="按角色筛选" value={roleFilter} options={ROLE_FILTERS}
          onValueChange={value => { setRoleFilter(value); setLimit(MEMBER_PAGE); }} />
      </>}
      empty={members.isPending ? <ListEmpty>正在加载…</ListEmpty>
        : matched.length === 0 ? <ListEmpty>{filtering ? "没有匹配的成员。" : "还没有成员。"}</ListEmpty>
        : undefined}
      footer={matched.length > shown.length ? (
        <div className="flex items-center justify-between text-xs text-muted-foreground">
          <span>显示 {shown.length} / {matched.length} 位</span>
          <Button size="sm" variant="ghost" className="h-7 text-xs" onClick={() => setLimit(value => value + MEMBER_PAGE)}>显示更多</Button>
        </div>
      ) : filtering && matched.length > 0 ? <span className="text-xs text-muted-foreground">共 {matched.length} 位匹配</span> : undefined}>
      {setRole.error ? <div className="px-5 py-2"><ErrorText error={setRole.error} /></div> : null}
      {shown.map(member => {
        const self = member.accountId === myId;
        // Only an owner changes owners; an admin manages admins and members.
        const canManage = manager && !self && (team.role === "owner" || member.role !== "owner");
        return (
          <ListRow key={member.accountId}
            leading={<PersonAvatar name={member.displayName || member.accountId} url={member.avatarUrl} size={36} />}
            title={<><span className="truncate">{member.displayName}</span>{self && <span className="font-normal text-muted-foreground">（你）</span>}</>}
            subtitle={<>
              {member.ownedAgentCount > 0 && <>
                <button type="button" className="underline-offset-2 hover:text-foreground hover:underline" onClick={() => onShowAgents(member.accountId)}>
                  负责 {member.ownedAgentCount} 个智能体
                </button>{" · "}
              </>}
              {new Date(member.joinedAt).toLocaleDateString()} 加入
            </>}
            trailing={<>
              {canManage ? (
                <SelectField size="sm" aria-label={`${member.displayName} 的角色`} value={member.role} disabled={setRole.isPending}
                  onValueChange={role => setRole.mutate({ accountId: member.accountId, role: role as DashboardTeamRole })}
                  options={(team.role === "owner" ? ["owner", "admin", "member"] : ["admin", "member"])
                    .map(role => ({ value: role, label: TEAM_ROLE_LABELS[role as DashboardTeamRole] }))} />
              ) : <RoleBadge role={member.role} />}
              {canManage ? (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button size="sm" variant="ghost" className="size-7 p-0 text-muted-foreground" aria-label={`${member.displayName} 的操作`}>
                      <MoreHorizontal className="size-4" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="w-36">
                    <DropdownMenuItem variant="destructive" onSelect={() => setRemoving(member)}><UserMinus />移出团队</DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              ) : <span className="size-7" aria-hidden />}
            </>} />
        );
      })}
      <ActionDialog open={removing !== null} onOpenChange={value => { if (!value) { setRemoving(null); remove.reset(); } }} title="移出团队" submitLabel="移出"
        description="移除后对方立即看不到团队的智能体；对方的历史对话保留。负责团队智能体的成员需先转让。"
        isSubmitting={remove.isPending} error={remove.error ? teamErrorMessage(remove.error) : undefined}
        onSubmit={() => remove.mutateAsync(removing?.accountId ?? "")}>
        <p className="text-sm">确认将 {removing?.displayName} 移出「{team.name}」？</p>
        {removing && removing.ownedAgentCount > 0 && (
          <p className="rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-300">
            {removing.displayName} 还负责 {removing.ownedAgentCount} 个智能体，需先转让。
            <button type="button" className="ml-1 font-medium underline underline-offset-2"
              onClick={() => { const id = removing.accountId; setRemoving(null); onShowAgents(id); }}>去转让</button>
          </p>
        )}
      </ActionDialog>
    </ListCard>
  );
}

const ROLE_ORDER: Record<DashboardTeamRole, number> = { owner: 0, admin: 1, member: 2 };
const AGENT_PAGE = 20;
const ALL_OWNERS = "all";

/**
 * The team's Agents: searchable, filterable by who is responsible and shown a page at a time.
 * Transferring an Agent lives here, on the Agent's own row; the member list links in with the
 * owner filter set.
 */
function TeamAgentsCard({ team, owner, onOwnerChange }: {
  readonly team: DashboardTeam;
  readonly owner: string;
  readonly onOwnerChange: (owner: string) => void;
}) {
  const me = useDashboardMe();
  const myId = me.data?.account?.id;
  const agents = useTeamAgents(team.id);
  const members = useTeamMembers(team.id);
  const manager = isTeamManager(team.role);
  const [creating, setCreating] = useState(false);
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(AGENT_PAGE);
  const needle = query.trim().toLowerCase();
  const matched = (agents.data ?? [])
    .filter(agent => owner === ALL_OWNERS || agent.owner.accountId === owner)
    .filter(agent => !needle || agent.name.toLowerCase().includes(needle))
    // The Agents you are responsible for first.
    .sort((a, b) => Number(b.owner.accountId === myId) - Number(a.owner.accountId === myId) || a.name.localeCompare(b.name));
  const shown = matched.slice(0, limit);
  const filtering = needle !== "" || owner !== ALL_OWNERS;
  const ownerOptions = [
    { value: ALL_OWNERS, label: "全部负责人" },
    ...(members.data ?? []).filter(member => member.ownedAgentCount > 0)
      .map(member => ({ value: member.accountId, label: member.accountId === myId ? `${member.displayName}（你）` : member.displayName })),
  ];
  return (
    <>
    <ListCard
      actions={<>
        <div className="relative min-w-0 flex-1">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input value={query} onChange={event => { setQuery(event.target.value); setLimit(AGENT_PAGE); }}
            placeholder="搜索智能体名称" aria-label="搜索智能体" className="h-8 pl-8 text-sm" />
        </div>
        <SelectField size="sm" aria-label="按负责人筛选" value={owner} options={ownerOptions}
          onValueChange={value => { onOwnerChange(value); setLimit(AGENT_PAGE); }} />
        <Button size="sm" variant="outline" onClick={() => setCreating(true)}><Plus className="size-3.5" />新建智能体</Button>
      </>}
      empty={agents.isPending ? <ListEmpty>正在加载…</ListEmpty>
        : matched.length === 0 ? <ListEmpty action={filtering ? <Button size="sm" variant="ghost" onClick={() => { setQuery(""); onOwnerChange(ALL_OWNERS); }}>清除筛选</Button> : undefined}>
          {filtering ? "没有匹配的智能体。" : "还没有团队智能体，新建后它会使用团队的模型和节点。"}
        </ListEmpty>
        : undefined}
      footer={matched.length > shown.length ? (
        <div className="flex items-center justify-between text-xs text-muted-foreground">
          <span>显示 {shown.length} / {matched.length} 个</span>
          <Button size="sm" variant="ghost" className="h-7 text-xs" onClick={() => setLimit(value => value + AGENT_PAGE)}>显示更多</Button>
        </div>
      ) : filtering && matched.length > 0 ? <span className="text-xs text-muted-foreground">共 {matched.length} 个匹配</span> : undefined}>
      {shown.map(agent => {
        const mine = agent.access === "owner";
        const isAdmin = agent.access === "admin";
        const href = `/agent/${encodeURIComponent(agent.id)}${mine || isAdmin ? "" : "/sessions"}`;
        // Its owner hands it over; a team owner may hand over anyone's.
        const canTransfer = mine || team.role === "owner";
        return (
          <ListRow key={agent.id}
            leading={<span className="flex shrink-0 overflow-hidden rounded-lg ring-1 ring-black/5"><Avatar name={agent.id} variant="marble" size={36} square /></span>}
            title={<><span className="truncate">{agent.name}</span>{isAdmin && <RolePill tone="outline">管理员</RolePill>}{agent.status !== "active" && <RolePill tone="outline">已停用</RolePill>}</>}
            subtitle={`负责人 ${agent.owner.displayName}${mine ? "（你）" : ""}`}
            trailing={<>
              {canTransfer && <TransferOwnerDialog team={team} agent={agent}
                trigger={<Button size="sm" variant="ghost" className="h-7 text-xs text-muted-foreground"><ArrowRightLeft className="size-3.5" />转让</Button>} />}
              <Button size="sm" variant="outline" className="h-7 px-2.5 text-xs" asChild>
                <a href={href} onClick={event => navigateInApp(event, href)}>打开</a>
              </Button>
            </>} />
        );
      })}
    </ListCard>
    <CreateAgentDialog open={creating} onOpenChange={setCreating} team={{ id: team.id, name: team.name }} />
    </>
  );
}

function InvitesCard({ team, onInvite }: { readonly team: DashboardTeam; readonly onInvite: () => void }) {
  const invites = useTeamInvites(team.id, true);
  const revoke = useRevokeTeamInvite(team.id);
  const usable = (invites.data ?? []).filter(invite => inviteUsable(invite));
  return (
    <ListCard description="把链接发给同事，对方登录后即可加入。链接 7 天内有效。"
      actions={<Button size="sm" variant="outline" onClick={onInvite}><Link2 className="size-3.5" />生成链接</Button>}
      empty={usable.length === 0 ? <ListEmpty>没有生效中的邀请链接。</ListEmpty> : undefined}>
      {revoke.error ? <div className="px-5 py-2"><ErrorText error={revoke.error} /></div> : null}
      <InviteLinkList revoking={revoke.isPending} onRevoke={id => revoke.mutate(id)}
        invites={usable.map(invite => ({ ...invite, url: invite.token ? teamInviteUrl(invite.token) : null, grants: TEAM_ROLE_LABELS[invite.role] }))} />
    </ListCard>
  );
}

/** Adds an existing platform account directly, or generates an invite link for colleagues not yet signed in. */
function AddMemberDialog({
  team,
  open,
  initialMode = "add",
  onOpenChange,
}: {
  readonly team: DashboardTeam;
  readonly open: boolean;
  readonly initialMode?: "add" | "invite";
  readonly onOpenChange: (open: boolean) => void;
}) {
  const [mode, setMode] = useState<"add" | "invite">(initialMode);
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string>("");
  const [role, setRole] = useState<"member" | "admin">("member");
  const [label, setLabel] = useState("");
  const [link, setLink] = useState<string | null>(null);
  const candidates = useTeamMemberCandidates(team.id, query, open && mode === "add");
  const addMember = useAddTeamMember(team.id);
  const createInvite = useCreateTeamInvite(team.id);

  useEffect(() => {
    if (open) setMode(initialMode);
  }, [open, initialMode]);

  function change(value: boolean) {
    onOpenChange(value);
    if (!value) {
      setQuery("");
      setSelectedId("");
      setLink(null);
      setLabel("");
      setRole("member");
      addMember.reset();
      createInvite.reset();
    }
  }

  const roleOptions = [
    { value: "member", label: "成员 · 使用团队智能体" },
    ...(team.role === "owner" ? [{ value: "admin", label: "管理员 · 还能管理成员、模型和节点" }] : []),
  ];
  const candidateList = candidates.data ?? [];

  return (
    <Dialog open={open} onOpenChange={change}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>添加成员到「{team.name}」</DialogTitle>
          <DialogDescription>
            {mode === "add"
              ? "直接选择已登录过 Luna 的平台账号加入团队。"
              : link ? "链接已生成，发给同事即可。" : "把邀请链接发给尚未登录过的同事，链接 7 天内有效。"}
          </DialogDescription>
        </DialogHeader>
        <Tabs value={mode} onValueChange={value => { setMode(value as "add" | "invite"); setLink(null); }} className="gap-4">
          <TabsList className="grid w-full grid-cols-2">
            <TabsTrigger value="add">添加已有账号</TabsTrigger>
            <TabsTrigger value="invite">邀请链接</TabsTrigger>
          </TabsList>

          <TabsContent value="add" className="mt-0">
            <form className="grid gap-4" onSubmit={event => {
              event.preventDefault();
              if (!selectedId) return;
              addMember.mutate({ accountId: selectedId, role }, { onSuccess: () => change(false) });
            }}>
              <div className="space-y-2">
                <div className="relative">
                  <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
                  <Input
                    value={query}
                    onChange={event => setQuery(event.target.value)}
                    placeholder="搜索成员姓名或账号 ID"
                    aria-label="搜索候选账号"
                    className="pl-8"
                    autoFocus
                  />
                </div>
                <div className="max-h-52 overflow-y-auto rounded-lg border divide-y">
                  {candidates.isPending ? (
                    <p className="px-3 py-6 text-center text-xs text-muted-foreground">正在加载账号…</p>
                  ) : candidates.isError ? (
                    <div className="p-2"><ErrorText error={candidates.error} /></div>
                  ) : candidateList.length === 0 ? (
                    <p className="px-3 py-6 text-center text-xs text-muted-foreground">
                      {query.trim() ? "没有找到匹配的账号，可切换「邀请链接」邀请同事。" : "没有可添加的平台账号，可切换「邀请链接」邀请同事。"}
                    </p>
                  ) : (
                    candidateList.map(candidate => {
                      const active = selectedId === candidate.accountId;
                      return (
                        <button
                          key={candidate.accountId}
                          type="button"
                          onClick={() => setSelectedId(candidate.accountId)}
                          className={`flex w-full items-center gap-3 px-3 py-2.5 text-left transition-colors ${active ? "bg-muted/70" : "hover:bg-muted/40"}`}
                        >
                          <PersonAvatar name={candidate.displayName} url={candidate.avatarUrl} size={32} />
                          <div className="min-w-0 flex-1">
                            <p className="truncate text-sm font-medium">{candidate.displayName}</p>
                            <p className="truncate font-mono text-xs text-muted-foreground">{candidate.accountId}</p>
                          </div>
                          {active && <Check className="size-4 shrink-0 text-primary" />}
                        </button>
                      );
                    })
                  )}
                </div>
              </div>
              <label className="block space-y-1.5 text-sm">
                加入后的角色
                <SelectField aria-label="添加成员角色" fullWidth value={role} onValueChange={value => setRole(value as "member" | "admin")} options={roleOptions} />
              </label>
              <ErrorText error={addMember.error} />
              <DialogFooter>
                <Button type="button" variant="outline" onClick={() => change(false)}>取消</Button>
                <Button type="submit" disabled={!selectedId || addMember.isPending}>
                  {addMember.isPending && <Loader2 className="size-3.5 animate-spin" />}加入团队
                </Button>
              </DialogFooter>
            </form>
          </TabsContent>

          <TabsContent value="invite" className="mt-0">
            {link ? (
              <div className="grid min-w-0 gap-4">
                <LatestInviteLink url={link} />
                <DialogFooter><Button onClick={() => change(false)}>完成</Button></DialogFooter>
              </div>
            ) : (
              <form className="grid gap-4" onSubmit={event => {
                event.preventDefault();
                createInvite.mutate({ role, label: label.trim(), expiresAt: Date.now() + 7 * 24 * 3600_000 }, {
                  onSuccess: invite => { if (invite.token) setLink(teamInviteUrl(invite.token)); },
                });
              }}>
                <label className="block space-y-1.5 text-sm">
                  加入后的角色
                  <SelectField aria-label="加入后的角色" fullWidth value={role} onValueChange={value => setRole(value as "member" | "admin")} options={roleOptions} />
                </label>
                <label className="block space-y-1.5 text-sm">
                  备注 <span className="text-muted-foreground">（可选）</span>
                  <Input value={label} onChange={event => setLabel(event.target.value)} maxLength={100} placeholder="例如：后端组" />
                </label>
                <ErrorText error={createInvite.error} />
                <DialogFooter>
                  <Button type="button" variant="outline" onClick={() => change(false)}>取消</Button>
                  <Button type="submit" disabled={createInvite.isPending}>{createInvite.isPending && <Loader2 className="size-3.5 animate-spin" />}生成邀请链接</Button>
                </DialogFooter>
              </form>
            )}
          </TabsContent>
        </Tabs>
      </DialogContent>
    </Dialog>
  );
}

/** Hands a team Agent to another member; its current owner or a team owner may do it. */
export function TransferOwnerDialog({ team, agent, trigger }: {
  readonly team: Pick<DashboardTeam, "id" | "name">;
  readonly agent: Pick<DashboardTeamAgent, "id" | "name" | "owner">;
  readonly trigger?: ReactNode;
}) {
  const members = useTeamMembers(team.id);
  const transfer = useTransferAgentOwner(agent.id);
  const [target, setTarget] = useState("");
  const candidates = (members.data ?? []).filter(member => member.accountId !== agent.owner.accountId);
  return (
    <ActionDialog title={`转让「${agent.name}」的负责人`} submitLabel="转让"
      description="新负责人将管理这个智能体，并能看到它的全部会话；你将成为普通成员，只能看到自己参与的会话。智能体正在运行任务时不能转让。"
      error={transfer.error ? teamErrorMessage(transfer.error) : undefined}
      submitDisabled={!target || transfer.isPending}
      onSubmit={() => transfer.mutateAsync(target)}
      trigger={trigger ?? <Button size="sm" variant="ghost" className="h-8 text-xs text-muted-foreground">转让</Button>}>
      <label className="block space-y-1.5 text-sm">
        新负责人
        <SelectField aria-label="新负责人" fullWidth value={target} placeholder="选择团队成员" onValueChange={setTarget}
          options={candidates.map(member => ({ value: member.accountId, label: `${member.displayName} · ${TEAM_ROLE_LABELS[member.role]}` }))} />
      </label>
    </ActionDialog>
  );
}

function ModelsTab({ team }: { readonly team: DashboardTeam }) {
  const manager = isTeamManager(team.role);
  if (!manager) return <div className="mx-auto w-full max-w-4xl p-6"><TeamModelNames team={team} /></div>;
  return (
    <div>
      <AgentProfiles teamId={team.id} canManage
        title="团队模型"
        description="团队模型由团队所有者和管理员配置，团队智能体默认使用这里的团队默认模型，用量计入团队的 Key 或 Provider 账号。" />
    </div>
  );
}

/** What a member sees of the team's models: names only, never connection settings. */
function TeamModelNames({ team }: { readonly team: DashboardTeam }) {
  const query = useQuery({
    queryKey: ["agent-config", `team:${team.id}`, "names"],
    queryFn: ({ signal }) => apiFetch<{ profiles: { id: string; name: string; agentType: string; model: string; validationState: string }[] }>(
      `/agent-config/profiles?teamId=${encodeURIComponent(team.id)}`, { signal }).then(result => result.profiles),
  });
  const profiles = query.data ?? [];
  return (
    <div className="space-y-6">
      <PageHeader title="团队模型" description="团队模型由团队所有者和管理员配置；你可以看到有哪些模型，看不到连接地址和 Key。" />
      <ErrorText error={query.error} />
      <ListCard title="模型" count={query.data?.length}
        empty={query.isPending ? <ListEmpty>正在加载…</ListEmpty> : profiles.length === 0 ? <ListEmpty>团队还没有配置模型。</ListEmpty> : undefined}>
        {profiles.map(profile => (
          <ListRow key={profile.id} title={<span className="truncate">{profile.name}</span>}
            subtitle={<span className="font-mono">{profile.model}</span>}
            trailing={<>
              <RolePill>{profile.agentType === "codex" ? "Codex" : "Claude Code"}</RolePill>
              {profile.validationState === "validated" && <ShieldCheck className="size-4 text-emerald-600" aria-label="已验证" />}
            </>} />
        ))}
      </ListCard>
    </div>
  );
}

/** `/team-invite/:token`: who invites you to which team, and joining it. */
export function TeamInvitePage({ token }: { readonly token: string }) {
  const me = useDashboardMe();
  const preview = useTeamInvitePreview(token);
  const accept = useAcceptTeamInvite(token);
  if (preview.isPending) return <div className="p-8 text-sm text-muted-foreground">正在校验团队邀请…</div>;
  const invite = preview.data;
  const blocked = !invite || invite.state !== "active" || !invite.team;
  if (preview.isError || blocked) {
    const message = preview.isError ? teamErrorMessage(preview.error) : teamErrorMessage({ code: invite?.state });
    return (
      <main className="mx-auto max-w-lg p-8">
        <div className="space-y-2 rounded-2xl border border-destructive/30 bg-card p-6">
          <h1 className="text-base font-semibold">无法使用此邀请链接</h1>
          <p className="text-xs text-muted-foreground">{message || "邀请链接无效，请联系团队管理员重新生成。"}</p>
        </div>
      </main>
    );
  }
  const team = invite.team!;
  const open = () => {
    const role = me.data?.teams?.find(item => item.id === team.id)?.role ?? invite.role;
    selectSpace(team.id);
    appHistory.push(isTeamManager(role) ? `/teams/${encodeURIComponent(team.id)}` : "/");
  };
  return (
    <main className="mx-auto max-w-lg p-8">
      <div className="space-y-5 rounded-2xl border bg-card p-6">
        <div className="flex items-center gap-3">
          <TeamMark team={team} size={48} />
          <div className="min-w-0">
            <p className="text-xs text-muted-foreground">{invite.inviter?.displayName ?? "团队成员"} 邀请你加入</p>
            <h1 className="truncate text-lg font-semibold">{team.name}</h1>
            <p className="text-xs text-muted-foreground">{team.memberCount} 位成员 · 加入后为{TEAM_ROLE_LABELS[invite.role]}</p>
          </div>
        </div>
        <p className="text-xs leading-5 text-muted-foreground">
          加入后，你可以在智能体切换器里看到团队的智能体并与它对话，只能看到自己参与的会话和任务。团队智能体使用团队的模型和节点，不消耗你个人的额度。
        </p>
        <ErrorText error={accept.error} />
        {invite.alreadyMember ? (
          <Button className="w-full" onClick={open}>你已是成员，打开团队</Button>
        ) : (
          <Button className="w-full" disabled={accept.isPending} onClick={() => accept.mutate(undefined, { onSuccess: open })}>
            {accept.isPending && <Loader2 className="size-3.5 animate-spin" />}加入团队
          </Button>
        )}
      </div>
    </main>
  );
}
