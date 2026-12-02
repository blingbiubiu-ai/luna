import { useEffect, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { upgradeWorker, type WorkerHealth, type WorkerReleaseManifest } from "@/lib/workers";

export interface UpgradeableWorker {
  workerId: string;
  workerVersion?: string | null;
  managedBinary?: boolean;
  imageRef?: string | null;
  imageVariant?: string | null;
  imageDigest?: string | null;
  health?: WorkerHealth | null;
}

function shortDigest(digest?: string | null): string {
  if (!digest) return "未知";
  return digest.startsWith("sha256:") ? digest.slice(0, 19) : digest.slice(0, 16);
}

export function UpgradeWorkerDialog({
  worker,
  release,
  hasNewWorkerVersion,
  hasNewImageVersion,
  isUpgrading,
  upgradingLabel,
  onSuccess,
}: {
  worker: UpgradeableWorker;
  release: WorkerReleaseManifest | undefined;
  hasNewWorkerVersion: boolean;
  hasNewImageVersion: boolean;
  isUpgrading: boolean;
  upgradingLabel: string;
  onSuccess?: () => void;
}) {
  const client = useQueryClient();
  const [open, setOpen] = useState(false);

  const workerImageVariant = worker.imageVariant ?? worker.health?.imageVariant ?? null;
  const workerImageRef = worker.imageRef ?? worker.health?.imageRef ?? null;
  const workerImageDigest = worker.health?.imageRepoDigest ?? worker.imageDigest ?? worker.health?.imageDigest ?? null;
  const currentVersion = worker.workerVersion ?? worker.health?.workerVersion ?? "未知";
  const managedBinary = worker.managedBinary ?? worker.health?.managedBinary;

  const detectedVariant: "developer" | "general" =
    workerImageVariant === "developer" || workerImageRef?.includes("luna-runner-developer")
      ? "developer"
      : "general";
  const platformImage = release?.images[detectedVariant]?.image ?? "";
  const defaultImage =
    (hasNewImageVersion && platformImage)
    || (workerImageRef && workerImageRef.includes("/") ? workerImageRef : platformImage)
    || workerImageRef
    || "";

  const [doUpgradeWorker, setDoUpgradeWorker] = useState(hasNewWorkerVersion && managedBinary !== false);
  const [doUpgradeImage, setDoUpgradeImage] = useState(hasNewImageVersion);
  const [imageRef, setImageRef] = useState(defaultImage);

  useEffect(() => {
    if (open) {
      setDoUpgradeWorker(Boolean(hasNewWorkerVersion && managedBinary !== false));
      setDoUpgradeImage(Boolean(hasNewImageVersion));
      setImageRef(defaultImage);
    }
  }, [open, defaultImage, hasNewWorkerVersion, hasNewImageVersion, managedBinary]);

  const mutation = useMutation({
    mutationFn: () => {
      const trimmedImage = imageRef.trim();
      return upgradeWorker(worker.workerId, {
        upgradeWorker: doUpgradeWorker,
        upgradeImage: doUpgradeImage && Boolean(trimmedImage),
        ...(doUpgradeImage && trimmedImage ? { imageRef: trimmedImage } : {}),
      });
    },
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ["luna", "workers"] });
      onSuccess?.();
      setOpen(false);
    },
  });

  const targetVersion = release?.worker.version ?? "未知";
  const canSubmit = (doUpgradeWorker || (doUpgradeImage && imageRef.trim().length > 0)) && !mutation.isPending;

  return <Dialog open={open} onOpenChange={next => {
    if (!next && mutation.isPending) return;
    setOpen(next);
    if (!next) mutation.reset();
  }}>
    <DialogTrigger asChild>
      <Button
        size="sm"
        variant={hasNewWorkerVersion ? "default" : "outline"}
        disabled={isUpgrading}
      >
        {isUpgrading ? upgradingLabel : "一键升级"}
      </Button>
    </DialogTrigger>
    <DialogContent className="sm:max-w-lg">
      <DialogHeader>
        <DialogTitle>升级 Worker</DialogTitle>
        <DialogDescription>
          确认目标版本后将在后台拉取并切换，正在运行中的任务不会被中断。
        </DialogDescription>
      </DialogHeader>

      <div className="space-y-4 text-sm">
        <div className="rounded-md border bg-muted/30 p-3 space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <span className="font-medium">Worker 程序</span>
            <label className="flex items-center gap-1.5 text-xs">
              <input
                type="checkbox"
                checked={doUpgradeWorker}
                disabled={managedBinary === false}
                onChange={e => setDoUpgradeWorker(e.target.checked)}
              />
              同步升级程序
            </label>
          </div>
          <p className="font-mono text-xs text-muted-foreground">
            当前版本：{currentVersion} → 目标版本：{targetVersion}
            {hasNewWorkerVersion
              ? "（有更新）"
              : currentVersion !== "未知" && currentVersion === targetVersion
                ? "（已是最新）"
                : ""}
          </p>
          {managedBinary === false && (
            <p className="text-xs text-muted-foreground">
              该节点非一键部署托管安装（如 systemd 手动部署），本次仅支持在线升级容器镜像。
            </p>
          )}
        </div>

        <div className="rounded-md border p-3 space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className="font-medium">容器镜像</span>
            <label className="flex items-center gap-1.5 text-xs">
              <input
                type="checkbox"
                checked={doUpgradeImage}
                onChange={e => setDoUpgradeImage(e.target.checked)}
              />
              拉取并切换镜像
            </label>
          </div>
          <div className="space-y-0.5 font-mono text-xs text-muted-foreground">
            <p>当前镜像：{workerImageRef ?? "未记录（将按下方目标镜像拉取）"}</p>
            {(() => {
              const matchedRelease =
                imageRef === release?.images.developer.image
                  ? release?.images.developer
                  : imageRef === release?.images.general.image
                    ? release?.images.general
                    : release?.images[detectedVariant];
              const currentD = shortDigest(workerImageDigest);
              const targetLabel = matchedRelease?.version
                ? `${matchedRelease.version}${matchedRelease.digest ? ` (${shortDigest(matchedRelease.digest)})` : ""}`
                : matchedRelease?.digest
                  ? shortDigest(matchedRelease.digest)
                  : null;
              return <p>
                镜像版本：{currentD}
                {targetLabel ? ` → ${targetLabel}${hasNewImageVersion ? "（有更新）" : "（已是最新）"}` : ""}
              </p>;
            })()}
          </div>

          {doUpgradeImage && (
            <div className="space-y-2 pt-1">
              <div className="flex flex-wrap gap-2">
                {release?.images.general && (
                  <Button
                    type="button"
                    size="sm"
                    variant={imageRef === release.images.general.image ? "default" : "outline"}
                    onClick={() => setImageRef(release.images.general.image)}
                  >
                    通用版 (General)
                  </Button>
                )}
                {release?.images.developer && (
                  <Button
                    type="button"
                    size="sm"
                    variant={imageRef === release.images.developer.image ? "default" : "outline"}
                    onClick={() => setImageRef(release.images.developer.image)}
                  >
                    开发版 (Developer)
                  </Button>
                )}
              </div>
              <div className="space-y-1">
                <label htmlFor={`upgrade-image-${worker.workerId}`} className="text-xs text-muted-foreground">
                  目标镜像地址
                </label>
                <Input
                  id={`upgrade-image-${worker.workerId}`}
                  value={imageRef}
                  onChange={e => setImageRef(e.target.value)}
                  placeholder="hub.byted.org/wukong_devbox/luna-runner:latest"
                  className="font-mono text-xs"
                />
              </div>
            </div>
          )}
        </div>

        {mutation.error && (
          <p role="alert" className="text-xs text-destructive">
            触发升级失败：{mutation.error.message}
          </p>
        )}

        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" disabled={mutation.isPending} onClick={() => setOpen(false)}>
            取消
          </Button>
          <Button type="button" disabled={!canSubmit} onClick={() => mutation.mutate()}>
            {mutation.isPending ? "正在下发…" : "确认升级"}
          </Button>
        </div>
      </div>
    </DialogContent>
  </Dialog>;
}
