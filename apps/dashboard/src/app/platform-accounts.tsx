import { useState } from "react";
import Avatar from "boring-avatars";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Copy, Link2, ShieldCheckIcon, ShieldOffIcon, Trash2 } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { apiFetch } from "@/lib/api/client";
import { copyTextToClipboard } from "@/lib/clipboard";

export interface PlatformAccountItem {
  readonly id: string;
  readonly displayName: string;
  readonly avatarUrl: string | null;
  readonly status: "active" | "disabled" | "deleted";
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly isSuperAdmin: boolean;
  readonly isPlatformAdmin: boolean;
  readonly canPublishLineage?: boolean;
  readonly agentCount: number;
}

export interface RegistrationInviteItem {
  readonly id: string;
  readonly token?: string | null;
  readonly label: string;
  readonly maxUses: number | null;
  readonly usedCount: number;
  readonly expiresAt: number | null;
  readonly status: "active" | "revoked";
  readonly createdAt: number;
}

const ACCOUNTS_KEY = ["luna", "platform-accounts"] as const;
const REG_INVITES_KEY = ["luna", "registration-invites"] as const;

export function PlatformAccountsPage({ currentAccountId }: { readonly currentAccountId?: string | undefined }) {
  const client = useQueryClient();
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const query = useQuery({
    queryKey: ACCOUNTS_KEY,
    queryFn: ({ signal }) => apiFetch<{ accounts: PlatformAccountItem[] }>("/accounts", { signal }),
  });

  const invalidateAll = () => {
    void client.invalidateQueries({ queryKey: ACCOUNTS_KEY });
    void client.invalidateQueries({ queryKey: ["luna", "auth", "me"] });
  };

  const toggleAdmin = useMutation({
    mutationFn: ({ id, isPlatformAdmin }: { id: string; isPlatformAdmin: boolean }) =>
      apiFetch<{ account: PlatformAccountItem }>(`/accounts/${encodeURIComponent(id)}/admin`, {
        method: "PUT",
        body: JSON.stringify({ isPlatformAdmin }),
      }),
    onMutate: () => setActionError(null),
    onSuccess: invalidateAll,
    onError: (err: Error) => setActionError(err.message),
  });

  const toggleStatus = useMutation({
    mutationFn: ({ id, status }: { id: string; status: "active" | "disabled" }) =>
      apiFetch<{ account: PlatformAccountItem }>(`/accounts/${encodeURIComponent(id)}/status`, {
        method: "PUT",
        body: JSON.stringify({ status }),
      }),
    onMutate: () => setActionError(null),
    onSuccess: invalidateAll,
    onError: (err: Error) => setActionError(err.message),
  });

  const removeAccount = useMutation({
    mutationFn: (id: string) =>
      apiFetch<{ status: "ok" }>(`/accounts/${encodeURIComponent(id)}`, {
        method: "DELETE",
      }),
    onMutate: () => setActionError(null),
    onSuccess: () => {
      setConfirmDeleteId(null);
      invalidateAll();
    },
    onError: (err: Error) => setActionError(err.message),
  });

  const toggleLineagePublish = useMutation({
    mutationFn: ({ id, canPublishLineage }: { id: string; canPublishLineage: boolean }) =>
      apiFetch<{ account: PlatformAccountItem }>(`/accounts/${encodeURIComponent(id)}/lineage-publish`, {
        method: "PUT",
        body: JSON.stringify({ canPublishLineage }),
      }),
    onMutate: () => setActionError(null),
    onSuccess: invalidateAll,
    onError: (err: Error) => setActionError(err.message),
  });

  const busy = toggleAdmin.isPending || toggleStatus.isPending || toggleLineagePublish.isPending || removeAccount.isPending;

  return (
    <main className="mx-auto w-full min-w-0 max-w-4xl space-y-6 p-6" data-testid="platform-accounts-page">
      <div className="space-y-2">
        <div>
          <h1 className="text-2xl font-semibold">账号与管理员</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            管理通过飞书或访问令牌登录控制台的平台账号。访问令牌账号为内置超级管理员，不可被撤销、停用或删除；飞书账号默认仅能管理自己创建的 Agent，授予「平台管理员」后可管理平台设置、插件与账号。
          </p>
        </div>
      </div>

      {actionError && (
        <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          操作失败：{actionError}
        </p>
      )}

      <RegistrationInvitesCard onError={setActionError} />

      {query.error && (
        <p role="alert" className="text-sm text-destructive">
          无法加载账号列表。{query.error.message}
        </p>
      )}
      {query.isLoading && <p role="status" className="text-sm text-muted-foreground">正在加载…</p>}

      {query.data && (
        <PlatformAccountsList
          accounts={query.data.accounts}
          currentAccountId={currentAccountId}
          busy={busy}
          confirmDeleteId={confirmDeleteId}
          onConfirmDeleteChange={setConfirmDeleteId}
          onToggleAdmin={(id, next) => toggleAdmin.mutate({ id, isPlatformAdmin: next })}
          onToggleLineagePublish={(id, next) => toggleLineagePublish.mutate({ id, canPublishLineage: next })}
          onToggleStatus={(id, next) => toggleStatus.mutate({ id, status: next })}
          onDelete={(id) => removeAccount.mutate(id)}
        />
      )}
    </main>
  );
}

function RegistrationInvitesCard({ onError }: { readonly onError: (msg: string | null) => void }) {
  const client = useQueryClient();
  const [label, setLabel] = useState("");
  const [maxUsesInput, setMaxUsesInput] = useState("");
  const [latestUrl, setLatestUrl] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const regQuery = useQuery({
    queryKey: REG_INVITES_KEY,
    queryFn: ({ signal }) =>
      apiFetch<{ inviteOnly: boolean; invites: RegistrationInviteItem[] }>("/accounts/registration-invites", { signal }),
  });

  const invalidate = () => {
    void client.invalidateQueries({ queryKey: REG_INVITES_KEY });
  };

  const togglePolicy = useMutation({
    mutationFn: (inviteOnly: boolean) =>
      apiFetch<{ inviteOnly: boolean }>("/accounts/registration-policy", {
        method: "PUT",
        body: JSON.stringify({ inviteOnly }),
      }),
    onMutate: () => onError(null),
    onSuccess: invalidate,
    onError: (err: Error) => onError(err.message),
  });

  const createInvite = useMutation({
    mutationFn: (body: { label?: string; maxUses?: number | null }) =>
      apiFetch<{ invite: RegistrationInviteItem; token: string }>("/accounts/registration-invites", {
        method: "POST",
        body: JSON.stringify(body),
      }),
    onMutate: () => onError(null),
    onSuccess: (res) => {
      setLatestUrl(`${window.location.origin}/login?invite=${encodeURIComponent(res.token)}`);
      setLabel("");
      setMaxUsesInput("");
      invalidate();
    },
    onError: (err: Error) => onError(err.message),
  });

  const revokeInvite = useMutation({
    mutationFn: (inviteId: string) =>
      apiFetch<{ invite: RegistrationInviteItem }>(`/accounts/registration-invites/${encodeURIComponent(inviteId)}`, {
        method: "DELETE",
      }),
    onMutate: () => onError(null),
    onSuccess: invalidate,
    onError: (err: Error) => onError(err.message),
  });

  const deleteInvite = useMutation({
    mutationFn: (inviteId: string) =>
      apiFetch<{ deleted: boolean }>(`/accounts/registration-invites/${encodeURIComponent(inviteId)}?permanent=true`, {
        method: "DELETE",
      }),
    onMutate: () => onError(null),
    onSuccess: invalidate,
    onError: (err: Error) => onError(err.message),
  });

  const copyUrl = async (url: string, key: string) => {
    const ok = await copyTextToClipboard(url);
    if (ok) {
      setCopiedKey(key);
      setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 1800);
    }
  };

  const handleCreate = () => {
    const parsedMax = maxUsesInput.trim() ? Number.parseInt(maxUsesInput.trim(), 10) : null;
    if (parsedMax !== null && (!Number.isFinite(parsedMax) || parsedMax < 1)) {
      onError("使用次数上限必须是大于 0 的整数。");
      return;
    }
    createInvite.mutate({
      ...(label.trim() ? { label: label.trim() } : {}),
      ...(parsedMax !== null ? { maxUses: parsedMax } : {}),
    });
  };

  const inviteOnly = regQuery.data?.inviteOnly ?? false;
  const invites = regQuery.data?.invites ?? [];

  return (
    <section className="space-y-4 rounded-xl border bg-card p-5" data-testid="registration-invites-card">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <h2 className="text-sm font-semibold">注册访问控制与邀请码</h2>
            <Badge variant={inviteOnly ? "default" : "secondary"} className="text-[11px]">
              {inviteOnly ? "仅限邀请注册" : "开放注册"}
            </Badge>
          </div>
          <p className="text-xs text-muted-foreground">
            开启邀请制后，新用户必须通过下方注册邀请链接或已有的共享记忆邀请链接完成飞书注册；已有账号不受影响。
          </p>
        </div>
        <Button
          type="button"
          size="sm"
          variant={inviteOnly ? "outline" : "default"}
          className="h-8 text-xs"
          disabled={regQuery.isLoading || togglePolicy.isPending}
          onClick={() => togglePolicy.mutate(!inviteOnly)}
        >
          {inviteOnly ? "关闭邀请制" : "开启邀请制"}
        </Button>
      </div>

      <div className="flex flex-wrap items-center gap-2 border-t border-border pt-4">
        <Input
          placeholder="邀请备注（例如：客户端组新成员）"
          value={label}
          onChange={(e) => setLabel(e.target.value)}
          className="h-9 min-w-[12rem] flex-1 text-xs"
        />
        <Input
          type="number"
          min={1}
          placeholder="次数上限（留空不限）"
          value={maxUsesInput}
          onChange={(e) => setMaxUsesInput(e.target.value)}
          className="h-9 w-40 text-xs"
        />
        <Button size="sm" className="h-9 px-4 text-xs" disabled={createInvite.isPending} onClick={handleCreate}>
          <Link2 className="mr-1.5 size-3.5" />
          生成注册邀请链接
        </Button>
      </div>

      {latestUrl && (
        <div className="flex items-center gap-2 rounded-xl border border-primary/30 bg-primary/5 p-3 text-xs">
          <code className="flex-1 truncate">{latestUrl}</code>
          <Button size="sm" variant="outline" className="h-7 px-2.5 text-xs" onClick={() => void copyUrl(latestUrl, "latest")}>
            {copiedKey === "latest" ? <Check className="mr-1 size-3" /> : <Copy className="mr-1 size-3" />}
            {copiedKey === "latest" ? "已复制" : "复制"}
          </Button>
        </div>
      )}

      {invites.length > 0 && (
        <div className="space-y-1.5 border-t border-border pt-3">
          {invites.map((inv) => (
            <div key={inv.id} className="flex items-center justify-between gap-2 rounded-xl border border-border px-3.5 py-2.5 text-xs">
              <div className="flex min-w-0 items-center gap-2">
                <span className="truncate font-medium">{inv.label || "未命名注册邀请"}</span>
                <Badge variant={inv.status === "active" ? "secondary" : "outline"} className="shrink-0 text-[10px]">
                  {inv.status === "active" ? "有效" : "已吊销"}
                </Badge>
                <span className="shrink-0 text-muted-foreground">
                  已使用 {inv.usedCount}{inv.maxUses ? ` / ${inv.maxUses}` : ""} 次
                </span>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                {inv.status === "active" && inv.token && (
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-7 px-2.5 text-xs"
                    onClick={() => void copyUrl(`${window.location.origin}/login?invite=${encodeURIComponent(inv.token!)}`, inv.id)}
                  >
                    {copiedKey === inv.id ? <Check className="mr-1 size-3" /> : <Copy className="mr-1 size-3" />}
                    {copiedKey === inv.id ? "已复制" : "复制链接"}
                  </Button>
                )}
                {inv.status === "active" && (
                  <Button
                    size="sm"
                    variant="ghost"
                    className="h-7 text-xs text-muted-foreground hover:text-destructive"
                    disabled={revokeInvite.isPending}
                    onClick={() => revokeInvite.mutate(inv.id)}
                  >
                    吊销
                  </Button>
                )}
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-7 px-2 text-xs text-muted-foreground hover:text-destructive"
                  disabled={deleteInvite.isPending}
                  onClick={() => {
                    if (inv.status === "active" && !window.confirm("确定删除这条生效中的注册邀请链接吗？删除后该链接立即失效。")) {
                      return;
                    }
                    if (inv.token && latestUrl?.includes(encodeURIComponent(inv.token))) {
                      setLatestUrl(null);
                    }
                    deleteInvite.mutate(inv.id);
                  }}
                >
                  <Trash2 className="mr-1 size-3" />
                  删除
                </Button>
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

export function PlatformAccountsList({
  accounts,
  currentAccountId,
  busy,
  confirmDeleteId,
  onConfirmDeleteChange,
  onToggleAdmin,
  onToggleLineagePublish,
  onToggleStatus,
  onDelete,
}: {
  readonly accounts: readonly PlatformAccountItem[];
  readonly currentAccountId?: string | undefined;
  readonly busy: boolean;
  readonly confirmDeleteId: string | null;
  readonly onConfirmDeleteChange: (id: string | null) => void;
  readonly onToggleAdmin: (id: string, isPlatformAdmin: boolean) => void;
  readonly onToggleLineagePublish?: (id: string, canPublishLineage: boolean) => void;
  readonly onToggleStatus: (id: string, status: "active" | "disabled") => void;
  readonly onDelete: (id: string) => void;
}) {
  if (accounts.length === 0) {
    return (
      <div className="rounded-lg border border-dashed p-6 text-sm text-muted-foreground">
        暂无平台账号记录。
      </div>
    );
  }

  return (
    <div className="divide-y rounded-lg border bg-card" data-testid="platform-accounts-list">
      {accounts.map((account) => {
        const isSelf = account.id === currentAccountId;
        const providerLabel = account.isSuperAdmin
          ? "访问令牌"
          : account.id.startsWith("feishu:")
            ? "飞书登录"
            : "外部账号";
        const confirmingDelete = confirmDeleteId === account.id;
        const canDelete = !account.isSuperAdmin && !isSelf && account.agentCount === 0;
        const deleteHint = isSelf
          ? "不能删除当前登录账号"
          : account.agentCount > 0
            ? `请先删除该账号拥有的 ${account.agentCount} 个 Agent`
            : undefined;

        return (
          <div
            key={account.id}
            className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between"
            data-testid={`platform-account-row-${account.id}`}
          >
            <div className="flex min-w-0 items-center gap-3">
              {account.avatarUrl ? (
                <img
                  alt={account.displayName}
                  src={account.avatarUrl}
                  className="size-10 shrink-0 rounded-full object-cover"
                />
              ) : (
                <div className="shrink-0">
                  <Avatar name={account.displayName || account.id} variant="beam" size={40} />
                </div>
              )}
              <div className="min-w-0 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="truncate font-medium">
                    {account.isSuperAdmin ? "内置超级管理员" : account.displayName}
                  </span>
                  {account.isSuperAdmin ? (
                    <span className="inline-flex items-center rounded-full bg-amber-500/15 px-2 py-0.5 text-xs font-medium text-amber-800 dark:text-amber-300">
                      超级管理员
                    </span>
                  ) : account.isPlatformAdmin ? (
                    <span className="inline-flex items-center rounded-full bg-emerald-500/15 px-2 py-0.5 text-xs font-medium text-emerald-700 dark:text-emerald-300">
                      平台管理员
                    </span>
                  ) : (
                    <span className="inline-flex items-center rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground">
                      普通账号
                    </span>
                  )}
                  {account.status === "disabled" && (
                    <span className="inline-flex items-center rounded-full bg-destructive/15 px-2 py-0.5 text-xs font-medium text-destructive">
                      已停用
                    </span>
                  )}
                  {account.canPublishLineage && (
                    <span className="inline-flex items-center rounded-full bg-secondary px-2 py-0.5 text-xs font-medium text-secondary-foreground">
                      可发布共享
                    </span>
                  )}
                  {isSelf && (
                    <span className="inline-flex items-center rounded-full border px-2 py-0.5 text-xs text-muted-foreground">
                      当前登录
                    </span>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                  <span>{providerLabel}</span>
                  <code className="font-mono">{account.id}</code>
                  <span>拥有 {account.agentCount} 个 Agent</span>
                </div>
              </div>
            </div>

            <div className="flex shrink-0 flex-wrap items-center gap-2">
              {onToggleLineagePublish && !confirmingDelete && (
                <Button
                  size="sm"
                  variant={account.canPublishLineage ? "outline" : "secondary"}
                  disabled={busy || (!account.canPublishLineage && account.status !== "active")}
                  title={!account.canPublishLineage && account.status !== "active" ? "请先启用该账号" : undefined}
                  data-testid={`toggle-lineage-publish-${account.id}`}
                  onClick={() => onToggleLineagePublish(account.id, !account.canPublishLineage)}
                >
                  {account.canPublishLineage ? "关闭共享权限" : "允许发布共享"}
                </Button>
              )}
              {account.isSuperAdmin ? (
                <span className="text-xs text-muted-foreground">内置超级管理员</span>
              ) : confirmingDelete ? (
                <>
                  <Button
                    size="sm"
                    variant="destructive"
                    disabled={busy}
                    data-testid={`confirm-delete-${account.id}`}
                    onClick={() => onDelete(account.id)}
                  >
                    确认删除
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() => onConfirmDeleteChange(null)}
                  >
                    取消
                  </Button>
                </>
              ) : (
                <>
                  {account.isPlatformAdmin ? (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busy || isSelf}
                      title={isSelf ? "不能撤销当前登录账号的管理员权限" : undefined}
                      data-testid={`revoke-admin-${account.id}`}
                      onClick={() => onToggleAdmin(account.id, false)}
                    >
                      <ShieldOffIcon className="size-3.5" />
                      <span>撤销管理员</span>
                    </Button>
                  ) : (
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={busy || account.status !== "active"}
                      title={account.status !== "active" ? "请先启用该账号" : undefined}
                      data-testid={`grant-admin-${account.id}`}
                      onClick={() => onToggleAdmin(account.id, true)}
                    >
                      <ShieldCheckIcon className="size-3.5" />
                      <span>设为管理员</span>
                    </Button>
                  )}

                  {account.status === "active" ? (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busy || isSelf}
                      title={isSelf ? "不能停用当前登录账号" : undefined}
                      data-testid={`disable-account-${account.id}`}
                      onClick={() => onToggleStatus(account.id, "disabled")}
                    >
                      停用
                    </Button>
                  ) : (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busy}
                      data-testid={`enable-account-${account.id}`}
                      onClick={() => onToggleStatus(account.id, "active")}
                    >
                      启用
                    </Button>
                  )}

                  <Button
                    size="sm"
                    variant="ghost"
                    className="text-destructive hover:text-destructive"
                    disabled={busy || !canDelete}
                    title={deleteHint}
                    data-testid={`delete-account-${account.id}`}
                    onClick={() => onConfirmDeleteChange(account.id)}
                  >
                    删除
                  </Button>
                </>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}
