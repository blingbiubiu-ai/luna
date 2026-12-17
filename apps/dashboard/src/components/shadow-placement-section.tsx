import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangleIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  CloudIcon,
  Loader2Icon,
  LockIcon,
  ServerIcon,
} from "lucide-react";
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";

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
  type CustomLimitsInput,
  type DiskLimitIneffective,
  type PlacementInfo,
  type ShadowPlacementResponse,
  type WorkerInfo,
  type WorkerManagerKind,
  type WorkerSpec,
} from "@/lib/workers";

export type PersonalLimitMode = "default" | "custom";

export interface ShadowPlacementDraft {
  manager: WorkerManagerKind;
  routingMode: "automatic" | "bound";
  workerId: string;
  limitMode: PersonalLimitMode;
  customCpus: string;
  customMemoryGib: string;
  customDataDiskGib: string;
  customSystemDiskGib: string;
  platformSpecId: string;
}

const PERSONAL_LIMIT_PRESETS = [
  { label: "2核 4G", cpus: "2", memoryGib: "4" },
  { label: "4核 8G", cpus: "4", memoryGib: "8" },
  { label: "8核 16G", cpus: "8", memoryGib: "16" },
  { label: "8核 32G", cpus: "8", memoryGib: "32" },
] as const;

export function defaultPlacementDraft(specs: WorkerSpec[] = []): ShadowPlacementDraft {
  const firstAvailable = specs.find(s => (s.availableCount ?? 1) > 0) ?? specs[0];
  return {
    manager: "account",
    routingMode: "automatic",
    workerId: "",
    limitMode: "default",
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
  if ((placement.managerKind === "account" || placement.managerKind === "team") && placement.status === "active") {
    const hasResolvedLimits = placement.cpus !== null && placement.memoryMib !== null;
    const matchedSpec = !hasResolvedLimits
      ? (placement.spec ?? (placement.specId ? specs.find(s => s.id === placement.specId) : undefined))
      : undefined;
    const effectiveCpus = placement.cpus ?? matchedSpec?.cpus ?? null;
    const effectiveMemoryMib = placement.memoryMib ?? matchedSpec?.memoryMib ?? null;
    const effectiveDataDiskGib = hasResolvedLimits ? placement.dataDiskGib : (placement.dataDiskGib ?? matchedSpec?.diskGib ?? null);
    const effectiveSystemDiskGib = hasResolvedLimits
      ? placement.systemDiskGib
      : (placement.systemDiskGib ?? (matchedSpec?.systemDiskGib ? matchedSpec.systemDiskGib : null));
    const hasCustom = Boolean(placement.specId) || (effectiveCpus !== null && effectiveMemoryMib !== null);
    return {
      ...base,
      manager: "account",
      routingMode: placement.workerId ? "bound" : "automatic",
      workerId: placement.workerId ?? "",
      limitMode: hasCustom ? "custom" : "default",
      customCpus: effectiveCpus !== null ? String(effectiveCpus) : base.customCpus,
      customMemoryGib: effectiveMemoryMib !== null ? String(Math.round((effectiveMemoryMib / 1024) * 10) / 10) : base.customMemoryGib,
      customDataDiskGib: effectiveDataDiskGib !== null ? String(effectiveDataDiskGib) : "",
      customSystemDiskGib: effectiveSystemDiskGib !== null ? String(effectiveSystemDiskGib) : "",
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
  if (draft.limitMode === "custom") {
    if (!parseCustomLimits(draft)) return false;
  }
  return true;
}

/**
 * The request for a draft. The draft's "account" side means the Agent's own Workers: the owner's
 * for a personal Agent, the team's (`ownManager = "team"`) for a team Agent.
 */
export function buildPlacementPayload(draft: ShadowPlacementDraft, ownManager: "account" | "team" = "account"): {
  manager: WorkerManagerKind;
  workerId?: string | null;
  specId?: string | null;
  limits?: CustomLimitsInput | null;
} {
  if (draft.manager === "platform") {
    return { manager: "platform", specId: draft.platformSpecId };
  }
  const workerId = draft.routingMode === "bound" ? draft.workerId : null;
  if (draft.limitMode === "custom") {
    const limits = parseCustomLimits(draft);
    return { manager: ownManager, workerId, ...(limits ? { limits } : {}) };
  }
  return { manager: ownManager, workerId, specId: null, limits: null };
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
    || (draft.limitMode === "custom" && (
      draft.customCpus !== initial.customCpus
      || draft.customMemoryGib !== initial.customMemoryGib
      || draft.customDataDiskGib !== initial.customDataDiskGib
      || draft.customSystemDiskGib !== initial.customSystemDiskGib
    ))
  );
}

export function useShadowPlacement(agentId: string, shadowId: string | undefined, teamId?: string | null) {
  return useQuery<ShadowPlacementResponse>({
    queryKey: shadowId ? shadowPlacementQueryKey(agentId, shadowId) : ["luna", "shadow-placement", agentId, "new"],
    queryFn: async ({ signal }) => {
      if (shadowId) {
        return getShadowPlacement(agentId, shadowId, signal);
      }
      const [workersRes, specsRes] = await Promise.all([
        teamId ? listWorkers("team", signal, teamId) : listWorkers("account", signal),
        listWorkerSpecs(false, signal),
      ]);
      return {
        placement: null,
        workerManager: teamId ? "team" as const : "account" as const,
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

function RadioIndicator({ selected }: { selected: boolean }) {
  return (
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
  );
}

function customLimitsSummary(draft: ShadowPlacementDraft): string {
  const parts = [
    `${draft.customCpus.trim() || "—"} 核`,
    `${draft.customMemoryGib.trim() || "—"}G`,
  ];
  if (draft.customDataDiskGib.trim() !== "") parts.push(`${draft.customDataDiskGib.trim()}G 数据盘`);
  if (draft.customSystemDiskGib.trim() !== "") parts.push(`${draft.customSystemDiskGib.trim()}G 系统盘`);
  return parts.join(" / ");
}

function computeLiveDiskLimitIneffective(
  draft: ShadowPlacementDraft,
  selectedWorker: WorkerInfo | undefined,
): DiskLimitIneffective | null {
  if (draft.manager !== "account" || draft.limitMode !== "custom") return null;
  const hasDataDisk = draft.customDataDiskGib.trim() !== "";
  const hasSystemDisk = draft.customSystemDiskGib.trim() !== "";
  if (!hasDataDisk && !hasSystemDisk) return null;
  const iso = selectedWorker?.isolation;
  if (!iso) return null;
  const dataDisk = hasDataDisk && iso.dataDiskQuota === false;
  const systemDisk = hasSystemDisk && iso.systemDiskLimit === false;
  if (!dataDisk && !systemDisk) return null;
  return {
    dataDisk,
    systemDisk,
    reasons: iso.reasons.length > 0 ? iso.reasons : ["当前所选 Worker 不支持该磁盘配额限制"],
  };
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
            <RadioIndicator selected={selected} />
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

export function ReleaseConfirmationBody({
  kind,
  purgePersonalData,
  onPurgeChange,
  pending,
  cancelAction,
  onConfirm,
}: {
  kind: "account" | "platform";
  purgePersonalData: boolean;
  onPurgeChange: (next: boolean) => void;
  pending?: boolean;
  cancelAction?: ReactNode;
  onConfirm: (purge: boolean) => void;
}) {
  const own = useContext(OwnWorkersLabel);
  return (
    <>
      <AlertDialogHeader>
        <AlertDialogTitle>
          {kind === "platform" ? "释放平台托管容器？" : `释放${own}配置？`}
        </AlertDialogTitle>
        <AlertDialogDescription>
          {kind === "platform"
            ? `释放后，托管容器中此分身的文件（HOME、登录状态、安装的软件）将被永久删除，分身将恢复使用${own}自动调度。此操作不可撤销。`
            : `释放后，此分身将恢复为「${own} · 自动调度 · 默认限额」。`}
        </AlertDialogDescription>
      </AlertDialogHeader>

      {kind === "account" && (
        <label className="flex items-start gap-2.5 rounded-lg border bg-muted/30 p-3 text-xs">
          <input
            type="checkbox"
            className="mt-0.5"
            checked={purgePersonalData}
            onChange={e => onPurgeChange(e.target.checked)}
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
        {cancelAction}
        <Button
          type="button"
          variant="destructive"
          disabled={pending}
          onClick={() => onConfirm(kind === "platform" ? true : purgePersonalData)}
        >
          {pending && <Loader2Icon className="size-3.5 animate-spin" />}
          {pending ? "释放中…" : "确认释放"}
        </Button>
      </AlertDialogFooter>
    </>
  );
}

/**
 * Unified Shadow 「运行位置」 section inside the Shadow editor.
 * Three-part structure:
 * 1. Live Status Summary bar
 * 2. Source Dual Cards (我的 Worker vs 平台托管)
 * 3. Dynamic Config Area
 */
interface ShadowPlacementSectionProps {
  agentId: string;
  shadowId?: string;
  /** Set for a team Agent: its own Workers are the team's. */
  teamId?: string | null;
  draft: ShadowPlacementDraft;
  onChange: (next: ShadowPlacementDraft) => void;
  disabled?: boolean;
  onPlacementChanged?: (next: PlacementInfo | null) => void;
}

/** Names the Agent's own Workers: the owner's ("我的 Worker") or, for a team Agent, the team's. */
const OwnWorkersLabel = createContext("我的 Worker");

export function ShadowPlacementSection(props: ShadowPlacementSectionProps) {
  const query = useShadowPlacement(props.agentId, props.shadowId, props.teamId);
  const team = Boolean(props.teamId) || query.data?.workerManager === "team";
  return (
    <OwnWorkersLabel.Provider value={team ? "团队节点" : "我的 Worker"}>
      <ShadowPlacementSectionBody {...props} />
    </OwnWorkersLabel.Provider>
  );
}

function ShadowPlacementSectionBody({
  agentId,
  shadowId,
  teamId,
  draft,
  onChange,
  disabled,
  onPlacementChanged,
}: ShadowPlacementSectionProps) {
  const client = useQueryClient();
  const own = useContext(OwnWorkersLabel);
  const query = useShadowPlacement(agentId, shadowId, teamId);
  const [confirmReleaseKind, setConfirmReleaseKind] = useState<"account" | "platform" | null>(null);
  const [purgePersonalData, setPurgePersonalData] = useState(false);
  const [userToggledLimits, setUserToggledLimits] = useState<boolean | null>(null);

  useEffect(() => {
    setUserToggledLimits(null);
  }, [shadowId]);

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
      <div className="space-y-2" data-testid="shadow-placement-section">
        <span className="block text-sm font-medium text-foreground">设置容器</span>
        <section className="flex items-center gap-2 rounded-xl border bg-card p-3.5 text-sm text-muted-foreground">
          <Loader2Icon className="size-4 animate-spin" />
          <span>正在加载容器设置…</span>
        </section>
      </div>
    );
  }

  if (query.isError) {
    return (
      <div className="space-y-2" data-testid="shadow-placement-section">
        <span className="block text-sm font-medium text-foreground">设置容器</span>
        <section className="rounded-xl border bg-card p-3.5 text-sm text-destructive">
          <p role="alert">无法加载容器设置，请刷新后重试。</p>
        </section>
      </div>
    );
  }

  const { placement, workers, specs, diskLimitIneffective } = query.data;
  const platformActive = placement?.managerKind === "platform" && placement.status === "active";
  const platformPending = placement?.managerKind === "platform" && placement.status === "pending";
  const platformReleasing = placement?.managerKind === "platform" && placement.status === "releasing";
  const personalActive = (placement?.managerKind === "account" || placement?.managerKind === "team") && placement.status === "active";
  const personalReleasing = (placement?.managerKind === "account" || placement?.managerKind === "team") && placement.status === "releasing";

  const selectedManager: WorkerManagerKind = platformActive ? "platform" : draft.manager;
  const effectivePlatformSpecId = specs.some(s => s.id === draft.platformSpecId)
    ? draft.platformSpecId
    : ((specs.find(s => (s.availableCount ?? 1) > 0) ?? specs[0])?.id ?? "");
  const selectedPlatformSpec = specs.find(s => s.id === effectivePlatformSpecId);
  const selectedPlatformOutOfStock = typeof selectedPlatformSpec?.availableCount === "number" && selectedPlatformSpec.availableCount === 0;
  const availableSpecsCount = specs.filter(s => (s.availableCount ?? 1) > 0).length;

  const selectedWorker = workers.find(w => w.workerId === draft.workerId);
  const onlineWorkersCount = workers.filter(w => workerStatusOf(w) === "online").length;
  const isLimitsOpen = userToggledLimits ?? (draft.limitMode === "custom");

  const liveDiskLimitIneffective = computeLiveDiskLimitIneffective(
    draft,
    draft.routingMode === "bound" ? selectedWorker : undefined,
  );
  const effectiveDiskNotice = liveDiskLimitIneffective ?? diskLimitIneffective;

  const switchingBoundWorker = Boolean(
    personalActive
    && placement.workerId
    && draft.routingMode === "bound"
    && draft.workerId
    && draft.workerId !== placement.workerId,
  );

  return (
    <div className="space-y-2" data-testid="shadow-placement-section">
      <span className="block text-sm font-medium text-foreground">设置容器</span>
      <section className="overflow-hidden rounded-xl border bg-card">
        {/* Part 1: Live Status Summary bar */}
        <div
          className="flex flex-wrap items-center justify-between gap-2 border-b bg-muted/50 px-3.5 py-2.5 text-xs"
          data-testid="placement-live-status"
        >
          {platformActive ? (
            <>
              <span className="inline-flex min-w-0 items-center gap-2 font-medium text-foreground">
                <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-emerald-500" />
                <span className="truncate">
                  当前运行：平台托管 · {placement.spec?.name ?? "已开通"}
                  {placement.workerId ? ` · ${placement.workerId}` : ""}
                </span>
              </span>
              <Badge variant="outline" className="h-5 border-emerald-500/30 bg-emerald-500/10 px-1.5 text-[11px] font-normal text-emerald-700 dark:text-emerald-300">
                运行中
              </Badge>
            </>
          ) : platformPending ? (
            <>
              <span className="inline-flex min-w-0 items-center gap-2 font-medium text-amber-900 dark:text-amber-200">
                <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-amber-500" />
                <span className="truncate">
                  平台托管审批中{placement.spec ? ` · ${placement.spec.name}` : ""}
                </span>
              </span>
              {shadowId && (
                <button
                  type="button"
                  disabled={disabled || release.isPending}
                  onClick={() => release.mutate(undefined)}
                  className="shrink-0 font-medium text-foreground underline underline-offset-2 hover:text-primary disabled:opacity-50"
                >
                  {release.isPending ? "撤回中…" : "撤回申请"}
                </button>
              )}
            </>
          ) : platformReleasing ? (
            <>
              <span className="inline-flex min-w-0 items-center gap-2 font-medium text-foreground">
                <Loader2Icon className="size-3.5 shrink-0 animate-spin text-muted-foreground" />
                <span>原托管容器释放中</span>
              </span>
              <span className="text-[11px] text-muted-foreground">当前已恢复{own}</span>
            </>
          ) : personalReleasing ? (
            <>
              <span className="inline-flex min-w-0 items-center gap-2 font-medium text-foreground">
                <Loader2Icon className="size-3.5 shrink-0 animate-spin text-muted-foreground" />
                <span>原个人容器释放中</span>
              </span>
              <span className="text-[11px] text-muted-foreground">不影响配置调整</span>
            </>
          ) : personalActive ? (
            <>
              <span className="inline-flex min-w-0 items-center gap-2 font-medium text-foreground">
                <span
                  aria-hidden="true"
                  className={cn(
                    "size-2 shrink-0 rounded-full",
                    onlineWorkersCount > 0 ? "bg-emerald-500" : "bg-muted-foreground/45",
                  )}
                />
                <span className="truncate">
                  当前运行：{own} · {placement.workerId ?? "自动调度"}
                </span>
              </span>
              <span className="shrink-0 text-[11px] text-muted-foreground">
                {placementLimitsLabel(placement)}
              </span>
            </>
          ) : (
            <>
              <span className="inline-flex min-w-0 items-center gap-2 font-medium text-foreground">
                <span
                  aria-hidden="true"
                  className={cn(
                    "size-2 shrink-0 rounded-full",
                    onlineWorkersCount > 0 ? "bg-emerald-500" : "bg-muted-foreground/45",
                  )}
                />
                <span className="truncate">当前运行：{own} · 自动调度</span>
              </span>
              <span className="shrink-0 text-[11px] text-muted-foreground">默认限额</span>
            </>
          )}
        </div>

        <div className="space-y-3.5 p-3.5">
          {/* Part 2: Source Dual Cards */}
          <div role="radiogroup" aria-label="设置容器" className="grid grid-cols-2 gap-2.5">
            <button
              type="button"
              role="radio"
              aria-checked={selectedManager === "account"}
              disabled={disabled || platformActive}
              title={platformActive ? `释放平台托管容器后可切回${own}` : undefined}
              onClick={() => onChange({ ...draft, manager: "account" })}
              className={cn(
                "flex flex-col justify-between gap-2 rounded-lg border px-3 py-2.5 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:pointer-events-none disabled:opacity-60",
                selectedManager === "account"
                  ? "border-foreground/40 bg-accent/60 shadow-2xs"
                  : "border-border bg-card hover:bg-accent/30",
              )}
            >
              <div className="flex w-full items-center justify-between gap-2">
                <span className="inline-flex min-w-0 items-center gap-1.5 text-[13px] font-medium text-foreground">
                  {platformActive ? <LockIcon className="size-3.5 shrink-0 text-muted-foreground" /> : <ServerIcon className="size-3.5 shrink-0 text-muted-foreground" />}
                  <span className="truncate">{own}</span>
                </span>
                <RadioIndicator selected={selectedManager === "account"} />
              </div>
              <div className="space-y-1">
                <div>
                  {workers.length === 0 ? (
                    <Badge variant="secondary" className="h-5 px-1.5 text-[11px] font-normal">
                      未绑定
                    </Badge>
                  ) : onlineWorkersCount > 0 ? (
                    <Badge variant="outline" className="h-5 border-emerald-500/30 bg-emerald-500/10 px-1.5 text-[11px] font-normal text-emerald-700 tabular-nums dark:text-emerald-300">
                      {onlineWorkersCount}/{workers.length} 在线
                    </Badge>
                  ) : (
                    <Badge variant="outline" className="h-5 border-amber-500/30 bg-amber-500/10 px-1.5 text-[11px] font-normal text-amber-700 tabular-nums dark:text-amber-300">
                      0/{workers.length} 在线
                    </Badge>
                  )}
                </div>
                <p className="text-[11px] leading-4 text-muted-foreground">
                  {platformActive ? "释放托管容器后可切换" : "自有节点 · 即时生效 · 释放保留文件"}
                </p>
              </div>
            </button>

            <button
              type="button"
              role="radio"
              aria-checked={selectedManager === "platform"}
              disabled={disabled}
              onClick={() => onChange({ ...draft, manager: "platform", platformSpecId: effectivePlatformSpecId })}
              className={cn(
                "flex flex-col justify-between gap-2 rounded-lg border px-3 py-2.5 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:pointer-events-none disabled:opacity-60",
                selectedManager === "platform"
                  ? "border-foreground/40 bg-accent/60 shadow-2xs"
                  : "border-border bg-card hover:bg-accent/30",
              )}
            >
              <div className="flex w-full items-center justify-between gap-2">
                <span className="inline-flex min-w-0 items-center gap-1.5 text-[13px] font-medium text-foreground">
                  <CloudIcon className="size-3.5 shrink-0 text-muted-foreground" />
                  <span className="truncate">平台托管</span>
                </span>
                <RadioIndicator selected={selectedManager === "platform"} />
              </div>
              <div className="space-y-1">
                <div>
                  {platformActive ? (
                    <Badge variant="outline" className="h-5 border-emerald-500/30 bg-emerald-500/10 px-1.5 text-[11px] font-normal text-emerald-700 dark:text-emerald-300">
                      已开通
                    </Badge>
                  ) : platformPending ? (
                    <Badge variant="outline" className="h-5 border-amber-500/30 bg-amber-500/10 px-1.5 text-[11px] font-normal text-amber-700 dark:text-amber-300">
                      审批中
                    </Badge>
                  ) : platformReleasing ? (
                    <Badge variant="secondary" className="h-5 px-1.5 text-[11px] font-normal">
                      释放中
                    </Badge>
                  ) : availableSpecsCount > 0 ? (
                    <Badge variant="outline" className="h-5 border-emerald-500/30 bg-emerald-500/10 px-1.5 text-[11px] font-normal text-emerald-700 tabular-nums dark:text-emerald-300">
                      {availableSpecsCount} 档可用
                    </Badge>
                  ) : (
                    <Badge variant="outline" className="h-5 border-amber-500/30 bg-amber-500/10 px-1.5 text-[11px] font-normal text-amber-700 dark:text-amber-300">
                      暂无余量
                    </Badge>
                  )}
                </div>
                <p className="text-[11px] leading-4 text-muted-foreground">
                  平台算力 · 需审批 · 独享配额
                </p>
              </div>
            </button>
          </div>

          {/* Part 3: Dynamic Config Area */}
          {selectedManager === "account" ? (
            /* Mode 1: 我的 Worker */
            <fieldset disabled={disabled || platformActive} className="space-y-3">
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

              {/* Compact 节点分配 block */}
              <div className="space-y-2 rounded-lg border bg-muted/20 p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-medium text-foreground">节点分配</span>
                  <div
                    role="radiogroup"
                    aria-label="节点分配"
                    className="inline-flex rounded-md bg-muted p-0.5 text-xs"
                  >
                    {(
                      [
                        { value: "automatic", label: "自动调度" },
                        { value: "bound", label: "指定节点" },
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
                            "rounded px-2.5 py-1 text-[11px] font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:pointer-events-none disabled:opacity-50",
                            active
                              ? "bg-background text-foreground shadow-2xs"
                              : "text-muted-foreground hover:text-foreground",
                          )}
                        >
                          {option.label}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {draft.routingMode === "bound" ? (
                  <div className="space-y-2 pt-0.5">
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
                    {switchingBoundWorker && (
                      <p className="rounded-md bg-muted px-2.5 py-1.5 text-xs text-muted-foreground">
                        切换节点不会自动迁移原节点上的文件，新节点将使用独立工作目录。
                      </p>
                    )}
                  </div>
                ) : workers.length === 0 ? (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-dashed bg-background/60 px-2.5 py-2 text-xs text-muted-foreground">
                    <span>当前账号尚未绑定个人 Worker，可前往「Workers」页绑定。</span>
                    <button
                      type="button"
                      onClick={() => onChange({ ...draft, manager: "platform", platformSpecId: effectivePlatformSpecId })}
                      className="font-medium text-foreground underline underline-offset-2 hover:text-primary"
                    >
                      改用平台托管
                    </button>
                  </div>
                ) : (
                  <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
                    <span
                      aria-hidden="true"
                      className={cn("size-2 shrink-0 rounded-full", onlineWorkersCount > 0 ? "bg-emerald-500" : "bg-amber-500")}
                    />
                    {onlineWorkersCount > 0
                      ? `按可用性与负载自动分配，当前 ${onlineWorkersCount}/${workers.length} 个个人 Worker 在线`
                      : `共 ${workers.length} 个个人 Worker，目前均未在线`}
                  </p>
                )}
              </div>

              {/* Collapsible 资源限额 block */}
              <div className="overflow-hidden rounded-lg border bg-muted/20" data-testid="personal-limits-collapsible">
                <div className="flex items-center justify-between gap-2 px-3 py-2.5">
                  <span className="min-w-0 truncate text-xs text-foreground">
                    {draft.limitMode === "default"
                      ? "资源限额 · 默认（不单独限制配额）"
                      : `资源限额 · 自定义（${customLimitsSummary(draft)}）`}
                  </span>
                  <button
                    type="button"
                    aria-expanded={isLimitsOpen}
                    onClick={() => setUserToggledLimits(!isLimitsOpen)}
                    className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                  >
                    <span>{isLimitsOpen ? "收起" : "调整"}</span>
                    {isLimitsOpen ? <ChevronUpIcon className="size-3.5" /> : <ChevronDownIcon className="size-3.5" />}
                  </button>
                </div>

                {isLimitsOpen && (
                  <div className="space-y-3 border-t bg-card/60 px-3 py-3">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs text-muted-foreground">限额模式</span>
                      <div role="radiogroup" aria-label="资源限额模式" className="inline-flex rounded-md bg-muted p-0.5 text-[11px]">
                        {(
                          [
                            { value: "default", label: "默认" },
                            { value: "custom", label: "自定义" },
                          ] as const
                        ).map(opt => (
                          <button
                            key={opt.value}
                            type="button"
                            role="radio"
                            aria-checked={draft.limitMode === opt.value}
                            disabled={disabled || platformActive}
                            onClick={() => onChange({ ...draft, limitMode: opt.value })}
                            className={cn(
                              "rounded px-2.5 py-1 font-medium transition-colors disabled:opacity-40",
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

                    {draft.limitMode === "default" ? (
                      <p className="text-xs text-muted-foreground">
                        使用 Worker 默认资源配置，不单独限制此分身的配额。
                      </p>
                    ) : (
                      <div className="space-y-2.5">
                        {/* Quick-fill preset chips */}
                        <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="快捷配额预设">
                          {PERSONAL_LIMIT_PRESETS.map(preset => {
                            const matched = draft.customCpus.trim() === preset.cpus && draft.customMemoryGib.trim() === preset.memoryGib;
                            return (
                              <button
                                key={preset.label}
                                type="button"
                                disabled={disabled || platformActive}
                                onClick={() => onChange({
                                  ...draft,
                                  customCpus: preset.cpus,
                                  customMemoryGib: preset.memoryGib,
                                })}
                                className={cn(
                                  "rounded-md border px-2 py-1 text-[11px] font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:pointer-events-none disabled:opacity-50",
                                  matched
                                    ? "border-foreground/40 bg-accent/60 text-foreground shadow-2xs"
                                    : "border-border bg-card text-muted-foreground hover:bg-accent/30 hover:text-foreground",
                                )}
                              >
                                {preset.label}
                              </button>
                            );
                          })}
                        </div>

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
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* Live client-side & server-reported disk limit ineffective notice */}
              {effectiveDiskNotice && <DiskLimitIneffectiveNotice notice={effectiveDiskNotice} />}

              {/* Active personal placement release action */}
              {personalActive && shadowId && (
                <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-3">
                  <span className="text-xs text-muted-foreground">
                    恢复为「自动调度 · 默认限额」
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
            <div className="space-y-3 text-sm">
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
                    分身固定在平台托管容器中运行。如需切回{own}，请先释放当前托管容器。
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
                    正在等待当前任务结束后清理托管容器中的数据。清理完成后可重新申请；分身当前已恢复使用{own}。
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
        </div>
      </section>

      {/* Release Confirmation Dialog */}
      <AlertDialog
        open={confirmReleaseKind !== null}
        onOpenChange={open => { if (!open && !release.isPending) setConfirmReleaseKind(null); }}
      >
        <AlertDialogContent>
          {confirmReleaseKind && (
            <ReleaseConfirmationBody
              kind={confirmReleaseKind}
              purgePersonalData={purgePersonalData}
              onPurgeChange={setPurgePersonalData}
              pending={release.isPending}
              cancelAction={<AlertDialogCancel disabled={release.isPending}>取消</AlertDialogCancel>}
              onConfirm={purge => release.mutate(purge)}
            />
          )}
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
