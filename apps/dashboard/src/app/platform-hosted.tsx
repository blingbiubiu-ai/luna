import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangleIcon,
  CheckCircle2Icon,
  ClockIcon,
  CpuIcon,
  HardDriveIcon,
  LayersIcon,
  Loader2Icon,
  MemoryStickIcon,
  PlusIcon,
  SearchIcon,
  ServerIcon,
  Settings2Icon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  SlidersHorizontalIcon,
  Trash2Icon,
} from "lucide-react";
import { useEffect, useMemo, useState, type FormEvent } from "react";

import { BindWorkerDialog, type WorkerReleaseManifest } from "@/components/bind-worker-dialog";
import { formatMemoryMib, specLabel, type HostedInstance, type HostedSpec } from "@/components/hosted-container-section";
import { UpgradeWorkerDialog } from "@/components/upgrade-worker-dialog";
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
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { SelectField } from "@/components/ui/select-field";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { apiFetch } from "@/lib/api/client";
import { cn } from "@/lib/utils";

interface Readiness {
  dataDiskQuota: boolean;
  systemDiskLimit: boolean;
  networkIsolation: boolean;
  reasons: string[];
}

interface WorkerUpgradeStatus {
  state: "idle" | "pulling_image" | "downloading_worker" | "restarting" | "succeeded" | "failed";
  targetVersion?: string;
  targetImage?: string;
  message?: string;
  updatedAt: number;
}

interface WorkerHealth {
  ready?: boolean;
  capabilities?: string[];
  workerVersion?: string;
  managedBinary?: boolean;
  imageDigest?: string;
  imageRepoDigest?: string;
  imageRef?: string;
  imageVariant?: string;
  upgrade?: WorkerUpgradeStatus;
  error?: string;
}

interface HostedWorker {
  workerId: string;
  cpus: number;
  memoryMib: number;
  diskGib: number;
  accepting: boolean;
  allocated: { cpus: number; memoryMib: number; diskGib: number };
  instances: number;
  connected: boolean;
  ready: boolean;
  hosted: Readiness | null;
  health?: WorkerHealth | null;
  lastHeartbeatAt?: number | null;
}

interface HostedCandidate {
  workerId: string;
  connected: boolean;
  ready?: boolean;
  hosted?: Readiness | null;
  source?: "platform" | "account";
  workerVersion?: string | null;
}

interface AdminSpec extends HostedSpec {
  activeInstances?: number;
}

interface AdminInstance extends HostedInstance {
  agentName: string;
  shadowName: string;
  ownerAccountId: string;
  decidedByAccountId?: string | null;
  dataDiskUsedBytes?: number;
  createdAt: number;
  updatedAt?: number;
}

type TabId = "approvals" | "instances" | "workers" | "specs";
type ApprovalFilter = "pending" | "history";
type InstanceFilter = "open" | "active" | "releasing" | "released";

const base = "/platform/hosted";
const key = ["luna", "hosted", "admin"] as const;
const IN_PROGRESS_UPGRADE_STATES = new Set<WorkerUpgradeStatus["state"]>([
  "pulling_image",
  "downloading_worker",
  "restarting",
]);

function formatGib(mib: number): string {
  return `${Math.round(mib / 102.4) / 10}G`;
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)}G`;
  if (bytes >= 1024 ** 2) return `${Math.round(bytes / 1024 ** 2)}M`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)}K`;
  return `${bytes}B`;
}

function ratio(used: number, total: number): number {
  if (total <= 0) return 0;
  return Math.min(100, Math.round((used / total) * 100));
}

function workerFitsSpec(
  worker: HostedWorker,
  spec: Pick<HostedSpec, "cpus" | "memoryMib" | "diskGib" | "systemDiskGib">,
  excludeSpec?: Pick<HostedSpec, "cpus" | "memoryMib" | "diskGib" | "systemDiskGib">,
): boolean {
  const usedCpus = worker.allocated.cpus - (excludeSpec?.cpus ?? 0);
  const usedMem = worker.allocated.memoryMib - (excludeSpec?.memoryMib ?? 0);
  const usedDisk = worker.allocated.diskGib - (excludeSpec ? excludeSpec.diskGib + (excludeSpec.systemDiskGib ?? 10) : 0);
  const neededDisk = spec.diskGib + (spec.systemDiskGib ?? 10);
  return (
    usedCpus + spec.cpus <= worker.cpus + 1e-9
    && usedMem + spec.memoryMib <= worker.memoryMib
    && usedDisk + neededDisk <= worker.diskGib
  );
}

function workerRemainingLabel(worker: HostedWorker): string {
  const remCpus = Math.max(0, Math.round((worker.cpus - worker.allocated.cpus) * 10) / 10);
  const remMem = Math.max(0, worker.memoryMib - worker.allocated.memoryMib);
  const remDisk = Math.max(0, worker.diskGib - worker.allocated.diskGib);
  return `剩 ${remCpus}C / ${formatGib(remMem)} / ${remDisk}G`;
}

function hasGuaranteeIssue(worker: HostedWorker): boolean {
  if (!worker.connected) return true;
  if (!worker.hosted) return true;
  return !worker.hosted.dataDiskQuota || !worker.hosted.systemDiskLimit || !worker.hosted.networkIsolation;
}

function upgradeStateLabel(state: WorkerUpgradeStatus["state"]): string {
  switch (state) {
    case "pulling_image": return "拉取镜像中…";
    case "downloading_worker": return "下载更新中…";
    case "restarting": return "重启中…";
    case "succeeded": return "升级完成";
    case "failed": return "升级失败";
    default: return "";
  }
}

/** 托管容器: platform-managed container pool, specs, and instance approvals. */
export function PlatformHostedPage() {
  const client = useQueryClient();
  const [tab, setTab] = useState<TabId>("approvals");
  const [approvalFilter, setApprovalFilter] = useState<ApprovalFilter>("pending");
  const [approvalSearch, setApprovalSearch] = useState("");
  const [instanceFilter, setInstanceFilter] = useState<InstanceFilter>("open");
  const [search, setSearch] = useState("");
  const [error, setError] = useState("");

  // Dialog states
  const [createSpecOpen, setCreateSpecOpen] = useState(false);
  const [editSpecTarget, setEditSpecTarget] = useState<AdminSpec | null>(null);
  const [registerTarget, setRegisterTarget] = useState<HostedCandidate | null>(null);
  const [editWorkerTarget, setEditWorkerTarget] = useState<HostedWorker | null>(null);
  const [removeWorkerTarget, setRemoveWorkerTarget] = useState<HostedWorker | null>(null);
  const [resizeTarget, setResizeTarget] = useState<AdminInstance | null>(null);
  const [releaseTarget, setReleaseTarget] = useState<AdminInstance | null>(null);
  const [rejectTarget, setRejectTarget] = useState<AdminInstance | null>(null);
  const [enableRootTarget, setEnableRootTarget] = useState<AdminInstance | null>(null);

  const needAllInstances = (tab === "approvals" && approvalFilter === "history") || (tab === "instances" && instanceFilter === "released");
  const instancesStatusQuery = needAllInstances ? "" : "?status=pending,active,releasing";

  const specsQuery = useQuery({
    queryKey: [...key, "specs"],
    queryFn: ({ signal }) => apiFetch<{ specs: AdminSpec[] }>(`${base}/specs`, { signal }),
  });

  const workersQuery = useQuery({
    queryKey: [...key, "workers"],
    queryFn: ({ signal }) => apiFetch<{ workers: HostedWorker[]; candidates: HostedCandidate[] }>(`${base}/workers`, { signal }),
    refetchInterval: queryState => {
      const upgrading = queryState.state.data?.workers.some(
        w => w.health?.upgrade && IN_PROGRESS_UPGRADE_STATES.has(w.health.upgrade.state),
      );
      return upgrading ? 2500 : 10_000;
    },
  });

  const instancesQuery = useQuery({
    queryKey: [...key, "instances", needAllInstances ? "all" : "open"],
    queryFn: ({ signal }) => apiFetch<{ instances: AdminInstance[] }>(`${base}/instances${instancesStatusQuery}`, { signal }),
    refetchInterval: 10_000,
  });

  const releaseQuery = useQuery({
    queryKey: ["/worker/release/manifest.json"],
    queryFn: ({ signal }) => apiFetch<WorkerReleaseManifest>("/worker/release/manifest.json", { signal }),
    staleTime: 30_000,
  });

  const act = useMutation({
    mutationFn: ({ path, method = "POST", body }: { path: string; method?: string; body?: unknown }) =>
      apiFetch(`${base}${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }),
    onMutate: () => setError(""),
    onError: (cause: Error) => setError(cause.message),
    onSettled: () => {
      void client.invalidateQueries({ queryKey: ["luna", "hosted"] });
    },
  });

  const specs = specsQuery.data?.specs ?? [];
  const activeSpecs = useMemo(() => specs.filter(spec => spec.status === "active"), [specs]);
  const workers = workersQuery.data?.workers ?? [];
  const candidates = useMemo(
    () => (workersQuery.data?.candidates ?? []).filter(c => c.source === "platform" || Boolean(c.hosted)),
    [workersQuery.data?.candidates],
  );
  const workerMap = useMemo(() => new Map(workers.map(w => [w.workerId, w])), [workers]);

  const allInstances = instancesQuery.data?.instances ?? [];
  const pending = useMemo(() => allInstances.filter(row => row.status === "pending"), [allInstances]);
  const approvalHistory = useMemo(
    () => allInstances.filter(row => row.status !== "pending" && (row.decidedByAccountId || row.status === "rejected" || row.workerId)),
    [allInstances],
  );
  const filteredPending = useMemo(() => {
    const q = approvalSearch.trim().toLowerCase();
    if (!q) return pending;
    return pending.filter(row =>
      row.agentName.toLowerCase().includes(q)
      || row.shadowName.toLowerCase().includes(q)
      || row.ownerAccountId.toLowerCase().includes(q)
      || row.spec.name.toLowerCase().includes(q),
    );
  }, [pending, approvalSearch]);
  const filteredApprovalHistory = useMemo(() => {
    const q = approvalSearch.trim().toLowerCase();
    if (!q) return approvalHistory;
    return approvalHistory.filter(row =>
      row.agentName.toLowerCase().includes(q)
      || row.shadowName.toLowerCase().includes(q)
      || row.ownerAccountId.toLowerCase().includes(q)
      || (row.decidedByAccountId?.toLowerCase().includes(q) ?? false)
      || (row.workerId?.toLowerCase().includes(q) ?? false)
      || row.spec.name.toLowerCase().includes(q),
    );
  }, [approvalHistory, approvalSearch]);

  const nonPending = useMemo(() => allInstances.filter(row => row.status !== "pending" && row.status !== "rejected"), [allInstances]);
  const activeCount = useMemo(() => nonPending.filter(r => r.status === "active").length, [nonPending]);
  const releasingCount = useMemo(() => nonPending.filter(r => r.status === "releasing").length, [nonPending]);

  const filteredInstances = useMemo(() => {
    const q = search.trim().toLowerCase();
    return nonPending.filter(row => {
      if (instanceFilter === "active" && row.status !== "active") return false;
      if (instanceFilter === "releasing" && row.status !== "releasing") return false;
      if (instanceFilter === "released" && row.status !== "released") return false;
      if (instanceFilter === "open" && row.status !== "active" && row.status !== "releasing") return false;
      if (!q) return true;
      return (
        row.agentName.toLowerCase().includes(q)
        || row.shadowName.toLowerCase().includes(q)
        || row.ownerAccountId.toLowerCase().includes(q)
        || (row.workerId?.toLowerCase().includes(q) ?? false)
        || row.spec.name.toLowerCase().includes(q)
      );
    });
  }, [nonPending, instanceFilter, search]);

  // Cluster capacity KPIs
  const clusterTotals = useMemo(() => {
    return workers.reduce(
      (acc, w) => ({
        cpus: acc.cpus + w.cpus,
        usedCpus: acc.usedCpus + w.allocated.cpus,
        memoryMib: acc.memoryMib + w.memoryMib,
        usedMemoryMib: acc.usedMemoryMib + w.allocated.memoryMib,
        diskGib: acc.diskGib + w.diskGib,
        usedDiskGib: acc.usedDiskGib + w.allocated.diskGib,
        online: acc.online + (w.connected ? 1 : 0),
        issues: acc.issues + (hasGuaranteeIssue(w) ? 1 : 0),
      }),
      { cpus: 0, usedCpus: 0, memoryMib: 0, usedMemoryMib: 0, diskGib: 0, usedDiskGib: 0, online: 0, issues: 0 },
    );
  }, [workers]);

  return (
    <TooltipProvider>
      <main className="mx-auto w-full min-w-0 max-w-6xl space-y-6 p-6" data-testid="platform-hosted-page">
        {/* Page Header */}
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="space-y-1">
            <h1 className="text-2xl font-semibold tracking-tight">托管容器</h1>
            <p className="text-sm text-muted-foreground">
              管理平台托管算力池、容器规格与用户分身申请。托管节点归属平台公共池，不出现在个人「Workers」列表中。
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" variant="outline" onClick={() => setCreateSpecOpen(true)}>
              <PlusIcon className="size-4" />
              新建规格
            </Button>
            <BindWorkerDialog path={`${base}/workers`} mode="hosted" />
          </div>
        </div>

        {error && (
          <div role="alert" className="flex items-center gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-3.5 py-2.5 text-sm text-destructive">
            <AlertTriangleIcon className="size-4 shrink-0" />
            <span>操作失败：{error}</span>
          </div>
        )}

        {/* 4-Card KPI Summary Strip */}
        <section aria-label="托管容器概览" className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <button
            type="button"
            onClick={() => {
              setTab("approvals");
              setApprovalFilter("pending");
            }}
            className={cn(
              "rounded-xl border bg-card p-4 text-left transition-colors hover:bg-accent/30",
              tab === "approvals" && "border-foreground/30 ring-1 ring-foreground/10",
              pending.length > 0 && "border-amber-500/40 bg-amber-500/5 hover:bg-amber-500/10",
            )}
          >
            <div className="flex items-center justify-between text-xs font-medium text-muted-foreground">
              <span>待审批申请</span>
              <ClockIcon className={cn("size-4", pending.length > 0 ? "text-amber-600 dark:text-amber-400" : "text-muted-foreground/70")} />
            </div>
            <div className="mt-2 flex items-baseline gap-2">
              <span className="text-2xl font-semibold tabular-nums">{pending.length}</span>
              <span className={cn("text-xs", pending.length > 0 ? "font-medium text-amber-700 dark:text-amber-300" : "text-muted-foreground")}>
                {pending.length > 0 ? "等待管理员处理" : "全部已处理"}
              </span>
            </div>
          </button>

          <button
            type="button"
            onClick={() => setTab("instances")}
            className={cn(
              "rounded-xl border bg-card p-4 text-left transition-colors hover:bg-accent/30",
              tab === "instances" && "border-foreground/30 ring-1 ring-foreground/10",
            )}
          >
            <div className="flex items-center justify-between text-xs font-medium text-muted-foreground">
              <span>托管实例</span>
              <LayersIcon className="size-4 text-muted-foreground/70" />
            </div>
            <div className="mt-2 flex items-baseline gap-2">
              <span className="text-2xl font-semibold tabular-nums">{activeCount}</span>
              <span className="text-xs text-muted-foreground">
                运行中{releasingCount > 0 ? ` · ${releasingCount} 释放中` : ""}
              </span>
            </div>
          </button>

          <button
            type="button"
            onClick={() => setTab("workers")}
            className="rounded-xl border bg-card p-4 text-left transition-colors hover:bg-accent/30"
          >
            <div className="flex items-center justify-between text-xs font-medium text-muted-foreground">
              <span>集群容量水位</span>
              <CpuIcon className="size-4 text-muted-foreground/70" />
            </div>
            {workers.length > 0 ? (
              <div className="mt-2 space-y-1.5 text-[11px]">
                <MiniBar label="CPU" usedText={`${clusterTotals.usedCpus}/${clusterTotals.cpus}核`} pct={ratio(clusterTotals.usedCpus, clusterTotals.cpus)} />
                <MiniBar label="内存" usedText={`${formatGib(clusterTotals.usedMemoryMib)}/${formatGib(clusterTotals.memoryMib)}`} pct={ratio(clusterTotals.usedMemoryMib, clusterTotals.memoryMib)} />
                <MiniBar label="磁盘" usedText={`${clusterTotals.usedDiskGib}/${clusterTotals.diskGib}G`} pct={ratio(clusterTotals.usedDiskGib, clusterTotals.diskGib)} />
              </div>
            ) : (
              <p className="mt-2 text-xs text-muted-foreground">尚未纳管托管节点</p>
            )}
          </button>

          <button
            type="button"
            onClick={() => setTab("workers")}
            className={cn(
              "rounded-xl border bg-card p-4 text-left transition-colors hover:bg-accent/30",
              tab === "workers" && "border-foreground/30 ring-1 ring-foreground/10",
              candidates.length > 0 && "border-primary/40",
            )}
          >
            <div className="flex items-center justify-between text-xs font-medium text-muted-foreground">
              <span>托管节点</span>
              <ServerIcon className="size-4 text-muted-foreground/70" />
            </div>
            <div className="mt-2 flex items-baseline gap-2">
              <span className="text-2xl font-semibold tabular-nums">
                {clusterTotals.online} <span className="text-base font-normal text-muted-foreground">/ {workers.length}</span>
              </span>
              <span className="text-xs text-muted-foreground">在线</span>
            </div>
            <div className="mt-1 flex flex-wrap gap-1.5 text-[11px]">
              {candidates.length > 0 && (
                <span className="font-medium text-primary">{candidates.length} 台待纳管</span>
              )}
              {clusterTotals.issues > 0 && (
                <span className="text-amber-700 dark:text-amber-400">{clusterTotals.issues} 台需关注</span>
              )}
              {candidates.length === 0 && clusterTotals.issues === 0 && workers.length > 0 && (
                <span className="text-emerald-700 dark:text-emerald-400">隔离保障正常</span>
              )}
            </div>
          </button>
        </section>

        {/* Main Tabbed Workspace */}
        <Tabs value={tab} onValueChange={v => setTab(v as TabId)} className="space-y-4">
          <TabsList className="flex-wrap h-auto">
            <TabsTrigger value="approvals" className="gap-1.5">
              <span>审批列表</span>
              {pending.length > 0 ? (
                <Badge className="h-5 bg-amber-500 px-1.5 text-[11px] text-white hover:bg-amber-500">
                  {pending.length}
                </Badge>
              ) : (
                <span className="text-xs text-muted-foreground tabular-nums">(0)</span>
              )}
            </TabsTrigger>
            <TabsTrigger value="instances" className="gap-1.5">
              <span>托管实例</span>
              <span className="text-xs text-muted-foreground tabular-nums">({activeCount + releasingCount})</span>
            </TabsTrigger>
            <TabsTrigger value="workers" className="gap-1.5">
              <span>托管节点</span>
              <span className="text-xs text-muted-foreground tabular-nums">({workers.length})</span>
              {candidates.length > 0 && (
                <Badge variant="secondary" className="h-5 px-1.5 text-[11px] text-primary">
                  +{candidates.length} 待纳管
                </Badge>
              )}
            </TabsTrigger>
            <TabsTrigger value="specs" className="gap-1.5">
              <span>容器规格</span>
              <span className="text-xs text-muted-foreground tabular-nums">({specs.length})</span>
            </TabsTrigger>
          </TabsList>

          {/* TAB 1: APPROVALS */}
          <TabsContent value="approvals" className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-1.5">
                <Button
                  type="button"
                  size="sm"
                  variant={approvalFilter === "pending" ? "secondary" : "ghost"}
                  className="h-7 px-2.5 text-xs"
                  onClick={() => setApprovalFilter("pending")}
                >
                  待审批 ({pending.length})
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant={approvalFilter === "history" ? "secondary" : "ghost"}
                  className="h-7 px-2.5 text-xs"
                  onClick={() => setApprovalFilter("history")}
                >
                  审批记录
                </Button>
              </div>
              <div className="relative w-full sm:w-64">
                <SearchIcon className="pointer-events-none absolute left-2.5 top-2 size-4 text-muted-foreground" />
                <Input
                  value={approvalSearch}
                  onChange={e => setApprovalSearch(e.target.value)}
                  placeholder="搜索 Agent、分身、账号或规格…"
                  className="h-8 pl-8 text-xs"
                  aria-label="搜索审批记录"
                />
              </div>
            </div>

            {approvalFilter === "pending" ? (
              filteredPending.length > 0 ? (
                <Card className="border-amber-500/35 bg-amber-500/[0.03]">
                  <CardHeader className="pb-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <span aria-hidden="true" className="size-2 rounded-full bg-amber-500" />
                        <CardTitle className="text-base">待处理申请（{filteredPending.length}）</CardTitle>
                      </div>
                      <CardDescription>审批通过后立即锁定对应节点容量，分身将切换至托管容器运行。</CardDescription>
                    </div>
                  </CardHeader>
                  <CardContent className="pt-0">
                    <div className="overflow-x-auto rounded-lg border bg-card">
                      <Table aria-label="待审批的托管容器">
                        <TableHeader className="bg-muted/40">
                          <TableRow>
                            <TableHead>Agent / 分身</TableHead>
                            <TableHead>申请规格</TableHead>
                            <TableHead>申请时间</TableHead>
                            <TableHead>分配节点与权限</TableHead>
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {filteredPending.map(row => (
                            <PendingRow
                              key={row.id}
                              row={row}
                              workers={workers}
                              busy={act.isPending}
                              onApprove={input => act.mutate({ path: `/instances/${row.id}/approve`, body: input })}
                              onReject={() => setRejectTarget(row)}
                            />
                          ))}
                        </TableBody>
                      </Table>
                    </div>
                  </CardContent>
                </Card>
              ) : (
                <div className="rounded-xl border border-dashed bg-muted/20 p-10 text-center space-y-2.5">
                  <CheckCircle2Icon className="mx-auto size-8 text-emerald-500/70" />
                  <div>
                    <p className="text-sm font-medium text-foreground">
                      {approvalSearch.trim() ? "没有匹配的待审批申请" : "当前没有待审批的申请"}
                    </p>
                    <p className="mt-1 text-xs text-muted-foreground">
                      {approvalSearch.trim()
                        ? "请尝试更换搜索关键词。"
                        : "用户在分身设置中选择容器规格并提交申请后，会显示在这里等待管理员审批。"}
                    </p>
                  </div>
                  {!approvalSearch.trim() && (
                    <div className="pt-1">
                      <Button type="button" size="sm" variant="outline" onClick={() => setApprovalFilter("history")}>
                        查看历史审批记录
                      </Button>
                    </div>
                  )}
                </div>
              )
            ) : filteredApprovalHistory.length > 0 ? (
              <div className="overflow-x-auto rounded-xl border bg-card">
                <Table aria-label="托管容器审批记录">
                  <TableHeader className="bg-muted/40">
                    <TableRow>
                      <TableHead>Agent / 分身</TableHead>
                      <TableHead>申请规格</TableHead>
                      <TableHead>审批结果</TableHead>
                      <TableHead>分配节点</TableHead>
                      <TableHead>审批人</TableHead>
                      <TableHead>处理时间</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {filteredApprovalHistory.map(row => (
                      <TableRow key={row.id}>
                        <TableCell>
                          <div className="font-medium text-foreground">{row.agentName} / {row.shadowName}</div>
                          <div className="text-xs text-muted-foreground">{row.ownerAccountId}</div>
                        </TableCell>
                        <TableCell>
                          <Badge variant="secondary" className="font-normal">{specLabel(row.spec)}</Badge>
                        </TableCell>
                        <TableCell>
                          {row.status === "rejected" ? (
                            <Badge variant="outline" className="border-destructive/30 text-destructive">已拒绝</Badge>
                          ) : (
                            <div className="flex items-center gap-1.5">
                              <Badge variant="outline" className="border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300">
                                已批准
                              </Badge>
                              {row.status === "released" && (
                                <span className="text-xs text-muted-foreground">已释放</span>
                              )}
                            </div>
                          )}
                        </TableCell>
                        <TableCell className="font-mono text-xs text-muted-foreground">
                          {row.workerId ?? "—"}
                        </TableCell>
                        <TableCell className="text-xs text-muted-foreground">
                          {row.decidedByAccountId ?? "—"}
                        </TableCell>
                        <TableCell className="text-xs text-muted-foreground tabular-nums">
                          {new Date(row.updatedAt ?? row.createdAt).toLocaleString()}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            ) : (
              <div className="rounded-xl border border-dashed bg-muted/20 p-10 text-center">
                <p className="text-sm font-medium text-foreground">暂无审批记录</p>
                <p className="mt-1 text-xs text-muted-foreground">已批准或已拒绝的托管容器申请会归档展示在这里。</p>
              </div>
            )}
          </TabsContent>

          {/* TAB 2: INSTANCES */}
          <TabsContent value="instances" className="space-y-4">
            <section className="space-y-3" aria-labelledby="hosted-running">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-1.5">
                  <h2 id="hosted-running" className="sr-only">托管实例列表</h2>
                  {(
                    [
                      { id: "open", label: `活跃 (${activeCount + releasingCount})` },
                      { id: "active", label: `运行中 (${activeCount})` },
                      { id: "releasing", label: `释放中 (${releasingCount})` },
                      { id: "released", label: "已释放" },
                    ] as const
                  ).map(item => (
                    <Button
                      key={item.id}
                      type="button"
                      size="sm"
                      variant={instanceFilter === item.id ? "secondary" : "ghost"}
                      className="h-7 px-2.5 text-xs"
                      onClick={() => setInstanceFilter(item.id)}
                    >
                      {item.label}
                    </Button>
                  ))}
                </div>
                <div className="relative w-full sm:w-64">
                  <SearchIcon className="pointer-events-none absolute left-2.5 top-2 size-4 text-muted-foreground" />
                  <Input
                    value={search}
                    onChange={e => setSearch(e.target.value)}
                    placeholder="搜索 Agent、分身、账号或节点…"
                    className="h-8 pl-8 text-xs"
                    aria-label="搜索托管实例"
                  />
                </div>
              </div>

              {filteredInstances.length > 0 ? (
                <div className="overflow-x-auto rounded-xl border bg-card">
                  <Table aria-label="已开通的托管容器">
                    <TableHeader className="bg-muted/40">
                      <TableRow>
                        <TableHead>Agent / 分身</TableHead>
                        <TableHead>规格</TableHead>
                        <TableHead>数据盘已用</TableHead>
                        <TableHead>托管节点</TableHead>
                        <TableHead>Root 权限</TableHead>
                        <TableHead>状态</TableHead>
                        <TableHead className="text-right">操作</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {filteredInstances.map(row => {
                        const node = row.workerId ? workerMap.get(row.workerId) : undefined;
                        return (
                          <TableRow key={row.id}>
                            <TableCell>
                              <div className="font-medium text-foreground">{row.agentName} / {row.shadowName}</div>
                              <div className="text-xs text-muted-foreground">{row.ownerAccountId}</div>
                            </TableCell>
                            <TableCell>
                              <div className="flex items-center gap-2">
                                <div>
                                  <div className="text-sm font-medium">{row.spec.name}</div>
                                  <div className="text-xs text-muted-foreground tabular-nums">
                                    {row.spec.cpus} 核 · {formatMemoryMib(row.spec.memoryMib)} · {row.spec.systemDiskGib ?? 10}G 系统盘 + {row.spec.diskGib}G 数据盘
                                  </div>
                                </div>
                                {row.status === "active" && activeSpecs.length > 0 && (
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="ghost"
                                    className="h-7 px-2 text-xs text-muted-foreground hover:text-foreground"
                                    disabled={act.isPending}
                                    onClick={() => setResizeTarget(row)}
                                  >
                                    调整
                                  </Button>
                                )}
                              </div>
                            </TableCell>
                            <TableCell>
                              {typeof row.dataDiskUsedBytes === "number" ? (
                                <div className="min-w-24 space-y-1">
                                  <div className="font-mono text-xs tabular-nums text-foreground">
                                    {formatBytes(row.dataDiskUsedBytes)}
                                    <span className="text-muted-foreground"> / {row.spec.diskGib}G</span>
                                  </div>
                                  <div className="h-1.5 w-24 overflow-hidden rounded-full bg-muted">
                                    <div
                                      className={cn(
                                        "h-full rounded-full",
                                        ratio(row.dataDiskUsedBytes, row.spec.diskGib * 1024 ** 3) >= 90
                                          ? "bg-destructive"
                                          : ratio(row.dataDiskUsedBytes, row.spec.diskGib * 1024 ** 3) >= 75
                                            ? "bg-amber-500"
                                            : "bg-primary",
                                      )}
                                      style={{ width: `${ratio(row.dataDiskUsedBytes, row.spec.diskGib * 1024 ** 3)}%` }}
                                    />
                                  </div>
                                </div>
                              ) : (
                                <span className="text-xs text-muted-foreground">—</span>
                              )}
                            </TableCell>
                            <TableCell>
                              {row.workerId ? (
                                <div className="flex items-center gap-1.5 font-mono text-xs">
                                  <span
                                    aria-hidden="true"
                                    className={cn(
                                      "size-2 shrink-0 rounded-full",
                                      node?.connected ? "bg-emerald-500" : "bg-muted-foreground/50",
                                    )}
                                  />
                                  <span className="truncate max-w-44" title={row.workerId}>{row.workerId}</span>
                                </div>
                              ) : (
                                <span className="text-xs text-muted-foreground">—</span>
                              )}
                            </TableCell>
                            <TableCell>
                              {row.status === "active" ? (
                                <div className="flex items-center gap-2">
                                  <Switch
                                    size="sm"
                                    aria-label={`为 ${row.agentName} / ${row.shadowName} 切换 Root 权限`}
                                    checked={row.rootAllowed}
                                    disabled={act.isPending}
                                    onCheckedChange={checked => {
                                      if (checked) setEnableRootTarget(row);
                                      else act.mutate({ path: `/instances/${row.id}/root`, body: { rootAllowed: false } });
                                    }}
                                  />
                                  <span className="text-xs text-muted-foreground">
                                    {row.rootAllowed ? "已允许" : "禁止"}
                                  </span>
                                </div>
                              ) : (
                                <span className="text-xs text-muted-foreground">{row.rootAllowed ? "允许" : "—"}</span>
                              )}
                            </TableCell>
                            <TableCell>
                              <InstanceStatusBadge status={row.status} />
                            </TableCell>
                            <TableCell className="text-right">
                              {row.status === "active" ? (
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="outline"
                                  className="text-destructive hover:border-destructive/40 hover:bg-destructive/5 hover:text-destructive"
                                  disabled={act.isPending}
                                  onClick={() => setReleaseTarget(row)}
                                >
                                  释放
                                </Button>
                              ) : (
                                <span className="text-xs text-muted-foreground">
                                  {new Date(row.createdAt).toLocaleDateString()}
                                </span>
                              )}
                            </TableCell>
                          </TableRow>
                        );
                      })}
                    </TableBody>
                  </Table>
                </div>
              ) : (
                <div className="rounded-xl border border-dashed bg-muted/20 p-10 text-center">
                  <p className="text-sm font-medium text-foreground">
                    {search.trim() ? "没有匹配的托管实例" : "当前筛选条件下暂无托管实例"}
                  </p>
                  <p className="mt-1 text-xs text-muted-foreground">
                    {search.trim()
                      ? "请尝试更换搜索关键词或切换到「全部含历史」。"
                      : "用户在分身设置中提交托管容器申请并经管理员批准后，将显示在这里。"}
                  </p>
                </div>
              )}
            </section>
          </TabsContent>

          {/* TAB 2: HOSTED WORKERS */}
          <TabsContent value="workers" className="space-y-5">
            {candidates.length > 0 && (
              <Card className="border-primary/35 bg-primary/[0.03]">
                <CardHeader className="pb-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="space-y-0.5">
                      <CardTitle className="text-base">待纳管节点（{candidates.length}）</CardTitle>
                      <CardDescription>
                        以下节点已连接但尚未配置托管容量。配置可分配 CPU、内存与磁盘后即可开始承接托管实例。
                      </CardDescription>
                    </div>
                  </div>
                </CardHeader>
                <CardContent className="grid gap-2.5 pt-0 sm:grid-cols-2">
                  {candidates.map(candidate => (
                    <div
                      key={candidate.workerId}
                      className="flex items-center justify-between gap-3 rounded-lg border bg-card p-3"
                    >
                      <div className="min-w-0 space-y-1">
                        <div className="flex items-center gap-2">
                          <span
                            aria-hidden="true"
                            className={cn(
                              "size-2 shrink-0 rounded-full",
                              candidate.connected ? "bg-emerald-500" : "bg-muted-foreground/50",
                            )}
                          />
                          <span className="truncate font-mono text-xs font-medium" title={candidate.workerId}>
                            {candidate.workerId}
                          </span>
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                          <Badge variant={candidate.source === "platform" ? "secondary" : "outline"} className="h-5 px-1.5 text-[10px]">
                            {candidate.source === "platform" ? "托管池接入" : "账号已有节点"}
                          </Badge>
                          <span>{candidate.connected ? (candidate.hosted ? "托管模式就绪" : "未开启 --hosted") : "离线"}</span>
                          {candidate.workerVersion && <span>· v:{candidate.workerVersion}</span>}
                        </div>
                      </div>
                      <Button
                        type="button"
                        size="sm"
                        disabled={act.isPending}
                        onClick={() => setRegisterTarget(candidate)}
                      >
                        配置容量
                      </Button>
                    </div>
                  ))}
                </CardContent>
              </Card>
            )}

            {workers.length > 0 ? (
              <div className="grid gap-4 lg:grid-cols-2" aria-label="托管 Worker">
                {workers.map(worker => (
                  <HostedWorkerCard
                    key={worker.workerId}
                    worker={worker}
                    release={releaseQuery.data}
                    busy={act.isPending}
                    onToggleAccepting={accepting => act.mutate({ path: `/workers/${worker.workerId}`, method: "PATCH", body: { accepting } })}
                    onEditCapacity={() => setEditWorkerTarget(worker)}
                    onRemove={() => setRemoveWorkerTarget(worker)}
                    onUpgradeStarted={() => void client.invalidateQueries({ queryKey: ["luna", "hosted"] })}
                  />
                ))}
              </div>
            ) : (
              <div className="rounded-xl border border-dashed bg-muted/20 p-10 text-center space-y-3">
                <ServerIcon className="mx-auto size-8 text-muted-foreground/60" />
                <div>
                  <p className="text-sm font-medium text-foreground">还没有已纳管的托管 Worker</p>
                  <p className="mt-1 text-xs text-muted-foreground">
                    点击下方按钮生成带 <code className="font-mono">--hosted</code> 的一键部署命令，节点连上后即可在此配置容量上线。
                  </p>
                </div>
                <div className="pt-1">
                  <BindWorkerDialog path={`${base}/workers`} mode="hosted" />
                </div>
              </div>
            )}
          </TabsContent>

          {/* TAB 4: SPECS */}
          <TabsContent value="specs" className="space-y-4">
            <div>
              <h2 className="text-sm font-medium text-foreground">预设容器规格</h2>
              <p className="text-xs text-muted-foreground">
                每个规格包含 CPU、内存、系统盘（/ 可写层）与数据盘（/home/luna）配额。在用实例为 0 时可调整全部资源大小；已有在用实例时仍可随时修改「数量上限」控制可申请余量。
              </p>
            </div>

            {specs.length > 0 ? (
              <div className="overflow-x-auto rounded-xl border bg-card">
                <Table aria-label="托管容器规格">
                  <TableHeader className="bg-muted/40">
                    <TableRow>
                      <TableHead>规格名称</TableHead>
                      <TableHead>CPU</TableHead>
                      <TableHead>内存</TableHead>
                      <TableHead>系统盘</TableHead>
                      <TableHead>数据盘</TableHead>
                      <TableHead>在用实例</TableHead>
                      <TableHead>剩余可开</TableHead>
                      <TableHead>状态</TableHead>
                      <TableHead className="text-right">操作</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {specs.map(spec => (
                      <TableRow key={spec.id}>
                        <TableCell className="font-medium">{spec.name}</TableCell>
                        <TableCell className="tabular-nums">{spec.cpus} 核</TableCell>
                        <TableCell className="tabular-nums">{formatMemoryMib(spec.memoryMib)}</TableCell>
                        <TableCell className="tabular-nums">{spec.systemDiskGib ?? 10}G</TableCell>
                        <TableCell className="tabular-nums">{spec.diskGib}G</TableCell>
                        <TableCell className="tabular-nums text-muted-foreground">{spec.activeInstances ?? 0}</TableCell>
                        <TableCell className="tabular-nums">
                          {typeof spec.availableCount === "number" ? (
                            <div className="flex flex-wrap items-center gap-1.5">
                              {spec.availableCount > 0 ? (
                                <span className="font-medium text-emerald-700 dark:text-emerald-300">剩 {spec.availableCount} 个</span>
                              ) : (
                                <span className="text-amber-700 dark:text-amber-300">暂无余量</span>
                              )}
                              {spec.maxInstances !== null && spec.maxInstances !== undefined && (
                                <span className="text-[11px] text-muted-foreground">（上限 {spec.maxInstances}）</span>
                              )}
                            </div>
                          ) : (
                            <span className="text-muted-foreground">—</span>
                          )}
                        </TableCell>
                        <TableCell>
                          {spec.status === "active" ? (
                            <Badge variant="outline" className="border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300">
                              可申请
                            </Badge>
                          ) : (
                            <Badge variant="secondary">已停用</Badge>
                          )}
                        </TableCell>
                        <TableCell className="text-right">
                          <div className="flex justify-end gap-1.5">
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              disabled={act.isPending}
                              onClick={() => setEditSpecTarget(spec)}
                            >
                              编辑
                            </Button>
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              disabled={act.isPending}
                              onClick={() => act.mutate({
                                path: `/specs/${spec.id}`,
                                method: "PATCH",
                                body: { status: spec.status === "active" ? "disabled" : "active" },
                              })}
                            >
                              {spec.status === "active" ? "停用" : "启用"}
                            </Button>
                          </div>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            ) : (
              <div className="rounded-xl border border-dashed bg-muted/20 p-10 text-center space-y-3">
                <p className="text-sm font-medium text-foreground">还没有配置容器规格</p>
                <p className="text-xs text-muted-foreground">创建规格（如 S / M / L）后，用户即可在分身设置里申请托管容器。</p>
                <Button type="button" size="sm" onClick={() => setCreateSpecOpen(true)}>
                  <PlusIcon className="size-4" />
                  新建首个规格
                </Button>
              </div>
            )}
          </TabsContent>
        </Tabs>

        {/* Dialog: Create / Edit Spec */}
        <SpecFormDialog
          mode={editSpecTarget ? "edit" : "create"}
          open={createSpecOpen || Boolean(editSpecTarget)}
          initial={editSpecTarget ?? undefined}
          lockedSizes={Boolean(editSpecTarget && (editSpecTarget.activeInstances ?? 0) > 0)}
          onOpenChange={open => {
            if (!open) {
              setCreateSpecOpen(false);
              setEditSpecTarget(null);
            }
          }}
          busy={act.isPending}
          onSubmit={body => {
            if (editSpecTarget) {
              act.mutate(
                { path: `/specs/${editSpecTarget.id}`, method: "PATCH", body },
                { onSuccess: () => setEditSpecTarget(null) },
              );
            } else {
              act.mutate({ path: "/specs", body }, { onSuccess: () => setCreateSpecOpen(false) });
            }
          }}
        />

        {/* Dialog: Register Candidate Worker */}
        <WorkerCapacityDialog
          mode="register"
          open={Boolean(registerTarget)}
          onOpenChange={open => { if (!open) setRegisterTarget(null); }}
          workerId={registerTarget?.workerId ?? ""}
          readiness={registerTarget?.hosted ?? null}
          connected={registerTarget?.connected ?? false}
          busy={act.isPending}
          onSubmit={body => {
            if (!registerTarget) return;
            act.mutate(
              { path: `/workers/${encodeURIComponent(registerTarget.workerId)}`, body },
              { onSuccess: () => setRegisterTarget(null) },
            );
          }}
        />

        {/* Dialog: Edit Registered Worker Capacity */}
        <WorkerCapacityDialog
          mode="edit"
          open={Boolean(editWorkerTarget)}
          onOpenChange={open => { if (!open) setEditWorkerTarget(null); }}
          workerId={editWorkerTarget?.workerId ?? ""}
          initial={editWorkerTarget ? {
            cpus: editWorkerTarget.cpus,
            memoryGib: Math.round((editWorkerTarget.memoryMib / 1024) * 10) / 10,
            diskGib: editWorkerTarget.diskGib,
          } : undefined}
          allocated={editWorkerTarget?.allocated}
          readiness={editWorkerTarget?.hosted ?? null}
          connected={editWorkerTarget?.connected ?? false}
          busy={act.isPending}
          onSubmit={body => {
            if (!editWorkerTarget) return;
            act.mutate(
              { path: `/workers/${encodeURIComponent(editWorkerTarget.workerId)}`, method: "PATCH", body },
              { onSuccess: () => setEditWorkerTarget(null) },
            );
          }}
        />

        {/* Dialog: Resize Instance Spec */}
        <ResizeSpecDialog
          instance={resizeTarget}
          worker={resizeTarget?.workerId ? workerMap.get(resizeTarget.workerId) : undefined}
          specs={activeSpecs}
          busy={act.isPending}
          onOpenChange={open => { if (!open) setResizeTarget(null); }}
          onConfirm={specId => {
            if (!resizeTarget) return;
            act.mutate(
              { path: `/instances/${resizeTarget.id}/spec`, body: { specId } },
              { onSuccess: () => setResizeTarget(null) },
            );
          }}
        />

        {/* AlertDialog: Release Instance */}
        <AlertDialog open={Boolean(releaseTarget)} onOpenChange={open => { if (!open && !act.isPending) setReleaseTarget(null); }}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>释放托管容器？</AlertDialogTitle>
              <AlertDialogDescription>
                即将释放 <span className="font-medium text-foreground">{releaseTarget?.agentName} / {releaseTarget?.shadowName}</span> 的托管容器。该分身在托管节点上的 HOME、登录状态与文件将被永久删除，分身将恢复按自有 Worker 规则运行。此操作不可撤销。
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel disabled={act.isPending}>取消</AlertDialogCancel>
              <Button
                type="button"
                variant="destructive"
                disabled={act.isPending}
                onClick={() => {
                  if (!releaseTarget) return;
                  act.mutate({ path: `/instances/${releaseTarget.id}/release` }, { onSuccess: () => setReleaseTarget(null) });
                }}
              >
                {act.isPending && <Loader2Icon className="size-3.5 animate-spin" />}
                确认释放
              </Button>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>

        {/* AlertDialog: Reject Request */}
        <AlertDialog open={Boolean(rejectTarget)} onOpenChange={open => { if (!open && !act.isPending) setRejectTarget(null); }}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>拒绝托管容器申请？</AlertDialogTitle>
              <AlertDialogDescription>
                拒绝 <span className="font-medium text-foreground">{rejectTarget?.agentName} / {rejectTarget?.shadowName}</span> 申请的 {rejectTarget ? specLabel(rejectTarget.spec) : ""} 后，该分身将继续使用自有 Worker 规则运行，用户可重新提交申请。
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel disabled={act.isPending}>取消</AlertDialogCancel>
              <Button
                type="button"
                variant="destructive"
                disabled={act.isPending}
                onClick={() => {
                  if (!rejectTarget) return;
                  act.mutate({ path: `/instances/${rejectTarget.id}/reject` }, { onSuccess: () => setRejectTarget(null) });
                }}
              >
                确认拒绝
              </Button>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>

        {/* AlertDialog: Enable Root Privilege */}
        <AlertDialog open={Boolean(enableRootTarget)} onOpenChange={open => { if (!open && !act.isPending) setEnableRootTarget(null); }}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>允许该托管容器使用 Root 权限？</AlertDialogTitle>
              <AlertDialogDescription>
                开启后，当 <span className="font-medium text-foreground">{enableRootTarget?.agentName} / {enableRootTarget?.shadowName}</span> 拥有者同时打开分身 Root 开关且节点通过安全检查时，该容器将可使用 root 权限。由于托管容器共享宿主机内核，请仅对可信用户开启。
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel disabled={act.isPending}>取消</AlertDialogCancel>
              <Button
                type="button"
                disabled={act.isPending}
                onClick={() => {
                  if (!enableRootTarget) return;
                  act.mutate(
                    { path: `/instances/${enableRootTarget.id}/root`, body: { rootAllowed: true } },
                    { onSuccess: () => setEnableRootTarget(null) },
                  );
                }}
              >
                确认允许 Root
              </Button>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>

        {/* AlertDialog: Remove Worker */}
        <AlertDialog open={Boolean(removeWorkerTarget)} onOpenChange={open => { if (!open && !act.isPending) setRemoveWorkerTarget(null); }}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>移出托管节点？</AlertDialogTitle>
              <AlertDialogDescription>
                将 <span className="font-mono text-foreground">{removeWorkerTarget?.workerId}</span> 从托管池移除后，它将不再参与托管容器分配。你可以随时在「待纳管节点」中重新配置容量并纳管。
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel disabled={act.isPending}>取消</AlertDialogCancel>
              <Button
                type="button"
                variant="destructive"
                disabled={act.isPending}
                onClick={() => {
                  if (!removeWorkerTarget) return;
                  act.mutate(
                    { path: `/workers/${encodeURIComponent(removeWorkerTarget.workerId)}`, method: "DELETE" },
                    { onSuccess: () => setRemoveWorkerTarget(null) },
                  );
                }}
              >
                确认移出
              </Button>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </main>
    </TooltipProvider>
  );
}

function MiniBar({ label, usedText, pct }: { label: string; usedText: string; pct: number }) {
  const tone = pct >= 90 ? "bg-destructive" : pct >= 75 ? "bg-amber-500" : "bg-primary";
  return (
    <div className="space-y-0.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-muted-foreground">{label}</span>
        <span className="font-mono text-[11px] tabular-nums text-foreground">{usedText}</span>
      </div>
      <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
        <div className={cn("h-full rounded-full transition-all", tone)} style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

function CapacityBar({
  icon,
  label,
  usedText,
  pct,
}: {
  icon: React.ReactNode;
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

function InstanceStatusBadge({ status }: { status: HostedInstance["status"] }) {
  switch (status) {
    case "active":
      return (
        <Badge variant="outline" className="border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300">
          运行中
        </Badge>
      );
    case "releasing":
      return (
        <Badge variant="secondary" className="gap-1">
          <Loader2Icon className="size-3 animate-spin" />
          释放中
        </Badge>
      );
    case "released":
      return <Badge variant="secondary">已释放</Badge>;
    case "rejected":
      return <Badge variant="outline" className="border-destructive/30 text-destructive">已拒绝</Badge>;
    default:
      return <Badge variant="outline">待审批</Badge>;
  }
}

function PendingRow({
  row,
  workers,
  busy,
  onApprove,
  onReject,
}: {
  row: AdminInstance;
  workers: HostedWorker[];
  busy: boolean;
  onApprove(input: { rootAllowed: boolean; workerId?: string }): void;
  onReject(): void;
}) {
  const [rootAllowed, setRoot] = useState(false);
  const [workerId, setWorker] = useState("");
  const acceptingWorkers = workers.filter(w => w.accepting);
  const anyFits = acceptingWorkers.some(w => workerFitsSpec(w, row.spec));

  const options = [
    {
      value: "",
      label: anyFits ? "自动选择可用节点" : "自动选择（当前无足够容量节点）",
      textLabel: "自动选择可用节点",
    },
    ...acceptingWorkers.map(w => {
      const fits = workerFitsSpec(w, row.spec);
      const statusText = w.connected ? "在线" : "离线";
      const suffix = fits ? workerRemainingLabel(w) : "容量不足";
      return {
        value: w.workerId,
        disabled: !fits,
        textLabel: `${w.workerId} · ${statusText} · ${suffix}`,
        label: (
          <div className="flex flex-col">
            <span className="font-mono text-xs">{w.workerId}</span>
            <span className="text-[11px] text-muted-foreground">
              {statusText} · {suffix}
            </span>
          </div>
        ),
      };
    }),
  ];

  return (
    <TableRow>
      <TableCell>
        <div className="font-medium text-foreground">{row.agentName} / {row.shadowName}</div>
        <div className="text-xs text-muted-foreground">{row.ownerAccountId}</div>
      </TableCell>
      <TableCell>
        <Badge variant="secondary" className="font-normal">{specLabel(row.spec)}</Badge>
      </TableCell>
      <TableCell className="text-xs text-muted-foreground tabular-nums">
        {new Date(row.createdAt).toLocaleString()}
      </TableCell>
      <TableCell>
        <div className="flex flex-wrap items-center gap-2">
          <SelectField
            aria-label="托管 Worker"
            size="sm"
            value={workerId}
            placeholder="自动选择可用节点"
            options={options}
            onValueChange={setWorker}
          />
          <Tooltip>
            <TooltipTrigger asChild>
              <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border px-2 py-1 text-xs">
                <input
                  type="checkbox"
                  checked={rootAllowed}
                  onChange={e => setRoot(e.target.checked)}
                />
                <span>允许 Root</span>
              </label>
            </TooltipTrigger>
            <TooltipContent>允许后，当用户开启分身 Root 开关时可在容器内提权（仅对可信用户开放）</TooltipContent>
          </Tooltip>
          <Button
            type="button"
            size="sm"
            disabled={busy || (!workerId && !anyFits)}
            onClick={() => onApprove({ rootAllowed, ...(workerId ? { workerId } : {}) })}
          >
            批准
          </Button>
          <Button type="button" size="sm" variant="outline" disabled={busy} onClick={onReject}>
            拒绝
          </Button>
        </div>
      </TableCell>
    </TableRow>
  );
}

function HostedWorkerCard({
  worker,
  release,
  busy,
  onToggleAccepting,
  onEditCapacity,
  onRemove,
  onUpgradeStarted,
}: {
  worker: HostedWorker;
  release: WorkerReleaseManifest | undefined;
  busy: boolean;
  onToggleAccepting: (accepting: boolean) => void;
  onEditCapacity: () => void;
  onRemove: () => void;
  onUpgradeStarted: () => void;
}) {
  const health = worker.health ?? null;
  const latestWorkerVersion = release?.worker.version ?? null;
  const supportsUpgrade = Boolean(health?.capabilities?.includes("worker-upgrade-v1"));
  const upgradeState = health?.upgrade;
  const isUpgrading = Boolean(upgradeState && IN_PROGRESS_UPGRADE_STATES.has(upgradeState.state));
  const hasNewWorkerVersion = Boolean(
    latestWorkerVersion && health?.workerVersion && health.workerVersion !== latestWorkerVersion,
  );
  const variantKey = health?.imageVariant === "developer" || health?.imageRef?.includes("luna-runner-developer")
    ? "developer"
    : health?.imageVariant === "general" || health?.imageRef?.includes("luna-runner")
      ? "general"
      : undefined;
  const targetImageDigest = variantKey ? (release?.images[variantKey]?.digest ?? null) : null;
  const hasNewImageVersion = Boolean(
    targetImageDigest
    && health?.imageDigest !== targetImageDigest
    && health?.imageRepoDigest !== targetImageDigest,
  );
  const canUpgrade = worker.connected && supportsUpgrade;

  const cpuPct = ratio(worker.allocated.cpus, worker.cpus);
  const memPct = ratio(worker.allocated.memoryMib, worker.memoryMib);
  const diskPct = ratio(worker.allocated.diskGib, worker.diskGib);

  return (
    <Card className="flex flex-col justify-between">
      <CardHeader className="pb-3">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <span
                aria-hidden="true"
                className={cn(
                  "size-2.5 shrink-0 rounded-full",
                  worker.connected ? (worker.ready ? "bg-emerald-500" : "bg-amber-500") : "bg-muted-foreground/40",
                )}
              />
              <CardTitle className="truncate font-mono text-sm" title={worker.workerId}>
                {worker.workerId}
              </CardTitle>
              <Badge
                variant="outline"
                className={cn(
                  "h-5 px-1.5 text-[11px]",
                  worker.connected
                    ? worker.ready
                      ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                      : "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300"
                    : "text-muted-foreground",
                )}
              >
                {worker.connected ? (worker.ready ? "在线" : "未就绪") : "离线"}
              </Badge>
            </div>
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              <span>{worker.instances} 个实例</span>
              {health?.workerVersion && (
                <>
                  <span>·</span>
                  <span className="font-mono">v:{health.workerVersion}</span>
                </>
              )}
              {(hasNewWorkerVersion || hasNewImageVersion) && (
                <Badge className="h-4 bg-amber-500/15 px-1.5 text-[10px] font-medium text-amber-700 hover:bg-amber-500/15 dark:text-amber-300">
                  有更新
                </Badge>
              )}
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <span>接单</span>
              <Switch
                size="sm"
                aria-label={`${worker.workerId} 接受新实例`}
                checked={worker.accepting}
                disabled={busy}
                onCheckedChange={onToggleAccepting}
              />
            </label>
          </div>
        </div>
      </CardHeader>

      <CardContent className="space-y-4 pt-0">
        {/* Resource Bars */}
        <div className="space-y-2.5 rounded-lg border bg-muted/20 p-3">
          <CapacityBar
            icon={<CpuIcon className="size-3.5" />}
            label="CPU"
            usedText={`${worker.allocated.cpus} / ${worker.cpus} 核`}
            pct={cpuPct}
          />
          <CapacityBar
            icon={<MemoryStickIcon className="size-3.5" />}
            label="内存"
            usedText={`${formatGib(worker.allocated.memoryMib)} / ${formatGib(worker.memoryMib)}`}
            pct={memPct}
          />
          <CapacityBar
            icon={<HardDriveIcon className="size-3.5" />}
            label="磁盘"
            usedText={`${worker.allocated.diskGib}G / ${worker.diskGib}G`}
            pct={diskPct}
          />
        </div>

        {/* Isolation Guarantees */}
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-1.5">
            {!worker.connected ? (
              <Badge variant="outline" className="text-[11px] text-muted-foreground">
                离线，隔离保障状态未知
              </Badge>
            ) : !worker.hosted ? (
              <Badge variant="outline" className="gap-1 border-destructive/40 bg-destructive/5 text-[11px] text-destructive">
                <ShieldAlertIcon className="size-3" />
                未以托管模式运行（luna worker init --hosted）
              </Badge>
            ) : (
              <>
                <GuaranteeBadge label="数据盘配额" ok={worker.hosted.dataDiskQuota} />
                <GuaranteeBadge label="系统盘限制" ok={worker.hosted.systemDiskLimit} />
                <GuaranteeBadge label="网络隔离" ok={worker.hosted.networkIsolation} />
              </>
            )}
          </div>
          {worker.connected && worker.hosted && worker.hosted.reasons.length > 0 && (
            <details className="rounded-md border border-amber-500/25 bg-amber-500/5 px-2.5 py-1.5 text-xs">
              <summary className="cursor-pointer font-medium text-amber-800 dark:text-amber-300">
                查看 {worker.hosted.reasons.length} 项宿主机保障说明
              </summary>
              <ul className="mt-1.5 list-disc space-y-0.5 pl-4 text-[11px] text-muted-foreground">
                {worker.hosted.reasons.map(reason => (
                  <li key={reason} className="break-words">{reason}</li>
                ))}
              </ul>
            </details>
          )}
          {upgradeState && upgradeState.state !== "idle" && (
            <p className={cn("text-xs", upgradeState.state === "failed" ? "text-destructive" : "text-muted-foreground")}>
              {upgradeStateLabel(upgradeState.state)}{upgradeState.message ? `：${upgradeState.message}` : ""}
            </p>
          )}
        </div>

        {/* Card Footer Actions */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-3">
          <span className="text-[11px] text-muted-foreground tabular-nums">
            {worker.lastHeartbeatAt ? `心跳 ${new Date(worker.lastHeartbeatAt).toLocaleTimeString()}` : "暂无心跳"}
          </span>
          <div className="flex flex-wrap items-center gap-2">
            {canUpgrade && (
              <UpgradeWorkerDialog
                path={`${base}/workers`}
                worker={{ workerId: worker.workerId, local: false, owned: true, health }}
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
              编辑容量
            </Button>
            {worker.instances === 0 && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="text-destructive hover:border-destructive/40 hover:bg-destructive/5 hover:text-destructive"
                disabled={busy}
                onClick={onRemove}
              >
                <Trash2Icon className="size-3.5" />
                移出
              </Button>
            )}
          </div>
        </div>
      </CardContent>
    </Card>
  );
}

function GuaranteeBadge({ label, ok }: { label: string; ok: boolean }) {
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

function SpecFormDialog({
  mode,
  open,
  initial,
  lockedSizes = false,
  onOpenChange,
  busy,
  onSubmit,
}: {
  mode: "create" | "edit";
  open: boolean;
  initial?: AdminSpec;
  lockedSizes?: boolean;
  onOpenChange: (open: boolean) => void;
  busy: boolean;
  onSubmit: (body: { name: string; cpus?: number; memoryMib?: number; diskGib?: number; systemDiskGib?: number; maxInstances: number | null }) => void;
}) {
  const [form, setForm] = useState({ name: "", cpus: "2", memoryGib: "4", systemDiskGib: "10", diskGib: "20", maxInstances: "" });

  useEffect(() => {
    if (open) {
      setForm({
        name: initial?.name ?? "",
        cpus: String(initial?.cpus ?? 2),
        memoryGib: String(initial ? Math.round((initial.memoryMib / 1024) * 10) / 10 : 4),
        systemDiskGib: String(initial?.systemDiskGib ?? 10),
        diskGib: String(initial?.diskGib ?? 20),
        maxInstances: initial?.maxInstances !== null && initial?.maxInstances !== undefined ? String(initial.maxInstances) : "",
      });
    }
  }, [open, initial?.id, initial?.name, initial?.cpus, initial?.memoryMib, initial?.diskGib, initial?.systemDiskGib, initial?.maxInstances]);

  function submit(event: FormEvent) {
    event.preventDefault();
    const trimmedMax = form.maxInstances.trim();
    const maxInstances = trimmedMax === "" ? null : Number(trimmedMax);
    if (lockedSizes) {
      onSubmit({ name: form.name.trim(), maxInstances });
      return;
    }
    onSubmit({
      name: form.name.trim(),
      cpus: Number(form.cpus),
      memoryMib: Math.round(Number(form.memoryGib) * 1024),
      diskGib: Number(form.diskGib),
      systemDiskGib: Number(form.systemDiskGib),
      maxInstances,
    });
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{mode === "edit" ? "编辑托管容器规格" : "新建托管容器规格"}</DialogTitle>
          <DialogDescription>
            {mode === "edit"
              ? lockedSizes
                ? "该规格已有在用实例，CPU/内存/磁盘大小已锁定，但仍可随时修改名称与数量上限。"
                : "修改该规格的资源配额与数量上限。"
              : "创建后用户可在分身设置中选择该规格申请托管容器。"}
          </DialogDescription>
        </DialogHeader>
        <form className="space-y-4" onSubmit={submit} aria-label={mode === "edit" ? "编辑规格" : "新建规格"}>
          <div className="space-y-1.5">
            <label htmlFor="spec-name" className="text-sm font-medium">规格名称</label>
            <Input
              id="spec-name"
              required
              maxLength={64}
              value={form.name}
              onChange={e => setForm({ ...form, name: e.target.value })}
              placeholder="例如：S / M / L"
            />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <label htmlFor="spec-cpus" className="text-sm font-medium">CPU（核）</label>
              <Input
                id="spec-cpus"
                required
                disabled={lockedSizes}
                type="number"
                min="0.5"
                step="0.5"
                value={form.cpus}
                onChange={e => setForm({ ...form, cpus: e.target.value })}
              />
            </div>
            <div className="space-y-1.5">
              <label htmlFor="spec-mem" className="text-sm font-medium">内存（G）</label>
              <Input
                id="spec-mem"
                required
                disabled={lockedSizes}
                type="number"
                min="0.5"
                step="0.5"
                value={form.memoryGib}
                onChange={e => setForm({ ...form, memoryGib: e.target.value })}
              />
            </div>
            <div className="space-y-1.5">
              <label htmlFor="spec-sysdisk" className="text-sm font-medium">系统盘（G）</label>
              <Input
                id="spec-sysdisk"
                required
                disabled={lockedSizes}
                type="number"
                min="1"
                step="1"
                value={form.systemDiskGib}
                onChange={e => setForm({ ...form, systemDiskGib: e.target.value })}
              />
            </div>
            <div className="space-y-1.5">
              <label htmlFor="spec-disk" className="text-sm font-medium">数据盘（G）</label>
              <Input
                id="spec-disk"
                required
                disabled={lockedSizes}
                type="number"
                min="1"
                step="1"
                value={form.diskGib}
                onChange={e => setForm({ ...form, diskGib: e.target.value })}
              />
            </div>
          </div>
          <div className="space-y-1.5">
            <label htmlFor="spec-max-instances" className="text-sm font-medium">数量上限（可选，留空不限）</label>
            <Input
              id="spec-max-instances"
              type="number"
              min="0"
              step="1"
              value={form.maxInstances}
              onChange={e => setForm({ ...form, maxInstances: e.target.value })}
              placeholder="留空按节点剩余容量自动计算，填 0 可暂锁该规格"
            />
            <p className="text-xs text-muted-foreground">
              剩余可开数取「节点物理可放数量」与「数量上限 - 当前在用数」的较小值。
            </p>
          </div>
          <p className="text-xs text-muted-foreground">
            系统盘仅统计容器可写层（不含共享基础镜像），一般 5~10G 即可；如需允许 Root 安装系统包建议 10~15G。
          </p>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={() => onOpenChange(false)}>
              取消
            </Button>
            <Button type="submit" disabled={busy || !form.name.trim()}>
              {busy && <Loader2Icon className="size-3.5 animate-spin" />}
              {mode === "edit" ? "保存修改" : "创建规格"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function WorkerCapacityDialog({
  mode,
  open,
  onOpenChange,
  workerId,
  initial,
  allocated,
  readiness,
  connected,
  busy,
  onSubmit,
}: {
  mode: "register" | "edit";
  open: boolean;
  onOpenChange: (open: boolean) => void;
  workerId: string;
  initial?: { cpus: number; memoryGib: number; diskGib: number };
  allocated?: { cpus: number; memoryMib: number; diskGib: number };
  readiness: Readiness | null;
  connected: boolean;
  busy: boolean;
  onSubmit: (body: { cpus: number; memoryMib: number; diskGib: number }) => void;
}) {
  const [form, setForm] = useState({ cpus: "8", memoryGib: "32", diskGib: "500" });

  useEffect(() => {
    if (open) {
      setForm({
        cpus: String(initial?.cpus ?? 8),
        memoryGib: String(initial?.memoryGib ?? 32),
        diskGib: String(initial?.diskGib ?? 500),
      });
    }
  }, [open, initial?.cpus, initial?.memoryGib, initial?.diskGib]);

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
          <DialogTitle>{mode === "register" ? "配置托管节点容量" : "编辑节点容量"}</DialogTitle>
          <DialogDescription>
            节点 <span className="font-mono text-foreground">{workerId}</span> 的总可分配上限（不支持超卖）。
          </DialogDescription>
        </DialogHeader>
        <form className="space-y-4" onSubmit={handleSubmit}>
          {connected && !readiness && (
            <div className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
              该节点当前未以 <code className="font-mono">--hosted</code> 模式运行，建议重新初始化后再用于生产托管。
            </div>
          )}
          {allocated && (
            <div className="rounded-md border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
              当前已分配：CPU {allocated.cpus} 核 · 内存 {formatGib(allocated.memoryMib)} · 磁盘 {allocated.diskGib}G（新上限不能低于已分配值）
            </div>
          )}
          <div className="grid grid-cols-3 gap-3">
            <div className="space-y-1.5">
              <label htmlFor="worker-cpus" className="text-sm font-medium">CPU（核）</label>
              <Input
                id="worker-cpus"
                required
                type="number"
                min="1"
                step="0.5"
                value={form.cpus}
                onChange={e => setForm({ ...form, cpus: e.target.value })}
              />
            </div>
            <div className="space-y-1.5">
              <label htmlFor="worker-mem" className="text-sm font-medium">内存（G）</label>
              <Input
                id="worker-mem"
                required
                type="number"
                min="1"
                step="0.5"
                value={form.memoryGib}
                onChange={e => setForm({ ...form, memoryGib: e.target.value })}
              />
            </div>
            <div className="space-y-1.5">
              <label htmlFor="worker-disk" className="text-sm font-medium">磁盘（G）</label>
              <Input
                id="worker-disk"
                required
                type="number"
                min="1"
                step="1"
                value={form.diskGib}
                onChange={e => setForm({ ...form, diskGib: e.target.value })}
              />
            </div>
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={() => onOpenChange(false)}>
              取消
            </Button>
            <Button type="submit" disabled={busy}>
              {busy && <Loader2Icon className="size-3.5 animate-spin" />}
              {mode === "register" ? "完成纳管" : "保存容量"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function ResizeSpecDialog({
  instance,
  worker,
  specs,
  busy,
  onOpenChange,
  onConfirm,
}: {
  instance: AdminInstance | null;
  worker: HostedWorker | undefined;
  specs: AdminSpec[];
  busy: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: (specId: string) => void;
}) {
  const [specId, setSpecId] = useState("");

  useEffect(() => {
    if (instance) setSpecId(instance.specId);
  }, [instance]);

  const choices = useMemo(() => {
    if (!instance) return [];
    const list = specs.some(s => s.id === instance.specId) ? specs : [...specs, instance.spec];
    return list;
  }, [instance, specs]);

  return (
    <Dialog open={Boolean(instance)} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <SlidersHorizontalIcon className="size-4" />
            调整容器规格
          </DialogTitle>
          <DialogDescription>
            为 <span className="font-medium text-foreground">{instance?.agentName} / {instance?.shadowName}</span> 变更规格（仍在原节点 {instance?.workerId} 上运行）。
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-2.5">
          {choices.map(spec => {
            const fits = !worker || !instance ? true : workerFitsSpec(worker, spec, instance.spec);
            const selected = spec.id === specId;
            const isCurrent = spec.id === instance?.specId;
            return (
              <button
                key={spec.id}
                type="button"
                disabled={!fits}
                onClick={() => setSpecId(spec.id)}
                className={cn(
                  "flex w-full items-center justify-between gap-3 rounded-lg border px-3 py-2.5 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-50",
                  selected ? "border-primary bg-primary/5" : "border-border hover:bg-accent/40",
                )}
              >
                <div>
                  <div className="flex items-center gap-2 text-sm font-medium">
                    <span>{spec.name}</span>
                    {isCurrent && <Badge variant="secondary" className="h-4 px-1.5 text-[10px]">当前</Badge>}
                    {!fits && <Badge variant="outline" className="h-4 px-1.5 text-[10px] text-destructive">节点余量不足</Badge>}
                  </div>
                  <div className="mt-0.5 text-xs text-muted-foreground tabular-nums">
                    {spec.cpus} 核 CPU · {formatMemoryMib(spec.memoryMib)} 内存 · {spec.systemDiskGib ?? 10}G 系统盘 · {spec.diskGib}G 数据盘
                  </div>
                </div>
                {selected && <CheckCircle2Icon className="size-4 shrink-0 text-primary" />}
              </button>
            );
          })}
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" disabled={busy} onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <Button
            type="button"
            disabled={busy || !specId || specId === instance?.specId}
            onClick={() => onConfirm(specId)}
          >
            {busy && <Loader2Icon className="size-3.5 animate-spin" />}
            确认变更
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
