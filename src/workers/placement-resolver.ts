import { ExecutionError } from "@luna/execution-store";
import type { ResourceScope } from "@luna/host-runtime/scoped-runner-resources";
import type { DrizzleDB } from "@/data";
import { AgentError, AgentStore, resourceOwnerOf } from "@/agents/agent-store";
import { TaskScopeResolver } from "@/agents/task-scope";
import type { PlacementResolver, ResourceLimits, WorkerBindTarget } from "@/runtime/placement-resolver";
import { PlacementStore } from "./placement-store";
import { WorkerStore } from "./worker-store";

/** Service-side implementation of Runtime's PlacementResolver contract. */
export class ServicePlacementResolver implements PlacementResolver {
  private readonly workers: WorkerStore;
  private readonly placements: PlacementStore;

  constructor(
    private readonly db: DrizzleDB,
    options?: {
      workerStore?: WorkerStore;
      placementStore?: PlacementStore;
      homeWorkerId?: string | (() => string | undefined);
    },
  ) {
    this.workers = options?.workerStore ?? new WorkerStore(db, options?.homeWorkerId);
    this.placements = options?.placementStore ?? new PlacementStore(db, { workerStore: this.workers });
  }

  allowedWorkers(scope: ResourceScope, options?: { includePaused?: boolean }): readonly string[] {
    new TaskScopeResolver(this.db).active(scope);
    const agent = new AgentStore(this.db).get(scope.agentId);
    if (agent.status !== "active") {
      throw new AgentError("agent_disabled", 409);
    }
    const active = this.placements.activeForShadow(scope.shadowId);
    if (active?.workerId) {
      return [active.workerId];
    }
    return this.workers.allowedFor(resourceOwnerOf(agent), options);
  }

  boundWorker(scope: ResourceScope): string | undefined {
    const active = this.placements.activeForShadow(scope.shadowId);
    return active?.workerId ?? undefined;
  }

  resources(scope: ResourceScope): ResourceLimits | undefined {
    const active = this.placements.activeForShadow(scope.shadowId);
    if (!active) return undefined;
    if (
      active.cpus === null &&
      active.memoryMib === null &&
      active.dataDiskGib === null &&
      active.systemDiskGib === null
    ) {
      return undefined;
    }
    return {
      cpus: active.cpus ?? undefined,
      memory: active.memoryMib !== null ? `${active.memoryMib}m` : undefined,
      dataDiskGib: active.dataDiskGib ?? undefined,
      systemDiskGib: active.systemDiskGib ?? undefined,
    };
  }

  onBound(target: WorkerBindTarget, workerId: string): void {
    try {
      this.workers.bind(target, workerId);
    } catch (error) {
      if (error instanceof AgentError) throw new ExecutionError(error.status, error.code);
      throw error;
    }
  }
}
