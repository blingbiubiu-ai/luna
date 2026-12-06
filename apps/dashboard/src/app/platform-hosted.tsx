import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangleIcon,
  CheckCircle2Icon,
  ClockIcon,
  CpuIcon,
  LayersIcon,
  Loader2Icon,
  PlusIcon,
  SearchIcon,
  ServerIcon,
  SlidersHorizontalIcon,
} from "lucide-react";
import { useEffect, useMemo, useState, type FormEvent } from "react";

import { BindWorkerDialog } from "@/components/bind-worker-dialog";
import { WorkerCapacityDialog, WorkerCard } from "@/components/worker-card";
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
import {
  approvePlacement,
  createWorkerSpec,
  formatBytes,
  formatGib,
  formatMemoryMib,
  IN_PROGRESS_UPGRADE_STATES,
  listPlacements,
  listWorkers,
  listWorkerSpecs,
  placementLimitsLabel,
  placementsQueryKey,
  ratio,
  rejectPlacement,
  releaseManifestQueryKey,
  releasePlacement,
  resizePlacement,
  setPlacementRoot,
  unbindWorker,
  updateWorker,
  updateWorkerSpec,
  workerFitsLimits,
  workerRemainingLabel,
  workerSpecsQueryKey,
  workersQueryKey,
  type PlacementDetail,
  type PlacementStatus,
  type WorkerInfo,
  type WorkerReleaseManifest,
  type WorkerSpec,
} from "@/lib/workers";

type TabId = "approvals" | "instances" | "workers" | "specs";
type ApprovalFilter = "pending" | "history";
type InstanceFilter = "open" | "active" | "releasing" | "released";

function hasPlatformWorkerIssue(worker: WorkerInfo): boolean {
  return !worker.connected || !worker.ready || !worker.isolationReady || !worker.capacity;
}

function isPlatformCandidate(worker: WorkerInfo): boolean {
  return !worker.paused && worker.connected && worker.ready && worker.isolationReady && Boolean(worker.capacity);
}

/** 托管容器: platform-managed Worker pool, specs, and placement approvals. */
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
  const [editSpecTarget, setEditSpecTarget] = useState<WorkerSpec | null>(null);
  const [capacityTarget, setCapacityTarget] = useState<WorkerInfo | null>(null);
  const [unbindTarget, setUnbindTarget] = useState<WorkerInfo | null>(null);
  const [resizeTarget, setResizeTarget] = useState<PlacementDetail | null>(null);
  const [releaseTarget, setReleaseTarget] = useState<PlacementDetail | null>(null);
  const [rejectTarget, setRejectTarget] = useState<PlacementDetail | null>(null);
  const [enableRootTarget, setEnableRootTarget] = useState<PlacementDetail | null>(null);

  const needAllPlacements = (tab === "approvals" && approvalFilter === "history") || (tab === "instances" && instanceFilter === "released");
  const placementStatuses: PlacementStatus[] | undefined = needAllPlacements ? undefined : ["pending", "active", "releasing"];

  const specsQuery = useQuery({
    queryKey: workerSpecsQueryKey(true),
    queryFn: ({ signal }) => listWorkerSpecs(true, signal),
  });

  const workersQuery = useQuery({
    queryKey: workersQueryKey("platform"),
    queryFn: ({ signal }) => listWorkers("platform", signal),
    refetchInterval: queryState => {
      const upgrading = queryState.state.data?.workers.some(
        w => w.upgrade && IN_PROGRESS_UPGRADE_STATES.has(w.upgrade.state),
      );
      return upgrading ? 2500 : 10_000;
    },
  });

  const placementsQuery = useQuery({
    queryKey: placementsQueryKey({ manager: "platform", status: needAllPlacements ? "all" : "open" }),
    queryFn: ({ signal }) => listPlacements({ manager: "platform", status: placementStatuses }, signal),
    refetchInterval: 10_000,
  });

  const releaseQuery = useQuery({
    queryKey: releaseManifestQueryKey,
    queryFn: ({ signal }) => apiFetch<WorkerReleaseManifest>("/worker/release/manifest.json", { signal }),
    staleTime: 30_000,
  });

  const invalidateAll = () => Promise.all([
    client.invalidateQueries({ queryKey: ["luna", "workers"] }),
    client.invalidateQueries({ queryKey: ["luna", "worker-specs"] }),
    client.invalidateQueries({ queryKey: ["luna", "placements"] }),
    client.invalidateQueries({ queryKey: ["luna", "shadow-placement"] }),
  ]);

  const act = useMutation({
    mutationFn: async (action: () => Promise<unknown>) => action(),
    onMutate: () => setError(""),
    onError: (cause: Error) => setError(cause.message),
    onSettled: () => {
      void invalidateAll();
    },
  });

  const specs = specsQuery.data?.specs ?? [];
  const activeSpecs = useMemo(() => specs.filter(spec => spec.status === "active"), [specs]);
  const workers = workersQuery.data?.workers ?? [];
  const unregisteredCount = useMemo(() => workers.filter(w => !w.capacity).length, [workers]);
  const workerMap = useMemo(() => new Map(workers.map(w => [w.workerId, w])), [workers]);

  const allPlacements = placementsQuery.data?.placements ?? [];
  const pending = useMemo(() => allPlacements.filter(row => row.status === "pending"), [allPlacements]);
  const approvalHistory = useMemo(
    () => allPlacements.filter(row => row.status !== "pending" && (row.decidedByAccountId || row.status === "rejected" || row.workerId)),
    [allPlacements],
  );
  const filteredPending = useMemo(() => {
    const q = approvalSearch.trim().toLowerCase();
    if (!q) return pending;
    return pending.filter(row =>
      row.agentName.toLowerCase().includes(q)
      || row.shadowName.toLowerCase().includes(q)
      || row.ownerAccountId.toLowerCase().includes(q)
      || (row.spec?.name.toLowerCase().includes(q) ?? false),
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
      || (row.spec?.name.toLowerCase().includes(q) ?? false),
    );
  }, [approvalHistory, approvalSearch]);

  const nonPending = useMemo(() => allPlacements.filter(row => row.status !== "pending" && row.status !== "rejected"), [allPlacements]);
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
        || (row.spec?.name.toLowerCase().includes(q) ?? false)
      );
    });
  }, [nonPending, instanceFilter, search]);

  // Cluster capacity KPIs
  const clusterTotals = useMemo(() => {
    return workers.reduce(
      (acc, w) => ({
        cpus: acc.cpus + (w.capacity?.cpus ?? 0),
        usedCpus: acc.usedCpus + w.allocated.cpus,
        memoryMib: acc.memoryMib + (w.capacity?.memoryMib ?? 0),
        usedMemoryMib: acc.usedMemoryMib + w.allocated.memoryMib,
        diskGib: acc.diskGib + (w.capacity?.diskGib ?? 0),
        usedDiskGib: acc.usedDiskGib + w.allocated.diskGib,
        registered: acc.registered + (w.capacity ? 1 : 0),
        online: acc.online + (w.connected ? 1 : 0),
        issues: acc.issues + (hasPlatformWorkerIssue(w) ? 1 : 0),
      }),
      { cpus: 0, usedCpus: 0, memoryMib: 0, usedMemoryMib: 0, diskGib: 0, usedDiskGib: 0, registered: 0, online: 0, issues: 0 },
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
              管理平台托管算力池、容器规格与用户分身放置申请。平台托管节点由平台绑定码接入，统一登记容量并接受审批调度。
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" variant="outline" onClick={() => setCreateSpecOpen(true)}>
              <PlusIcon className="size-4" />
              新建规格
            </Button>
            <BindWorkerDialog manager="platform" />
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
            {clusterTotals.registered > 0 ? (
              <div className="mt-2 space-y-1.5 text-[11px]">
                <MiniBar label="CPU" usedText={`${clusterTotals.usedCpus}/${clusterTotals.cpus}核`} pct={ratio(clusterTotals.usedCpus, clusterTotals.cpus)} />
                <MiniBar label="内存" usedText={`${formatGib(clusterTotals.usedMemoryMib)}/${formatGib(clusterTotals.memoryMib)}`} pct={ratio(clusterTotals.usedMemoryMib, clusterTotals.memoryMib)} />
                <MiniBar label="磁盘" usedText={`${clusterTotals.usedDiskGib}/${clusterTotals.diskGib}G`} pct={ratio(clusterTotals.usedDiskGib, clusterTotals.diskGib)} />
              </div>
            ) : (
              <p className="mt-2 text-xs text-muted-foreground">尚未登记节点容量</p>
            )}
          </button>

          <button
            type="button"
            onClick={() => setTab("workers")}
            className={cn(
              "rounded-xl border bg-card p-4 text-left transition-colors hover:bg-accent/30",
              tab === "workers" && "border-foreground/30 ring-1 ring-foreground/10",
              unregisteredCount > 0 && "border-primary/40",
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
              {unregisteredCount > 0 && (
                <span className="font-medium text-primary">{unregisteredCount} 台待登记容量</span>
              )}
              {clusterTotals.issues > 0 && (
                <span className="text-amber-700 dark:text-amber-400">{clusterTotals.issues} 台需关注</span>
              )}
              {unregisteredCount === 0 && clusterTotals.issues === 0 && workers.length > 0 && (
                <span className="text-emerald-700 dark:text-emerald-400">隔离保障正常</span>
              )}
            </div>
          </button>
        </section>

        {/* Main Tabbed Workspace */}
        <Tabs value={tab} onValueChange={v => setTab(v as TabId)} className="space-y-4">
          <TabsList className="h-auto flex-wrap">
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
              {unregisteredCount > 0 && (
                <Badge variant="secondary" className="h-5 px-1.5 text-[11px] text-primary">
                  {unregisteredCount} 待登记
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
                      <CardDescription>审批通过后立即锁定对应节点容量，分身将切换至平台托管容器运行。</CardDescription>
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
                              onApprove={input => act.mutate(() => approvePlacement(row.id, input))}
                              onReject={() => setRejectTarget(row)}
                            />
                          ))}
                        </TableBody>
                      </Table>
                    </div>
                  </CardContent>
                </Card>
              ) : (
                <div className="space-y-2.5 rounded-xl border border-dashed bg-muted/20 p-10 text-center">
                  <CheckCircle2Icon className="mx-auto size-8 text-emerald-500/70" />
                  <div>
                    <p className="text-sm font-medium text-foreground">
                      {approvalSearch.trim() ? "没有匹配的待审批申请" : "当前没有待审批的申请"}
                    </p>
                    <p className="mt-1 text-xs text-muted-foreground">
                      {approvalSearch.trim()
                        ? "请尝试更换搜索关键词。"
                        : "用户在分身「设置容器」中选择平台托管规格并提交申请后，会显示在这里等待管理员审批。"}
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
                          <Badge variant="secondary" className="font-normal">{placementLimitsLabel(row)}</Badge>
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
                        <TableHead>规格 / 限额</TableHead>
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
                                  <div className="text-sm font-medium">{row.spec?.name ?? "自定义限额"}</div>
                                  <div className="text-xs text-muted-foreground tabular-nums">
                                    {row.cpus !== null && row.memoryMib !== null
                                      ? `${row.cpus} 核 · ${formatMemoryMib(row.memoryMib)}${row.systemDiskGib !== null ? ` · ${row.systemDiskGib}G 系统盘` : ""}${row.dataDiskGib !== null ? ` + ${row.dataDiskGib}G 数据盘` : ""}`
                                      : "默认限额"}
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
                              {typeof row.dataDiskUsedBytes === "number" && row.dataDiskGib !== null ? (
                                <div className="min-w-24 space-y-1">
                                  <div className="font-mono text-xs tabular-nums text-foreground">
                                    {formatBytes(row.dataDiskUsedBytes)}
                                    <span className="text-muted-foreground"> / {row.dataDiskGib}G</span>
                                  </div>
                                  <div className="h-1.5 w-24 overflow-hidden rounded-full bg-muted">
                                    <div
                                      className={cn(
                                        "h-full rounded-full",
                                        ratio(row.dataDiskUsedBytes, row.dataDiskGib * 1024 ** 3) >= 90
                                          ? "bg-destructive"
                                          : ratio(row.dataDiskUsedBytes, row.dataDiskGib * 1024 ** 3) >= 75
                                            ? "bg-amber-500"
                                            : "bg-primary",
                                      )}
                                      style={{ width: `${ratio(row.dataDiskUsedBytes, row.dataDiskGib * 1024 ** 3)}%` }}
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
                                  <span className="max-w-44 truncate" title={row.workerId}>{row.workerId}</span>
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
                                      else act.mutate(() => setPlacementRoot(row.id, false));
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
                              <PlacementStatusBadge status={row.status} />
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
                      ? "请尝试更换搜索关键词或切换到「已释放」。"
                      : "用户在分身设置中提交平台托管申请并经管理员批准后，将显示在这里。"}
                  </p>
                </div>
              )}
            </section>
          </TabsContent>

          {/* TAB 3: PLATFORM WORKERS */}
          <TabsContent value="workers" className="space-y-5">
            {workers.length > 0 ? (
              <div className="grid gap-4 lg:grid-cols-2" aria-label="平台托管 Worker">
                {workers.map(worker => (
                  <WorkerCard
                    key={worker.workerId}
                    worker={worker}
                    release={releaseQuery.data}
                    busy={act.isPending}
                    onTogglePaused={paused => act.mutate(() => updateWorker(worker.workerId, { paused }))}
                    onEditCapacity={() => setCapacityTarget(worker)}
                    onUnbind={() => setUnbindTarget(worker)}
                    onUpgradeStarted={() => void invalidateAll()}
                  />
                ))}
              </div>
            ) : (
              <div className="space-y-3 rounded-xl border border-dashed bg-muted/20 p-10 text-center">
                <ServerIcon className="mx-auto size-8 text-muted-foreground/60" />
                <div>
                  <p className="text-sm font-medium text-foreground">还没有平台托管 Worker</p>
                  <p className="mt-1 text-xs text-muted-foreground">
                    点击下方按钮生成平台绑定码并部署 Worker，节点绑定后即可在此登记容量上线。
                  </p>
                </div>
                <div className="pt-1">
                  <BindWorkerDialog manager="platform" />
                </div>
              </div>
            )}
          </TabsContent>

          {/* TAB 4: SPECS */}
          <TabsContent value="specs" className="space-y-4">
            <div>
              <h2 className="text-sm font-medium text-foreground">容器规格目录</h2>
              <p className="text-xs text-muted-foreground">
                每个规格包含 CPU、内存、系统盘（/ 可写层）与数据盘（/home/luna）配额。放置记录保存限额快照，因此规格可随时自由调整，不影响已开通的容器。
              </p>
            </div>

            {specs.length > 0 ? (
              <div className="overflow-x-auto rounded-xl border bg-card">
                <Table aria-label="容器规格">
                  <TableHeader className="bg-muted/40">
                    <TableRow>
                      <TableHead>规格名称</TableHead>
                      <TableHead>CPU</TableHead>
                      <TableHead>内存</TableHead>
                      <TableHead>系统盘</TableHead>
                      <TableHead>数据盘</TableHead>
                      <TableHead>在用放置</TableHead>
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
                        <TableCell className="tabular-nums">{spec.systemDiskGib}G</TableCell>
                        <TableCell className="tabular-nums">{spec.diskGib}G</TableCell>
                        <TableCell className="tabular-nums text-muted-foreground">{spec.inUseCount ?? 0}</TableCell>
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
                              onClick={() => act.mutate(() => updateWorkerSpec(spec.id, {
                                status: spec.status === "active" ? "disabled" : "active",
                              }))}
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
              <div className="space-y-3 rounded-xl border border-dashed bg-muted/20 p-10 text-center">
                <p className="text-sm font-medium text-foreground">还没有配置容器规格</p>
                <p className="text-xs text-muted-foreground">创建规格（如 S / M / L）后，用户即可在分身设置中选择该规格。</p>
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
                () => updateWorkerSpec(editSpecTarget.id, body),
                { onSuccess: () => setEditSpecTarget(null) },
              );
            } else {
              act.mutate(
                () => createWorkerSpec(body),
                { onSuccess: () => setCreateSpecOpen(false) },
              );
            }
          }}
        />

        {/* Dialog: Register / Edit Worker Capacity */}
        <WorkerCapacityDialog
          worker={capacityTarget}
          open={Boolean(capacityTarget)}
          onOpenChange={open => { if (!open) setCapacityTarget(null); }}
          busy={act.isPending}
          onSubmit={capacity => {
            if (!capacityTarget) return;
            act.mutate(
              () => updateWorker(capacityTarget.workerId, { capacity }),
              { onSuccess: () => setCapacityTarget(null) },
            );
          }}
        />

        {/* Dialog: Resize Placement Spec */}
        <ResizeSpecDialog
          placement={resizeTarget}
          worker={resizeTarget?.workerId ? workerMap.get(resizeTarget.workerId) : undefined}
          specs={activeSpecs}
          busy={act.isPending}
          onOpenChange={open => { if (!open) setResizeTarget(null); }}
          onConfirm={specId => {
            if (!resizeTarget) return;
            act.mutate(
              () => resizePlacement(resizeTarget.id, { specId }),
              { onSuccess: () => setResizeTarget(null) },
            );
          }}
        />

        {/* AlertDialog: Release Placement */}
        <AlertDialog open={Boolean(releaseTarget)} onOpenChange={open => { if (!open && !act.isPending) setReleaseTarget(null); }}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>释放托管容器？</AlertDialogTitle>
              <AlertDialogDescription>
                即将释放 <span className="font-medium text-foreground">{releaseTarget?.agentName} / {releaseTarget?.shadowName}</span> 的托管容器。该分身在托管节点上的 HOME、登录状态与文件将被永久删除，分身将恢复按个人 Worker 规则运行。此操作不可撤销。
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
                  act.mutate(() => releasePlacement(releaseTarget.id, true), { onSuccess: () => setReleaseTarget(null) });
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
                拒绝 <span className="font-medium text-foreground">{rejectTarget?.agentName} / {rejectTarget?.shadowName}</span> 申请的 {rejectTarget ? placementLimitsLabel(rejectTarget) : ""} 后，该分身将继续使用个人 Worker 规则运行，用户可重新提交申请。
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
                  act.mutate(() => rejectPlacement(rejectTarget.id), { onSuccess: () => setRejectTarget(null) });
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
                    () => setPlacementRoot(enableRootTarget.id, true),
                    { onSuccess: () => setEnableRootTarget(null) },
                  );
                }}
              >
                确认允许 Root
              </Button>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>

        {/* AlertDialog: Unbind Platform Worker */}
        <AlertDialog open={Boolean(unbindTarget)} onOpenChange={open => { if (!open && !act.isPending) setUnbindTarget(null); }}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>解绑托管节点？</AlertDialogTitle>
              <AlertDialogDescription>
                将 <span className="font-mono text-foreground">{unbindTarget?.workerId}</span> 从平台托管池解绑后，它将不再参与托管容器分配。如需重新加入，请使用新的平台绑定码重新绑定。
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel disabled={act.isPending}>取消</AlertDialogCancel>
              <Button
                type="button"
                variant="destructive"
                disabled={act.isPending}
                onClick={() => {
                  if (!unbindTarget) return;
                  act.mutate(
                    () => unbindWorker(unbindTarget.workerId),
                    { onSuccess: () => setUnbindTarget(null) },
                  );
                }}
              >
                确认解绑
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

function PlacementStatusBadge({ status }: { status: PlacementStatus }) {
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
  row: PlacementDetail;
  workers: WorkerInfo[];
  busy: boolean;
  onApprove(input: { rootAllowed: boolean; workerId?: string }): void;
  onReject(): void;
}) {
  const [rootAllowed, setRoot] = useState(false);
  const [workerId, setWorker] = useState("");
  const needed = {
    cpus: row.cpus,
    memoryMib: row.memoryMib,
    dataDiskGib: row.dataDiskGib,
    systemDiskGib: row.systemDiskGib,
  };
  const acceptingWorkers = workers.filter(w => !w.paused);
  const eligibleWorkers = acceptingWorkers.filter(w => isPlatformCandidate(w) && workerFitsLimits(w, needed));
  const anyFits = eligibleWorkers.length > 0;

  const options = [
    {
      value: "",
      label: anyFits ? "自动选择可用节点" : "自动选择（当前无符合条件的节点）",
      textLabel: "自动选择可用节点",
    },
    ...acceptingWorkers.map(w => {
      const candidate = isPlatformCandidate(w);
      const fits = candidate && workerFitsLimits(w, needed);
      const reason = !w.connected
        ? "离线"
        : !w.ready
          ? "未就绪"
          : !w.capacity
            ? "未登记容量"
            : !w.isolationReady
              ? "隔离未就绪"
              : fits
                ? workerRemainingLabel(w)
                : "容量不足";
      return {
        value: w.workerId,
        disabled: !fits,
        textLabel: `${w.workerId} · ${reason}`,
        label: (
          <div className="flex flex-col">
            <span className="font-mono text-xs">{w.workerId}</span>
            <span className="text-[11px] text-muted-foreground">{reason}</span>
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
        <Badge variant="secondary" className="font-normal">{placementLimitsLabel(row)}</Badge>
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

function SpecFormDialog({
  mode,
  open,
  initial,
  onOpenChange,
  busy,
  onSubmit,
}: {
  mode: "create" | "edit";
  open: boolean;
  initial?: WorkerSpec;
  onOpenChange: (open: boolean) => void;
  busy: boolean;
  onSubmit: (body: { name: string; cpus: number; memoryMib: number; diskGib: number; systemDiskGib: number; maxInstances: number | null }) => void;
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
          <DialogTitle>{mode === "edit" ? "编辑容器规格" : "新建容器规格"}</DialogTitle>
          <DialogDescription>
            {mode === "edit"
              ? "修改该规格的资源配额与数量上限。已有放置保留各自快照，仅对新申请或调整生效。"
              : "创建后用户可在分身「设置容器」中选择该规格。"}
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

function ResizeSpecDialog({
  placement,
  worker,
  specs,
  busy,
  onOpenChange,
  onConfirm,
}: {
  placement: PlacementDetail | null;
  worker: WorkerInfo | undefined;
  specs: WorkerSpec[];
  busy: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: (specId: string) => void;
}) {
  const [specId, setSpecId] = useState("");

  useEffect(() => {
    if (placement) setSpecId(placement.specId ?? "");
  }, [placement]);

  const choices = useMemo(() => {
    if (!placement) return [];
    if (placement.spec && !specs.some(s => s.id === placement.spec!.id)) {
      return [...specs, placement.spec];
    }
    return specs;
  }, [placement, specs]);

  return (
    <Dialog open={Boolean(placement)} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <SlidersHorizontalIcon className="size-4" />
            调整容器规格
          </DialogTitle>
          <DialogDescription>
            为 <span className="font-medium text-foreground">{placement?.agentName} / {placement?.shadowName}</span> 变更规格（仍在原节点 {placement?.workerId} 上运行）。
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-2.5">
          {choices.map(spec => {
            const fits = !worker || !placement
              ? true
              : workerFitsLimits(
                  worker,
                  { cpus: spec.cpus, memoryMib: spec.memoryMib, dataDiskGib: spec.diskGib, systemDiskGib: spec.systemDiskGib },
                  { cpus: placement.cpus, memoryMib: placement.memoryMib, dataDiskGib: placement.dataDiskGib, systemDiskGib: placement.systemDiskGib },
                );
            const selected = spec.id === specId;
            const isCurrent = spec.id === placement?.specId;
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
                    {spec.cpus} 核 CPU · {formatMemoryMib(spec.memoryMib)} 内存 · {spec.systemDiskGib}G 系统盘 · {spec.diskGib}G 数据盘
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
            disabled={busy || !specId || specId === placement?.specId}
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
