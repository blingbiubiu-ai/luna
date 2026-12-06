import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ApiFetchError, apiFetch } from "./client";

export type LineageMemoryType = "procedure" | "feedback" | "reference" | "project";
export type LineageContributionStatus =
  | "pending_owner"
  | "pending_lineage"
  | "approved"
  | "rejected_by_owner"
  | "rejected_by_lineage"
  | "cancelled"
  | "expired";

export interface DashboardLineageTemplate {
  defaultAgentNamePrefix?: string;
  personaTemplates?: Array<{ title: string; description: string; body: string }>;
  recommendedPlugins?: string[];
  recommendedSkills?: string[];
}

export interface DashboardShadowOnboardingStatus {
  shadowId: string;
  shadowName: string;
  sessionId: string | null;
  triggeredAt: number | null;
}

export interface DashboardAgentOnboarding {
  agent: { id: string; name: string; defaultShadowId: string };
  subscription: {
    id: string;
    agentId: string;
    lineageId: string;
    status: "active" | "pending_approval";
    createdAt: number;
  } | null;
  lineage: DashboardLineage | null;
  sourceAgentName: string | null;
  memoryCount: number;
  checks: {
    hasModel: boolean;
    hasWorker: boolean;
    hasChannel: boolean;
    enabledPlugins: string[];
  };
  shadowOnboardings: DashboardShadowOnboardingStatus[];
}

export interface DashboardLineage {
  id: string;
  sourceAgentId: string;
  name: string;
  description: string;
  intakeGuidelines: string;
  allowAncestorLookup: boolean;
  allowMemberInvite: boolean;
  template: DashboardLineageTemplate;
  status: "active" | "paused" | "archived";
  createdAt: number;
  updatedAt: number;
}

export interface DashboardLineageStats {
  activeMemories: number;
  activeMembers: number;
  pendingMembers: number;
  pendingContributions: number;
}

export interface DashboardLineageMemory {
  id: string;
  lineageId: string;
  type: LineageMemoryType;
  title: string;
  description: string;
  body: string;
  status: "active" | "archived" | "deleted";
  revision: number;
  originKind: "owner_publish" | "contribution_approved" | "lineage_edit";
  contributorAccountName: string | null;
  approvedByAccountName: string | null;
  createdAt: number;
  updatedAt: number;
  override?: { mode: "muted" | "overridden"; localMemoryId: string | null } | null;
}

export interface DashboardLineageInvite {
  id: string;
  lineageId: string;
  token?: string | null;
  label: string;
  requireApproval: boolean;
  maxUses: number | null;
  usedCount: number;
  expiresAt: number | null;
  status: "active" | "revoked";
  createdAt: number;
}

export interface DashboardLineageMember {
  subscriptionId: string;
  agentId: string;
  agentName: string;
  ownerAccountId: string;
  ownerDisplayName: string;
  status: "active" | "pending_approval";
  createdAt: number;
  updatedAt: number;
}

export interface DashboardLineageContribution {
  id: string;
  lineageId: string;
  sourceAgentId: string;
  sourceAgentName?: string;
  sourceOwnerName?: string;
  originKind: "consolidation" | "manual_dashboard" | "manual_chat";
  kind: "add" | "update";
  targetLineageMemoryId: string | null;
  baseRevision: number | null;
  proposedType: LineageMemoryType;
  proposedTitle: string;
  proposedDescription: string;
  proposedBody: string;
  rationale: string;
  status: LineageContributionStatus;
  reviewComment: string | null;
  resultLineageMemoryId: string | null;
  resultRevision: number | null;
  targetMemory?: DashboardLineageMemory | null;
  createdAt: number;
  updatedAt: number;
}

export interface DashboardSubscriptionResponse {
  subscription: {
    id: string;
    agentId: string;
    lineageId: string;
    status: "active" | "pending_approval";
    createdAt: number;
  } | null;
  lineage: DashboardLineage | null;
  sourceAgentName: string | null;
  ancestors: Array<{
    lineageId: string;
    name: string;
    sourceAgentName: string;
    depth: number;
    allowAncestorLookup: boolean;
  }>;
}

export type DashboardLineageAttachBlocker =
  | "agent_already_in_lineage"
  | "agent_pending_in_lineage"
  | "agent_subscribed_other_lineage"
  | "agent_is_lineage_source"
  | "lineage_cycle_detected"
  | "lineage_depth_exceeded";

export interface DashboardInvitePreview {
  inviteId: string;
  label: string;
  requireApproval: boolean;
  expiresAt: number | null;
  lineage: {
    id: string;
    name: string;
    description: string;
    intakeGuidelines: string;
    sourceAgentName: string;
    memoryCount: number;
    memberCount: number;
    template: DashboardLineageTemplate;
  };
  /** The viewer's own Agents and why each cannot attach (null when it can). */
  agents?: { agentId: string; name: string; blocker: DashboardLineageAttachBlocker | null }[];
}

const LINEAGE_INVITE_ERROR_MESSAGES: Record<string, string> = {
  agent_already_in_lineage: "该 Agent 已订阅这个共享记忆，无需重复订阅。",
  agent_pending_in_lineage: "该 Agent 已申请加入这个共享记忆，正在等待维护方审批。",
  agent_subscribed_other_lineage: "该 Agent 已订阅了其他共享记忆，一个 Agent 只能订阅一个；请先在其记忆页退出原共享，或换一个 Agent。",
  agent_is_lineage_source: "该 Agent 是这个共享记忆的来源 Agent，不能订阅自己的共享。",
  lineage_cycle_detected: "订阅后会形成循环的共享链路（该 Agent 处于来源 Agent 的上游），请换一个 Agent。",
  lineage_depth_exceeded: "共享链路层级过深，无法继续订阅，请换一个 Agent。",
  invite_invalid: "邀请链接不存在，请确认链接是否完整。",
  invite_revoked: "邀请链接已被维护方撤销，请联系对方重新生成。",
  invite_expired: "邀请链接已过期，请联系维护方重新生成。",
  invite_exhausted: "邀请链接的使用次数已达上限，请联系维护方重新生成。",
  lineage_not_active: "该共享记忆已停用，暂时无法订阅。",
};

/** Human-readable reason for a lineage invite preview/accept failure, keyed by API error code. */
export function lineageInviteErrorMessage(error: unknown, fallback = "订阅共享失败，请稍后重试。"): string {
  const code = error instanceof ApiFetchError ? error.code : undefined;
  if (code && LINEAGE_INVITE_ERROR_MESSAGES[code]) return LINEAGE_INVITE_ERROR_MESSAGES[code];
  return code ? `${fallback}（${code}）` : fallback;
}

/** Short label for why an Agent is not selectable on the invite page. */
export const LINEAGE_ATTACH_BLOCKER_LABELS: Record<DashboardLineageAttachBlocker, string> = {
  agent_already_in_lineage: "已订阅本共享",
  agent_pending_in_lineage: "待审批中",
  agent_subscribed_other_lineage: "已订阅其他共享",
  agent_is_lineage_source: "本共享的来源 Agent",
  lineage_cycle_detected: "会形成循环链路",
  lineage_depth_exceeded: "链路层级过深",
};

export function useAgentLineage(agentId: string) {
  const qc = useQueryClient();
  const base = `/agents/${encodeURIComponent(agentId)}/lineage`;
  const invalidate = () => {
    void qc.invalidateQueries({ queryKey: ["agent-lineage", agentId] });
  };

  const overview = useQuery({
    queryKey: ["agent-lineage", agentId, "overview"],
    queryFn: () => apiFetch<{ lineage: DashboardLineage | null; stats?: DashboardLineageStats }>(base),
  });

  const saveConfig = useMutation({
    mutationFn: (body: {
      name: string;
      description?: string;
      intakeGuidelines?: string;
      allowAncestorLookup?: boolean;
      allowMemberInvite?: boolean;
      template?: DashboardLineageTemplate;
      status?: "active" | "paused" | "archived";
    }) => apiFetch<{ lineage: DashboardLineage }>(base, { method: "PUT", body: JSON.stringify(body) }),
    onSuccess: invalidate,
  });

  const memories = (query = "", type = "") =>
    useQuery({
      queryKey: ["agent-lineage", agentId, "memories", query, type],
      enabled: Boolean(overview.data?.lineage),
      queryFn: () => {
        const params = new URLSearchParams();
        if (query.trim()) params.set("query", query.trim());
        if (type) params.set("type", type);
        const qs = params.toString();
        return apiFetch<{ memories: DashboardLineageMemory[]; total: number }>(`${base}/memories${qs ? `?${qs}` : ""}`);
      },
    });

  const createMemory = useMutation({
    mutationFn: (body: { type: LineageMemoryType; title: string; description: string; body: string; reason?: string }) =>
      apiFetch<{ memory: DashboardLineageMemory }>(`${base}/memories`, { method: "POST", body: JSON.stringify(body) }),
    onSuccess: invalidate,
  });

  const updateMemory = useMutation({
    mutationFn: ({ memoryId, ...body }: { memoryId: string; expectedRevision: number; type?: LineageMemoryType; title?: string; description?: string; body?: string; reason?: string }) =>
      apiFetch<{ memory: DashboardLineageMemory }>(`${base}/memories/${encodeURIComponent(memoryId)}`, { method: "PUT", body: JSON.stringify(body) }),
    onSuccess: invalidate,
  });

  const deleteMemory = useMutation({
    mutationFn: ({ memoryId, expectedRevision }: { memoryId: string; expectedRevision: number }) =>
      apiFetch<{ memory: DashboardLineageMemory }>(`${base}/memories/${encodeURIComponent(memoryId)}?expectedRevision=${expectedRevision}`, { method: "DELETE" }),
    onSuccess: invalidate,
  });

  const publishFromLocal = useMutation({
    mutationFn: (body: { localMemoryId: string; type?: LineageMemoryType; title?: string; description?: string; body?: string; reason?: string }) =>
      apiFetch<{ memory: DashboardLineageMemory }>(`${base}/memories/publish-from-local`, { method: "POST", body: JSON.stringify(body) }),
    onSuccess: invalidate,
  });

  const invites = useQuery({
    queryKey: ["agent-lineage", agentId, "invites"],
    enabled: Boolean(overview.data?.lineage),
    queryFn: () => apiFetch<{ invites: DashboardLineageInvite[] }>(`${base}/invites`),
  });

  const createInvite = useMutation({
    mutationFn: (body: { label?: string; requireApproval?: boolean; maxUses?: number | null }) =>
      apiFetch<{ invite: DashboardLineageInvite; token: string }>(`${base}/invites`, { method: "POST", body: JSON.stringify(body) }),
    onSuccess: invalidate,
  });

  const revokeInvite = useMutation({
    mutationFn: (inviteId: string) =>
      apiFetch<{ invite: DashboardLineageInvite }>(`${base}/invites/${encodeURIComponent(inviteId)}`, { method: "DELETE" }),
    onSuccess: invalidate,
  });

  const deleteInvite = useMutation({
    mutationFn: (inviteId: string) =>
      apiFetch<{ deleted: boolean; inviteId: string }>(`${base}/invites/${encodeURIComponent(inviteId)}?permanent=true`, { method: "DELETE" }),
    onSuccess: invalidate,
  });

  const members = useQuery({
    queryKey: ["agent-lineage", agentId, "members"],
    enabled: Boolean(overview.data?.lineage),
    queryFn: () => apiFetch<{ members: DashboardLineageMember[] }>(`${base}/members`),
  });

  const approveMember = useMutation({
    mutationFn: (subscriptionId: string) =>
      apiFetch(`${base}/members/${encodeURIComponent(subscriptionId)}/approve`, { method: "POST" }),
    onSuccess: invalidate,
  });

  const removeMember = useMutation({
    mutationFn: (subscriptionId: string) =>
      apiFetch(`${base}/members/${encodeURIComponent(subscriptionId)}`, { method: "DELETE" }),
    onSuccess: invalidate,
  });

  const contributions = useQuery({
    queryKey: ["agent-lineage", agentId, "contributions"],
    enabled: Boolean(overview.data?.lineage),
    queryFn: () => apiFetch<{ contributions: DashboardLineageContribution[] }>(`${base}/contributions`),
  });

  const decideContribution = useMutation({
    mutationFn: ({ contributionId, ...body }: {
      contributionId: string;
      action: "approve" | "reject";
      type?: LineageMemoryType;
      title?: string;
      description?: string;
      body?: string;
      reviewComment?: string;
      forceOnConflict?: boolean;
    }) => apiFetch(`${base}/contributions/${encodeURIComponent(contributionId)}/decide`, { method: "POST", body: JSON.stringify(body) }),
    onSuccess: invalidate,
  });

  return {
    overview,
    saveConfig,
    memories,
    createMemory,
    updateMemory,
    deleteMemory,
    publishFromLocal,
    invites,
    createInvite,
    revokeInvite,
    deleteInvite,
    members,
    approveMember,
    removeMember,
    contributions,
    decideContribution,
  };
}

export function useAgentSubscription(agentId: string) {
  const qc = useQueryClient();
  const base = `/agents/${encodeURIComponent(agentId)}`;
  const invalidate = () => {
    void qc.invalidateQueries({ queryKey: ["agent-subscription", agentId] });
    void qc.invalidateQueries({ queryKey: ["agent-memories", agentId] });
  };

  const info = useQuery({
    queryKey: ["agent-subscription", agentId, "info"],
    queryFn: () => apiFetch<DashboardSubscriptionResponse>(`${base}/subscription`),
  });

  const memories = (query = "", type = "") =>
    useQuery({
      queryKey: ["agent-subscription", agentId, "memories", query, type],
      enabled: info.data?.subscription?.status === "active",
      queryFn: () => {
        const params = new URLSearchParams();
        if (query.trim()) params.set("query", query.trim());
        if (type) params.set("type", type);
        const qs = params.toString();
        return apiFetch<{ memories: DashboardLineageMemory[]; total: number }>(`${base}/subscription/memories${qs ? `?${qs}` : ""}`);
      },
    });

  const leave = useMutation({
    mutationFn: () => apiFetch(`${base}/subscription`, { method: "DELETE" }),
    onSuccess: invalidate,
  });

  const setOverride = useMutation({
    mutationFn: ({ lineageMemoryId, ...body }: { lineageMemoryId: string; mode: "muted" | "overridden"; title?: string; description?: string; body?: string }) =>
      apiFetch(`${base}/subscription/overrides/${encodeURIComponent(lineageMemoryId)}`, { method: "PUT", body: JSON.stringify(body) }),
    onSuccess: invalidate,
  });

  const clearOverride = useMutation({
    mutationFn: (lineageMemoryId: string) =>
      apiFetch(`${base}/subscription/overrides/${encodeURIComponent(lineageMemoryId)}`, { method: "DELETE" }),
    onSuccess: invalidate,
  });

  const contributions = useQuery({
    queryKey: ["agent-subscription", agentId, "contributions"],
    queryFn: () => apiFetch<{ contributions: DashboardLineageContribution[] }>(`${base}/contributions`),
  });

  const submitContribution = useMutation({
    mutationFn: (body: {
      kind: "add" | "update";
      targetLineageMemoryId?: string | null;
      sourceLocalMemoryId?: string | null;
      proposedType: LineageMemoryType;
      proposedTitle: string;
      proposedDescription: string;
      proposedBody: string;
      rationale?: string;
    }) => apiFetch<{ contribution: DashboardLineageContribution }>(`${base}/contributions`, { method: "POST", body: JSON.stringify(body) }),
    onSuccess: invalidate,
  });

  const decideOwnerContribution = useMutation({
    mutationFn: ({ contributionId, ...body }: {
      contributionId: string;
      action: "approve" | "reject" | "cancel";
      proposedType?: LineageMemoryType;
      proposedTitle?: string;
      proposedDescription?: string;
      proposedBody?: string;
      rationale?: string;
    }) => apiFetch<{ contribution: DashboardLineageContribution }>(`${base}/contributions/${encodeURIComponent(contributionId)}/decide`, { method: "POST", body: JSON.stringify(body) }),
    onSuccess: invalidate,
  });

  return {
    info,
    memories,
    leave,
    setOverride,
    clearOverride,
    contributions,
    submitContribution,
    decideOwnerContribution,
  };
}

export function useLineageInvitePreview(token: string) {
  return useQuery({
    queryKey: ["lineage-invite-preview", token],
    enabled: Boolean(token),
    queryFn: () => apiFetch<{ invite: DashboardInvitePreview }>(`/lineages/invites/${encodeURIComponent(token)}`),
    // Invite state errors (revoked, expired, ...) are final; don't retry them.
    retry: (count, error) => !(error instanceof ApiFetchError && error.status < 500) && count < 2,
  });
}

export function useAcceptLineageInvite(token: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: { mode: "create_agent"; agentName: string } | { mode: "attach_agent"; agentId: string }) =>
      apiFetch<{ agentId: string; subscription: { status: string }; lineage: DashboardLineage; needsOnboarding?: boolean }>(
        `/lineages/invites/${encodeURIComponent(token)}/accept`,
        { method: "POST", body: JSON.stringify(body) },
      ),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["agents"] });
      void qc.invalidateQueries({ queryKey: ["agent-subscription"] });
    },
    // Refresh per-Agent eligibility and invite state after a rejected accept.
    onError: () => {
      void qc.invalidateQueries({ queryKey: ["lineage-invite-preview", token] });
    },
  });
}

export function useAgentOnboarding(agentId: string) {
  return useQuery({
    queryKey: ["agent-onboarding", agentId],
    queryFn: () => apiFetch<DashboardAgentOnboarding>(`/agents/${encodeURIComponent(agentId)}/onboarding`),
  });
}
