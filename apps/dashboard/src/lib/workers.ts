import { apiFetch } from "@/lib/api/client";

export type WorkerManagerKind = "account" | "platform" | "team";
export type PlacementStatus = "pending" | "active" | "releasing" | "released" | "rejected";

export interface WorkerIsolation {
  dataDiskQuota: boolean;
  systemDiskLimit: boolean;
  networkIsolation: boolean;
  reasons: string[];
}

export interface WorkerUpgradeStatus {
  state: "idle" | "pulling_image" | "downloading_worker" | "restarting" | "succeeded" | "failed";
  targetVersion?: string;
  targetImage?: string;
  message?: string;
  updatedAt: number;
}

export interface WorkerCapacity {
  cpus: number;
  memoryMib: number;
  diskGib: number;
}

export interface WorkerHealth {
  ready?: boolean;
  capacity?: number;
  occupied?: number;
  projects?: string[];
  capabilities?: string[];
  imageDigest?: string;
  imageRepoDigest?: string;
  imageRef?: string;
  imageVariant?: string;
  workerVersion?: string;
  managedBinary?: boolean;
  upgrade?: WorkerUpgradeStatus;
  isolation?: WorkerIsolation;
  revision?: string;
  desiredRevision?: string;
  error?: string;
}

export interface WorkerInfo {
  workerId: string;
  managerKind: WorkerManagerKind;
  managerAccountId: string | null;
  paused: boolean;
  capacity: WorkerCapacity | null;
  allocated: WorkerCapacity;
  activePlacements: number;
  updatedByAccountId: string;
  updatedAt: number;
  connected: boolean;
  online: boolean;
  ready: boolean;
  revoked: boolean;
  draining: boolean;
  local: boolean;
  isolation: WorkerIsolation | null;
  isolationReady: boolean;
  workerVersion: string | null;
  imageRef: string | null;
  imageVariant: string | null;
  imageDigest: string | null;
  managedBinary: boolean;
  upgrade: WorkerUpgradeStatus | null;
  capabilities: string[];
  health: WorkerHealth | null;
  lastHeartbeatAt: number | null;
}

export interface WorkerSpec {
  id: string;
  name: string;
  cpus: number;
  memoryMib: number;
  diskGib: number;
  systemDiskGib: number;
  maxInstances: number | null;
  status: "active" | "disabled";
  createdByAccountId?: string;
  createdAt?: number;
  updatedAt?: number;
  availableCount?: number;
  inUseCount?: number;
}

export interface CustomLimitsInput {
  cpus: number;
  memoryMib: number;
  dataDiskGib?: number;
  systemDiskGib?: number;
}

export interface PlacementRow {
  id: string;
  agentId: string;
  shadowId: string;
  managerKind: WorkerManagerKind;
  workerId: string | null;
  specId: string | null;
  cpus: number | null;
  memoryMib: number | null;
  dataDiskGib: number | null;
  systemDiskGib: number | null;
  reserved: boolean;
  rootAllowed: boolean;
  status: PlacementStatus;
  requestedByAccountId: string;
  decidedByAccountId: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface PlacementInfo extends PlacementRow {
  spec?: WorkerSpec | null;
  dataDiskUsedBytes?: number;
}

export interface PlacementDetail extends PlacementInfo {
  spec: WorkerSpec | null;
  agentName: string;
  shadowName: string;
  ownerAccountId: string;
}

export interface DiskLimitIneffective {
  dataDisk: boolean;
  systemDisk: boolean;
  reasons: string[];
}

export interface ShadowPlacementResponse {
  placement: PlacementInfo | null;
  /** Whose Workers the Agent may be pinned to: the owner's account, or its team. */
  workerManager?: "account" | "team";
  teamId?: string | null;
  workers: WorkerInfo[];
  specs: WorkerSpec[];
  diskLimitIneffective: DiskLimitIneffective | null;
}

export interface WorkerReleaseManifest {
  worker: {
    available: boolean;
    version: string | null;
    sha256: string | null;
    size: number;
    downloadPath: string;
  };
  images: {
    general: { variant: "general"; label: string; image: string; version?: string | null; digest?: string | null };
    developer: { variant: "developer"; label: string; image: string; version?: string | null; digest?: string | null };
  };
}

export interface BindingCodeResponse {
  code: string;
  expiresAt: number;
  manager: WorkerManagerKind;
}

export const IN_PROGRESS_UPGRADE_STATES = new Set<WorkerUpgradeStatus["state"]>([
  "pulling_image",
  "downloading_worker",
  "restarting",
]);

// Query keys
export const workersQueryKey = (manager: WorkerManagerKind, teamId?: string) => ["luna", "workers", manager, teamId ?? ""] as const;
export const workerSpecsQueryKey = (includeDisabled = false) =>
  ["luna", "worker-specs", includeDisabled ? "all" : "active"] as const;
export const placementsQueryKey = (filter?: { manager?: WorkerManagerKind; status?: string }) =>
  ["luna", "placements", filter?.manager ?? "all", filter?.status ?? "all"] as const;
export const shadowPlacementQueryKey = (agentId: string, shadowId: string) =>
  ["luna", "shadow-placement", agentId, shadowId] as const;
export const releaseManifestQueryKey = ["/worker/release/manifest.json"] as const;

// Worker API
export function listWorkers(manager: WorkerManagerKind, signal?: AbortSignal, teamId?: string) {
  const team = manager === "team" && teamId ? `&teamId=${encodeURIComponent(teamId)}` : "";
  return apiFetch<{ workers: WorkerInfo[] }>(`/workers?manager=${encodeURIComponent(manager)}${team}`, { signal });
}

/** A ten-minute code that pairs a Worker with the account, the platform, or a team (`teamId`). */
export function createBindingCode(manager: WorkerManagerKind, teamId?: string) {
  return apiFetch<BindingCodeResponse>("/workers/binding-code", {
    method: "POST",
    body: JSON.stringify(manager === "team" ? { manager, teamId } : { manager }),
  });
}

export function updateWorker(
  workerId: string,
  body: { paused?: boolean; capacity?: WorkerCapacity | null },
) {
  return apiFetch<{ worker: WorkerInfo }>(`/workers/${encodeURIComponent(workerId)}`, {
    method: "PATCH",
    body: JSON.stringify(body),
  });
}

export function upgradeWorker(
  workerId: string,
  body: { upgradeWorker?: boolean; upgradeImage?: boolean; imageRef?: string },
) {
  return apiFetch<{ ok: boolean; result: unknown }>(`/workers/${encodeURIComponent(workerId)}/upgrade`, {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export function unbindWorker(workerId: string) {
  return apiFetch<{ ok: boolean }>(`/workers/${encodeURIComponent(workerId)}`, {
    method: "DELETE",
  });
}

// Worker Specs API
export function listWorkerSpecs(includeDisabled = false, signal?: AbortSignal) {
  const qs = includeDisabled ? "?includeDisabled=true" : "";
  return apiFetch<{ specs: WorkerSpec[] }>(`/worker-specs${qs}`, { signal });
}

export function createWorkerSpec(body: {
  name: string;
  cpus: number;
  memoryMib: number;
  diskGib: number;
  systemDiskGib?: number;
  maxInstances?: number | null;
}) {
  return apiFetch<{ spec: WorkerSpec }>("/worker-specs", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export function updateWorkerSpec(
  id: string,
  body: {
    name?: string;
    cpus?: number;
    memoryMib?: number;
    diskGib?: number;
    systemDiskGib?: number;
    maxInstances?: number | null;
    status?: "active" | "disabled";
  },
) {
  return apiFetch<{ spec: WorkerSpec }>(`/worker-specs/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify(body),
  });
}

// Shadow Placement API
export function getShadowPlacement(agentId: string, shadowId: string, signal?: AbortSignal) {
  return apiFetch<ShadowPlacementResponse>(
    `/agents/${encodeURIComponent(agentId)}/shadows/${encodeURIComponent(shadowId)}/placement`,
    { signal },
  );
}

export function putShadowPlacement(
  agentId: string,
  shadowId: string,
  body: {
    manager: WorkerManagerKind;
    workerId?: string | null;
    specId?: string | null;
    limits?: CustomLimitsInput | null;
  },
) {
  return apiFetch<{ placement: PlacementInfo | null }>(
    `/agents/${encodeURIComponent(agentId)}/shadows/${encodeURIComponent(shadowId)}/placement`,
    {
      method: "PUT",
      body: JSON.stringify(body),
    },
  );
}

export function deleteShadowPlacement(agentId: string, shadowId: string, purge?: boolean) {
  const qs = purge === undefined ? "" : `?purge=${purge ? "true" : "false"}`;
  return apiFetch<{ placement: PlacementRow | null }>(
    `/agents/${encodeURIComponent(agentId)}/shadows/${encodeURIComponent(shadowId)}/placement${qs}`,
    { method: "DELETE" },
  );
}

// Admin Placements API
export function listPlacements(
  filter: { manager?: WorkerManagerKind; status?: PlacementStatus[] } = {},
  signal?: AbortSignal,
) {
  const params = new URLSearchParams();
  if (filter.manager) params.set("manager", filter.manager);
  if (filter.status?.length) params.set("status", filter.status.join(","));
  const qs = params.toString();
  return apiFetch<{ placements: PlacementDetail[] }>(`/placements${qs ? `?${qs}` : ""}`, { signal });
}

export function approvePlacement(id: string, body: { workerId?: string; rootAllowed?: boolean } = {}) {
  return apiFetch<{ placement: PlacementRow }>(`/placements/${encodeURIComponent(id)}/approve`, {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export function rejectPlacement(id: string) {
  return apiFetch<{ placement: PlacementRow }>(`/placements/${encodeURIComponent(id)}/reject`, {
    method: "POST",
  });
}

export function resizePlacement(id: string, body: { specId?: string; limits?: CustomLimitsInput }) {
  return apiFetch<{ placement: PlacementRow }>(`/placements/${encodeURIComponent(id)}/resize`, {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export function setPlacementRoot(id: string, rootAllowed: boolean) {
  return apiFetch<{ placement: PlacementRow }>(`/placements/${encodeURIComponent(id)}/root`, {
    method: "POST",
    body: JSON.stringify({ rootAllowed }),
  });
}

export function releasePlacement(id: string, purge?: boolean) {
  const qs = purge === undefined ? "" : `?purge=${purge ? "true" : "false"}`;
  return apiFetch<{ placement: PlacementRow | null }>(`/placements/${encodeURIComponent(id)}/release${qs}`, {
    method: "POST",
  });
}

// Formatting & capacity helpers
export function formatMemoryMib(memoryMib: number): string {
  return memoryMib % 1024 === 0 ? `${memoryMib / 1024}G` : `${memoryMib}M`;
}

export function formatGib(mib: number): string {
  return `${Math.round(mib / 102.4) / 10}G`;
}

export function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)}G`;
  if (bytes >= 1024 ** 2) return `${Math.round(bytes / 1024 ** 2)}M`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)}K`;
  return `${bytes}B`;
}

export function ratio(used: number, total: number): number {
  if (total <= 0) return 0;
  return Math.min(100, Math.round((used / total) * 100));
}

export function specLabel(spec: Pick<WorkerSpec, "name" | "cpus" | "memoryMib" | "diskGib" | "systemDiskGib">): string {
  const sys = spec.systemDiskGib ? `${spec.systemDiskGib}G 系统盘 + ` : "";
  return `${spec.name} · ${spec.cpus} 核 / ${formatMemoryMib(spec.memoryMib)} 内存 / ${sys}${spec.diskGib}G 数据盘`;
}

export function placementLimitsLabel(
  placement: Pick<PlacementRow, "cpus" | "memoryMib" | "dataDiskGib" | "systemDiskGib"> & { spec?: { name: string } | null },
): string {
  if (placement.cpus === null || placement.memoryMib === null) return "默认限额";
  const parts = [`${placement.cpus} 核`, `${formatMemoryMib(placement.memoryMib)} 内存`];
  if (placement.systemDiskGib !== null) parts.push(`${placement.systemDiskGib}G 系统盘`);
  if (placement.dataDiskGib !== null) parts.push(`${placement.dataDiskGib}G 数据盘`);
  const summary = parts.join(" / ");
  return placement.spec?.name ? `${placement.spec.name} · ${summary}` : summary;
}

export function upgradeStateLabel(state: WorkerUpgradeStatus["state"]): string {
  switch (state) {
    case "pulling_image": return "拉取镜像中…";
    case "downloading_worker": return "下载更新中…";
    case "restarting": return "重启中…";
    case "succeeded": return "升级完成";
    case "failed": return "升级失败";
    default: return "";
  }
}

export function workerFitsLimits(
  worker: Pick<WorkerInfo, "capacity" | "allocated">,
  needed: { cpus: number | null; memoryMib: number | null; dataDiskGib: number | null; systemDiskGib: number | null },
  exclude?: { cpus: number | null; memoryMib: number | null; dataDiskGib: number | null; systemDiskGib: number | null },
): boolean {
  if (!worker.capacity) return false;
  const usedCpus = worker.allocated.cpus - (exclude?.cpus ?? 0);
  const usedMem = worker.allocated.memoryMib - (exclude?.memoryMib ?? 0);
  const usedDisk = worker.allocated.diskGib - ((exclude?.dataDiskGib ?? 0) + (exclude?.systemDiskGib ?? 0));
  const reqCpus = needed.cpus ?? 0;
  const reqMem = needed.memoryMib ?? 0;
  const reqDisk = (needed.dataDiskGib ?? 0) + (needed.systemDiskGib ?? 0);
  return (
    usedCpus + reqCpus <= worker.capacity.cpus + 1e-9
    && usedMem + reqMem <= worker.capacity.memoryMib
    && usedDisk + reqDisk <= worker.capacity.diskGib
  );
}

export function workerRemainingLabel(worker: Pick<WorkerInfo, "capacity" | "allocated">): string {
  if (!worker.capacity) return "未登记容量";
  const remCpus = Math.max(0, Math.round((worker.capacity.cpus - worker.allocated.cpus) * 10) / 10);
  const remMem = Math.max(0, worker.capacity.memoryMib - worker.allocated.memoryMib);
  const remDisk = Math.max(0, worker.capacity.diskGib - worker.allocated.diskGib);
  return `剩 ${remCpus}C / ${formatGib(remMem)} / ${remDisk}G`;
}
