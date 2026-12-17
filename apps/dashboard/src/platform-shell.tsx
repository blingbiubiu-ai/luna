import { useEffect, useState, type ReactNode } from "react";
import { PlusIcon } from "lucide-react";

import { CreateAgentDialog } from "@/components/create-agent-dialog";
import { HeaderActions } from "@/components/header-actions";
import { CurrentSpaceBadge } from "@/components/space-switcher";
import { useSpace } from "@/lib/space";
import { Button } from "@/components/ui/button";
import { TooltipProvider } from "@/components/ui/tooltip";
import { Toaster } from "@/components/ui/sonner";
import { PluginDetailDashboard, PluginsDashboard } from "@/app/plugins/plugins-dashboard";
import { PlatformAccountsPage } from "@/app/platform-accounts";
import { PlatformOverviewPage } from "@/app/platform-overview";
import { PlatformSettingsPage } from "@/app/platform-settings";
import { PlatformHostedPage } from "@/app/platform-hosted";
import { LineageInvitePage } from "@/app/lineage-invite";
import { TeamDetailPage, TeamInvitePage, TeamsPage } from "@/app/teams";
import {
  useDashboardAgents, useDashboardMe, useDisablePlugin, useEnablePlugin, usePlugin, usePlugins,
  useRefreshPlugins, useRollbackPlugin, useUpgradePlugin,
} from "@/lib/api";
import { ApiFetchError } from "@/lib/api/client";
import { appHistory, navigateInApp } from "@/lib/app-history";
import { AccountModelsPage, AccountWorkersPage } from "@/app/account-resources";
import type { DashboardAgentChoice } from "@/lib/api/hooks";

/** Platform administration sections, in the order of the console menu. */
export const PLATFORM_CONSOLE_SECTIONS = [
  { title: "全局概览", href: "/platform/overview" },
  { title: "插件管理", href: "/platform/plugins" },
  { title: "托管容器", href: "/platform/hosted" },
  { title: "账号管理", href: "/platform/accounts" },
  { title: "平台设置", href: "/platform/settings" },
] as const;

/**
 * Content beside the platform rail for pages outside any Agent: the Agents entry (opens the first
 * Agent), the signed-in account's resources, and the platform administration console.
 */
export function PlatformShell({ pathname }: { readonly pathname: string }) {
  const path = pathname.replace(/\/$/, "") || "/";
  const inviteMatch = /^\/invite\/([^/]+)$/.exec(path);
  const teamInviteMatch = /^\/team-invite\/([^/]+)$/.exec(path);
  const teamMatch = /^\/teams\/([^/]+)$/.exec(path);
  let title = "智能体";
  let page: ReactNode = <AgentsLanding />;
  if (inviteMatch) { title = "订阅共享记忆"; page = <LineageInvitePage token={decodeURIComponent(inviteMatch[1]!)} />; }
  else if (teamInviteMatch) { title = "加入团队"; page = <TeamInvitePage token={decodeURIComponent(teamInviteMatch[1]!)} />; }
  else if (path === "/teams") { title = "团队"; page = <TeamsPage />; }
  else if (teamMatch) { title = "团队"; page = <TeamDetailPage teamId={decodeURIComponent(teamMatch[1]!)} />; }
  else if (path === "/account/models") { title = "模型配置"; page = <AccountModelsPage />; }
  else if (path === "/account/plugins") { title = "模型配置"; page = <LegacyPluginsRedirect />; }
  else if (path === "/account/workers") { title = "节点"; page = <AccountWorkersPage />; }
  else if (path === "/platform" || path.startsWith("/platform/")) { title = "平台管理"; page = <PlatformConsole path={path} />; }
  return (
    <TooltipProvider delayDuration={0}>
      <div className="luna-shell flex h-svh min-w-0 flex-1 flex-col">
        <ShellHeader title={title} />
        <div className="luna-content flex flex-1 min-h-0 flex-col">{page}</div>
      </div>
      <Toaster position="top-center" />
    </TooltipProvider>
  );
}

/** Platform administration: plugins, accounts and settings behind one administrator-only console. */
function PlatformConsole({ path }: { readonly path: string }) {
  const me = useDashboardMe();
  useEffect(() => { if (path === "/platform") appHistory.replace(PLATFORM_CONSOLE_SECTIONS[0].href); }, [path]);
  if (me.isPending) return <p role="status" className="p-6">正在加载…</p>;
  if (me.isError) return <p role="alert" className="p-6 text-sm text-muted-foreground">无法验证平台管理员权限，请刷新后重试。</p>;
  if (me.data?.isPlatformAdmin !== true) return <p role="alert" className="p-6 text-sm text-muted-foreground">平台管理需要平台管理员权限。</p>;
  const detail = /^\/platform\/plugins\/([^/]+)$/.exec(path);
  const page = path === "/platform" || path === "/platform/overview" ? <PlatformOverviewPage />
    : path === "/platform/settings" ? <PlatformSettingsPage />
    : path === "/platform/accounts" ? <PlatformAccountsPage currentAccountId={me.data?.account?.id} />
    : path === "/platform/hosted" ? <PlatformHostedPage />
    : detail ? <PlatformPluginDetail pluginId={decodeURIComponent(detail[1]!)} />
    : path === "/platform/plugins" ? <PlatformPlugins />
    : <p role="status" className="p-6 text-sm text-muted-foreground">页面不存在。</p>;
  return (
    <div className="flex min-h-0 flex-1">
      <nav aria-label="平台管理" className="w-44 shrink-0 space-y-1 border-r p-3" data-testid="platform-console-nav">
        {PLATFORM_CONSOLE_SECTIONS.map(section => {
          const active = path === section.href || path.startsWith(`${section.href}/`) || (path === "/platform" && section.href === "/platform/overview");
          return (
            <a key={section.href} href={section.href} aria-current={active ? "page" : undefined}
              onClick={event => navigateInApp(event, section.href)}
              className={`block rounded-md px-3 py-2 text-sm ${active ? "bg-muted font-medium text-foreground" : "text-muted-foreground hover:bg-muted/60 hover:text-foreground"}`}>
              {section.title}
            </a>
          );
        })}
      </nav>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-auto">{page}</div>
    </div>
  );
}

/** The former account plugin page: provider logins now live on the model page. */
function LegacyPluginsRedirect() {
  useEffect(() => {
    const params = new URLSearchParams(appHistory.location.search);
    params.delete("plugin");
    if (params.has("modelPlugin") && !params.has("modelLogin")) params.set("modelAccount", "1");
    const query = params.toString();
    appHistory.replace(`/account/models${query ? `?${query}` : ""}`);
  }, []);
  return null;
}

function ShellHeader({ title }: { readonly title: string }) {
  return (
    <header className="luna-header flex shrink-0 items-center gap-2">
      <span className="truncate font-semibold">{title}</span>
      <span className="ml-auto" />
      <CurrentSpaceBadge />
      <HeaderActions />
    </header>
  );
}

/**
 * First Agent to open from the Agents entry: the first of the current space (personal Agents, or
 * the team's), or for a team manager without Agents its Agent tab; null otherwise.
 */
export function agentsLandingHref(
  agents: readonly DashboardAgentChoice[],
  spaceTeamId: string | null = null,
  canManageTeam = true,
): string | null {
  const first = agents.find(agent => (agent.teamId ?? null) === spaceTeamId);
  if (first) return `/agent/${encodeURIComponent(first.id)}`;
  return spaceTeamId && canManageTeam ? `/teams/${encodeURIComponent(spaceTeamId)}?tab=agents` : null;
}

/** `/` opens the first Agent of the current space; with no Agent it offers to create one. */
function AgentsLanding() {
  const agents = useDashboardAgents();
  const space = useSpace();
  const isTeam = space?.kind === "team";
  const canManageTeam = !isTeam || space.role !== "member";
  const target = agents.data ? agentsLandingHref(agents.data.agents, isTeam ? space.id : null, canManageTeam) : null;
  useEffect(() => { if (target) appHistory.replace(target); }, [target]);
  if (agents.isError) return <p role="alert" className="p-6 text-sm text-destructive">无法加载智能体。</p>;
  if (!agents.isSuccess || target) return <p role="status" className="p-6 text-sm text-muted-foreground">正在打开智能体…</p>;
  return <NoAgents canCreate teamName={isTeam ? space.name : undefined} />;
}

export function NoAgents({ canCreate = true, teamName }: { readonly canCreate?: boolean; readonly teamName?: string }) {
  const [creating, setCreating] = useState(false);
  return (
    <main className="mx-auto w-full max-w-3xl p-6">
      <div className="space-y-3 rounded-xl border border-dashed bg-card p-6">
        <h1 className="text-base font-semibold">还没有智能体</h1>
        <p className="text-sm text-muted-foreground">
          {canCreate
            ? "新建一个智能体后会直接进入它的工作台。"
            : `${teamName ? `「${teamName}」` : "该团队"}还没有智能体，请联系团队所有者或管理员创建。`}
        </p>
        {canCreate && <Button onClick={() => setCreating(true)}><PlusIcon className="size-4" />新建智能体</Button>}
      </div>
      {canCreate && <CreateAgentDialog open={creating} onOpenChange={setCreating} />}
    </main>
  );
}

function PlatformPlugins() {
  const plugins = usePlugins();
  const refresh = useRefreshPlugins();
  const enable = useEnablePlugin();
  const disable = useDisablePlugin();
  const upgrade = useUpgradePlugin();
  const rollback = useRollbackPlugin();
  const [actionError, setActionError] = useState<unknown>();
  const [pendingPluginId, setPendingPluginId] = useState<string>();
  async function runAction(pluginId: string, action: () => Promise<unknown>) {
    setActionError(undefined);
    setPendingPluginId(pluginId);
    try { await action(); await plugins.refetch(); }
    catch (error) { setActionError(error); }
    finally { setPendingPluginId(undefined); }
  }
  async function refreshList() {
    setActionError(undefined);
    try { await refresh.mutateAsync(); }
    catch (error) { setActionError(error); }
  }
  if (plugins.error instanceof ApiFetchError && plugins.error.code === "plugin_marketplace_unconfigured") {
    return <PluginSourceUnconfigured />;
  }
  return (
    <PluginsDashboard
      error={plugins.error}
      actionError={actionError}
      pendingPluginId={pendingPluginId}
      isRefreshing={refresh.isPending}
      isLoading={plugins.isLoading}
      onDisablePlugin={(pluginId) => void runAction(pluginId, () => disable.mutateAsync(pluginId))}
      onEnablePlugin={(pluginId, version) => void runAction(pluginId, () => enable.mutateAsync({ pluginId, version }))}
      onRefreshMarketplace={() => void refreshList()}
      onRollbackPlugin={(pluginId, version) => void runAction(pluginId, () => rollback.mutateAsync({ pluginId, version }))}
      onUpgradePlugin={(pluginId, version) => void runAction(pluginId, () => upgrade.mutateAsync({ pluginId, version }))}
      plugins={plugins.data?.plugins ?? []}
    />
  );
}

function PlatformPluginDetail({ pluginId }: { readonly pluginId: string }) {
  const plugin = usePlugin(pluginId);
  const enable = useEnablePlugin();
  const disable = useDisablePlugin();
  const upgrade = useUpgradePlugin();
  const rollback = useRollbackPlugin();
  return (
    <PluginDetailDashboard
      plugin={plugin.data}
      onDisablePlugin={(id) => disable.mutate(id)}
      onEnablePlugin={(id, version) => enable.mutate({ pluginId: id, version })}
      onRollbackPlugin={(id, version) => rollback.mutate({ pluginId: id, version })}
      onUpgradePlugin={(id, version) => upgrade.mutate({ pluginId: id, version })}
    />
  );
}

export function PluginSourceUnconfigured() {
  return (
    <main className="mx-auto w-full max-w-3xl p-6">
      <div role="status" className="space-y-3 rounded-xl border border-dashed bg-card p-6 text-sm">
        <h1 className="text-base font-semibold">未配置插件源</h1>
        <p className="text-muted-foreground">平台还没有可拉取插件的来源，所以插件列表为空。</p>
        <p className="text-muted-foreground">
          请前往 <a href="/platform/settings" className="font-medium text-foreground underline underline-offset-4">平台设置 → 插件市场源</a> 填写插件仓库 Git 地址（及分支），保存后即可直接在这里刷新、安装插件。
        </p>
      </div>
    </main>
  );
}
