import { CheckIcon, ChevronsUpDownIcon, PlusIcon, Settings2Icon, UserRoundIcon, UsersRoundIcon } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useDashboardMe } from "@/lib/api";
import { appHistory } from "@/lib/app-history";
import { LunaBrandIcon } from "@/components/luna-brand-icon";
import { toast } from "sonner";
import { useSyncExternalStore } from "react";
import {
  PERSONAL_SPACE,
  destinationOfPath,
  isSpacelessPath,
  selectSpace,
  spaceHref,
  teamColor,
  useSpace,
  type DashboardSpace,
} from "@/lib/space";
import { cn } from "@/lib/utils";

const ROLE_LABEL = { owner: "所有者", admin: "管理员", member: "成员" } as const;

/** A space's mark: a circle for the personal space, a rounded square in the team's colour for a team. */
export function SpaceMark({ kind, name, color, size = 28, className }: {
  readonly kind: "personal" | "team";
  readonly name: string;
  readonly color: string;
  readonly size?: number;
  readonly className?: string;
}) {
  return (
    <span aria-hidden="true"
      className={cn("inline-grid shrink-0 place-items-center font-semibold text-white", kind === "personal" ? "rounded-full" : "rounded-[30%]", className)}
      style={{ width: size, height: size, fontSize: Math.round(size * 0.42), background: color }}>
      {kind === "personal"
        ? <UserRoundIcon style={{ width: Math.round(size * 0.55), height: Math.round(size * 0.55) }} strokeWidth={2.2} />
        : Array.from(name.trim())[0] ?? "团"}
    </span>
  );
}

/**
 * Space switcher on the Luna brand at the top of the platform rail: the Luna mark carries the
 * current space's mark in its corner and the space name below it. Choosing a space keeps you on
 * the same kind of page there (models stay models), and Agent pages fall back to the space's Agents.
 */
export function SpaceSwitcher({ space, path }: { readonly space: DashboardSpace; readonly path: string }) {
  const me = useDashboardMe();
  const teams = me.data?.teams ?? [];

  function choose(id: string) {
    if (id !== space.id) {
      const name = teams.find(item => item.id === id)?.name ?? "个人空间";
      toast(`已切换到 ${name}`, { duration: 1800 });
    }
    selectSpace(id);
    const team = teams.find(item => item.id === id);
    const target: DashboardSpace = team
      ? { kind: "team", id: team.id, name: team.name, role: team.role, color: teamColor(team.id) }
      : { kind: "personal", id: PERSONAL_SPACE, name: "个人空间", color: space.color };
    if (isSpacelessPath(path)) return;
    const destination = destinationOfPath(path, appHistory.location.search) ?? "agents";
    const href = spaceHref(target, destination) ?? spaceHref(target, "agents")!;
    appHistory.push(href);
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button type="button" className="luna-space-switcher" aria-label={`切换空间，当前：${space.name}`} title={`切换空间（当前：${space.name}）`}
          data-testid="space-switcher">
          {/* No name under the mark: rail labels stay short words, and the full space name is in
              the page header badge and this button's tooltip. */}
          {/* The tile is the space itself: a team shows its own mark, the personal space is Luna's
              home and shows the Luna mark. Keyed by space so switching replays the entry animation. */}
          <span className="luna-space-tile" key={space.id} data-kind={space.kind}>
            {space.kind === "team"
              ? <SpaceMark kind="team" name={space.name} color={space.color.accent} size={38} />
              : <LunaBrandIcon testId="luna-brand-icon" className="size-[38px]" />}
            <span className="luna-space-switcher-hint" aria-hidden="true"><ChevronsUpDownIcon /></span>
          </span>
        </button>
      </DropdownMenuTrigger>
      {/* Choosing a space navigates; returning focus to the brand would only leave a focus ring behind. */}
      <DropdownMenuContent align="start" side="right" sideOffset={12} className="w-72 rounded-xl p-1.5 shadow-lg"
        onCloseAutoFocus={event => event.preventDefault()}>
        <DropdownMenuLabel className="text-xs text-muted-foreground">个人</DropdownMenuLabel>
        <DropdownMenuItem className="gap-3 py-2" onSelect={() => choose(PERSONAL_SPACE)}>
          <SpaceMark kind="personal" name="个人空间" color="#748960" />
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="font-medium">个人空间</span>
            <span className="text-xs text-muted-foreground">只有你能看到，使用你自己的模型和节点</span>
          </span>
          {space.kind === "personal" && <CheckIcon className="text-muted-foreground" />}
        </DropdownMenuItem>
        <DropdownMenuLabel className="mt-1 text-xs text-muted-foreground">团队</DropdownMenuLabel>
        {teams.length === 0 && <p className="px-2 pb-1.5 text-xs text-muted-foreground">还没有加入任何团队</p>}
        {teams.map(team => (
          <DropdownMenuItem key={team.id} className="gap-3 py-2" onSelect={() => choose(team.id)}>
            <SpaceMark kind="team" name={team.name} color={teamColor(team.id).accent} />
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="truncate font-medium">{team.name}</span>
              <span className="text-xs text-muted-foreground">团队空间 · 你是{ROLE_LABEL[team.role]}</span>
            </span>
            {space.id === team.id && <CheckIcon className="text-muted-foreground" />}
          </DropdownMenuItem>
        ))}
        <DropdownMenuSeparator />
        {space.kind === "team" && space.role !== "member" && (
          <DropdownMenuItem onSelect={() => appHistory.push(`/teams/${encodeURIComponent(space.id)}`)} data-testid="space-team-settings">
            <Settings2Icon /><span className="truncate">{space.name} · 设置</span>
          </DropdownMenuItem>
        )}
        {me.data?.canCreateTeam === true && (
          <DropdownMenuItem onSelect={() => appHistory.push("/teams?create=1")}>
            <PlusIcon /><span>创建团队</span>
          </DropdownMenuItem>
        )}
        <DropdownMenuItem onSelect={() => appHistory.push("/teams")}>
          <UsersRoundIcon /><span>全部团队</span>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** The current space beside the page title, in its colour, so every page says whose it is. */
export function SpaceBadge({ space }: { readonly space: DashboardSpace }) {
  return (
    <span className="luna-space-badge" data-testid="space-badge">
      <span className="luna-space-badge-dot" />
      {space.kind === "personal" ? "个人空间" : <>{space.name}<span className="opacity-70">· 团队空间</span></>}
    </span>
  );
}

/** The current space's badge for a page header; pages that belong to no space show none. */
export function CurrentSpaceBadge() {
  const space = useSpace();
  const path = useSyncExternalStore(appHistory.subscribe, () => appHistory.location.pathname, () => "/");
  if (!space || isSpacelessPath(path)) return null;
  return <SpaceBadge space={space} />;
}
