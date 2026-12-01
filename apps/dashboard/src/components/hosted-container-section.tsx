import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CheckIcon, CloudIcon, Loader2Icon, LockIcon, ServerIcon } from "lucide-react";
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
import { WorkerRoutingFields, type WorkerRoutingOption } from "@/components/worker-routing-fields";
import { apiFetch } from "@/lib/api/client";
import { cn } from "@/lib/utils";

export interface HostedSpec { id: string; name: string; cpus: number; memoryMib: number; diskGib: number; systemDiskGib?: number; maxInstances?: number | null; status: "active" | "disabled"; availableCount?: number }
export interface HostedInstance {
  id: string; status: "pending" | "active" | "releasing" | "released" | "rejected"; specId: string; workerId: string | null;
  rootAllowed: boolean; spec: HostedSpec;
}
export type ShadowEnvironmentKind = "worker" | "hosted";

export function formatMemoryMib(memoryMib: number): string {
  return memoryMib % 1024 === 0 ? `${memoryMib / 1024}G` : `${memoryMib}M`;
}

export function specLabel(spec: Pick<HostedSpec, "name" | "cpus" | "memoryMib" | "diskGib" | "systemDiskGib">): string {
  const sys = spec.systemDiskGib ? `${spec.systemDiskGib}G 系统盘 + ` : "";
  return `${spec.name} · ${spec.cpus} 核 / ${formatMemoryMib(spec.memoryMib)} 内存 / ${sys}${spec.diskGib}G 数据盘`;
}

export const hostedShadowKey = (agentId: string, shadowId: string) => ["luna", "hosted", agentId, shadowId] as const;
export const hostedSpecsKey = (agentId: string) => ["luna", "hosted", "specs", agentId] as const;

export function useShadowHosted(agentId: string, shadowId: string | undefined) {
  return useQuery({
    queryKey: shadowId ? hostedShadowKey(agentId, shadowId) : hostedSpecsKey(agentId),
    queryFn: ({ signal }) =>
      shadowId
        ? apiFetch<{ instance: HostedInstance | null; specs: HostedSpec[] }>(
            `/agents/${encodeURIComponent(agentId)}/shadows/${encodeURIComponent(shadowId)}/hosted`,
            { signal },
          )
        : apiFetch<{ specs: HostedSpec[] }>(`/agents/${encodeURIComponent(agentId)}/hosted-specs`, { signal }).then(
            (data) => ({ instance: null as HostedInstance | null, specs: data.specs }),
          ),
  });
}

function HostedSpecRadioList({
  specs,
  value,
  disabled,
  onChange,
}: {
  specs: HostedSpec[];
  value: string;
  disabled?: boolean;
  onChange: (specId: string) => void;
}) {
  return (
    <div role="radiogroup" aria-label="托管容器规格" className="grid gap-2">
      {specs.map((spec) => {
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

/**
 * A Shadow's hosted container: request one with a preset spec, follow approval, or release it.
 */
export function HostedContainerSection({
  agentId,
  shadowId,
  disabled,
  embedded = false,
  selectedSpecId: controlledSpecId,
  onSelectSpec,
  deferRequestToForm = false,
  onAfterWithdraw,
}: {
  agentId: string;
  shadowId?: string;
  disabled?: boolean;
  embedded?: boolean;
  selectedSpecId?: string;
  onSelectSpec?: (specId: string) => void;
  deferRequestToForm?: boolean;
  onAfterWithdraw?: () => void;
}) {
  const client = useQueryClient();
  const path = shadowId ? `/agents/${encodeURIComponent(agentId)}/shadows/${encodeURIComponent(shadowId)}/hosted` : "";
  const query = useShadowHosted(agentId, shadowId);
  const [localSpecId, setLocalSpecId] = useState("");
  const [confirmReleaseOpen, setConfirmReleaseOpen] = useState(false);

  const refresh = () => client.invalidateQueries({ queryKey: ["luna", "hosted"] });
  const request = useMutation({
    mutationFn: (id: string) => apiFetch(path, { method: "POST", body: JSON.stringify({ specId: id }) }),
    onSuccess: refresh,
  });
  const release = useMutation({
    mutationFn: () => apiFetch(path, { method: "DELETE" }),
    onSuccess: async () => {
      const wasPending = query.data?.instance?.status === "pending";
      setConfirmReleaseOpen(false);
      await refresh();
      if (wasPending) onAfterWithdraw?.();
    },
  });

  if (query.isPending) {
    return (
      <div className={cn("flex items-center gap-2 text-sm text-muted-foreground", !embedded && "rounded-lg border p-3")}>
        <Loader2Icon className="size-4 animate-spin" />
        <span>正在加载托管容器…</span>
      </div>
    );
  }
  if (query.isError) {
    return (
      <p role="alert" className={cn("text-sm text-destructive", !embedded && "rounded-lg border p-3")}>
        无法加载托管容器。
      </p>
    );
  }

  const { instance, specs } = query.data;
  const specIdValue = controlledSpecId !== undefined ? controlledSpecId : localSpecId;
  const firstAvailable = specs.find((s) => (s.availableCount ?? 1) > 0);
  const effectiveSpecId = specs.some((s) => s.id === specIdValue) ? specIdValue : (firstAvailable?.id ?? specs[0]?.id ?? "");
  const selectedSpec = specs.find((s) => s.id === effectiveSpecId);
  const selectedOutOfStock = typeof selectedSpec?.availableCount === "number" && selectedSpec.availableCount === 0;
  const handleSelectSpec = (id: string) => {
    if (onSelectSpec) onSelectSpec(id);
    else setLocalSpecId(id);
  };
  const error = request.error ?? release.error;

  const content = (
    <div className="space-y-3 text-sm" data-testid="hosted-container-section">
      {!embedded && <h3 className="font-medium">托管容器</h3>}

      {!instance && (specs.length ? (
        <div className="space-y-3">
          <HostedSpecRadioList
            specs={specs}
            value={effectiveSpecId}
            disabled={disabled || request.isPending}
            onChange={handleSelectSpec}
          />
          {selectedOutOfStock && (
            <p className="rounded-md border border-amber-500/25 bg-amber-500/5 px-2.5 py-1.5 text-xs text-amber-800 dark:text-amber-200">
              当前该规格暂无可用余量，仍可提交申请，需等待管理员扩容或释放资源后方可审批通过。
            </p>
          )}
          {deferRequestToForm ? (
            <p className="text-xs leading-5 text-muted-foreground">
              提交后需管理员审批；审批通过前，分身仍按自有 Worker 规则运行。
            </p>
          ) : (
            <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
              <span className="text-[11px] text-muted-foreground">点击后直接提交审批，无需点击底部保存。</span>
              <Button
                type="button"
                size="sm"
                disabled={disabled || !effectiveSpecId || request.isPending || !shadowId}
                onClick={() => request.mutate(effectiveSpecId)}
              >
                {request.isPending && <Loader2Icon className="size-3.5 animate-spin" />}
                {request.isPending ? "提交中…" : "申请托管容器"}
              </Button>
            </div>
          )}
        </div>
      ) : (
        <p className="rounded-lg border border-dashed bg-muted/30 px-3 py-2.5 text-xs text-muted-foreground">
          平台暂未提供托管容器规格。
        </p>
      ))}

      {instance?.status === "pending" && (
        <div className="space-y-3 rounded-lg border border-amber-500/25 bg-amber-500/5 p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span aria-hidden="true" className="size-2 rounded-full bg-amber-500" />
              <span className="font-medium text-foreground">待管理员审批</span>
            </div>
            <Badge variant="outline" className="border-amber-500/30 bg-amber-500/10 text-amber-800 dark:text-amber-300">
              {instance.spec.name}
            </Badge>
          </div>
          <p className="text-xs text-foreground/90">{specLabel(instance.spec)}</p>
          <p className="text-xs leading-5 text-muted-foreground">
            审批通过前，分身仍按自有 Worker 规则运行。
          </p>
          <div className="flex justify-end">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={disabled || release.isPending}
              onClick={() => release.mutate()}
            >
              {release.isPending && <Loader2Icon className="size-3.5 animate-spin" />}
              {release.isPending ? "撤回中…" : "撤回申请"}
            </Button>
          </div>
        </div>
      )}

      {instance?.status === "active" && (
        <div className="space-y-3 rounded-lg border border-emerald-500/25 bg-emerald-500/5 p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span aria-hidden="true" className="size-2 rounded-full bg-emerald-500" />
              <span className="font-medium text-foreground">已开通 · {instance.spec.name}</span>
            </div>
            <div className="flex items-center gap-1.5">
              {instance.rootAllowed && (
                <Badge variant="secondary" className="text-[11px]">允许 Root</Badge>
              )}
              <Badge variant="outline" className="border-emerald-500/30 bg-emerald-500/10 text-emerald-800 dark:text-emerald-300">
                运行中
              </Badge>
            </div>
          </div>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            {[
              { label: "CPU", value: `${instance.spec.cpus} 核` },
              { label: "内存", value: formatMemoryMib(instance.spec.memoryMib) },
              { label: "系统盘", value: `${instance.spec.systemDiskGib ?? 10}G` },
              { label: "数据盘", value: `${instance.spec.diskGib}G` },
            ].map((metric) => (
              <div key={metric.label} className="rounded-md border bg-card/80 px-2.5 py-1.5">
                <div className="text-[11px] text-muted-foreground">{metric.label}</div>
                <div className="text-xs font-medium text-foreground">{metric.value}</div>
              </div>
            ))}
          </div>
          <p className="text-xs leading-5 text-muted-foreground">
            分身固定在托管容器中运行。如需切回自有 Worker，请先释放当前托管容器。
          </p>
          <div className="flex justify-end">
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="text-destructive hover:border-destructive/40 hover:bg-destructive/5 hover:text-destructive"
              disabled={disabled || release.isPending}
              onClick={() => setConfirmReleaseOpen(true)}
            >
              释放托管容器
            </Button>
          </div>
        </div>
      )}

      {instance?.status === "releasing" && (
        <div className="space-y-2 rounded-lg border bg-muted/40 p-3">
          <div className="flex items-center gap-2">
            <Loader2Icon className="size-3.5 animate-spin text-muted-foreground" />
            <span className="font-medium text-foreground">正在释放</span>
          </div>
          <p className="text-xs text-muted-foreground">
            正在等待当前任务结束后清理托管容器中的数据。清理完成后可重新申请；分身当前已恢复使用自有 Worker。
          </p>
        </div>
      )}

      {error && (
        <p role="alert" className="text-xs text-destructive">
          操作失败：{error.message}
        </p>
      )}

      <AlertDialog open={confirmReleaseOpen} onOpenChange={(open) => { if (!release.isPending) setConfirmReleaseOpen(open); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>释放托管容器？</AlertDialogTitle>
            <AlertDialogDescription>
              释放后，托管容器中此分身的文件（HOME、登录状态、安装的软件）将被永久删除，分身将改回自有 Worker 自动分流。此操作不可撤销。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={release.isPending}>取消</AlertDialogCancel>
            <Button
              type="button"
              variant="destructive"
              disabled={release.isPending}
              onClick={() => release.mutate()}
            >
              {release.isPending && <Loader2Icon className="size-3.5 animate-spin" />}
              {release.isPending ? "释放中…" : "确认释放"}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );

  if (embedded) return content;
  return <section className="rounded-lg border p-3">{content}</section>;
}

/** Whether the Shadow currently runs in an active hosted container (routing is fixed then). */
export function useHostedActive(agentId: string, shadowId: string | undefined): boolean {
  const query = useShadowHosted(agentId, shadowId);
  return Boolean(shadowId) && query.data?.instance?.status === "active";
}

/**
 * Mutually exclusive execution environment selector for a Shadow:
 * either own Workers (automatic / bound) or a platform-hosted container.
 */
export function ShadowEnvironmentSection({
  agentId,
  shadowId,
  envKind,
  onEnvKindChange,
  hostedSpecId,
  onHostedSpecChange,
  routingMode,
  boundWorkerId,
  workers,
  workerDisabled,
  hostedDisabled,
  workersError,
  onRoutingModeChange,
  onBoundWorkerChange,
}: {
  agentId: string;
  shadowId?: string;
  envKind: ShadowEnvironmentKind;
  onEnvKindChange: (kind: ShadowEnvironmentKind) => void;
  hostedSpecId: string;
  onHostedSpecChange: (specId: string) => void;
  routingMode: "automatic" | "bound";
  boundWorkerId: string;
  workers: WorkerRoutingOption[];
  workerDisabled: boolean;
  hostedDisabled: boolean;
  workersError?: boolean;
  onRoutingModeChange: (mode: "automatic" | "bound") => void;
  onBoundWorkerChange: (workerId: string) => void;
}) {
  const hosted = useShadowHosted(agentId, shadowId);
  const instance = shadowId ? (hosted.data?.instance ?? null) : null;
  const hostedActive = instance?.status === "active";
  const hostedPending = instance?.status === "pending";
  const hostedReleasing = instance?.status === "releasing";

  const selectedKind: ShadowEnvironmentKind = hostedActive ? "hosted" : envKind;

  return (
    <section className="space-y-3 rounded-xl border bg-card p-3.5" data-testid="shadow-environment-section">
      <div className="flex items-center justify-between gap-2">
        <span className="text-sm font-medium">运行环境</span>
        {hostedActive ? (
          <Badge variant="outline" className="border-emerald-500/30 bg-emerald-500/10 text-[11px] text-emerald-800 dark:text-emerald-300">
            已开通 · {instance.spec.name}
          </Badge>
        ) : hostedPending ? (
          <Badge variant="outline" className="border-amber-500/30 bg-amber-500/10 text-[11px] text-amber-800 dark:text-amber-300">
            待审批 · {instance.spec.name}
          </Badge>
        ) : hostedReleasing ? (
          <Badge variant="secondary" className="text-[11px]">释放中</Badge>
        ) : null}
      </div>

      <div role="radiogroup" aria-label="运行环境" className="grid grid-cols-2 gap-1 rounded-lg bg-muted p-1">
        <button
          type="button"
          role="radio"
          aria-checked={selectedKind === "worker"}
          disabled={hostedActive || workerDisabled}
          title={hostedActive ? "释放托管容器后可切回自有 Worker" : undefined}
          onClick={() => onEnvKindChange("worker")}
          className={cn(
            "inline-flex items-center justify-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-medium transition-all outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:pointer-events-none disabled:opacity-50",
            selectedKind === "worker"
              ? "bg-background text-foreground shadow-xs"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          {hostedActive ? <LockIcon className="size-3.5 shrink-0" /> : <ServerIcon className="size-3.5 shrink-0" />}
          <span>自有 Worker</span>
        </button>
        <button
          type="button"
          role="radio"
          aria-checked={selectedKind === "hosted"}
          disabled={hostedDisabled}
          onClick={() => onEnvKindChange("hosted")}
          className={cn(
            "inline-flex items-center justify-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-medium transition-all outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:pointer-events-none disabled:opacity-50",
            selectedKind === "hosted"
              ? "bg-background text-foreground shadow-xs"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          <CloudIcon className="size-3.5 shrink-0" />
          <span>托管容器</span>
          {(hostedActive || hostedPending || hostedReleasing) && (
            <span
              aria-hidden="true"
              className={cn(
                "size-1.5 shrink-0 rounded-full",
                hostedActive ? "bg-emerald-500" : hostedPending ? "bg-amber-500" : "bg-muted-foreground",
              )}
            />
          )}
        </button>
      </div>

      <div className="pt-0.5">
        {selectedKind === "worker" ? (
          <div className="space-y-3">
            {hostedPending && (
              <div className="flex items-center justify-between gap-2 rounded-lg border border-amber-500/25 bg-amber-500/5 px-3 py-2 text-xs">
                <span className="text-amber-900 dark:text-amber-200">
                  已申请托管容器（待审批），审批通过前仍按下方规则运行。
                </span>
                <button
                  type="button"
                  onClick={() => onEnvKindChange("hosted")}
                  className="shrink-0 font-medium text-foreground underline underline-offset-2 hover:text-primary"
                >
                  查看申请
                </button>
              </div>
            )}
            {hostedReleasing && (
              <p className="rounded-lg border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
                原托管容器正在后台清理数据，分身已恢复按自有 Worker 规则运行。
              </p>
            )}
            <WorkerRoutingFields
              mode={routingMode}
              workerId={boundWorkerId}
              workers={workers}
              disabled={workerDisabled || hostedActive}
              onModeChange={onRoutingModeChange}
              onWorkerChange={onBoundWorkerChange}
              onSwitchToHosted={() => onEnvKindChange("hosted")}
            />
            {workersError && (
              <p role="alert" className="text-xs text-destructive">
                无法加载 Worker，请刷新后重试。
              </p>
            )}
          </div>
        ) : (
          <HostedContainerSection
            agentId={agentId}
            shadowId={shadowId}
            disabled={hostedDisabled}
            embedded
            deferRequestToForm
            selectedSpecId={hostedSpecId}
            onSelectSpec={onHostedSpecChange}
            onAfterWithdraw={() => onEnvKindChange("worker")}
          />
        )}
      </div>
    </section>
  );
}
