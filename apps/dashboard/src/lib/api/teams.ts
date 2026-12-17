import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiFetch } from "./client";
import { dashboardAgentsKey } from "./hooks";

export type DashboardTeamRole = "owner" | "admin" | "member";

export interface DashboardTeam {
  id: string;
  name: string;
  avatarUrl: string | null;
  role: DashboardTeamRole;
  memberCount: number;
  agentCount: number;
  createdAt: number;
}

export interface DashboardTeamMember {
  accountId: string;
  displayName: string;
  avatarUrl: string | null;
  role: DashboardTeamRole;
  joinedAt: number;
  ownedAgentCount: number;
}

export interface DashboardTeamCandidate {
  accountId: string;
  displayName: string;
  avatarUrl: string | null;
}

export interface DashboardTeamInvite {
  id: string;
  role: "admin" | "member";
  label: string;
  maxUses: number | null;
  usedCount: number;
  expiresAt: number | null;
  status: "active" | "revoked";
  createdAt: number;
  token: string | null;
}

export type AgentAdminPermission = "settings" | "memory" | "channels_access" | "sessions_audit" | "container_ops";

export interface AgentAdminPermissionDefinition {
  readonly id: AgentAdminPermission;
  readonly label: string;
  readonly description: string;
  readonly defaultEnabled: boolean;
}

export interface DashboardAgentAdmin {
  readonly agentId: string;
  readonly accountId: string;
  readonly displayName: string;
  readonly avatarUrl: string | null;
  readonly permissions: AgentAdminPermission[];
  readonly grantedByAccountId: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface DashboardTeamAgent {
  id: string;
  name: string;
  status: string;
  createdAt: number;
  owner: { accountId: string; displayName: string; avatarUrl: string | null };
  access: "owner" | "admin" | "member";
  permissions?: AgentAdminPermission[];
}

export interface DashboardTeamInvitePreview {
  team: { id: string; name: string; avatarUrl: string | null; memberCount: number } | null;
  inviter: { displayName: string; avatarUrl: string | null } | null;
  role: "admin" | "member";
  label: string;
  expiresAt: number | null;
  state: "active" | "invite_revoked" | "invite_expired" | "invite_exhausted" | "team_not_active";
  alreadyMember: boolean;
}

export const teamsKey = ["luna", "teams"] as const;
const teamPath = (teamId: string, path = "") => `/teams/${encodeURIComponent(teamId)}${path}`;
const meKey = ["luna", "auth", "me"] as const;

export function isTeamManager(role: DashboardTeamRole | undefined): boolean {
  return role === "owner" || role === "admin";
}

export const TEAM_ROLE_LABELS: Record<DashboardTeamRole, string> = { owner: "所有者", admin: "管理员", member: "成员" };

export function useTeams() {
  return useQuery({
    queryKey: teamsKey,
    queryFn: ({ signal }) => apiFetch<{ teams: DashboardTeam[] }>("/teams", { signal }).then(result => result.teams),
  });
}

export function useTeam(teamId: string) {
  return useQuery({
    queryKey: [...teamsKey, teamId],
    queryFn: ({ signal }) => apiFetch<{ team: DashboardTeam }>(teamPath(teamId), { signal }).then(result => result.team),
  });
}

export function useTeamMembers(teamId: string) {
  return useQuery({
    queryKey: [...teamsKey, teamId, "members"],
    queryFn: ({ signal }) => apiFetch<{ members: DashboardTeamMember[] }>(teamPath(teamId, "/members"), { signal }).then(result => result.members),
  });
}

export function useTeamMemberCandidates(teamId: string, query: string, enabled: boolean) {
  return useQuery({
    queryKey: [...teamsKey, teamId, "member-candidates", query.trim()],
    enabled,
    queryFn: ({ signal }) => {
      const qs = query.trim() ? `?q=${encodeURIComponent(query.trim())}` : "";
      return apiFetch<{ candidates: DashboardTeamCandidate[] }>(teamPath(teamId, `/member-candidates${qs}`), { signal }).then(result => result.candidates);
    },
  });
}

export function useTeamInvites(teamId: string, enabled: boolean) {
  return useQuery({
    queryKey: [...teamsKey, teamId, "invites"],
    enabled,
    queryFn: ({ signal }) => apiFetch<{ invites: DashboardTeamInvite[] }>(teamPath(teamId, "/invites"), { signal }).then(result => result.invites),
  });
}

export function useTeamAgents(teamId: string) {
  return useQuery({
    queryKey: [...teamsKey, teamId, "agents"],
    queryFn: ({ signal }) => apiFetch<{ agents: DashboardTeamAgent[] }>(teamPath(teamId, "/agents"), { signal }).then(result => result.agents),
  });
}

export function useAgentAdmins(agentId: string, enabled = true) {
  return useQuery({
    queryKey: ["luna", "platform-agents", agentId, "admins"],
    enabled: Boolean(agentId) && enabled,
    queryFn: ({ signal }) =>
      apiFetch<{ admins: DashboardAgentAdmin[]; permissionCatalog: AgentAdminPermissionDefinition[] }>(
        `/agents/${encodeURIComponent(agentId)}/admins`,
        { signal },
      ),
  });
}

export function useSetAgentAdmin(agentId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: { accountId: string; permissions: AgentAdminPermission[] }) =>
      apiFetch<{ admin: DashboardAgentAdmin }>(
        `/agents/${encodeURIComponent(agentId)}/admins/${encodeURIComponent(input.accountId)}`,
        { method: "PUT", body: JSON.stringify({ permissions: input.permissions }) },
      ),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["luna", "platform-agents", agentId, "admins"] });
      void qc.invalidateQueries({ queryKey: ["luna", "platform-agents"] });
      void qc.invalidateQueries({ queryKey: teamsKey });
    },
  });
}

export function useRemoveAgentAdmin(agentId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (accountId: string) =>
      apiFetch<{ status: string }>(
        `/agents/${encodeURIComponent(agentId)}/admins/${encodeURIComponent(accountId)}`,
        { method: "DELETE" },
      ),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["luna", "platform-agents", agentId, "admins"] });
      void qc.invalidateQueries({ queryKey: ["luna", "platform-agents"] });
      void qc.invalidateQueries({ queryKey: teamsKey });
    },
  });
}

export function useTeamInvitePreview(token: string) {
  return useQuery({
    queryKey: [...teamsKey, "invite", token],
    retry: false,
    queryFn: ({ signal }) => apiFetch<{ invite: DashboardTeamInvitePreview }>(`/team-invites/${encodeURIComponent(token)}`, { signal }).then(result => result.invite),
  });
}

/** Team mutations refresh teams, the account's team list and the Agent switcher. */
function useTeamMutation<TInput, TResult = unknown>(mutationFn: (input: TInput) => Promise<TResult>) {
  const client = useQueryClient();
  return useMutation({
    mutationFn,
    onSuccess: async () => {
      await Promise.all([
        client.invalidateQueries({ queryKey: teamsKey }),
        client.invalidateQueries({ queryKey: meKey }),
        client.invalidateQueries({ queryKey: dashboardAgentsKey }),
      ]);
    },
  });
}

export function useCreateTeam() {
  return useTeamMutation((name: string) => apiFetch<{ team: DashboardTeam }>("/teams", { method: "POST", body: JSON.stringify({ name }) }).then(r => r.team));
}
export function useRenameTeam(teamId: string) {
  return useTeamMutation((name: string) => apiFetch(teamPath(teamId), { method: "PATCH", body: JSON.stringify({ name }) }));
}
export function useDeleteTeam(teamId: string) {
  return useTeamMutation(() => apiFetch(teamPath(teamId), { method: "DELETE" }));
}
export function useSetTeamRole(teamId: string) {
  return useTeamMutation(({ accountId, role }: { accountId: string; role: DashboardTeamRole }) =>
    apiFetch(teamPath(teamId, `/members/${encodeURIComponent(accountId)}`), { method: "PATCH", body: JSON.stringify({ role }) }));
}
export function useAddTeamMember(teamId: string) {
  return useTeamMutation(({ accountId, role }: { accountId: string; role: "admin" | "member" }) =>
    apiFetch(teamPath(teamId, "/members"), { method: "POST", body: JSON.stringify({ accountId, role }) }));
}
export function useRemoveTeamMember(teamId: string) {
  return useTeamMutation((accountId: string) => apiFetch(teamPath(teamId, `/members/${encodeURIComponent(accountId)}`), { method: "DELETE" }));
}
export function useCreateTeamInvite(teamId: string) {
  return useTeamMutation((input: { role: "admin" | "member"; label?: string; maxUses?: number | null; expiresAt?: number | null }) =>
    apiFetch<{ invite: DashboardTeamInvite }>(teamPath(teamId, "/invites"), { method: "POST", body: JSON.stringify(input) }).then(r => r.invite));
}
export function useRevokeTeamInvite(teamId: string) {
  return useTeamMutation((inviteId: string) => apiFetch(teamPath(teamId, `/invites/${encodeURIComponent(inviteId)}`), { method: "DELETE" }));
}
export function useAcceptTeamInvite(token: string) {
  return useTeamMutation(() => apiFetch<{ team: DashboardTeam }>(`/team-invites/${encodeURIComponent(token)}/accept`, { method: "POST" }).then(r => r.team));
}
export function useMoveAgentToTeam(agentId: string) {
  return useTeamMutation((input: { teamId: string | null; purge?: boolean }) =>
    apiFetch(`/agents/${encodeURIComponent(agentId)}/team`, { method: "PUT", body: JSON.stringify(input) }));
}
export function useTransferAgentOwner(agentId: string) {
  return useTeamMutation((accountId: string) =>
    apiFetch(`/agents/${encodeURIComponent(agentId)}/owner`, { method: "PUT", body: JSON.stringify({ accountId }) }));
}

/** The shareable invite link for a token. */
export function teamInviteUrl(token: string): string {
  const origin = typeof window === "undefined" ? "" : window.location.origin;
  return `${origin}/team-invite/${encodeURIComponent(token)}`;
}

/** Messages for the stable error codes the team APIs return. */
export const TEAM_ERROR_MESSAGES: Record<string, string> = {
  team_create_forbidden: "当前账号没有新建团队权限，请联系平台管理员开通。",
  account_not_found: "该账号不存在或已停用。",
  team_manager_required: "只有团队所有者或管理员可以执行此操作。",
  team_owner_required: "只有团队所有者可以执行此操作。",
  team_last_owner: "团队至少需要一位所有者，请先指定其他所有者。",
  team_member_owns_agents: "该成员仍负责团队智能体，请先把这些智能体转让给其他成员。",
  team_has_agents: "团队下还有智能体，请先移出或删除。",
  team_has_workers: "团队还绑定着节点，请先解绑。",
  invite_revoked: "邀请链接已撤销。",
  invite_expired: "邀请链接已过期。",
  invite_exhausted: "邀请链接已达到使用次数上限。",
  team_not_active: "团队已不存在。",
  already_member: "你已经是该团队成员。",
  agent_busy: "智能体正在运行任务，请等它空闲后再操作。",
  agent_transfer_unsupported: "只有团队智能体可以转让负责人。",
  team_member_not_found: "对方不是该团队的成员。",
};

export function teamErrorMessage(error: unknown): string {
  const code = (error as { code?: string } | null)?.code;
  return (code && TEAM_ERROR_MESSAGES[code]) || (error instanceof Error ? error.message : "操作失败，请重试。");
}
