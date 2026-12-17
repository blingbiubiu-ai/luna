import type { ResourceScope } from "@luna/host-runtime/scoped-runner-resources";

export interface ResourceLimits {
  cpus?: number | undefined;
  memory?: string | undefined;
  dataDiskGib?: number | undefined;
  systemDiskGib?: number | undefined;
}

export interface WorkerBindTarget {
  /** The account that issued the binding code. */
  accountId: string;
  manager: "account" | "platform" | "team";
  /** Set for `team`: the team the Worker serves. */
  teamId?: string;
}

/** Single Service-to-Runtime contract for Shadow Worker routing, limits, and binding callbacks. */
export interface PlacementResolver {
  allowedWorkers(scope: ResourceScope, options?: { includePaused?: boolean }): readonly string[];
  boundWorker(scope: ResourceScope): string | undefined;
  resources(scope: ResourceScope): ResourceLimits | undefined;
  onBound(target: WorkerBindTarget, workerId: string): void;
}
