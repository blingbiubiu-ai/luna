import {
  AlertTriangleIcon,
  CpuIcon,
  HardDriveIcon,
  Loader2Icon,
  MemoryStickIcon,
  Settings2Icon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  Trash2Icon,
} from "lucide-react";
import { useEffect, useState, type FormEvent, type ReactNode } from "react";

import { UpgradeWorkerDialog } from "@/components/upgrade-worker-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import {
  formatGib,
  IN_PROGRESS_UPGRADE_STATES,
  ratio,
  upgradeStateLabel,
  type WorkerCapacity,
  type WorkerInfo,
  type WorkerReleaseManifest,
} from "@/lib/workers";

function CapacityBar({
  icon,
  label,
  usedText,
  pct,
}: {
  icon: ReactNode;
  label: string;
  usedText: string;
  pct: number;
}) {
  const tone = pct >= 90 ? "bg-destructive" : pct >= 75 ? "bg-amber-500" : "bg-primary";
  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between gap-2 text-xs">
        <span className="inline-flex items-center gap-1.5 text-muted-foreground">
          {icon}
          <span>{label}</span>
        </span>
        <span className="font-mono tabular-nums text-foreground">
          {usedText} <span className="text-muted-foreground">({pct}%)</span>
        </span>
      </div>
      <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
        <div className={cn("h-full rounded-full transition-all", tone)} style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

function IsolationBadge({ label, ok }: { label: string; ok: boolean }) {
  return (
    <Badge
      variant="outline"
      className={cn(
        "gap-1 text-[11px] font-normal",
        ok
          ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-800 dark:text-emerald-300"
          : "border-amber-500/30 bg-amber-500/10 text-amber-800 dark:text-amber-300",
      )}
    >
      {ok ? <ShieldCheckIcon className="size-3" /> : <AlertTriangleIcon className="size-3" />}
      <span>{label}</span>
    </Badge>
  );
}

/**
 * Unified Worker card shared between 「我的 Worker」 and 「平台管理 → 托管容器 → 托管节点」.
 */
export function WorkerCard({
  worker,
  release,
  busy,
  onTogglePaused,
  onEditCapacity,
  onUnbind,
  onUpgradeStarted,
}: {
  worker: WorkerInfo;
  release: WorkerReleaseManifest | undefined;
  busy?: boolean;
  onTogglePaused: (paused: boolean) => void;
  onEditCapacity: () => void;
  onUnbind?: () => void;
  onUpgradeStarted?: () => void;
}) {
  const isPlatform = worker.managerKind === "platform";
  const online = Boolean(worker.connected && !worker.revoked);
  const health = worker.health;
  const latestWorkerVersion = release?.worker.version ?? null;
  const supportsUpgrade = Boolean(worker.capabilities?.includes("worker-upgrade-v1") || health?.capabilities?.includes("worker-upgrade-v1"));
  const upgradeState = worker.upgrade ?? health?.upgrade ?? null;
  const isUpgrading = Boolean(upgradeState && IN_PROGRESS_UPGRADE_STATES.has(upgradeState.state));
  const workerVersion = worker.workerVersion ?? health?.workerVersion ?? null;
  const hasNewWorkerVersion = Boolean(latestWorkerVersion && workerVersion && workerVersion !== latestWorkerVersion);

  const imageVariant = worker.imageVariant ?? health?.imageVariant ?? null;
  const imageRef = worker.imageRef ?? health?.imageRef ?? null;
  const imageDigest = worker.imageDigest ?? health?.imageDigest ?? null;
  const variantKey = imageVariant === "developer" || imageRef?.includes("luna-runner-developer")
    ? "developer"
    : imageVariant === "general" || imageRef?.includes("luna-runner")
      ? "general"
      : undefined;
  const targetImageRelease = variantKey ? release?.images[variantKey] : undefined;
  const targetImageDigest = targetImageRelease?.digest ?? null;
  const hasNewImageVersion = Boolean(
    targetImageDigest
    && imageDigest !== targetImageDigest
    && health?.imageRepoDigest !== targetImageDigest,
  );
  const canUpgrade = online && supportsUpgrade;
  const canUnbind = Boolean(onUnbind && !worker.local);
  const unbindBlocked = worker.activePlacements > 0;

  return (
    <Card className="flex flex-col justify-between" data-testid={`worker-card-${worker.workerId}`}>
      <CardHeader className="pb-3">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <span
                aria-hidden="true"
                className={cn(
                  "size-2.5 shrink-0 rounded-full",
                  worker.revoked
                    ? "bg-destructive"
                    : online
                      ? worker.ready
                        ? "bg-emerald-500"
                        : "bg-amber-500"
                      : "bg-muted-foreground/40",
                )}
              />
              <CardTitle className="truncate font-mono text-sm" title={worker.workerId}>
                {worker.workerId}
              </CardTitle>
              <Badge
                variant="outline"
                className={cn(
                  "h-5 px-1.5 text-[11px]",
                  worker.revoked
                    ? "border-destructive/30 text-destructive"
                    : online
                      ? worker.ready
                        ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                        : "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300"
                      : "text-muted-foreground",
                )}
              >
                {worker.revoked ? "已撤销" : online ? (worker.ready ? "在线" : "未就绪") : "离线"}
              </Badge>
              {worker.local && (
                <Badge variant="secondary" className="h-5 px-1.5 text-[11px]">
                  同机 · 管理员专用
                </Badge>
              )}
              {worker.paused && (
                <Badge variant="outline" className="h-5 border-amber-500/30 bg-amber-500/10 px-1.5 text-[11px] text-amber-700 dark:text-amber-300">
                  已暂停
                </Badge>
              )}
              {worker.draining && !worker.paused && (
                <Badge variant="outline" className="h-5 px-1.5 text-[11px] text-muted-foreground">
                  排空中
                </Badge>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
              <span>{worker.activePlacements} 个预留放置</span>
              {health && typeof health.occupied === "number" && typeof health.capacity === "number" && (
                <>
                  <span>·</span>
                  <span className="tabular-nums">并发 {health.occupied} / {health.capacity}</span>
                </>
              )}
              {workerVersion && (
                <>
                  <span>·</span>
                  <span className="font-mono">v:{workerVersion}</span>
                </>
              )}
              {(hasNewWorkerVersion || hasNewImageVersion) && (
                <Badge className="h-4 bg-amber-500/15 px-1.5 text-[10px] font-medium text-amber-700 hover:bg-amber-500/15 dark:text-amber-300">
                  有更新
                </Badge>
              )}
            </div>

            {imageRef && (
              <p className="truncate font-mono text-[11px] text-muted-foreground" title={imageDigest ?? imageRef}>
                {imageVariant ? `[${imageVariant}] ` : ""}{imageRef}
              </p>
            )}
          </div>

          {!worker.revoked && (
            <div className="flex shrink-0 items-center gap-2">
              <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
                <span>接单</span>
                <Switch
                  size="sm"
                  aria-label={`${worker.workerId} 接受新任务`}
                  checked={!worker.paused}
                  disabled={busy}
                  onCheckedChange={checked => onTogglePaused(!checked)}
                />
              </label>
            </div>
          )}
        </div>
      </CardHeader>

      <CardContent className="space-y-3.5 pt-0">
        {/* Capacity Section */}
        {worker.capacity ? (
          <div className="space-y-2.5 rounded-lg border bg-muted/20 p-3">
            <CapacityBar
              icon={<CpuIcon className="size-3.5" />}
              label="CPU"
              usedText={`${worker.allocated.cpus} / ${worker.capacity.cpus} 核`}
              pct={ratio(worker.allocated.cpus, worker.capacity.cpus)}
            />
            <CapacityBar
              icon={<MemoryStickIcon className="size-3.5" />}
              label="内存"
              usedText={`${formatGib(worker.allocated.memoryMib)} / ${formatGib(worker.capacity.memoryMib)}`}
              pct={ratio(worker.allocated.memoryMib, worker.capacity.memoryMib)}
            />
            <CapacityBar
              icon={<HardDriveIcon className="size-3.5" />}
              label="磁盘"
              usedText={`${worker.allocated.diskGib}G / ${worker.capacity.diskGib}G`}
              pct={ratio(worker.allocated.diskGib, worker.capacity.diskGib)}
            />
          </div>
        ) : isPlatform ? (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-primary/30 bg-primary/5 px-3 py-2.5 text-xs">
            <span className="text-foreground">
              尚未登记可分配容量，登记后即可参与托管容器调度。
            </span>
            <Button type="button" size="sm" disabled={busy} onClick={onEditCapacity}>
              登记容量
            </Button>
          </div>
        ) : (
          <div className="rounded-lg border border-dashed bg-muted/15 px-3 py-2 text-xs text-muted-foreground">
            未登记容量（按需调度，不限制超卖；如需按容量预留核算，可点击「登记容量」）。
          </div>
        )}

        {/* Isolation Capabilities */}
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-1.5">
            {!online ? (
              <Badge variant="outline" className="text-[11px] text-muted-foreground">
                离线，隔离能力未知
              </Badge>
            ) : !worker.isolation ? (
              <Badge
                variant="outline"
                className={cn(
                  "gap-1 text-[11px]",
                  isPlatform
                    ? "border-destructive/40 bg-destructive/5 text-destructive"
                    : "border-amber-500/30 bg-amber-500/10 text-amber-800 dark:text-amber-300",
                )}
              >
                <ShieldAlertIcon className="size-3" />
                {isPlatform ? "未上报隔离能力（请升级 Worker 后再接新放置）" : "未上报隔离能力（旧版本 Worker）"}
              </Badge>
            ) : (
              <>
                <IsolationBadge label="数据盘配额" ok={worker.isolation.dataDiskQuota} />
                <IsolationBadge label="系统盘限制" ok={worker.isolation.systemDiskLimit} />
                <IsolationBadge label="网络隔离" ok={worker.isolation.networkIsolation} />
              </>
            )}
          </div>

          {online && worker.isolation && worker.isolation.reasons.length > 0 && (
            <details className="rounded-md border border-amber-500/25 bg-amber-500/5 px-2.5 py-1.5 text-xs">
              <summary className="cursor-pointer font-medium text-amber-800 dark:text-amber-300">
                查看 {worker.isolation.reasons.length} 项隔离能力说明
              </summary>
              <ul className="mt-1.5 list-disc space-y-0.5 pl-4 text-[11px] text-muted-foreground">
                {worker.isolation.reasons.map(reason => (
                  <li key={reason} className="break-words">{reason}</li>
                ))}
              </ul>
            </details>
          )}

          {health?.error && (
            <p className="break-words text-xs text-destructive">{health.error}</p>
          )}

          {upgradeState && upgradeState.state !== "idle" && (
            <p className={cn("text-xs", upgradeState.state === "failed" ? "text-destructive" : "text-muted-foreground")}>
              {upgradeStateLabel(upgradeState.state)}{upgradeState.message ? `：${upgradeState.message}` : ""}
            </p>
          )}
        </div>

        {/* Footer Actions */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-3">
          <span className="text-[11px] text-muted-foreground tabular-nums">
            {worker.lastHeartbeatAt ? `心跳 ${new Date(worker.lastHeartbeatAt).toLocaleTimeString()}` : "暂无心跳"}
          </span>
          <div className="flex flex-wrap items-center gap-2">
            {canUpgrade && (
              <UpgradeWorkerDialog
                worker={worker}
                release={release}
                hasNewWorkerVersion={hasNewWorkerVersion}
                hasNewImageVersion={hasNewImageVersion}
                isUpgrading={isUpgrading}
                upgradingLabel={upgradeState ? upgradeStateLabel(upgradeState.state) : "升级中…"}
                onSuccess={onUpgradeStarted}
              />
            )}
            <Button type="button" size="sm" variant="outline" disabled={busy} onClick={onEditCapacity}>
              <Settings2Icon className="size-3.5" />
              {worker.capacity ? "编辑容量" : "登记容量"}
            </Button>
            {canUnbind && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="text-destructive hover:border-destructive/40 hover:bg-destructive/5 hover:text-destructive"
                disabled={busy || unbindBlocked}
                title={unbindBlocked ? "该 Worker 上仍有预留放置，请先释放后再解绑" : undefined}
                onClick={onUnbind}
              >
                <Trash2Icon className="size-3.5" />
                解绑
              </Button>
            )}
          </div>
        </div>
      </CardContent>
    </Card>
  );
}

/**
 * Shared dialog to register, edit, or clear (account workers only) a Worker's allocatable capacity.
 */
export function WorkerCapacityDialog({
  worker,
  open,
  onOpenChange,
  busy,
  onSubmit,
}: {
  worker: WorkerInfo | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  busy: boolean;
  onSubmit: (capacity: WorkerCapacity | null) => void;
}) {
  const isRegister = !worker?.capacity;
  const isPlatform = worker?.managerKind === "platform";
  const [form, setForm] = useState({ cpus: "8", memoryGib: "32", diskGib: "500" });

  useEffect(() => {
    if (open && worker) {
      setForm({
        cpus: String(worker.capacity?.cpus ?? 8),
        memoryGib: String(worker.capacity ? Math.round((worker.capacity.memoryMib / 1024) * 10) / 10 : 32),
        diskGib: String(worker.capacity?.diskGib ?? 500),
      });
    }
  }, [open, worker]);

  function handleSubmit(event: FormEvent) {
    event.preventDefault();
    onSubmit({
      cpus: Number(form.cpus),
      memoryMib: Math.round(Number(form.memoryGib) * 1024),
      diskGib: Number(form.diskGib),
    });
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{isRegister ? "登记节点容量" : "编辑节点容量"}</DialogTitle>
          <DialogDescription>
            设置节点 <span className="font-mono text-foreground">{worker?.workerId}</span> 的总可分配上限
            {isPlatform ? "（平台托管节点不允许超卖）。" : "（设置后，指定到此节点的限额放置将按容量核算）。"}
          </DialogDescription>
        </DialogHeader>
        <form className="space-y-4" onSubmit={handleSubmit}>
          {isPlatform && worker?.connected && !worker.isolationReady && (
            <div className="rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-300">
              该节点当前隔离能力未全部就绪（数据盘配额 / 系统盘限制 / 网络隔离），完成登记后仍需满足全部隔离要求才会被选为托管候选。
            </div>
          )}
          {worker && worker.activePlacements > 0 && (
            <div className="rounded-md border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
              当前已预留：CPU {worker.allocated.cpus} 核 · 内存 {formatGib(worker.allocated.memoryMib)} · 磁盘 {worker.allocated.diskGib}G（新上限不能低于已预留值）
            </div>
          )}
          <div className="grid grid-cols-3 gap-3">
            <div className="space-y-1.5">
              <label htmlFor="worker-cap-cpus" className="text-sm font-medium">CPU（核）</label>
              <Input
                id="worker-cap-cpus"
                required
                type="number"
                min="0.5"
                step="0.5"
                value={form.cpus}
                onChange={e => setForm({ ...form, cpus: e.target.value })}
              />
            </div>
            <div className="space-y-1.5">
              <label htmlFor="worker-cap-mem" className="text-sm font-medium">内存（G）</label>
              <Input
                id="worker-cap-mem"
                required
                type="number"
                min="0.5"
                step="0.5"
                value={form.memoryGib}
                onChange={e => setForm({ ...form, memoryGib: e.target.value })}
              />
            </div>
            <div className="space-y-1.5">
              <label htmlFor="worker-cap-disk" className="text-sm font-medium">磁盘（G）</label>
              <Input
                id="worker-cap-disk"
                required
                type="number"
                min="1"
                step="1"
                value={form.diskGib}
                onChange={e => setForm({ ...form, diskGib: e.target.value })}
              />
            </div>
          </div>
          <DialogFooter className="gap-2 sm:justify-between">
            {!isPlatform && worker?.capacity && worker.activePlacements === 0 ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="text-muted-foreground hover:text-destructive"
                disabled={busy}
                onClick={() => onSubmit(null)}
              >
                清除容量登记
              </Button>
            ) : <span />}
            <div className="flex gap-2">
              <Button type="button" variant="outline" disabled={busy} onClick={() => onOpenChange(false)}>
                取消
              </Button>
              <Button type="submit" disabled={busy}>
                {busy && <Loader2Icon className="size-3.5 animate-spin" />}
                {isRegister ? "完成登记" : "保存容量"}
              </Button>
            </div>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
