import { useQuery } from "@tanstack/react-query";
import {
  Activity,
  AlertCircle,
  AlertTriangle,
  ArrowRight,
  Bot,
  BriefcaseBusiness,
  CheckCircle2,
  Cpu,
  HardDrive,
  Info,
  MemoryStick,
  MessagesSquare,
  Plug,
  RefreshCw,
  Server,
  Users,
} from "lucide-react";
import type { ReactNode } from "react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { apiFetch } from "@/lib/api/client";
import { navigateInApp } from "@/lib/app-history";
import { cn } from "@/lib/utils";

export interface PlatformOverviewAttentionItem {
  readonly id: string;
  readonly severity: "warning" | "error" | "info";
  readonly title: string;
  readonly detail: string;
  readonly href: string;
}

export interface PlatformOverviewTopAgent {
  readonly id: string;
  readonly name: string;
  readonly status: "active" | "disabled";
  readonly ownerAccountId: string;
  readonly ownerDisplayName: string;
  readonly shadowCount: number;
  readonly sessionCount: number;
  readonly activeTaskCount: number;
  readonly totalTaskCount: number;
  readonly lastActivityAt: number | null;
}

export interface PlatformOverviewWorkerItem {
  readonly workerId: string;
  readonly kind: "hosted" | "account";
  readonly connected: boolean;
  readonly ready: boolean;
  readonly drained: boolean;
  readonly workerVersion: string | null;
  readonly managedBinary?: boolean;
  readonly upgradeState?: string | null;
  readonly lastHeartbeatAt: number | null;
  readonly hosted: {
    readonly accepting: boolean;
    readonly instances: number;
    readonly cpus: number;
    readonly memoryMib: number;
    readonly diskGib: number;
    readonly allocatedCpus: number;
    readonly allocatedMemoryMib: number;
    readonly allocatedDiskGib: number;
  } | null;
}

export interface PlatformOverviewData {
  readonly generatedAt: number;
  readonly runtime: {
    readonly uptimeSeconds: number;
    readonly activeJobs: number;
    readonly activeInvocations: number;
    readonly channels: {
      readonly total: number;
      readonly connected: number;
      readonly disconnected: number;
    };
    readonly workers: {
      readonly total: number;
      readonly connected: number;
      readonly ready: number;
      readonly drained: number;
      readonly hostedTotal: number;
      readonly hostedConnected: number;
      readonly latestWorkerVersion?: string | null;
    };
    readonly auth: {
      readonly feishuOAuthEnabled: boolean;
      readonly inviteOnlyRegistration: boolean;
      readonly publicBaseUrlConfigured: boolean;
    };
  };
  readonly scale: {
    readonly accounts: {
      readonly total: number;
      readonly active: number;
      readonly disabled: number;
      readonly admins: number;
    };
    readonly agents: {
      readonly total: number;
      readonly active: number;
      readonly disabled: number;
    };
    readonly shadows: {
      readonly total: number;
      readonly active: number;
      readonly disabled: number;
    };
    readonly sessions: {
      readonly total: number;
      readonly active24h: number;
      readonly active7d: number;
    };
    readonly messages: {
      readonly last24h: number;
      readonly last7d: number;
    };
    readonly tasks: {
      readonly total: number;
      readonly running: number;
      readonly waiting: number;
      readonly completed: number;
      readonly failed: number;
      readonly cancelled: number;
      readonly created24h: number;
      readonly failed24h: number;
    };
    readonly schedules: {
      readonly total: number;
      readonly active: number;
      readonly paused: number;
    };
  };
  readonly hosted: {
    readonly pendingApprovals: number;
    readonly activeInstances: number;
    readonly releasingInstances: number;
    readonly specsTotal: number;
    readonly specsActive: number;
    readonly workersTotal: number;
    readonly workersConnected: number;
    readonly workersAccepting: number;
    readonly capacity: {
      readonly allocatedCpus: number;
      readonly totalCpus: number;
      readonly allocatedMemoryMib: number;
      readonly totalMemoryMib: number;
      readonly allocatedDiskGib: number;
      readonly totalDiskGib: number;
    };
  };
  readonly plugins: {
    readonly marketplaceConfigured: boolean;
    readonly installedTotal: number;
    readonly runningCount: number;
    readonly pendingRestartCount: number;
    readonly errorCount: number;
  };
  readonly attention: readonly PlatformOverviewAttentionItem[];
  readonly topAgents: readonly PlatformOverviewTopAgent[];
  readonly workerPool: readonly PlatformOverviewWorkerItem[];
}

export const PLATFORM_OVERVIEW_KEY = ["luna", "platform", "overview"] as const;

const cardSurfaceClass =
  "rounded-2xl border border-border bg-card shadow-[0_2px_6px_#00000005]";
const sageCardSurfaceClass =
  "relative overflow-hidden rounded-2xl border border-border bg-card shadow-[0_2px_6px_#00000005] before:absolute before:top-0 before:left-6 before:h-[3px] before:w-7 before:rounded-xs before:bg-[#a3b69e] dark:before:bg-[#8ea487]";

function formatUptime(seconds: number): string {
  if (seconds < 60) return `${seconds} 秒`;
  const mins = Math.floor(seconds / 60);
  if (mins < 60) return `${mins} 分钟`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hours < 24) return remMins > 0 ? `${hours} 小时 ${remMins} 分` : `${hours} 小时`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `${days} 天 ${remHours} 小时` : `${days} 天`;
}

function formatMemoryMib(mib: number): string {
  if (mib >= 1024) {
    const gib = mib / 1024;
    return `${Number.isInteger(gib) ? gib : gib.toFixed(1)} GiB`;
  }
  return `${mib} MiB`;
}

function formatRelativeTime(ts: number | null, now: number): string {
  if (!ts) return "暂无活动";
  const diffSec = Math.max(0, Math.floor((now - ts) / 1000));
  if (diffSec < 60) return "刚刚";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins} 分钟前`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  return `${days} 天前`;
}

function formatCpu(cpus: number): string {
  return Number.isInteger(cpus) ? String(cpus) : cpus.toFixed(1);
}

export function PlatformOverviewPage() {
  const query = useQuery({
    queryKey: PLATFORM_OVERVIEW_KEY,
    queryFn: ({ signal }) => apiFetch<PlatformOverviewData>("/platform/overview", { signal }),
    refetchInterval: 30_000,
  });

  if (query.isPending) {
    return (
      <main className="mx-auto w-full min-w-0 max-w-6xl space-y-6 p-6" data-testid="platform-overview-page">
        <div className="space-y-2">
          <Skeleton className="h-7 w-44" />
          <Skeleton className="h-4 w-80" />
        </div>
        <Skeleton className="h-24 w-full rounded-2xl" />
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <Skeleton className="h-28 rounded-2xl" />
          <Skeleton className="h-28 rounded-2xl" />
          <Skeleton className="h-28 rounded-2xl" />
          <Skeleton className="h-28 rounded-2xl" />
        </div>
        <div className="grid gap-4 lg:grid-cols-2">
          <Skeleton className="h-56 rounded-2xl" />
          <Skeleton className="h-56 rounded-2xl" />
        </div>
      </main>
    );
  }

  if (query.isError) {
    return (
      <main className="mx-auto w-full min-w-0 max-w-6xl space-y-4 p-6" data-testid="platform-overview-page">
        <div role="alert" className="rounded-xl border border-destructive/30 bg-destructive/10 p-4 text-sm text-destructive">
          <p className="font-medium">无法加载平台全局概览。</p>
          <p className="mt-1 opacity-90">{query.error instanceof Error ? query.error.message : "请稍后重试。"}</p>
          <Button variant="outline" size="sm" className="mt-3" onClick={() => void query.refetch()}>
            重试
          </Button>
        </div>
      </main>
    );
  }

  return <PlatformOverviewContent data={query.data} isFetching={query.isFetching} onRefresh={() => void query.refetch()} />;
}

export function PlatformOverviewContent({
  data,
  isFetching = false,
  onRefresh,
}: {
  readonly data: PlatformOverviewData;
  readonly isFetching?: boolean;
  readonly onRefresh?: () => void;
}) {
  const hasError = data.attention.some((item) => item.severity === "error");
  const hasWarning = data.attention.some((item) => item.severity === "warning");
  const healthTone = hasError ? "error" : hasWarning ? "warn" : "ok";

  const openTaskCount = data.scale.tasks.running + data.scale.tasks.waiting;
  const metaItems = [
    `运行 ${formatUptime(data.runtime.uptimeSeconds)}`,
    `活跃 Job ${data.runtime.activeJobs}`,
    `通道 ${data.runtime.channels.connected}/${data.runtime.channels.total}`,
    `Worker ${data.runtime.workers.connected}/${data.runtime.workers.total}`,
  ];

  return (
    <main className="mx-auto w-full min-w-0 max-w-6xl space-y-6 p-6" data-testid="platform-overview-page">
      {/* Page Header */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">平台全局概览</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            跨账号、智能体、托管算力池、插件与实时通道的全局运行态势。
          </p>
        </div>
        <div className="flex items-center gap-2">
          <span className="text-xs text-muted-foreground tabular-nums">
            更新于 {new Date(data.generatedAt).toLocaleTimeString("zh-CN", { hour12: false })}
          </span>
          {onRefresh && (
            <Button variant="outline" size="sm" onClick={onRefresh} disabled={isFetching}>
              <RefreshCw className={cn("mr-1.5 size-3.5", isFetching && "animate-spin")} />
              刷新
            </Button>
          )}
        </div>
      </div>

      {/* Health Hero Strip */}
      <section
        className={cn(
          healthTone === "ok" ? sageCardSurfaceClass : cardSurfaceClass,
          "flex flex-col gap-4 px-6 py-5 lg:flex-row lg:items-center lg:justify-between",
        )}
        data-testid="platform-overview-health"
      >
        <div className="flex min-w-0 items-center gap-3.5">
          <div
            className={cn(
              "grid size-10 shrink-0 place-items-center rounded-xl",
              healthTone === "ok"
                ? "bg-[#5b8a72]/12 text-[#5b8a72] dark:bg-[#7fb096]/15 dark:text-[#7fb096]"
                : healthTone === "warn"
                  ? "bg-[#b07d4f]/14 text-[#b07d4f] dark:bg-[#d1a273]/16 dark:text-[#d1a273]"
                  : "bg-[#b5544a]/14 text-[#b5544a] dark:bg-[#dc7a70]/16 dark:text-[#dc7a70]",
            )}
          >
            <Activity className="size-5" />
          </div>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[15px] font-semibold text-foreground">
                {healthTone === "ok"
                  ? "平台运行正常"
                  : healthTone === "warn"
                    ? "有待处理事项"
                    : "存在异常告警"}
              </span>
              {data.attention.length > 0 && (
                <Badge variant={healthTone === "error" ? "destructive" : "secondary"} className="text-xs">
                  {data.attention.length} 项提醒
                </Badge>
              )}
            </div>
            <p className="m-0 mt-0.5 truncate font-mono text-xs text-muted-foreground">
              {metaItems.join("  ·  ")}
            </p>
          </div>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <StatusPill
            ok={data.runtime.auth.feishuOAuthEnabled}
            label={data.runtime.auth.feishuOAuthEnabled ? "飞书登录已启用" : "飞书登录未启用"}
          />
          <StatusPill
            ok={!data.runtime.auth.inviteOnlyRegistration}
            neutral
            label={data.runtime.auth.inviteOnlyRegistration ? "仅邀请注册" : "开放注册"}
          />
          <StatusPill
            ok={data.plugins.marketplaceConfigured}
            label={data.plugins.marketplaceConfigured ? "插件源已配置" : "插件源未配置"}
          />
        </div>
      </section>

      {/* Attention / Action Items */}
      {data.attention.length > 0 && (
        <section className="space-y-2" data-testid="platform-overview-attention">
          {data.attention.map((item) => {
            const Icon =
              item.severity === "error"
                ? AlertCircle
                : item.severity === "warning"
                  ? AlertTriangle
                  : Info;
            const toneClass =
              item.severity === "error"
                ? "border-destructive/30 bg-destructive/5 text-destructive"
                : item.severity === "warning"
                  ? "border-[#b07d4f]/30 bg-[#b07d4f]/5 text-[#9a6a3e] dark:text-[#d1a273]"
                  : "border-border bg-muted/40 text-foreground";
            return (
              <a
                key={item.id}
                href={item.href}
                onClick={(event) => navigateInApp(event, item.href)}
                className={cn(
                  "flex items-center justify-between gap-3 rounded-xl border px-4 py-3 text-sm transition-colors hover:bg-muted/60",
                  toneClass,
                )}
              >
                <div className="flex min-w-0 items-start gap-2.5">
                  <Icon className="mt-0.5 size-4 shrink-0" />
                  <div className="min-w-0">
                    <div className="font-medium">{item.title}</div>
                    <div className="text-xs opacity-80">{item.detail}</div>
                  </div>
                </div>
                <ArrowRight className="size-4 shrink-0 opacity-60" />
              </a>
            );
          })}
        </section>
      )}

      {/* 4 Top-Level KPI Cards */}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4" data-testid="platform-overview-kpis">
        <MetricCard
          label="智能体与分身"
          icon={Bot}
          iconTone="sage"
          value={String(data.scale.agents.active)}
          unit={`/ ${data.scale.agents.total}`}
          caption={`${data.scale.accounts.active} 活跃账号（${data.scale.accounts.admins} 管理员）· ${data.scale.shadows.active} 分身`}
          href="/platform/accounts"
        />
        <MetricCard
          label="全局任务"
          icon={BriefcaseBusiness}
          iconTone="ochre"
          value={String(openTaskCount)}
          unit="进行中"
          caption={`${data.scale.tasks.running} 运行 · ${data.scale.tasks.waiting} 等待 · 近 24h 新增 ${data.scale.tasks.created24h}`}
        />
        <MetricCard
          label="会话与消息"
          icon={MessagesSquare}
          iconTone="slate"
          value={String(data.scale.sessions.active24h)}
          unit="24h 活跃"
          caption={`共 ${data.scale.sessions.total} 会话 · 24h ${data.scale.messages.last24h} 条消息 · ${data.scale.schedules.active} 定时`}
        />
        <MetricCard
          label="托管容器"
          icon={Server}
          iconTone="neutral"
          value={String(data.hosted.activeInstances)}
          unit="运行中"
          caption={`${data.hosted.workersConnected}/${data.hosted.workersTotal} 节点在线 · ${data.hosted.pendingApprovals} 待审批`}
          href="/platform/hosted"
        />
      </div>

      {/* 2-Column Mid Section: Compute Capacity & Task Breakdown */}
      <div className="grid gap-4 lg:grid-cols-2">
        {/* Hosted Capacity + Plugins */}
        <section className={cn(cardSurfaceClass, "flex flex-col justify-between gap-5 p-6")}>
          <div className="space-y-4">
            <div className="flex items-baseline justify-between gap-2">
              <div>
                <h2 className="m-0 text-sm font-semibold text-foreground">托管算力池容量</h2>
                <p className="m-0 mt-0.5 text-xs text-muted-foreground">
                  已分配资源与平台托管 Worker 总可分配容量。
                </p>
              </div>
              <a
                href="/platform/hosted"
                onClick={(event) => navigateInApp(event, "/platform/hosted")}
                className="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground"
              >
                管理托管容器
                <ArrowRight className="size-3" />
              </a>
            </div>

            {data.hosted.workersTotal === 0 ? (
              <div className="rounded-xl border border-dashed bg-muted/20 px-4 py-5 text-center text-xs text-muted-foreground">
                暂未注册托管 Worker。前往「托管容器」接入算力节点并配置规格。
              </div>
            ) : (
              <div className="space-y-3.5">
                <CapacityBar
                  icon={Cpu}
                  label="CPU"
                  used={data.hosted.capacity.allocatedCpus}
                  total={data.hosted.capacity.totalCpus}
                  formatted={`${formatCpu(data.hosted.capacity.allocatedCpus)} / ${formatCpu(data.hosted.capacity.totalCpus)} 核`}
                />
                <CapacityBar
                  icon={MemoryStick}
                  label="内存"
                  used={data.hosted.capacity.allocatedMemoryMib}
                  total={data.hosted.capacity.totalMemoryMib}
                  formatted={`${formatMemoryMib(data.hosted.capacity.allocatedMemoryMib)} / ${formatMemoryMib(data.hosted.capacity.totalMemoryMib)}`}
                />
                <CapacityBar
                  icon={HardDrive}
                  label="磁盘"
                  used={data.hosted.capacity.allocatedDiskGib}
                  total={data.hosted.capacity.totalDiskGib}
                  formatted={`${data.hosted.capacity.allocatedDiskGib} / ${data.hosted.capacity.totalDiskGib} GiB`}
                />
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-4 text-xs">
            <div className="flex items-center gap-2 text-muted-foreground">
              <Plug className="size-3.5" />
              <span>
                插件：<strong className="font-medium text-foreground">{data.plugins.runningCount}</strong> 运行中 / 共 {data.plugins.installedTotal} 已安装
              </span>
              {data.plugins.pendingRestartCount > 0 && (
                <Badge variant="secondary" className="text-[11px]">
                  {data.plugins.pendingRestartCount} 待重启
                </Badge>
              )}
              {data.plugins.errorCount > 0 && (
                <Badge variant="destructive" className="text-[11px]">
                  {data.plugins.errorCount} 异常
                </Badge>
              )}
            </div>
            <a
              href="/platform/plugins"
              onClick={(event) => navigateInApp(event, "/platform/plugins")}
              className="inline-flex items-center gap-1 font-medium text-muted-foreground hover:text-foreground"
            >
              插件管理
              <ArrowRight className="size-3" />
            </a>
          </div>
        </section>

        {/* Global Task Distribution & 7d Activity */}
        <section className={cn(cardSurfaceClass, "flex flex-col justify-between gap-5 p-6")}>
          <div className="space-y-4">
            <div className="flex items-baseline justify-between gap-2">
              <div>
                <h2 className="m-0 text-sm font-semibold text-foreground">全局任务状态分布</h2>
                <p className="m-0 mt-0.5 text-xs text-muted-foreground">
                  全平台所有智能体的任务累计与当前负载分布。
                </p>
              </div>
              <span className="text-xs tabular-nums text-muted-foreground">
                共 {data.scale.tasks.total} 个任务
              </span>
            </div>

            <div className="space-y-2.5">
              <DistributionRow label="运行中" count={data.scale.tasks.running} total={data.scale.tasks.total} barClass="bg-[#b07d4f] dark:bg-[#d1a273]" />
              <DistributionRow label="等待反馈 / 挂起" count={data.scale.tasks.waiting} total={data.scale.tasks.total} barClass="bg-[#6b8199] dark:bg-[#8ca3bc]" />
              <DistributionRow label="已完成" count={data.scale.tasks.completed} total={data.scale.tasks.total} barClass="bg-[#5b8a72] dark:bg-[#7fb096]" />
              <DistributionRow label="失败" count={data.scale.tasks.failed} total={data.scale.tasks.total} barClass="bg-[#b5544a] dark:bg-[#dc7a70]" />
              <DistributionRow label="已取消" count={data.scale.tasks.cancelled} total={data.scale.tasks.total} barClass="bg-muted-foreground/40" />
            </div>
          </div>

          <div className="grid grid-cols-3 gap-2 border-t pt-4 text-xs">
            <div>
              <div className="text-muted-foreground">近 7 天活跃会话</div>
              <div className="mt-0.5 font-semibold tabular-nums text-foreground">{data.scale.sessions.active7d}</div>
            </div>
            <div>
              <div className="text-muted-foreground">近 7 天消息数</div>
              <div className="mt-0.5 font-semibold tabular-nums text-foreground">{data.scale.messages.last7d}</div>
            </div>
            <div>
              <div className="text-muted-foreground">定时任务</div>
              <div className="mt-0.5 font-semibold tabular-nums text-foreground">
                {data.scale.schedules.active} 启用
                {data.scale.schedules.paused > 0 ? ` · ${data.scale.schedules.paused} 暂停` : ""}
              </div>
            </div>
          </div>
        </section>
      </div>

      {/* 2-Column Bottom Section: Top Active Agents & Worker Pool */}
      <div className="grid gap-4 lg:grid-cols-2">
        {/* Top Active Agents */}
        <section className={cn(cardSurfaceClass, "p-6")} data-testid="platform-overview-agents">
          <div className="mb-4 flex items-baseline justify-between gap-2">
            <div>
              <h2 className="m-0 text-sm font-semibold text-foreground">最近活跃智能体</h2>
              <p className="m-0 mt-0.5 text-xs text-muted-foreground">
                按最近会话或任务活动排序，最多展示前 8 个。
              </p>
            </div>
            <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
              <Users className="size-3.5" />
              {data.scale.agents.total} 个智能体
            </span>
          </div>

          {data.topAgents.length === 0 ? (
            <p className="py-6 text-center text-xs text-muted-foreground">暂无智能体。</p>
          ) : (
            <div className="divide-y">
              {data.topAgents.map((agent) => (
                <div key={agent.id} className="flex items-center justify-between gap-3 py-2.5 text-sm">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="truncate font-medium text-foreground">{agent.name}</span>
                      {agent.status === "disabled" && (
                        <Badge variant="outline" className="text-[11px] text-muted-foreground">
                          已停用
                        </Badge>
                      )}
                    </div>
                    <div className="mt-0.5 truncate text-xs text-muted-foreground">
                      所有者：{agent.ownerDisplayName} · {agent.shadowCount} 分身 · {agent.sessionCount} 会话
                    </div>
                  </div>
                  <div className="shrink-0 text-right">
                    <div className="text-xs font-medium tabular-nums text-foreground">
                      {agent.activeTaskCount > 0 ? (
                        <span className="text-[#b07d4f] dark:text-[#d1a273]">{agent.activeTaskCount} 进行中</span>
                      ) : (
                        <span className="text-muted-foreground">{agent.totalTaskCount} 任务</span>
                      )}
                    </div>
                    <div className="mt-0.5 text-[11px] text-muted-foreground">
                      {formatRelativeTime(agent.lastActivityAt, data.generatedAt)}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>

        {/* Worker Pool */}
        <section className={cn(cardSurfaceClass, "p-6")} data-testid="platform-overview-workers">
          <div className="mb-4 flex items-baseline justify-between gap-2">
            <div>
              <h2 className="m-0 text-sm font-semibold text-foreground">Worker 算力节点</h2>
              <p className="m-0 mt-0.5 text-xs text-muted-foreground">
                托管算力池与已接入的个人 Worker 实时连接状态。
              </p>
            </div>
            <div className="flex items-center gap-2 text-xs tabular-nums text-muted-foreground">
              {data.runtime.workers.latestWorkerVersion && (
                <span className="font-mono" title="当前 Service 发布的最新 Worker 版本">
                  最新 v{data.runtime.workers.latestWorkerVersion}
                </span>
              )}
              <span>
                {data.runtime.workers.connected} / {data.runtime.workers.total} 在线
              </span>
            </div>
          </div>

          {data.workerPool.length === 0 ? (
            <p className="py-6 text-center text-xs text-muted-foreground">暂无已接入的 Worker 节点。</p>
          ) : (
            <div className="divide-y">
              {data.workerPool.map((worker) => {
                const latestVersion = data.runtime.workers.latestWorkerVersion ?? null;
                const isUpgrading =
                  worker.upgradeState === "pulling_image" ||
                  worker.upgradeState === "downloading_worker" ||
                  worker.upgradeState === "restarting";
                const isOutdated = Boolean(
                  !isUpgrading &&
                    latestVersion &&
                    worker.workerVersion &&
                    worker.workerVersion !== latestVersion,
                );
                return (
                  <div key={worker.workerId} className="flex items-center justify-between gap-3 py-2.5 text-sm">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span
                          className={cn(
                            "size-2 shrink-0 rounded-full",
                            worker.connected
                              ? worker.ready
                                ? "bg-[#5b8a72]"
                                : "bg-[#b07d4f]"
                              : "bg-muted-foreground/40",
                          )}
                        />
                        <span className="truncate font-mono text-xs font-medium text-foreground">
                          {worker.workerId}
                        </span>
                        <Badge variant="secondary" className="text-[11px]">
                          {worker.kind === "hosted" ? "托管池" : "个人"}
                        </Badge>
                        <Badge
                          variant="outline"
                          className="font-mono text-[11px] font-normal text-muted-foreground"
                          title={worker.workerVersion ? `Worker 版本 v${worker.workerVersion}` : "Worker 未上报版本"}
                        >
                          {worker.workerVersion ? `v${worker.workerVersion}` : "版本未知"}
                        </Badge>
                        {isUpgrading && (
                          <Badge variant="secondary" className="text-[11px]">
                            升级中
                          </Badge>
                        )}
                        {isOutdated && (
                          <Badge
                            variant="outline"
                            className="border-amber-500/40 text-[11px] text-amber-700 dark:text-amber-400"
                          >
                            待升级
                          </Badge>
                        )}
                        {worker.drained && (
                          <Badge variant="outline" className="text-[11px] text-muted-foreground">
                            已暂停调度
                          </Badge>
                        )}
                      </div>
                      <div className="mt-0.5 truncate text-xs text-muted-foreground">
                        {worker.connected ? (worker.ready ? "在线就绪" : "在线未就绪") : "离线"}
                        {worker.hosted
                          ? ` · ${worker.hosted.instances} 实例 · CPU ${formatCpu(worker.hosted.allocatedCpus)}/${formatCpu(worker.hosted.cpus)}`
                          : ""}
                      </div>
                    </div>
                    <div className="shrink-0 text-right text-[11px] text-muted-foreground">
                      {formatRelativeTime(worker.lastHeartbeatAt, data.generatedAt)}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </div>
    </main>
  );
}

function StatusPill({
  ok,
  neutral,
  label,
}: {
  readonly ok: boolean;
  readonly neutral?: boolean;
  readonly label: string;
}) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium",
        neutral
          ? "border-border bg-muted/50 text-muted-foreground"
          : ok
            ? "border-[#5b8a72]/25 bg-[#5b8a72]/10 text-[#48725c] dark:text-[#7fb096]"
            : "border-border bg-muted/40 text-muted-foreground",
      )}
    >
      {!neutral && ok && <CheckCircle2 className="size-3.5" />}
      {label}
    </span>
  );
}

function MetricCard({
  label,
  icon: Icon,
  iconTone,
  value,
  unit,
  caption,
  href,
}: {
  readonly label: string;
  readonly icon: typeof Activity;
  readonly iconTone: "sage" | "ochre" | "slate" | "neutral";
  readonly value: string;
  readonly unit?: string;
  readonly caption: ReactNode;
  readonly href?: string;
}) {
  const iconToneClass =
    iconTone === "sage"
      ? "bg-[#5b8a72]/12 text-[#5b8a72] dark:bg-[#7fb096]/15 dark:text-[#7fb096]"
      : iconTone === "ochre"
        ? "bg-[#b07d4f]/12 text-[#b07d4f] dark:bg-[#d1a273]/15 dark:text-[#d1a273]"
        : iconTone === "slate"
          ? "bg-[#6b8199]/12 text-[#6b8199] dark:bg-[#8ca3bc]/15 dark:text-[#8ca3bc]"
          : "bg-muted text-muted-foreground";

  const body = (
    <div className={cn(cardSurfaceClass, "flex h-full flex-col justify-between p-5", href && "transition-colors hover:border-foreground/20")}>
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-muted-foreground">{label}</span>
        <div className={cn("grid size-8 place-items-center rounded-lg", iconToneClass)}>
          <Icon className="size-4" />
        </div>
      </div>
      <div className="mt-3 flex items-baseline gap-1.5">
        <span className="text-2xl font-semibold tracking-tight tabular-nums text-foreground">{value}</span>
        {unit && <span className="text-xs text-muted-foreground">{unit}</span>}
      </div>
      <div className="mt-1.5 truncate text-xs text-muted-foreground">{caption}</div>
    </div>
  );

  if (href) {
    return (
      <a href={href} onClick={(event) => navigateInApp(event, href)} className="block">
        {body}
      </a>
    );
  }
  return body;
}

function CapacityBar({
  icon: Icon,
  label,
  used,
  total,
  formatted,
}: {
  readonly icon: typeof Cpu;
  readonly label: string;
  readonly used: number;
  readonly total: number;
  readonly formatted: string;
}) {
  const pct = total > 0 ? Math.min(100, Math.round((used / total) * 100)) : 0;
  const barColor =
    pct >= 90
      ? "bg-[#b5544a] dark:bg-[#dc7a70]"
      : pct >= 75
        ? "bg-[#b07d4f] dark:bg-[#d1a273]"
        : "bg-[#5b8a72] dark:bg-[#7fb096]";

  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between text-xs">
        <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
          <Icon className="size-3.5 text-muted-foreground" />
          {label}
        </span>
        <span className="tabular-nums text-muted-foreground">
          {formatted} ({pct}%)
        </span>
      </div>
      <div className="h-2 overflow-hidden rounded-full bg-muted">
        <div className={cn("h-full rounded-full transition-all", barColor)} style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

function DistributionRow({
  label,
  count,
  total,
  barClass,
}: {
  readonly label: string;
  readonly count: number;
  readonly total: number;
  readonly barClass: string;
}) {
  const pct = total > 0 ? Math.round((count / total) * 100) : 0;
  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between text-xs">
        <span className="text-muted-foreground">{label}</span>
        <span className="tabular-nums text-foreground">
          {count} <span className="text-muted-foreground">({pct}%)</span>
        </span>
      </div>
      <div className="h-1.5 overflow-hidden rounded-full bg-muted">
        <div className={cn("h-full rounded-full", barClass)} style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}
