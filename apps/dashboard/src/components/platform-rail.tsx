import Avatar from "boring-avatars";
import { BlocksIcon, BotIcon, LogOutIcon, ServerIcon, ShieldCheckIcon, SparklesIcon } from "lucide-react";
import type { ComponentType } from "react";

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
import { navigateInApp } from "@/lib/app-history";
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
  return (
    <PlatformRailView
      path={path}
      isAdmin={me.data?.isPlatformAdmin === true}
      isSuperAdmin={me.data?.isSuperAdmin === true}
    />
  );
}

export function PlatformRailView({
  path,
  isAdmin,
  isSuperAdmin = false,
}: {
  readonly path: string;
  readonly isAdmin: boolean;
  readonly isSuperAdmin?: boolean;
}) {
  const { t } = useTranslation();
  const current = path.replace(/\/$/, "") || "/";
  const agents: RailItem = {
    title: t("Agents"), href: "/", icon: BotIcon,
    active: current === "/" || current.startsWith("/agent/"),
  };
  const account: RailItem[] = [
    { title: "模型", href: "/account/models", icon: SparklesIcon, active: current === "/account/models" },
    { title: "插件", href: "/account/plugins", icon: BlocksIcon, active: current === "/account/plugins" },
    { title: t("Workers"), href: "/account/workers", icon: ServerIcon, active: current === "/account/workers" },
  ];
  const admin: RailItem | null = isAdmin
    ? { title: "平台管理", href: "/platform", icon: ShieldCheckIcon, active: current === "/platform" || current.startsWith("/platform/") }
    : null;
  return (
    <nav className="luna-rail" aria-label={t("Platform navigation")}>
      <RailBrand />
      <div className="luna-rail-separator" />
      <RailLink item={agents} />
      {account.map(item => <RailLink key={item.href} item={item} />)}
      {admin && <>
        <div className="luna-rail-separator" />
        <RailLink item={admin} />
      </>}
      <div className="flex-1" />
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
      <span
        className="flex size-8 items-center justify-center rounded-[9px] bg-linear-to-br from-white to-[#eceee8] shadow-xs ring-1 ring-[#d6d8cf] dark:from-[#262922] dark:to-[#1b1d18] dark:ring-[#353a30]"
        data-testid="luna-brand-icon"
        aria-hidden="true"
      >
        <svg viewBox="0 0 40 40" className="size-8" fill="none" xmlns="http://www.w3.org/2000/svg">
          <rect x="12.5" y="10" width="5.5" height="20" rx="2.75" className="fill-[#2c2d27] dark:fill-[#eceee6]" />
          <path
            d="M19.8 24.5H25.2C26.75 24.5 28 25.75 28 27.25C28 28.77 26.75 30 25.2 30H19.8C18.25 30 17 28.77 17 27.25C17 25.75 18.25 24.5 19.8 24.5Z"
            className="fill-[#7f987a] dark:fill-[#8da788]"
          />
          <circle cx="25.2" cy="13.2" r="2.75" className="fill-[#a3b69e] dark:fill-[#b1c5ac]" />
        </svg>
      </span>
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
  if (avatarUrl) {
    return <img alt={name} className="aspect-square rounded-full object-cover" height={size} src={avatarUrl} width={size} />;
  }
  return <Avatar name={name} variant="beam" size={size} />;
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
