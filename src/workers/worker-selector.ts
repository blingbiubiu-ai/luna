import type { WorkerManagerKind } from "@/data/schema";
import { policyFor } from "./manager-policy";
import type { WorkerSpec } from "./spec-store";
import type { WorkerCapacity, WorkerStore, WorkerWithUsage } from "./worker-store";

export interface WorkerIsolationState {
  dataDiskQuota: boolean;
  systemDiskLimit: boolean;
  networkIsolation: boolean;
  reasons: string[];
}

export interface WorkerLiveState {
  online: boolean;
  ready: boolean;
  isolation?: WorkerIsolationState | undefined;
}

export type WorkerLiveStateProvider = (workerId: string) => WorkerLiveState | undefined;

export interface PlacementLimitsRequest {
  cpus?: number | null | undefined;
  memoryMib?: number | null | undefined;
  dataDiskGib?: number | null | undefined;
  systemDiskGib?: number | null | undefined;
}

export interface CandidateSelectionInput {
  managerKind: WorkerManagerKind;
  managerAccountId?: string | undefined;
  limits?: PlacementLimitsRequest | undefined;
  reserve: boolean;
  workerId?: string | undefined;
  exceptPlacementId?: string | undefined;
}

export interface SelectedCandidate {
  worker: WorkerWithUsage;
  remaining: WorkerCapacity | null;
}

export function isIsolationReady(isolation: WorkerIsolationState | undefined): boolean {
  return Boolean(isolation?.dataDiskQuota && isolation.systemDiskLimit && isolation.networkIsolation);
}

/**
 * Selects eligible Workers for a placement without depending on Runtime internals.
 * Filters out paused, offline, unready, isolation-deficient (platform only), and insufficient-capacity Workers,
 * then sorts by most remaining capacity first (tie-broken by workerId).
 */
export class WorkerSelector {
  constructor(
    private readonly workerStore: WorkerStore,
    private readonly liveState: WorkerLiveStateProvider,
  ) {}

  selectCandidates(input: CandidateSelectionInput): SelectedCandidate[] {
    const policy = policyFor(input.managerKind);
    const allWorkers = input.managerKind === "platform"
      ? this.workerStore.list({ manager: "platform" })
      : this.workerStore.list({ manager: "account", accountId: input.managerAccountId! });

    const reqCpus = input.limits?.cpus ?? 0;
    const reqMem = input.limits?.memoryMib ?? 0;
    const reqDisk = (input.limits?.dataDiskGib ?? 0) + (input.limits?.systemDiskGib ?? 0);

    const eligible: SelectedCandidate[] = [];

    for (const worker of allWorkers) {
      if (input.workerId && worker.workerId !== input.workerId) continue;
      if (worker.paused) continue;

      const live = this.liveState(worker.workerId);
      if (!live || !live.online || !live.ready) continue;
      if (policy.requiresIsolation && !isIsolationReady(live.isolation)) continue;

      const usage = input.exceptPlacementId
        ? this.workerStore.allocated(worker.workerId, input.exceptPlacementId)
        : { allocated: worker.allocated, activePlacements: worker.activePlacements };

      const hasCapacity = worker.cpus !== null && worker.memoryMib !== null && worker.diskGib !== null;
      const remaining: WorkerCapacity | null = hasCapacity
        ? {
            cpus: Math.max(0, worker.cpus! - usage.allocated.cpus),
            memoryMib: Math.max(0, worker.memoryMib! - usage.allocated.memoryMib),
            diskGib: Math.max(0, worker.diskGib! - usage.allocated.diskGib),
          }
        : null;

      if (input.reserve) {
        if (!remaining) continue;
        if (
          remaining.cpus + 1e-9 < reqCpus ||
          remaining.memoryMib < reqMem ||
          remaining.diskGib < reqDisk
        ) {
          continue;
        }
      }

      eligible.push({ worker: { ...worker, ...usage }, remaining });
    }

    return eligible.sort((a, b) => compareCandidates(a, b, reqCpus, reqMem, reqDisk));
  }

  /** How many additional instances of each spec can currently fit across eligible platform Workers. */
  availableSpecCounts(
    specs: Pick<WorkerSpec, "id" | "cpus" | "memoryMib" | "diskGib" | "systemDiskGib" | "maxInstances">[],
    holdingCountsBySpec: Map<string, number>,
  ): Map<string, number> {
    const candidates = this.selectCandidates({ managerKind: "platform", reserve: false })
      .filter(c => c.remaining !== null);

    const counts = new Map<string, number>();
    for (const spec of specs) {
      let physical = 0;
      const diskCost = spec.diskGib + spec.systemDiskGib;
      for (const { remaining } of candidates) {
        if (!remaining) continue;
        const fits = Math.floor(Math.min(
          (remaining.cpus + 1e-9) / spec.cpus,
          remaining.memoryMib / spec.memoryMib,
          remaining.diskGib / diskCost,
        ));
        if (fits > 0) physical += fits;
      }
      const limit = spec.maxInstances;
      const total = limit === null || limit === undefined
        ? physical
        : Math.min(physical, Math.max(0, limit - (holdingCountsBySpec.get(spec.id) ?? 0)));
      counts.set(spec.id, total);
    }
    return counts;
  }
}

function headroomScore(remaining: WorkerCapacity | null, reqCpus: number, reqMem: number, reqDisk: number): number {
  if (!remaining) return -1;
  const ratios: number[] = [];
  if (reqCpus > 0) ratios.push(remaining.cpus / reqCpus);
  if (reqMem > 0) ratios.push(remaining.memoryMib / reqMem);
  if (reqDisk > 0) ratios.push(remaining.diskGib / reqDisk);
  if (ratios.length > 0) return Math.min(...ratios);
  return remaining.cpus;
}

function compareCandidates(
  a: SelectedCandidate,
  b: SelectedCandidate,
  reqCpus: number,
  reqMem: number,
  reqDisk: number,
): number {
  const scoreDiff = headroomScore(b.remaining, reqCpus, reqMem, reqDisk) - headroomScore(a.remaining, reqCpus, reqMem, reqDisk);
  if (Math.abs(scoreDiff) > 1e-9) return scoreDiff;
  const cpuDiff = (b.remaining?.cpus ?? -1) - (a.remaining?.cpus ?? -1);
  if (Math.abs(cpuDiff) > 1e-9) return cpuDiff;
  const memDiff = (b.remaining?.memoryMib ?? -1) - (a.remaining?.memoryMib ?? -1);
  if (memDiff !== 0) return memDiff;
  const diskDiff = (b.remaining?.diskGib ?? -1) - (a.remaining?.diskGib ?? -1);
  if (diskDiff !== 0) return diskDiff;
  return a.worker.workerId < b.worker.workerId ? -1 : a.worker.workerId > b.worker.workerId ? 1 : 0;
}
