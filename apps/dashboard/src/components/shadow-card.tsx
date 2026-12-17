import { AlertTriangle, Monitor, Plus, Shield, SlidersHorizontal, Terminal } from "lucide-react";
import { IdentityAvatar } from "@/components/identity-link";
import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { consoleLabels, type ConsoleKind } from "@/lib/containers";
import type { BotStatus } from "@/lib/bot-status";
import { cn } from "@/lib/utils";
import { formatMemoryMib, type DiskLimitIneffective, type PlacementStatus, type WorkerManagerKind } from "@/lib/workers";

/** A Shadow's runtime environment as shown on its card. */
export interface ShadowEnvironment {
  state: "running" | "stopped" | "cold";
  workerId?: string;
  cpus?: number;
  memory?: string;
  /** Data-disk limit and, when the Worker measures it, the bytes used. */
  dataDiskGib?: number;
  dataDiskUsedBytes?: number;
  /** Whether the container runs its Worker's current image; undefined when unknown. */
  imageCurrent?: boolean;
  activeJobs?: number;
  activeStreams?: number;
  /** Environments left on other Workers (after the Shadow moved). */
  elsewhere?: { workerId: string; running: boolean }[];
  /** Unified placement summary for badge & cold-state limits display. */
  placement?: {
    managerKind: WorkerManagerKind;
    status: PlacementStatus;
    workerId?: string | null;
    cpus?: number | null;
    memoryMib?: number | null;
    dataDiskGib?: number | null;
    systemDiskGib?: number | null;
  } | null;
  /** Non-null when a personal placement has disk limits on a Worker without quota support. */
  diskLimitIneffective?: DiskLimitIneffective | null;
}

const order: ConsoleKind[] = ["terminal", "vnc", "root"];

const consoleIcons: Record<ConsoleKind, typeof Terminal> = {
  terminal: Terminal,
  vnc: Monitor,
  root: Shield,
};

function placementBadge(placement: NonNullable<ShadowEnvironment["placement"]>): { label: string; className: string } | null {
  if (placement.status === "releasing") {
    return { label: "释放中", className: "bg-muted text-muted-foreground" };
  }
  if (placement.managerKind === "platform") {
    if (placement.status === "pending") {
      return { label: "平台托管 · 待审批", className: "bg-amber-500/10 text-amber-700 dark:text-amber-400" };
    }
    if (placement.status === "active") {
      return { label: "平台托管", className: "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400" };
    }
  }
  if ((placement.managerKind === "account" || placement.managerKind === "team") && placement.status === "active") {
    const own = placement.managerKind === "team" ? "团队节点" : "我的 Worker";
    return {
      label: placement.workerId ? `${own} · ${placement.workerId}` : own,
      className: "bg-muted text-muted-foreground",
    };
  }
  return null;
}

/**
 * One Shadow: who it is (name, bot binding) and its runtime environment (state, root switch,
 * facts, console buttons). `compact` is the narrow column shown beside open consoles.
 */
export function ShadowCard({ id, avatarUrl, name, isBody, subtitle, statusTag, bot, environment, coldHint, root, menu, footer, compact, selected, onOpen, openBlocked, onConfigureEnvironment, configureEnvironmentDisabled }: {
  id: string;
  /** The Shadow user's avatar (its bot's, once a bot is bound). */
  avatarUrl?: string | null;
  name: string;
  isBody: boolean;
  subtitle?: string;
  /** The Shadow's own status, shown beside its name only when it is not active (e.g. 分身已停用). */
  statusTag?: string;
  /** The channel bot row: its own status, separate from the Shadow's. */
  bot?: ReactNode;
  environment?: ShadowEnvironment | undefined;
  coldHint?: string | undefined;
  root?: ReactNode;
  menu: ReactNode;
  footer?: ReactNode;
  compact?: boolean;
  selected?: boolean;
  onOpen?: ((kind: ConsoleKind) => void) | undefined;
  /** Why a console kind cannot open right now; undefined when it can. */
  openBlocked: (kind: ConsoleKind) => string | undefined;
  /** Direct entry to configure this Shadow's runtime placement. */
  onConfigureEnvironment?: (() => void) | undefined;
  configureEnvironmentDisabled?: boolean;
}) {
  const env = environment;
  const p = env?.placement;
  const badge = p ? placementBadge(p) : null;

  const coldLimitsFact = env && env.state === "cold" && p && p.cpus !== null && p.cpus !== undefined && p.memoryMib !== null && p.memoryMib !== undefined
    ? `${p.cpus} CPU · ${formatMemoryMib(p.memoryMib)}${p.dataDiskGib ? ` · ${p.dataDiskGib}G 磁盘` : ""}`
    : undefined;

  const facts = !env ? [] : env.state === "cold"
    ? [coldHint ?? "首次打开终端或桌面时自动创建", coldLimitsFact].filter((fact): fact is string => Boolean(fact))
    : [
      env.workerId && `Worker ${env.workerId}`,
      env.cpus !== undefined && `${env.cpus} CPU · ${env.memory}`,
      env.dataDiskGib !== undefined && `磁盘 ${env.dataDiskUsedBytes !== undefined ? `${(env.dataDiskUsedBytes / 1024 ** 3).toFixed(1)}G / ` : ""}${env.dataDiskGib}G`,
      env.imageCurrent === true ? "镜像最新" : env.imageCurrent === false ? "镜像待更新" : undefined,
      env.activeJobs ? `${env.activeJobs} 个任务进行中` : "空闲",
      env.activeStreams ? `${env.activeStreams} 个控制台已打开` : undefined,
    ].filter((fact): fact is string => Boolean(fact));

  return (
    <article
      aria-label={name}
      className={cn(
        "overflow-hidden rounded-[14px] border bg-card transition-colors hover:border-foreground/15",
        selected && "border-foreground/25 shadow-[0_0_0_2px_rgba(48,48,43,0.08)]",
      )}
    >
      {/* Zone 1: Identity & card actions */}
      <div className={cn("flex items-center gap-3", compact ? "px-3 pt-2.5 pb-2" : "px-4 py-3.5")}>
        <IdentityAvatar
          className={cn("shrink-0", compact ? "size-7" : "size-9")}
          size={compact ? "sm" : "default"}
          identity={{
            id, channel: { type: "user", id: "" }, externalId: id, identityKind: "shadow", displayName: name,
            status: "active", avatarUrl: avatarUrl ?? null, providerIds: {},
          }}
        />
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-2">
            <h2 className="truncate text-[15px] font-semibold tracking-[-0.01em]">{name}</h2>
            {isBody && <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground">默认</span>}
            {statusTag && <span className="shrink-0 rounded-full bg-amber-500/10 px-2 py-0.5 text-[11px] font-medium text-amber-700 dark:text-amber-400">{statusTag}</span>}
          </div>
          {!compact && subtitle && <p className="mt-0.5 truncate text-xs text-muted-foreground">{subtitle}</p>}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {!compact && onConfigureEnvironment && (
            <Button
              size="xs"
              variant="ghost"
              className="h-7 gap-1.5 px-2 text-xs font-medium text-muted-foreground hover:text-foreground"
              disabled={configureEnvironmentDisabled}
              onClick={onConfigureEnvironment}
            >
              <SlidersHorizontal className="size-3.5" />
              设置容器
            </Button>
          )}
          {menu}
        </div>
      </div>

      {/* Zone 2: Channel bot binding */}
      {!compact && bot}

      {/* Zone 3: Runtime environment tray */}
      {env ? (
        <div
          className={cn(
            "grid gap-2.5 rounded-[10px] border border-border/50 bg-muted/45",
            compact ? "mx-2 mb-2 px-2.5 py-2" : "mx-3 mb-3 px-3.5 py-3",
          )}
        >
          <div className="flex flex-wrap items-center gap-2">
            <EnvironmentState state={env.state} />
            {!compact && badge && (
              <span className={cn("shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium", badge.className)}>
                {badge.label}
              </span>
            )}
            {!compact && env.diskLimitIneffective && (
              <span
                title={env.diskLimitIneffective.reasons.join("；")}
                className="inline-flex shrink-0 items-center gap-1 rounded-full bg-amber-500/10 px-2 py-0.5 text-[11px] font-medium text-amber-700 dark:text-amber-400"
              >
                <AlertTriangle className="size-3" />
                磁盘限额未生效
              </span>
            )}
            <span className="flex-1" />
            {!compact && root}
          </div>

          {!compact && (
            <p className="flex flex-wrap items-center text-xs leading-5 text-muted-foreground">
              {facts.map((fact, index) => (
                <span
                  key={fact}
                  className={cn(fact === "镜像待更新" && "font-medium text-amber-700 dark:text-amber-400")}
                  title={fact === "镜像待更新" ? "下次启动或重建容器时更新到 Worker 当前镜像" : undefined}
                >
                  {index > 0 && <span aria-hidden="true" className="mx-1.5 text-muted-foreground/40">·</span>}
                  {fact}
                </span>
              ))}
            </p>
          )}

          {onOpen && (
            <div className="flex flex-wrap items-center gap-1.5">
              {order.map(kind => {
                const blocked = openBlocked(kind);
                const Icon = consoleIcons[kind];
                return (
                  <Button
                    key={kind}
                    size="xs"
                    variant="outline"
                    className={cn(
                      "h-7 gap-1.5 bg-background/85 px-2.5 text-xs shadow-none",
                      kind === "root" && "text-muted-foreground",
                    )}
                    disabled={Boolean(blocked)}
                    title={blocked}
                    onClick={() => onOpen(kind)}
                  >
                    {!compact && <Icon className="size-3.5 shrink-0 opacity-70" />}
                    {consoleLabels[kind]}
                  </Button>
                );
              })}
            </div>
          )}

          {!compact && env.elsewhere?.map(other => (
            <p key={other.workerId} className="border-t border-dashed pt-2 text-xs text-muted-foreground">
              Worker {other.workerId} 上还留有一个旧环境（{other.running ? "运行中" : "已停止"}）
            </p>
          ))}
          {footer}
        </div>
      ) : footer ? (
        <div className="mx-3 mb-3 px-1">{footer}</div>
      ) : null}
    </article>
  );
}

function EnvironmentState({ state }: { state: ShadowEnvironment["state"] }) {
  return <span className="worker-presence shrink-0" data-online={state === "running"} data-cold={state === "cold"}>
    <span className="worker-presence-dot" aria-hidden="true" />
    {state === "running" ? "运行中" : state === "stopped" ? "已停止" : "未创建"}
  </span>;
}

const toneClass: Record<BotStatus["tone"], string> = {
  ok: "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400",
  pending: "bg-muted text-muted-foreground",
  warn: "bg-amber-500/10 text-amber-700 dark:text-amber-400",
  error: "bg-destructive/10 text-destructive",
  off: "bg-muted text-muted-foreground",
};
const actionLabel: Record<NonNullable<BotStatus["action"]>, string> = { enable: "启用机器人", retry: "重试连接", resecret: "重新填写 App Secret" };

/**
 * The channel bot row on a Shadow card, labelled 渠道机器人 so its status is never read as the
 * Shadow's. `name` is null when no bot is bound.
 */
export function ShadowBotRow({ channel, name, status, busy, onAction, onBind }: {
  channel: string; name: string | null; status?: BotStatus; busy?: boolean; onAction?: (action: NonNullable<BotStatus["action"]>) => void; onBind?: () => void;
}) {
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 border-t border-border/50 px-4 py-2.5 text-xs">
      <span className="shrink-0 text-muted-foreground">渠道机器人</span>
      {name === null ? (
        <>
          <span className="text-muted-foreground/80">未绑定</span>
          {onBind && (
            <button
              type="button"
              disabled={busy}
              onClick={onBind}
              className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-foreground transition-colors hover:bg-muted/80 disabled:pointer-events-none disabled:opacity-50"
            >
              <Plus className="size-3" />
              绑定机器人
            </button>
          )}
        </>
      ) : (
        <>
          <span className="min-w-0 truncate font-medium text-foreground">{channel} · {name}</span>
          {status && (
            <span title={status.detail} className={cn("shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium", toneClass[status.tone])}>
              {status.label}
            </span>
          )}
          {status?.action && onAction && (
            <Button size="xs" variant="outline" className="ml-auto h-7 px-2.5 text-xs" disabled={busy} onClick={() => onAction(status.action!)}>
              {actionLabel[status.action]}
            </Button>
          )}
        </>
      )}
    </div>
  );
}
