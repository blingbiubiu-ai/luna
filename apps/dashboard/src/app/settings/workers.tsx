import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { Loader2Icon, ServerIcon } from "lucide-react";
import { useState } from "react";

import { AccountPageRedirect } from "@/components/account-page-redirect";
import { BindWorkerDialog } from "@/components/bind-worker-dialog";
import { PageHeader } from "@/components/page-header";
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
import { Button } from "@/components/ui/button";
import { apiFetch } from "@/lib/api/client";
import {
  IN_PROGRESS_UPGRADE_STATES,
  listWorkers,
  releaseManifestQueryKey,
  unbindWorker,
  updateWorker,
  workersQueryKey,
  type WorkerCapacity,
  type WorkerInfo,
  type WorkerReleaseManifest,
} from "@/lib/workers";

/** Workers moved to the account-level page on the platform rail. */
export const Route = createFileRoute("/$agentId/settings/workers/")({
  component: () => <AccountPageRedirect page="workers" />,
});

/**
 * The signed-in account's Workers, which serve all of its personal Agents, or with `teamId` a
 * team's Workers, which serve the team's Agents and are managed by its owners and admins.
 */
export function AccountWorkers({ teamId }: { readonly teamId?: string } = {}) {
  const manager = teamId ? "team" as const : "account" as const;
  const client = useQueryClient();
  const [capacityTarget, setCapacityTarget] = useState<WorkerInfo | null>(null);
  const [unbindTarget, setUnbindTarget] = useState<WorkerInfo | null>(null);

  const query = useQuery({
    queryKey: workersQueryKey(manager, teamId),
    queryFn: ({ signal }) => listWorkers(manager, signal, teamId),
    refetchInterval: queryState => {
      const hasActiveUpgrade = queryState.state.data?.workers.some(
        w => w.upgrade && IN_PROGRESS_UPGRADE_STATES.has(w.upgrade.state),
      );
      return hasActiveUpgrade ? 2000 : 5000;
    },
  });

  const releaseQuery = useQuery({
    queryKey: releaseManifestQueryKey,
    queryFn: ({ signal }) => apiFetch<WorkerReleaseManifest>("/worker/release/manifest.json", { signal }),
    staleTime: 30_000,
  });

  const invalidate = () => client.invalidateQueries({ queryKey: workersQueryKey(manager, teamId) });

  const patch = useMutation({
    mutationFn: ({ workerId, body }: { workerId: string; body: { paused?: boolean; capacity?: WorkerCapacity | null } }) =>
      updateWorker(workerId, body),
    onSuccess: () => {
      void invalidate();
      setCapacityTarget(null);
    },
  });

  const unbind = useMutation({
    mutationFn: (workerId: string) => unbindWorker(workerId),
    onSuccess: () => {
      void invalidate();
      setUnbindTarget(null);
    },
  });

  const workers = query.data?.workers ?? [];
  const latestWorkerVersion = releaseQuery.data?.worker.version ?? null;
  const actionError = patch.error ?? unbind.error;

  return (
    <main className="mx-auto w-full min-w-0 max-w-6xl space-y-6 p-6">
      <PageHeader title={teamId ? "团队节点" : "节点"}
        description={`${teamId ? "团队的执行节点，只供团队的智能体使用" : "我的执行节点，供你所有的智能体使用"}${latestWorkerVersion ? ` · 平台 Worker 版本 ${latestWorkerVersion}` : ""}`}
        actions={<BindWorkerDialog manager={manager} {...(teamId ? { teamId } : {})} />} />

      {query.error && <p role="alert" className="text-sm text-destructive">无法加载 Worker。{query.error.message}</p>}
      {actionError && <p role="alert" className="text-sm text-destructive">操作失败：{actionError.message}</p>}
      {query.isLoading && <p className="text-sm text-muted-foreground">正在加载…</p>}

      {query.data && (
        <section className="space-y-3">
          <h2 className="text-sm font-medium text-muted-foreground">已绑定（{workers.length}）</h2>
          {workers.length > 0 ? (
            <div className="grid gap-4 lg:grid-cols-2" aria-label="已绑定的 Worker">
              {workers.map(worker => (
                <WorkerCard
                  key={worker.workerId}
                  worker={worker}
                  release={releaseQuery.data}
                  busy={patch.isPending || unbind.isPending}
                  onTogglePaused={paused => patch.mutate({ workerId: worker.workerId, body: { paused } })}
                  onEditCapacity={() => setCapacityTarget(worker)}
                  onUnbind={() => setUnbindTarget(worker)}
                  onUpgradeStarted={() => void invalidate()}
                />
              ))}
            </div>
          ) : (
            <div className="space-y-3 rounded-xl border border-dashed bg-muted/20 p-10 text-center">
              <ServerIcon className="mx-auto size-8 text-muted-foreground/60" />
              <div>
                <p className="text-sm font-medium text-foreground">尚未绑定节点</p>
                <p className="mt-1 text-xs text-muted-foreground">
                  {teamId ? "团队智能体只在团队节点或平台托管节点上运行；绑定节点后即可执行任务。" : "接入自己的 Worker 后，你所有的智能体都可以用它执行任务。"}
                </p>
              </div>
              <div className="pt-1">
                <BindWorkerDialog manager={manager} {...(teamId ? { teamId } : {})} />
              </div>
            </div>
          )}
        </section>
      )}

      <WorkerCapacityDialog
        worker={capacityTarget}
        open={Boolean(capacityTarget)}
        onOpenChange={open => { if (!open && !patch.isPending) setCapacityTarget(null); }}
        busy={patch.isPending}
        onSubmit={capacity => {
          if (!capacityTarget) return;
          patch.mutate({ workerId: capacityTarget.workerId, body: { capacity } });
        }}
      />

      <AlertDialog open={Boolean(unbindTarget)} onOpenChange={open => { if (!open && !unbind.isPending) setUnbindTarget(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>解绑 Worker？</AlertDialogTitle>
            <AlertDialogDescription>
              解绑 <span className="font-mono text-foreground">{unbindTarget?.workerId}</span> 后，{teamId ? "团队" : "你所有"}智能体中指向该 Worker 的分身将无法继续在其上执行。确认解绑？
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={unbind.isPending}>取消</AlertDialogCancel>
            <Button
              type="button"
              variant="destructive"
              disabled={unbind.isPending || !unbindTarget}
              onClick={() => unbindTarget && unbind.mutate(unbindTarget.workerId)}
            >
              {unbind.isPending && <Loader2Icon className="size-3.5 animate-spin" />}
              确认解绑
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </main>
  );
}
