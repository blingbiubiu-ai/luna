import { SelectField } from "@/components/ui/select-field";
import { cn } from "@/lib/utils";

export type WorkerRoutingStatus = "online" | "paused" | "offline";

export interface WorkerRoutingOption {
  workerId: string;
  label: string;
  status?: WorkerRoutingStatus;
  local?: boolean;
}

const statusDotClass: Record<WorkerRoutingStatus, string> = {
  online: "bg-emerald-500",
  paused: "bg-amber-500",
  offline: "bg-muted-foreground/45",
};

const statusText: Record<WorkerRoutingStatus, string> = {
  online: "在线",
  paused: "暂停接单",
  offline: "离线",
};

function WorkerOptionLabel({ worker }: { worker: WorkerRoutingOption }) {
  if (!worker.status) return <>{worker.label}</>;
  return (
    <span className="inline-flex min-w-0 items-center gap-2">
      <span
        aria-hidden="true"
        className={cn("size-2 shrink-0 rounded-full", statusDotClass[worker.status])}
      />
      <span className="min-w-0 truncate">{worker.workerId}</span>
      {worker.local && (
        <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">
          同机
        </span>
      )}
      <span
        className={cn(
          "shrink-0 text-xs",
          worker.status === "online"
            ? "text-emerald-700 dark:text-emerald-400"
            : worker.status === "paused"
              ? "text-amber-700 dark:text-amber-400"
              : "text-muted-foreground",
        )}
      >
        {statusText[worker.status]}
      </span>
    </span>
  );
}

export function WorkerRoutingFields({
  mode,
  workerId,
  workers,
  disabled,
  onModeChange,
  onWorkerChange,
  onSwitchToHosted,
}: {
  mode: "automatic" | "bound";
  workerId: string;
  workers: WorkerRoutingOption[];
  disabled: boolean;
  onModeChange: (mode: "automatic" | "bound") => void;
  onWorkerChange: (workerId: string) => void;
  onSwitchToHosted?: () => void;
}) {
  const selectedWorker = workers.find((w) => w.workerId === workerId);
  const onlineCount = workers.filter((w) => w.status === "online").length;
  const hasStatusMetadata = workers.some((w) => w.status !== undefined);

  return (
    <fieldset disabled={disabled} className="space-y-3">
      <div className="space-y-2">
        <span className="block text-xs font-medium text-muted-foreground">
          Worker 分流规则
        </span>
        <div
          role="radiogroup"
          aria-label="Worker 分流规则"
          className="grid grid-cols-2 gap-1.5 rounded-lg bg-muted/70 p-1"
        >
          {(
            [
              { value: "automatic", label: "自动分流", desc: "按负载自动分配" },
              { value: "bound", label: "绑定 Worker", desc: "固定到指定节点" },
            ] as const
          ).map((option) => {
            const active = mode === option.value;
            return (
              <button
                key={option.value}
                type="button"
                role="radio"
                aria-checked={active}
                disabled={disabled}
                onClick={() => onModeChange(option.value)}
                className={cn(
                  "rounded-md px-2.5 py-2 text-left transition-all outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:pointer-events-none disabled:opacity-50",
                  active
                    ? "bg-card text-foreground shadow-xs ring-1 ring-border"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                <div className="text-[13px] font-medium leading-tight">
                  {option.label}
                </div>
                <div className="mt-0.5 text-[11px] leading-tight text-muted-foreground">
                  {option.desc}
                </div>
              </button>
            );
          })}
        </div>
      </div>

      {mode === "bound" && (
        <div className="space-y-2">
          <label className="block space-y-1.5 text-sm">
            <span className="text-xs font-medium text-muted-foreground">
              绑定 Worker
            </span>
            <SelectField
              aria-label="绑定 Worker"
              required
              value={workerId}
              disabled={disabled}
              fullWidth
              onValueChange={onWorkerChange}
              options={[
                {
                  value: "",
                  label:
                    workers.length > 0
                      ? "选择已分配给此 Agent 的 Worker"
                      : "暂无可用 Worker",
                },
                ...(workerId && !selectedWorker
                  ? [
                      {
                        value: workerId,
                        label: `${workerId} · 已不可用，请重新选择`,
                        textLabel: `${workerId} · 已不可用，请重新选择`,
                      },
                    ]
                  : []),
                ...workers.map((w) => ({
                  value: w.workerId,
                  label: <WorkerOptionLabel worker={w} />,
                  textLabel: w.label,
                })),
              ]}
            />
          </label>
          {selectedWorker?.status === "paused" && (
            <p className="rounded-md bg-amber-500/10 px-2.5 py-1.5 text-xs text-amber-800 dark:text-amber-300">
              该节点已暂停接单，恢复接单前不会执行新任务。
            </p>
          )}
          {selectedWorker?.status === "offline" && (
            <p className="rounded-md bg-amber-500/10 px-2.5 py-1.5 text-xs text-amber-800 dark:text-amber-300">
              该节点当前离线，下一次执行不会自动切换到其他节点。
            </p>
          )}
        </div>
      )}

      {!disabled && workers.length === 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-dashed bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
          <span>当前账号尚未绑定自有 Worker，可前往「Workers」页绑定。</span>
          {onSwitchToHosted && (
            <button
              type="button"
              onClick={onSwitchToHosted}
              className="font-medium text-foreground underline underline-offset-2 hover:text-primary"
            >
              改用托管容器
            </button>
          )}
        </div>
      )}

      {mode === "automatic" && !disabled && workers.length > 0 && hasStatusMetadata && (
        <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <span
            aria-hidden="true"
            className={cn(
              "size-2 shrink-0 rounded-full",
              onlineCount > 0 ? "bg-emerald-500" : "bg-amber-500",
            )}
          />
          {onlineCount > 0
            ? `当前有 ${onlineCount} / ${workers.length} 个自有 Worker 在线`
            : `共 ${workers.length} 个自有 Worker，目前均未在线`}
        </p>
      )}

      <p className="text-xs leading-5 text-muted-foreground">
        {mode === "automatic"
          ? "按节点可用性和负载自动分配，优先使用此分身已有的 Worker。"
          : "所有会话和任务在下一次执行时使用绑定节点。切换节点会重建上下文，不搬迁原运行目录；节点离线或暂停接单时不会自动分流。"}
      </p>
    </fieldset>
  );
}
