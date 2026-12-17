import { BotIcon, UsersRoundIcon, LogOutIcon, ServerIcon, SettingsIcon, ShieldCheckIcon, SparklesIcon } from "lucide-react";
import type { ComponentType } from "react";

import { LunaBrandIcon } from "@/components/luna-brand-icon";
import { PersonAvatar } from "@/components/person-avatar";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  logoutDashboard,
  useDashboardAuthSession,
  useDashboardMe,
  type DashboardAuthSession,
} from "@/lib/api";
import { appHistory, navigateInApp } from "@/lib/app-history";
import { destinationOfPath, spaceHref, useSpace, type DashboardSpace } from "@/lib/space";
import { SpaceSwitcher } from "@/components/space-switcher";
import { useSyncExternalStore } from "react";
import { useTranslation } from "@/lib/i18n";

interface RailItem {
  readonly title: string;
  readonly href: string;
  readonly icon: ComponentType;
  readonly active: boolean;
}

/**
 * Platform-level navigation shown on every page: the Agent list, the signed-in account's
 * resources shared by all of its Agents and, for platform administrators, the platform
 * administration console. Agent pages add their own sidebar beside it.
 */
export function PlatformRail({ path }: { readonly path: string }) {
  const me = useDashboardMe();
  const space = useSpace();
  const search = useSyncExternalStore(appHistory.subscribe, () => appHistory.location.search, () => "");
  return (
    <PlatformRailView
      path={path}
      search={search}
      isAdmin={me.data?.isPlatformAdmin === true}
      isSuperAdmin={me.data?.isSuperAdmin === true}
      {...(space ? { space } : {})}
    />
  );
}

export function PlatformRailView({
  path,
  search = "",
  isAdmin,
  isSuperAdmin = false,
  space,
}: {
  readonly path: string;
  readonly search?: string;
  /** Where 智能体 / 团队 / 模型 / 节点 lead; without one they are the personal space's. */
  readonly space?: DashboardSpace;
  readonly isAdmin: boolean;
  readonly isSuperAdmin?: boolean;
}) {
  const { t } = useTranslation();
  const current = path.replace(/\/$/, "") || "/";
  const target: DashboardSpace = space ?? { kind: "personal", id: "personal", name: "个人空间", color: { accent: "#748960", ink: "#4f6140" } };
  const at = destinationOfPath(current, search);
  const agents: RailItem = { title: t("Agents"), href: "/", icon: BotIcon, active: at === "agents" };
  const teamHref = spaceHref(target, "team");
  // The current space's entries. 团队 opens the team list in the personal space; in a team space
  // 设置 opens the current team's management page for owners and admins only.
  const account: RailItem[] = [
    { title: "模型", href: spaceHref(target, "models")!, icon: SparklesIcon, active: at === "models" },
    ...(spaceHref(target, "workers") ? [{ title: t("Workers"), href: spaceHref(target, "workers")!, icon: ServerIcon, active: at === "workers" }] : []),
    ...(teamHref ? [{
      title: target.kind === "team" ? "设置" : "团队",
      href: teamHref,
      icon: target.kind === "team" ? SettingsIcon : UsersRoundIcon,
      active: at === "team",
    }] : []),
  ];
  const admin: RailItem | null = isAdmin
    ? { title: "平台管理", href: "/platform", icon: ShieldCheckIcon, active: current === "/platform" || current.startsWith("/platform/") }
    : null;
  return (
    <nav className="luna-rail" aria-label={t("Platform navigation")}>
      {/* The Luna brand switches spaces; without a space (tests, early render) it links home. */}
      {space ? <SpaceSwitcher space={space} path={current} /> : <RailBrand />}
      <div className="luna-rail-separator" />
      <RailLink item={agents} />
      {account.map(item => <RailLink key={item.href} item={item} />)}
      <div className="flex-1" />
      {/* Platform administration is not part of any space; it sits with the account. */}
      {admin && <RailLink item={admin} />}
      <RailUserMenu isAdmin={isAdmin} isSuperAdmin={isSuperAdmin} />
    </nav>
  );
}

function RailLink({ item }: { readonly item: RailItem }) {
  return (
    <a className="luna-rail-item" href={item.href} aria-current={item.active ? "page" : undefined}
      onClick={event => navigateInApp(event, item.href)}>
      <item.icon />
      <span>{item.title}</span>
    </a>
  );
}

function RailBrand() {
  const { t } = useTranslation();
  return (
    <a href="/" onClick={event => navigateInApp(event, "/")} className="flex flex-col items-center gap-1 py-1 text-[11px] font-semibold tracking-tight text-foreground"
      title={t("Agent management console")}>
      <LunaBrandIcon testId="luna-brand-icon" />
      Luna
    </a>
  );
}

export function RailBrandForTest() {
  return <RailBrand />;
}

interface RailUserInfo {
  readonly id: string;
  readonly name: string;
  readonly provider: string;
  readonly avatarUrl: string | null;
}

function RailUserMenu({
  isAdmin = false,
  isSuperAdmin = false,
}: {
  readonly isAdmin?: boolean;
  readonly isSuperAdmin?: boolean;
}) {
  const { data: session } = useDashboardAuthSession();
  return <RailUserMenuContent session={session} isAdmin={isAdmin} isSuperAdmin={isSuperAdmin} />;
}

function RailUserMenuContent({
  session,
  isAdmin = false,
  isSuperAdmin = false,
}: {
  readonly session: DashboardAuthSession | undefined;
  readonly isAdmin?: boolean;
  readonly isSuperAdmin?: boolean;
}) {
  const { t } = useTranslation();
  async function handleLogout() {
    try {
      await logoutDashboard();
    } finally {
      window.location.assign("/login");
    }
  }
  const userInfo = railUserInfo(session);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className="mx-auto flex rounded-full outline-offset-2 focus-visible:outline-2 focus-visible:outline-ring"
          data-testid="sidebar-user-menu-trigger"
          aria-label={userInfo.name}
          title={userInfo.name}
        >
          <UserAvatar avatarUrl={userInfo.avatarUrl} name={userInfo.name} size={34} />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-64 rounded-xl p-2 shadow-lg" side="right" sideOffset={12}>
        <div className="flex items-center gap-3 rounded-lg px-2 py-2" data-testid="sidebar-user-menu-profile">
          <UserIdentity userInfo={userInfo} isAdmin={isAdmin} isSuperAdmin={isSuperAdmin} />
        </div>
        <DropdownMenuSeparator />
        <DropdownMenuItem data-testid="sidebar-logout-button" onClick={handleLogout}>
          <LogOutIcon />
          <span>{t("Log out")}</span>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function UserIdentity({
  userInfo,
  isAdmin = false,
  isSuperAdmin = false,
}: {
  readonly userInfo: RailUserInfo;
  readonly isAdmin?: boolean;
  readonly isSuperAdmin?: boolean;
}) {
  return (
    <>
      <UserAvatar avatarUrl={userInfo.avatarUrl} name={userInfo.name} size={36} />
      <div className="grid min-w-0 flex-1 text-left leading-tight">
        <div className="flex items-center gap-1.5">
          <span className="truncate text-sm font-semibold">{userInfo.name}</span>
          {(isSuperAdmin || isAdmin) && (
            <span className="shrink-0 rounded-full bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-800 dark:text-amber-300">
              {isSuperAdmin ? "超管" : "管理员"}
            </span>
          )}
        </div>
        <span className="truncate text-xs text-muted-foreground">{userInfo.provider}</span>
        <span className="truncate font-mono text-[11px] text-muted-foreground">{userInfo.id}</span>
      </div>
    </>
  );
}

function UserAvatar({ avatarUrl, name, size }: { readonly avatarUrl: string | null; readonly name: string; readonly size: number }) {
  return <PersonAvatar name={name} url={avatarUrl} size={size} />;
}

function railUserInfo(session: DashboardAuthSession | undefined): RailUserInfo {
  const user = session?.authenticated === true ? session.account : null;
  return {
    id: user?.id ?? "unknown-dashboard-user",
    name: user?.name ?? "Dashboard user",
    provider: user?.provider ?? "Unknown provider",
    avatarUrl: user?.avatarUrl ?? null,
  };
}

export function RailUserMenuForTest({ session }: { readonly session: DashboardAuthSession }) {
  return <RailUserMenuContent session={session} />;
}

export function RailUserProfileForTest({ session }: { readonly session: DashboardAuthSession }) {
  return <UserIdentity userInfo={railUserInfo(session)} />;
}
