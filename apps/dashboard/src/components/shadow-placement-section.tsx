import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangleIcon,
  CheckIcon,
  CloudIcon,
  Loader2Icon,
  LockIcon,
  ServerIcon,
} from "lucide-react";
import { useState } from "react";

import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SelectField } from "@/components/ui/select-field";
import { cn } from "@/lib/utils";
import {
  deleteShadowPlacement,
  formatBytes,
  formatMemoryMib,
  getShadowPlacement,
  listWorkers,
  listWorkerSpecs,
  placementLimitsLabel,
  ratio,
  shadowPlacementQueryKey,
  specLabel,
  type CustomLimitsInput,
  type DiskLimitIneffective,
  type PlacementInfo,
  type ShadowPlacementResponse,
  type WorkerInfo,
  type WorkerManagerKind,
  type WorkerSpec,
} from "@/lib/workers";

export type PersonalLimitMode = "default" | "spec" | "custom";

export interface ShadowPlacementDraft {
  manager: WorkerManagerKind;
  routingMode: "automatic" | "bound";
  workerId: string;
  limitMode: PersonalLimitMode;
  specId: string;
  customCpus: string;
  customMemoryGib: string;
  customDataDiskGib: string;
  customSystemDiskGib: string;
  platformSpecId: string;
}

export function defaultPlacementDraft(specs: WorkerSpec[] = []): ShadowPlacementDraft {
  const firstAvailable = specs.find(s => (s.availableCount ?? 1) > 0) ?? specs[0];
  return {
    manager: "account",
    routingMode: "automatic",
    workerId: "",
    limitMode: "default",
    specId: specs[0]?.id ?? "",
    customCpus: "2",
    customMemoryGib: "4",
    customDataDiskGib: "",
    customSystemDiskGib: "",
    platformSpecId: firstAvailable?.id ?? "",
  };
}

export function draftFromPlacement(
  placement: PlacementInfo | null | undefined,
  specs: WorkerSpec[] = [],
): ShadowPlacementDraft {
  const base = defaultPlacementDraft(specs);
  if (!placement) return base;
  if (placement.managerKind === "platform" && (placement.status === "pending" || placement.status === "active" || placement.status === "releasing")) {
    return {
      ...base,
      manager: "platform",
      platformSpecId: placement.specId ?? base.platformSpecId,
    };
  }
  if (placement.managerKind === "account" && placement.status === "active") {
    const hasSpec = Boolean(placement.specId);
    const hasCustom = !hasSpec && placement.cpus !== null && placement.memoryMib !== null;
    return {
      ...base,
      manager: "account",
      routingMode: placement.workerId ? "bound" : "automatic",
      workerId: placement.workerId ?? "",
      limitMode: hasSpec ? "spec" : hasCustom ? "custom" : "default",
      specId: placement.specId ?? base.specId,
      customCpus: placement.cpus !== null ? String(placement.cpus) : base.customCpus,
      customMemoryGib: placement.memoryMib !== null ? String(Math.round((placement.memoryMib / 1024) * 10) / 10) : base.customMemoryGib,
      customDataDiskGib: placement.dataDiskGib !== null ? String(placement.dataDiskGib) : "",
      customSystemDiskGib: placement.systemDiskGib !== null ? String(placement.systemDiskGib) : "",
    };
  }
  return base;
}

export function parseCustomLimits(draft: ShadowPlacementDraft): CustomLimitsInput | null {
  const cpus = Number(draft.customCpus);
  const memGib = Number(draft.customMemoryGib);
  if (!Number.isFinite(cpus) || cpus <= 0 || cpus > 256) return null;
  if (!Number.isFinite(memGib) || memGib <= 0) return null;
  const memoryMib = Math.round(memGib * 1024);
  if (memoryMib < 256 || memoryMib > 4 * 1024 * 1024) return null;

  const limits: CustomLimitsInput = { cpus, memoryMib };
  if (draft.customDataDiskGib.trim() !== "") {
    const dataDiskGib = Number(draft.customDataDiskGib);
    if (!Number.isInteger(dataDiskGib) || dataDiskGib < 1 || dataDiskGib > 64 * 1024) return null;
    limits.dataDiskGib = dataDiskGib;
  }
  if (draft.customSystemDiskGib.trim() !== "") {
    const systemDiskGib = Number(draft.customSystemDiskGib);
    if (!Number.isInteger(systemDiskGib) || systemDiskGib < 1 || systemDiskGib > 4096) return null;
    limits.systemDiskGib = systemDiskGib;
  }
  return limits;
}

export function isPlacementDraftValid(
  draft: ShadowPlacementDraft,
  workers: WorkerInfo[],
  specs: WorkerSpec[],
  currentPlacement: PlacementInfo | null,
): boolean {
  const platformOpen = currentPlacement?.managerKind === "platform" &&
    (currentPlacement.status === "pending" || currentPlacement.status === "active" || currentPlacement.status === "releasing");
  if (draft.manager === "platform") {
    if (platformOpen) return true;
    return Boolean(draft.platformSpecId && specs.some(s => s.id === draft.platformSpecId));
  }
  if (currentPlacement?.managerKind === "platform" && currentPlacement.status === "active") {
    return true;
  }
  if (draft.routingMode === "bound") {
    if (!draft.workerId || !workers.some(w => w.workerId === draft.workerId)) return false;
  }
  if (draft.limitMode === "spec") {
    if (!draft.specId || !specs.some(s => s.id === draft.specId)) return false;
  }
  if (draft.limitMode === "custom") {
    if (!parseCustomLimits(draft)) return false;
  }
  return true;
}

export function buildPlacementPayload(draft: ShadowPlacementDraft): {
  manager: WorkerManagerKind;
  workerId?: string | null;
  specId?: string | null;
  limits?: CustomLimitsInput | null;
} {
  if (draft.manager === "platform") {
    return { manager: "platform", specId: draft.platformSpecId };
  }
  const workerId = draft.routingMode === "bound" ? draft.workerId : null;
  if (draft.limitMode === "spec") {
    return { manager: "account", workerId, specId: draft.specId };
  }
  if (draft.limitMode === "custom") {
    const limits = parseCustomLimits(draft);
    return { manager: "account", workerId, ...(limits ? { limits } : {}) };
  }
  return { manager: "account", workerId, specId: null, limits: null };
}

export function isPlacementDraftDirty(
  draft: ShadowPlacementDraft,
  initial: ShadowPlacementDraft,
  currentPlacement: PlacementInfo | null,
): boolean {
  const platformActive = currentPlacement?.managerKind === "platform" && currentPlacement.status === "active";
  const platformPending = currentPlacement?.managerKind === "platform" && currentPlacement.status === "pending";
  const platformReleasing = currentPlacement?.managerKind === "platform" && currentPlacement.status === "releasing";

  if (draft.manager === "platform") {
    if (platformActive || platformPending || platformReleasing) return false;
    return Boolean(draft.platformSpecId);
  }
  if (platformActive) return false;
  return (
    draft.manager !== initial.manager
    || draft.routingMode !== initial.routingMode
    || (draft.routingMode === "bound" && draft.workerId !== initial.workerId)
    || draft.limitMode !== initial.limitMode
    || (draft.limitMode === "spec" && draft.specId !== initial.specId)
    || (draft.limitMode === "custom" && (
      draft.customCpus !== initial.customCpus
      || draft.customMemoryGib !== initial.customMemoryGib
      || draft.customDataDiskGib !== initial.customDataDiskGib
      || draft.customSystemDiskGib !== initial.customSystemDiskGib
    ))
  );
}

export function useShadowPlacement(agentId: string, shadowId: string | undefined) {
  return useQuery<ShadowPlacementResponse>({
    queryKey: shadowId ? shadowPlacementQueryKey(agentId, shadowId) : ["luna", "shadow-placement", agentId, "new"],
    queryFn: async ({ signal }) => {
      if (shadowId) {
        return getShadowPlacement(agentId, shadowId, signal);
      }
      const [workersRes, specsRes] = await Promise.all([
        listWorkers("account", signal),
        listWorkerSpecs(false, signal),
      ]);
      return {
        placement: null,
        workers: workersRes.workers,
        specs: specsRes.specs,
        diskLimitIneffective: null,
      };
    },
  });
}

type WorkerStatusKind = "online" | "paused" | "offline";

const statusDotClass: Record<WorkerStatusKind, string> = {
  online: "bg-emerald-500",
  paused: "bg-amber-500",
  offline: "bg-muted-foreground/45",
};

const statusText: Record<WorkerStatusKind, string> = {
  online: "在线",
  paused: "暂停接单",
  offline: "离线",
};

function workerStatusOf(w: WorkerInfo): WorkerStatusKind {
  if (w.paused || w.draining) return "paused";
  if (!w.connected || w.revoked) return "offline";
  return "online";
}

function WorkerOptionLabel({ worker }: { worker: WorkerInfo }) {
  const status = workerStatusOf(worker);
  return (
    <span className="inline-flex min-w-0 items-center gap-2">
      <span aria-hidden="true" className={cn("size-2 shrink-0 rounded-full", statusDotClass[status])} />
      <span className="min-w-0 truncate font-mono text-xs">{worker.workerId}</span>
      {worker.local && (
        <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">
          同机
        </span>
      )}
      <span
        className={cn(
          "shrink-0 text-xs",
          status === "online"
            ? "text-emerald-700 dark:text-emerald-400"
            : status === "paused"
              ? "text-amber-700 dark:text-amber-400"
              : "text-muted-foreground",
        )}
      >
        {statusText[status]}
      </span>
    </span>
  );
}

function PlatformSpecRadioList({
  specs,
  value,
  disabled,
  onChange,
}: {
  specs: WorkerSpec[];
  value: string;
  disabled?: boolean;
  onChange: (specId: string) => void;
}) {
  return (
    <div role="radiogroup" aria-label="平台托管规格" className="grid gap-2">
      {specs.map(spec => {
        const selected = spec.id === value;
        return (
          <button
            key={spec.id}
            type="button"
            role="radio"
            aria-checked={selected}
            disabled={disabled}
            onClick={() => onChange(spec.id)}
            className={cn(
              "flex items-center justify-between gap-3 rounded-lg border px-3 py-2.5 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:pointer-events-none disabled:opacity-50",
              selected
                ? "border-foreground/40 bg-accent/60 shadow-2xs"
                : "border-border bg-card hover:bg-accent/30",
            )}
          >
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[13px] font-medium text-foreground">{spec.name}</span>
                {typeof spec.availableCount === "number" && (
                  spec.availableCount > 0 ? (
                    <Badge variant="outline" className="h-5 border-emerald-500/30 bg-emerald-500/10 px-1.5 text-[11px] font-normal text-emerald-700 tabular-nums dark:text-emerald-300">
                      剩 {spec.availableCount} 个
                    </Badge>
                  ) : (
                    <Badge variant="outline" className="h-5 border-amber-500/30 bg-amber-500/10 px-1.5 text-[11px] font-normal text-amber-700 dark:text-amber-300">
                      暂无余量
                    </Badge>
                  )
                )}
              </div>
              <div className="mt-0.5 text-xs text-muted-foreground">
                {spec.cpus} 核 CPU · {formatMemoryMib(spec.memoryMib)} 内存 · {spec.systemDiskGib ? `${spec.systemDiskGib}G 系统盘 · ` : ""}{spec.diskGib}G 数据盘
              </div>
            </div>
            <span
              aria-hidden="true"
              className={cn(
                "flex size-4 shrink-0 items-center justify-center rounded-full border transition-colors",
                selected
                  ? "border-foreground bg-foreground text-background"
                  : "border-muted-foreground/40",
              )}
            >
              {selected && <CheckIcon className="size-2.5 stroke-[3]" />}
            </span>
          </button>
        );
      })}
    </div>
  );
}

function DiskLimitIneffectiveNotice({ notice }: { notice: DiskLimitIneffective }) {
  const parts: string[] = [];
  if (notice.dataDisk) parts.push("数据盘");
  if (notice.systemDisk) parts.push("系统盘");
  return (
    <div
      role="status"
      className="space-y-1.5 rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-xs"
      data-testid="disk-limit-ineffective"
    >
      <div className="flex items-center gap-1.5 font-medium text-amber-900 dark:text-amber-200">
        <AlertTriangleIcon className="size-3.5 shrink-0" />
        <span>磁盘限额未生效（{parts.join("、") || "磁盘"}）</span>
      </div>
      <p className="text-[11px] text-amber-800/90 dark:text-amber-200/80">
        CPU 与内存限额照常生效，但当前所在 Worker 不支持磁盘配额限制：
      </p>
      {notice.reasons.length > 0 && (
        <ul className="list-disc space-y-0.5 pl-4 text-[11px] text-amber-800/90 dark:text-amber-200/80">
          {notice.reasons.map(reason => (
            <li key={reason} className="break-words">{reason}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

/**
 * Unified Shadow 「运行位置」 section inside the Shadow editor.
 * Covers both personal Workers (automatic/pinned + optional spec/custom limits)
 * and platform-hosted containers (spec request, pending, active, releasing).
 */
export function ShadowPlacementSection({
  agentId,
  shadowId,
  draft,
  onChange,
  disabled,
  onPlacementChanged,
}: {
  agentId: string;
  shadowId?: string;
  draft: ShadowPlacementDraft;
  onChange: (next: ShadowPlacementDraft) => void;
  disabled?: boolean;
  onPlacementChanged?: (next: PlacementInfo | null) => void;
}) {
  const client = useQueryClient();
  const query = useShadowPlacement(agentId, shadowId);
  const [confirmReleaseKind, setConfirmReleaseKind] = useState<"account" | "platform" | null>(null);
  const [purgePersonalData, setPurgePersonalData] = useState(false);

  const release = useMutation({
    mutationFn: (purge?: boolean) => {
      if (!shadowId) throw new Error("Shadow 尚未创建");
      return deleteShadowPlacement(agentId, shadowId, purge);
    },
    onSuccess: async res => {
      setConfirmReleaseKind(null);
      setPurgePersonalData(false);
      await Promise.all([
        client.invalidateQueries({ queryKey: ["luna", "shadow-placement"] }),
        client.invalidateQueries({ queryKey: ["luna", "placements"] }),
      ]);
      onPlacementChanged?.(res.placement ? { ...res.placement, spec: null } : null);
    },
  });

  if (query.isPending) {
    return (
      <section className="flex items-center gap-2 rounded-xl border bg-card p-3.5 text-sm text-muted-foreground" data-testid="shadow-placement-section">
        <Loader2Icon className="size-4 animate-spin" />
        <span>正在加载运行位置…</span>
      </section>
    );
  }

  if (query.isError) {
    return (
      <section className="rounded-xl border bg-card p-3.5 text-sm text-destructive" data-testid="shadow-placement-section">
        <p role="alert">无法加载运行位置，请刷新后重试。</p>
      </section>
    );
  }

  const { placement, workers, specs, diskLimitIneffective } = query.data;
  const platformActive = placement?.managerKind === "platform" && placement.status === "active";
  const platformPending = placement?.managerKind === "platform" && placement.status === "pending";
  const platformReleasing = placement?.managerKind === "platform" && placement.status === "releasing";
  const personalActive = placement?.managerKind === "account" && placement.status === "active";
  const personalReleasing = placement?.managerKind === "account" && placement.status === "releasing";

  const selectedManager: WorkerManagerKind = platformActive ? "platform" : draft.manager;
  const effectivePlatformSpecId = specs.some(s => s.id === draft.platformSpecId)
    ? draft.platformSpecId
    : ((specs.find(s => (s.availableCount ?? 1) > 0) ?? specs[0])?.id ?? "");
  const selectedPlatformSpec = specs.find(s => s.id === effectivePlatformSpecId);
  const selectedPlatformOutOfStock = typeof selectedPlatformSpec?.availableCount === "number" && selectedPlatformSpec.availableCount === 0;

  const selectedWorker = workers.find(w => w.workerId === draft.workerId);
  const onlineWorkersCount = workers.filter(w => workerStatusOf(w) === "online").length;

  return (
    <section className="space-y-3 rounded-xl border bg-card p-3.5" data-testid="shadow-placement-section">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-sm font-medium">运行位置</span>
        {platformActive ? (
          <Badge variant="outline" className="border-emerald-500/30 bg-emerald-500/10 text-[11px] text-emerald-800 dark:text-emerald-300">
            平台托管 · {placement.spec?.name ?? "已开通"}
          </Badge>
        ) : platformPending ? (
          <Badge variant="outline" className="border-amber-500/30 bg-amber-500/10 text-[11px] text-amber-800 dark:text-amber-300">
            待审批 · {placement.spec?.name ?? "平台托管"}
          </Badge>
        ) : platformReleasing || personalReleasing ? (
          <Badge variant="secondary" className="text-[11px]">释放中</Badge>
        ) : personalActive ? (
          <Badge variant="outline" className="text-[11px]">
            我的 Worker{placement.workerId ? ` · ${placement.workerId}` : " · 自动调度"}
          </Badge>
        ) : null}
      </div>

      {/* Mode Selector: 我的 Worker vs 平台托管 */}
      <div role="radiogroup" aria-label="运行位置" className="grid grid-cols-2 gap-1 rounded-lg bg-muted p-1">
        <button
          type="button"
          role="radio"
          aria-checked={selectedManager === "account"}
          disabled={disabled || platformActive}
          title={platformActive ? "释放平台托管容器后可切回我的 Worker" : undefined}
          onClick={() => onChange({ ...draft, manager: "account" })}
          className={cn(
            "inline-flex items-center justify-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-medium transition-all outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:pointer-events-none disabled:opacity-50",
            selectedManager === "account"
              ? "bg-background text-foreground shadow-xs"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          {platformActive ? <LockIcon className="size-3.5 shrink-0" /> : <ServerIcon className="size-3.5 shrink-0" />}
          <span>我的 Worker</span>
        </button>
        <button
          type="button"
          role="radio"
          aria-checked={selectedManager === "platform"}
          disabled={disabled}
          onClick={() => onChange({ ...draft, manager: "platform", platformSpecId: effectivePlatformSpecId })}
          className={cn(
            "inline-flex items-center justify-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-medium transition-all outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:pointer-events-none disabled:opacity-50",
            selectedManager === "platform"
              ? "bg-background text-foreground shadow-xs"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          <CloudIcon className="size-3.5 shrink-0" />
          <span>平台托管</span>
          {(platformActive || platformPending || platformReleasing) && (
            <span
              aria-hidden="true"
              className={cn(
                "size-1.5 shrink-0 rounded-full",
                platformActive ? "bg-emerald-500" : platformPending ? "bg-amber-500" : "bg-muted-foreground",
              )}
            />
          )}
        </button>
      </div>

      {/* Mode 1: 我的 Worker */}
      {selectedManager === "account" ? (
        <fieldset disabled={disabled || platformActive} className="space-y-3.5 pt-0.5">
          {platformPending && (
            <div className="flex items-center justify-between gap-2 rounded-lg border border-amber-500/25 bg-amber-500/5 px-3 py-2 text-xs">
              <span className="text-amber-900 dark:text-amber-200">
                已申请平台托管（待审批），审批通过前仍按下方规则运行。
              </span>
              <button
                type="button"
                onClick={() => onChange({ ...draft, manager: "platform" })}
                className="shrink-0 font-medium text-foreground underline underline-offset-2 hover:text-primary"
              >
                查看申请
              </button>
            </div>
          )}
          {(platformReleasing || personalReleasing) && (
            <p className="rounded-lg border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
              原容器正在后台清理数据，清理期间不影响配置调整。
            </p>
          )}

          {/* Scheduling mode */}
          <div className="space-y-2">
            <span className="block text-xs font-medium text-muted-foreground">调度方式</span>
            <div
              role="radiogroup"
              aria-label="调度方式"
              className="grid grid-cols-2 gap-1.5 rounded-lg bg-muted/70 p-1"
            >
              {(
                [
                  { value: "automatic", label: "自动调度", desc: "按可用性与负载自动分配" },
                  { value: "bound", label: "指定 Worker", desc: "固定到某台个人节点" },
                ] as const
              ).map(option => {
                const active = draft.routingMode === option.value;
                return (
                  <button
                    key={option.value}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    disabled={disabled || platformActive}
                    onClick={() => onChange({ ...draft, routingMode: option.value })}
                    className={cn(
                      "rounded-md px-2.5 py-2 text-left transition-all outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:pointer-events-none disabled:opacity-50",
                      active
                        ? "bg-card text-foreground shadow-xs ring-1 ring-border"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    <div className="text-[13px] font-medium leading-tight">{option.label}</div>
                    <div className="mt-0.5 text-[11px] leading-tight text-muted-foreground">{option.desc}</div>
                  </button>
                );
              })}
            </div>
          </div>

          {draft.routingMode === "bound" && (
            <div className="space-y-2">
              <label className="block space-y-1.5 text-sm">
                <span className="text-xs font-medium text-muted-foreground">指定 Worker</span>
                <SelectField
                  aria-label="指定 Worker"
                  required
                  value={draft.workerId}
                  disabled={disabled || platformActive}
                  fullWidth
                  onValueChange={workerId => onChange({ ...draft, workerId })}
                  options={[
                    {
                      value: "",
                      label: workers.length > 0 ? "选择你的 Worker" : "暂无可用 Worker",
                    },
                    ...(draft.workerId && !selectedWorker
                      ? [{ value: draft.workerId, label: `${draft.workerId} · 已不可用，请重新选择` }]
                      : []),
                    ...workers.map(w => ({
                      value: w.workerId,
                      label: <WorkerOptionLabel worker={w} />,
                      textLabel: `${w.local ? "同机 · " : ""}${w.workerId} · ${statusText[workerStatusOf(w)]}`,
                    })),
                  ]}
                />
              </label>
              {selectedWorker && workerStatusOf(selectedWorker) === "paused" && (
                <p className="rounded-md bg-amber-500/10 px-2.5 py-1.5 text-xs text-amber-800 dark:text-amber-300">
                  该节点已暂停接单，恢复接单前不会执行新任务。
                </p>
              )}
              {selectedWorker && workerStatusOf(selectedWorker) === "offline" && (
                <p className="rounded-md bg-amber-500/10 px-2.5 py-1.5 text-xs text-amber-800 dark:text-amber-300">
                  该节点当前离线，下一次执行不会自动切换到其他节点。
                </p>
              )}
            </div>
          )}

          {workers.length === 0 ? (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-dashed bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
              <span>当前账号尚未绑定个人 Worker，可前往「Workers」页绑定。</span>
              <button
                type="button"
                onClick={() => onChange({ ...draft, manager: "platform", platformSpecId: effectivePlatformSpecId })}
                className="font-medium text-foreground underline underline-offset-2 hover:text-primary"
              >
                改用平台托管
              </button>
            </div>
          ) : draft.routingMode === "automatic" ? (
            <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <span
                aria-hidden="true"
                className={cn("size-2 shrink-0 rounded-full", onlineWorkersCount > 0 ? "bg-emerald-500" : "bg-amber-500")}
              />
              {onlineWorkersCount > 0
                ? `当前有 ${onlineWorkersCount} / ${workers.length} 个个人 Worker 在线`
                : `共 ${workers.length} 个个人 Worker，目前均未在线`}
            </p>
          ) : null}

          {/* Optional Resource Limits */}
          <div className="space-y-2 border-t pt-3">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-muted-foreground">资源限额（可选）</span>
              <div role="radiogroup" aria-label="资源限额模式" className="inline-flex rounded-md bg-muted p-0.5 text-[11px]">
                {(
                  [
                    { value: "default", label: "默认" },
                    { value: "spec", label: "选择规格" },
                    { value: "custom", label: "自定义" },
                  ] as const
                ).map(opt => (
                  <button
                    key={opt.value}
                    type="button"
                    role="radio"
                    aria-checked={draft.limitMode === opt.value}
                    disabled={disabled || platformActive || (opt.value === "spec" && specs.length === 0)}
                    onClick={() => onChange({
                      ...draft,
                      limitMode: opt.value,
                      ...(opt.value === "spec" && !draft.specId && specs[0] ? { specId: specs[0].id } : {}),
                    })}
                    className={cn(
                      "rounded px-2 py-1 font-medium transition-colors disabled:opacity-40",
                      draft.limitMode === opt.value
                        ? "bg-background text-foreground shadow-2xs"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>

            {draft.limitMode === "default" && (
              <p className="text-xs text-muted-foreground">
                使用 Worker 默认资源配置，不单独限制此分身的配额。
              </p>
            )}

            {draft.limitMode === "spec" && (
              <SelectField
                aria-label="个人 Worker 资源规格"
                value={draft.specId}
                disabled={disabled || platformActive}
                fullWidth
                onValueChange={specId => onChange({ ...draft, specId })}
                options={specs.map(spec => ({
                  value: spec.id,
                  label: specLabel(spec),
                  textLabel: specLabel(spec),
                }))}
              />
            )}

            {draft.limitMode === "custom" && (
              <div className="grid grid-cols-2 gap-2.5">
                <label className="space-y-1 text-xs">
                  <span className="text-muted-foreground">CPU（核）</span>
                  <Input
                    type="number"
                    min="0.5"
                    max="256"
                    step="0.5"
                    required
                    value={draft.customCpus}
                    onChange={e => onChange({ ...draft, customCpus: e.target.value })}
                    className="h-8 text-xs"
                  />
                </label>
                <label className="space-y-1 text-xs">
                  <span className="text-muted-foreground">内存（G）</span>
                  <Input
                    type="number"
                    min="0.5"
                    step="0.5"
                    required
                    value={draft.customMemoryGib}
                    onChange={e => onChange({ ...draft, customMemoryGib: e.target.value })}
                    className="h-8 text-xs"
                  />
                </label>
                <label className="space-y-1 text-xs">
                  <span className="text-muted-foreground">数据盘（G，可选）</span>
                  <Input
                    type="number"
                    min="1"
                    step="1"
                    placeholder="不限"
                    value={draft.customDataDiskGib}
                    onChange={e => onChange({ ...draft, customDataDiskGib: e.target.value })}
                    className="h-8 text-xs"
                  />
                </label>
                <label className="space-y-1 text-xs">
                  <span className="text-muted-foreground">系统盘（G，可选）</span>
                  <Input
                    type="number"
                    min="1"
                    step="1"
                    placeholder="不限"
                    value={draft.customSystemDiskGib}
                    onChange={e => onChange({ ...draft, customSystemDiskGib: e.target.value })}
                    className="h-8 text-xs"
                  />
                </label>
              </div>
            )}
          </div>

          {/* Disk limit ineffective notice */}
          {diskLimitIneffective && <DiskLimitIneffectiveNotice notice={diskLimitIneffective} />}

          {/* Active personal placement release action */}
          {personalActive && shadowId && (
            <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-3">
              <span className="text-xs text-muted-foreground">
                当前：{placement.workerId ? `固定 ${placement.workerId}` : "自动调度"} · {placementLimitsLabel(placement)}
              </span>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 text-xs text-destructive hover:border-destructive/40 hover:bg-destructive/5 hover:text-destructive"
                disabled={disabled || release.isPending}
                onClick={() => {
                  setPurgePersonalData(false);
                  setConfirmReleaseKind("account");
                }}
              >
                释放配置
              </Button>
            </div>
          )}
        </fieldset>
      ) : (
        /* Mode 2: 平台托管 */
        <div className="space-y-3 pt-0.5 text-sm">
          {!platformPending && !platformActive && !platformReleasing && (
            specs.length > 0 ? (
              <div className="space-y-3">
                <PlatformSpecRadioList
                  specs={specs}
                  value={effectivePlatformSpecId}
                  disabled={disabled}
                  onChange={platformSpecId => onChange({ ...draft, manager: "platform", platformSpecId })}
                />
                {selectedPlatformOutOfStock && (
                  <p className="rounded-md border border-amber-500/25 bg-amber-500/5 px-2.5 py-1.5 text-xs text-amber-800 dark:text-amber-200">
                    当前该规格暂无可用余量，仍可提交申请，需等待管理员扩容或释放资源后方可审批通过。
                  </p>
                )}
                <p className="text-xs leading-5 text-muted-foreground">
                  提交后需平台管理员审批；审批通过前，分身仍按个人 Worker 规则运行。
                </p>
              </div>
            ) : (
              <p className="rounded-lg border border-dashed bg-muted/30 px-3 py-2.5 text-xs text-muted-foreground">
                平台暂未提供托管容器规格。
              </p>
            )
          )}

          {platformPending && (
            <div className="space-y-3 rounded-lg border border-amber-500/25 bg-amber-500/5 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span aria-hidden="true" className="size-2 rounded-full bg-amber-500" />
                  <span className="font-medium text-foreground">待管理员审批</span>
                </div>
                {placement.spec && (
                  <Badge variant="outline" className="border-amber-500/30 bg-amber-500/10 text-amber-800 dark:text-amber-300">
                    {placement.spec.name}
                  </Badge>
                )}
              </div>
              <p className="text-xs text-foreground/90">{placementLimitsLabel(placement)}</p>
              <p className="text-xs leading-5 text-muted-foreground">
                审批通过前，分身仍按个人 Worker 规则运行。
              </p>
              <div className="flex justify-end">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={disabled || release.isPending}
                  onClick={() => release.mutate(undefined)}
                >
                  {release.isPending && <Loader2Icon className="size-3.5 animate-spin" />}
                  {release.isPending ? "撤回中…" : "撤回申请"}
                </Button>
              </div>
            </div>
          )}

          {platformActive && (
            <div className="space-y-3 rounded-lg border border-emerald-500/25 bg-emerald-500/5 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span aria-hidden="true" className="size-2 rounded-full bg-emerald-500" />
                  <span className="font-medium text-foreground">
                    已开通{placement.spec ? ` · ${placement.spec.name}` : ""}
                  </span>
                </div>
                <div className="flex items-center gap-1.5">
                  <Badge variant="secondary" className="text-[11px]">
                    {placement.rootAllowed ? "允许 Root" : "禁止 Root"}
                  </Badge>
                  <Badge variant="outline" className="border-emerald-500/30 bg-emerald-500/10 text-emerald-800 dark:text-emerald-300">
                    运行中
                  </Badge>
                </div>
              </div>

              {placement.workerId && (
                <p className="font-mono text-xs text-muted-foreground">
                  运行节点：{placement.workerId}
                </p>
              )}

              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                {[
                  { label: "CPU", value: placement.cpus !== null ? `${placement.cpus} 核` : "默认" },
                  { label: "内存", value: placement.memoryMib !== null ? formatMemoryMib(placement.memoryMib) : "默认" },
                  { label: "系统盘", value: placement.systemDiskGib !== null ? `${placement.systemDiskGib}G` : "不限" },
                  { label: "数据盘", value: placement.dataDiskGib !== null ? `${placement.dataDiskGib}G` : "不限" },
                ].map(metric => (
                  <div key={metric.label} className="rounded-md border bg-card/80 px-2.5 py-1.5">
                    <div className="text-[11px] text-muted-foreground">{metric.label}</div>
                    <div className="text-xs font-medium text-foreground">{metric.value}</div>
                  </div>
                ))}
              </div>

              {typeof placement.dataDiskUsedBytes === "number" && placement.dataDiskGib !== null && (
                <div className="space-y-1">
                  <div className="flex items-center justify-between text-xs">
                    <span className="text-muted-foreground">数据盘已用</span>
                    <span className="font-mono tabular-nums text-foreground">
                      {formatBytes(placement.dataDiskUsedBytes)} / {placement.dataDiskGib}G
                    </span>
                  </div>
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                    <div
                      className={cn(
                        "h-full rounded-full",
                        ratio(placement.dataDiskUsedBytes, placement.dataDiskGib * 1024 ** 3) >= 90
                          ? "bg-destructive"
                          : ratio(placement.dataDiskUsedBytes, placement.dataDiskGib * 1024 ** 3) >= 75
                            ? "bg-amber-500"
                            : "bg-primary",
                      )}
                      style={{ width: `${ratio(placement.dataDiskUsedBytes, placement.dataDiskGib * 1024 ** 3)}%` }}
                    />
                  </div>
                </div>
              )}

              <p className="text-xs leading-5 text-muted-foreground">
                分身固定在平台托管容器中运行。如需切回我的 Worker，请先释放当前托管容器。
              </p>

              <div className="flex justify-end">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="text-destructive hover:border-destructive/40 hover:bg-destructive/5 hover:text-destructive"
                  disabled={disabled || release.isPending}
                  onClick={() => setConfirmReleaseKind("platform")}
                >
                  释放托管容器
                </Button>
              </div>
            </div>
          )}

          {platformReleasing && (
            <div className="space-y-2 rounded-lg border bg-muted/40 p-3">
              <div className="flex items-center gap-2">
                <Loader2Icon className="size-3.5 animate-spin text-muted-foreground" />
                <span className="font-medium text-foreground">正在释放</span>
              </div>
              <p className="text-xs text-muted-foreground">
                正在等待当前任务结束后清理托管容器中的数据。清理完成后可重新申请；分身当前已恢复使用我的 Worker。
              </p>
            </div>
          )}
        </div>
      )}

      {release.error && (
        <p role="alert" className="text-xs text-destructive">
          操作失败：{release.error.message}
        </p>
      )}

      {/* Release Confirmation Dialog */}
      <AlertDialog
        open={confirmReleaseKind !== null}
        onOpenChange={open => { if (!open && !release.isPending) setConfirmReleaseKind(null); }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {confirmReleaseKind === "platform" ? "释放平台托管容器？" : "释放个人 Worker 配置？"}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {confirmReleaseKind === "platform"
                ? "释放后，托管容器中此分身的文件（HOME、登录状态、安装的软件）将被永久删除，分身将恢复使用我的 Worker 自动调度。此操作不可撤销。"
                : "释放后，此分身将恢复为「我的 Worker · 自动调度 · 默认限额」。"}
            </AlertDialogDescription>
          </AlertDialogHeader>

          {confirmReleaseKind === "account" && (
            <label className="flex items-start gap-2.5 rounded-lg border bg-muted/30 p-3 text-xs">
              <input
                type="checkbox"
                className="mt-0.5"
                checked={purgePersonalData}
                onChange={e => setPurgePersonalData(e.target.checked)}
              />
              <span className="space-y-1">
                <span className="block font-medium text-foreground">
                  同时清理该 Worker 上此 Shadow 的数据
                </span>
                <span className="block text-muted-foreground">
                  默认不清理，文件保留在原处。若勾选，将在后台删除该 Worker 上此分身的 HOME 与容器数据；如有任务正在运行，清理会排队等待任务结束后执行。
                </span>
              </span>
            </label>
          )}

          <AlertDialogFooter>
            <AlertDialogCancel disabled={release.isPending}>取消</AlertDialogCancel>
            <Button
              type="button"
              variant="destructive"
              disabled={release.isPending}
              onClick={() => release.mutate(confirmReleaseKind === "platform" ? true : purgePersonalData)}
            >
              {release.isPending && <Loader2Icon className="size-3.5 animate-spin" />}
              {release.isPending ? "释放中…" : "确认释放"}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}
