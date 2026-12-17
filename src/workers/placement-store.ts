import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import type { DrizzleDB } from "@/data";
import {
  agentShadows,
  lunaAgents,
  shadowPlacements,
  workerSpecs,
  type PlacementStatus,
  type WorkerManagerKind,
} from "@/data/schema";
import { AgentError, AgentStore, type AgentRecord, type AgentScope } from "@/agents/agent-store";
import { policyFor } from "./manager-policy";
import { WorkerSpecStore, type WorkerSpec } from "./spec-store";
import { WorkerSelector, type WorkerLiveStateProvider } from "./worker-selector";
import { WorkerStore } from "./worker-store";

const HOLDING_STATUSES = ["active", "releasing"] as const;
const OPEN_STATUSES = ["pending", "active", "releasing"] as const;

export const CustomLimitsInput = z.object({
  cpus: z.number().positive().max(256),
  memoryMib: z.number().int().min(256).max(4 * 1024 * 1024),
  dataDiskGib: z.number().int().min(1).max(64 * 1024).optional(),
  systemDiskGib: z.number().int().min(1).max(4096).optional(),
}).strict();

export const PlacementRequestInput = z.object({
  manager: z.enum(["account", "platform", "team"]),
  workerId: z.string().min(1).nullable().optional(),
  specId: z.string().min(1).nullable().optional(),
  limits: CustomLimitsInput.nullable().optional(),
}).strict();

export const PlacementApproveInput = z.object({
  workerId: z.string().min(1).optional(),
  rootAllowed: z.boolean().optional(),
}).strict();

export const PlacementResizeInput = z.object({
  specId: z.string().min(1).optional(),
  limits: CustomLimitsInput.optional(),
}).strict().refine(v => Boolean(v.specId) !== Boolean(v.limits), {
  message: "Exactly one of specId or limits is required",
});

export type PlacementRow = typeof shadowPlacements.$inferSelect;
export type PlacementDetail = PlacementRow & {
  spec: WorkerSpec | null;
  agentName: string;
  shadowName: string;
  ownerAccountId: string;
};

interface LimitsSnapshot {
  specId: string | null;
  cpus: number | null;
  memoryMib: number | null;
  dataDiskGib: number | null;
  systemDiskGib: number | null;
}

/**
 * Unified placement state machine for account-managed and platform-managed Workers.
 * All capacity checks and state writes happen in the same database transaction.
 */
export class PlacementStore {
  readonly specs: WorkerSpecStore;
  readonly workers: WorkerStore;
  readonly selector: WorkerSelector;

  constructor(
    private readonly db: DrizzleDB,
    options?: {
      workerStore?: WorkerStore;
      specStore?: WorkerSpecStore;
      liveState?: WorkerLiveStateProvider;
    },
  ) {
    this.specs = options?.specStore ?? new WorkerSpecStore(db);
    this.workers = options?.workerStore ?? new WorkerStore(db);
    this.selector = new WorkerSelector(
      this.workers,
      options?.liveState ?? (() => ({ online: false, ready: false })),
    );
  }

  get(id: string): PlacementRow | undefined {
    return this.db.select().from(shadowPlacements).where(eq(shadowPlacements.id, id)).get();
  }

  require(id: string): PlacementRow {
    const row = this.get(id);
    if (!row) throw new AgentError("placement_not_found", 404);
    return row;
  }

  openForShadow(shadowId: string): PlacementRow | undefined {
    return this.db.select().from(shadowPlacements)
      .where(and(eq(shadowPlacements.shadowId, shadowId), inArray(shadowPlacements.status, [...OPEN_STATUSES])))
      .get();
  }

  activeForShadow(shadowId: string): PlacementRow | undefined {
    return this.db.select().from(shadowPlacements)
      .where(and(eq(shadowPlacements.shadowId, shadowId), eq(shadowPlacements.status, "active")))
      .get();
  }

  /** Whether the Shadow's placement permits root (only restricts when manager policy requires placement root approval). */
  allowsRoot(shadowId: string): boolean {
    const active = this.activeForShadow(shadowId);
    if (!active) return true;
    const policy = policyFor(active.managerKind);
    return !policy.requiresPlacementRootApproval || active.rootAllowed;
  }

  /** Workers holding active or releasing placements for an Agent. */
  agentWorkerIds(agentId: string): string[] {
    const rows = this.db.select({ workerId: shadowPlacements.workerId })
      .from(shadowPlacements)
      .where(and(eq(shadowPlacements.agentId, agentId), inArray(shadowPlacements.status, [...HOLDING_STATUSES])))
      .all();
    return [...new Set(rows.map(r => r.workerId).filter((id): id is string => Boolean(id)))];
  }

  holdingCountsBySpec(exceptPlacementId?: string): Map<string, number> {
    const rows = this.db.select({ id: shadowPlacements.id, specId: shadowPlacements.specId })
      .from(shadowPlacements)
      .where(inArray(shadowPlacements.status, [...HOLDING_STATUSES]))
      .all();
    const counts = new Map<string, number>();
    for (const row of rows) {
      if (!row.specId || row.id === exceptPlacementId) continue;
      counts.set(row.specId, (counts.get(row.specId) ?? 0) + 1);
    }
    return counts;
  }

  specUsageCounts(): Map<string, number> {
    const rows = this.db.select({ specId: shadowPlacements.specId })
      .from(shadowPlacements)
      .where(inArray(shadowPlacements.status, [...OPEN_STATUSES]))
      .all();
    const counts = new Map<string, number>();
    for (const row of rows) {
      if (!row.specId) continue;
      counts.set(row.specId, (counts.get(row.specId) ?? 0) + 1);
    }
    return counts;
  }

  specsWithAvailability(includeDisabled = false): (WorkerSpec & { availableCount: number; inUseCount: number })[] {
    const list = this.specs.list(includeDisabled);
    const available = this.selector.availableSpecCounts(list, this.holdingCountsBySpec());
    const usage = this.specUsageCounts();
    return list.map(spec => ({
      ...spec,
      availableCount: available.get(spec.id) ?? 0,
      inUseCount: usage.get(spec.id) ?? 0,
    }));
  }

  list(filter?: { manager?: WorkerManagerKind; status?: PlacementStatus[] }): PlacementDetail[] {
    const conditions = [];
    if (filter?.manager) conditions.push(eq(shadowPlacements.managerKind, filter.manager));
    if (filter?.status?.length) conditions.push(inArray(shadowPlacements.status, filter.status));

    const rows = this.db.select({
      placement: shadowPlacements,
      spec: workerSpecs,
      agentName: lunaAgents.name,
      ownerAccountId: lunaAgents.ownerAccountId,
      shadowName: agentShadows.name,
    })
      .from(shadowPlacements)
      .leftJoin(workerSpecs, eq(workerSpecs.id, shadowPlacements.specId))
      .innerJoin(lunaAgents, eq(lunaAgents.id, shadowPlacements.agentId))
      .innerJoin(agentShadows, eq(agentShadows.id, shadowPlacements.shadowId))
      .where(conditions.length ? and(...conditions) : undefined)
      .orderBy(desc(shadowPlacements.createdAt))
      .all();

    return rows.map(row => ({
      ...row.placement,
      spec: row.spec ?? null,
      agentName: row.agentName,
      shadowName: row.shadowName,
      ownerAccountId: row.ownerAccountId,
    }));
  }

  /** Request or update a Shadow placement. Account placements take effect immediately; platform placements start pending. */
  request(actor: string, scope: AgentScope, raw: unknown): PlacementRow | null {
    const input = PlacementRequestInput.parse(raw);
    if (input.specId && input.limits) {
      throw new AgentError("invalid_placement_input", 400);
    }
    return this.db.transaction(() => {
      const agent = this.authorizeOwner(actor, scope);
      const ownerAccountId = agent.ownerAccountId;
      // A team Agent runs on its team's Workers or the platform's, never on a person's; a personal
      // Agent never on a team's.
      if (input.manager !== "platform" && input.manager !== (agent.teamId ? "team" : "account")) {
        throw new AgentError(agent.teamId ? "team_agent_requires_team_worker" : "placement_manager_invalid", 409);
      }
      const policy = policyFor(input.manager);
      const existing = this.openForShadow(scope.shadowId);

      if (existing?.status === "releasing") {
        throw new AgentError("placement_releasing", 409);
      }

      const snapshot = this.resolveLimitsSnapshot(input.specId ?? null, input.limits ?? null);
      if (policy.requiresLimits && snapshot.cpus === null) {
        throw new AgentError("placement_spec_required", 400);
      }

      const now = Date.now();

      if (policy.autoApprove) {
        // Account-managed placement
        if (existing && existing.managerKind !== input.manager) {
          throw new AgentError("placement_exists", 409);
        }

        const workerId = input.workerId ?? null;
        let workerHasCapacity = false;
        if (workerId) {
          if (agent.teamId) {
            if (!this.workers.ownsTeamWorker(agent.teamId, workerId)) throw new AgentError("worker_not_found", 409);
          } else {
            this.workers.requireWorkerAccess(actor, workerId);
            if (!this.workers.ownsAccountWorker(ownerAccountId, workerId)) {
              throw new AgentError("worker_not_found", 409);
            }
          }
          const worker = this.workers.require(workerId);
          workerHasCapacity = worker.cpus !== null && worker.memoryMib !== null && worker.diskGib !== null;
        }

        // Automatic scheduling + default limits = no open placement record needed.
        if (!workerId && snapshot.cpus === null) {
          if (existing) {
            this.db.update(shadowPlacements).set({
              status: "released",
              reserved: false,
              updatedAt: now,
            }).where(eq(shadowPlacements.id, existing.id)).run();
          }
          return null;
        }

        const reserved = Boolean(workerId && snapshot.cpus !== null && workerHasCapacity);
        if (reserved && workerId) {
          this.requireWorkerFits(workerId, snapshot, existing?.id);
        }

        if (existing) {
          this.db.update(shadowPlacements).set({
            workerId,
            specId: snapshot.specId,
            cpus: snapshot.cpus,
            memoryMib: snapshot.memoryMib,
            dataDiskGib: snapshot.dataDiskGib,
            systemDiskGib: snapshot.systemDiskGib,
            reserved,
            decidedByAccountId: actor,
            updatedAt: now,
          }).where(eq(shadowPlacements.id, existing.id)).run();
          return this.require(existing.id);
        }

        const row: PlacementRow = {
          id: randomUUID(),
          agentId: scope.agentId,
          shadowId: scope.shadowId,
          managerKind: input.manager,
          workerId,
          specId: snapshot.specId,
          cpus: snapshot.cpus,
          memoryMib: snapshot.memoryMib,
          dataDiskGib: snapshot.dataDiskGib,
          systemDiskGib: snapshot.systemDiskGib,
          reserved,
          rootAllowed: false,
          status: "active",
          requestedByAccountId: actor,
          decidedByAccountId: actor,
          createdAt: now,
          updatedAt: now,
        };
        this.db.insert(shadowPlacements).values(row).run();
        return row;
      }

      // Platform-managed placement: requires approval
      if (existing) {
        throw new AgentError("placement_exists", 409);
      }
      const row: PlacementRow = {
        id: randomUUID(),
        agentId: scope.agentId,
        shadowId: scope.shadowId,
        managerKind: "platform",
        workerId: null,
        specId: snapshot.specId,
        cpus: snapshot.cpus,
        memoryMib: snapshot.memoryMib,
        dataDiskGib: snapshot.dataDiskGib,
        systemDiskGib: snapshot.systemDiskGib,
        reserved: false,
        rootAllowed: false,
        status: "pending",
        requestedByAccountId: actor,
        decidedByAccountId: null,
        createdAt: now,
        updatedAt: now,
      };
      this.db.insert(shadowPlacements).values(row).run();
      return row;
    });
  }

  /** Approve a pending platform placement, selecting or verifying a candidate Worker via WorkerSelector. */
  approve(admin: string, id: string, raw: unknown = {}): PlacementRow {
    const input = PlacementApproveInput.parse(raw);
    return this.db.transaction(() => {
      const placement = this.require(id);
      if (placement.status !== "pending") {
        throw new AgentError("placement_not_pending", 409);
      }
      if (placement.specId) {
        const spec = this.specs.require(placement.specId);
        if (spec.maxInstances !== null && (this.holdingCountsBySpec().get(spec.id) ?? 0) >= spec.maxInstances) {
          throw new AgentError("worker_spec_quota_reached", 409);
        }
      }

      const candidates = this.selector.selectCandidates({
        managerKind: placement.managerKind,
        limits: {
          cpus: placement.cpus,
          memoryMib: placement.memoryMib,
          dataDiskGib: placement.dataDiskGib,
          systemDiskGib: placement.systemDiskGib,
        },
        reserve: true,
        workerId: input.workerId,
      });

      const chosen = candidates[0];
      if (!chosen) {
        throw new AgentError("worker_capacity_unavailable", 409);
      }

      this.db.update(shadowPlacements).set({
        status: "active",
        workerId: chosen.worker.workerId,
        reserved: true,
        rootAllowed: input.rootAllowed ?? false,
        decidedByAccountId: admin,
        updatedAt: Date.now(),
      }).where(eq(shadowPlacements.id, id)).run();

      return this.require(id);
    });
  }

  reject(admin: string, id: string): PlacementRow {
    return this.db.transaction(() => {
      const placement = this.require(id);
      if (placement.status !== "pending") {
        throw new AgentError("placement_not_pending", 409);
      }
      this.db.update(shadowPlacements).set({
        status: "rejected",
        reserved: false,
        decidedByAccountId: admin,
        updatedAt: Date.now(),
      }).where(eq(shadowPlacements.id, id)).run();
      return this.require(id);
    });
  }

  /** Resize an open placement on its current Worker (updating its limits snapshot). */
  resize(admin: string, id: string, raw: unknown): PlacementRow {
    const input = PlacementResizeInput.parse(raw);
    return this.db.transaction(() => {
      const placement = this.require(id);
      if (placement.status !== "active" && placement.status !== "pending") {
        throw new AgentError("placement_not_open", 409);
      }
      const snapshot = this.resolveLimitsSnapshot(input.specId ?? null, input.limits ?? null);
      if (placement.status === "active" && snapshot.specId) {
        const spec = this.specs.require(snapshot.specId);
        if (spec.maxInstances !== null && (this.holdingCountsBySpec(id).get(spec.id) ?? 0) >= spec.maxInstances) {
          throw new AgentError("worker_spec_quota_reached", 409);
        }
      }
      if (placement.reserved && placement.workerId) {
        this.requireWorkerFits(placement.workerId, snapshot, id);
      }
      this.db.update(shadowPlacements).set({
        specId: snapshot.specId,
        cpus: snapshot.cpus,
        memoryMib: snapshot.memoryMib,
        dataDiskGib: snapshot.dataDiskGib,
        systemDiskGib: snapshot.systemDiskGib,
        decidedByAccountId: admin,
        updatedAt: Date.now(),
      }).where(eq(shadowPlacements.id, id)).run();
      return this.require(id);
    });
  }

  setRoot(admin: string, id: string, rootAllowed: boolean): PlacementRow {
    return this.db.transaction(() => {
      const placement = this.require(id);
      if (placement.status !== "active") {
        throw new AgentError("placement_not_active", 409);
      }
      this.db.update(shadowPlacements).set({
        rootAllowed,
        decidedByAccountId: admin,
        updatedAt: Date.now(),
      }).where(eq(shadowPlacements.id, id)).run();
      return this.require(id);
    });
  }

  /**
   * Release an open placement (by placement ID or Shadow scope).
   * - Pending placements are withdrawn directly to `released`.
   * - Platform active placements always enter `releasing` (purged by the releasing sweep).
   * - Account active placements default to `purge=false` (go straight to `released`);
   *   when `purge=true` and a target Worker is known, enter `releasing`.
   */
  release(
    actor: string,
    idOrScope: string | AgentScope,
    options?: { admin?: boolean | undefined; purge?: boolean | undefined; runtimeWorkerId?: string | null | undefined },
  ): PlacementRow | null {
    return this.db.transaction(() => {
      const placement = typeof idOrScope === "string"
        ? this.require(idOrScope)
        : this.openForShadow(idOrScope.shadowId);

      if (!placement) {
        if (typeof idOrScope !== "string" && !options?.admin) {
          this.authorizeOwner(actor, idOrScope);
        }
        return null;
      }

      if (!options?.admin) {
        this.authorizeOwner(actor, { agentId: placement.agentId, shadowId: placement.shadowId });
      }

      const policy = policyFor(placement.managerKind);
      const now = Date.now();

      if (placement.status === "pending") {
        this.db.update(shadowPlacements).set({
          status: "released",
          reserved: false,
          updatedAt: now,
        }).where(eq(shadowPlacements.id, placement.id)).run();
        return this.require(placement.id);
      }

      if (placement.status === "active") {
        const shouldPurge = policy.alwaysPurgeOnRelease ? true : Boolean(options?.purge ?? policy.defaultPurgeOnRelease);
        const targetWorkerId = placement.workerId ?? options?.runtimeWorkerId ?? null;
        if (shouldPurge && targetWorkerId) {
          this.db.update(shadowPlacements).set({
            status: "releasing",
            workerId: targetWorkerId,
            updatedAt: now,
          }).where(eq(shadowPlacements.id, placement.id)).run();
        } else {
          this.db.update(shadowPlacements).set({
            status: "released",
            reserved: false,
            updatedAt: now,
          }).where(eq(shadowPlacements.id, placement.id)).run();
        }
        return this.require(placement.id);
      }

      if (placement.status === "releasing") {
        return placement;
      }

      throw new AgentError("placement_not_open", 409);
    });
  }

  /**
   * Transitions placements of deleted Shadows/Agents to releasing/released, then returns all `releasing` placements
   * waiting for the releasing sweep to purge their Worker data.
   */
  releasing(): PlacementRow[] {
    this.db.transaction(() => {
      const deletedShadows = this.db.select({
        id: shadowPlacements.id,
        status: shadowPlacements.status,
        managerKind: shadowPlacements.managerKind,
        workerId: shadowPlacements.workerId,
      })
        .from(shadowPlacements)
        .innerJoin(agentShadows, eq(agentShadows.id, shadowPlacements.shadowId))
        .where(and(inArray(shadowPlacements.status, ["pending", "active"]), eq(agentShadows.status, "deleted")))
        .all();

      const deletedAgents = this.db.select({
        id: shadowPlacements.id,
        status: shadowPlacements.status,
        managerKind: shadowPlacements.managerKind,
        workerId: shadowPlacements.workerId,
      })
        .from(shadowPlacements)
        .innerJoin(lunaAgents, eq(lunaAgents.id, shadowPlacements.agentId))
        .where(and(inArray(shadowPlacements.status, ["pending", "active"]), eq(lunaAgents.status, "deleted")))
        .all();

      const seen = new Set<string>();
      const now = Date.now();
      for (const row of [...deletedShadows, ...deletedAgents]) {
        if (seen.has(row.id)) continue;
        seen.add(row.id);
        const policy = policyFor(row.managerKind);
        if (row.status === "active" && policy.alwaysPurgeOnRelease && row.workerId) {
          this.db.update(shadowPlacements).set({ status: "releasing", updatedAt: now }).where(eq(shadowPlacements.id, row.id)).run();
        } else {
          this.db.update(shadowPlacements).set({ status: "released", reserved: false, updatedAt: now }).where(eq(shadowPlacements.id, row.id)).run();
        }
      }
    });

    return this.db.select().from(shadowPlacements).where(eq(shadowPlacements.status, "releasing")).all();
  }

  finishRelease(id: string): void {
    this.db.update(shadowPlacements).set({
      status: "released",
      reserved: false,
      updatedAt: Date.now(),
    }).where(and(eq(shadowPlacements.id, id), eq(shadowPlacements.status, "releasing"))).run();
  }

  private resolveLimitsSnapshot(specId: string | null, limits: z.infer<typeof CustomLimitsInput> | null): LimitsSnapshot {
    if (specId) {
      const spec = this.specs.require(specId);
      if (spec.status !== "active") throw new AgentError("worker_spec_disabled", 409);
      return {
        specId: spec.id,
        cpus: spec.cpus,
        memoryMib: spec.memoryMib,
        dataDiskGib: spec.diskGib,
        systemDiskGib: spec.systemDiskGib,
      };
    }
    if (limits) {
      return {
        specId: null,
        cpus: limits.cpus,
        memoryMib: limits.memoryMib,
        dataDiskGib: limits.dataDiskGib ?? null,
        systemDiskGib: limits.systemDiskGib ?? null,
      };
    }
    return { specId: null, cpus: null, memoryMib: null, dataDiskGib: null, systemDiskGib: null };
  }

  private requireWorkerFits(workerId: string, snapshot: LimitsSnapshot, exceptPlacementId?: string): void {
    const worker = this.workers.require(workerId);
    if (worker.cpus === null || worker.memoryMib === null || worker.diskGib === null) {
      throw new AgentError("worker_capacity_unavailable", 409);
    }
    const { allocated } = this.workers.allocated(workerId, exceptPlacementId);
    const reqCpus = snapshot.cpus ?? 0;
    const reqMem = snapshot.memoryMib ?? 0;
    const reqDisk = (snapshot.dataDiskGib ?? 0) + (snapshot.systemDiskGib ?? 0);
    if (
      allocated.cpus + reqCpus > worker.cpus + 1e-9 ||
      allocated.memoryMib + reqMem > worker.memoryMib ||
      allocated.diskGib + reqDisk > worker.diskGib
    ) {
      throw new AgentError("worker_capacity_unavailable", 409);
    }
  }

  private authorizeOwner(actor: string, scope: AgentScope): AgentRecord {
    const agents = new AgentStore(this.db);
    agents.requirePermission(actor, scope.agentId, "container_ops");
    const shadow = agents.shadow(scope.shadowId);
    if (shadow.agentId !== scope.agentId) throw new AgentError("scope_mismatch", 409);
    if (shadow.status === "deleted") throw new AgentError("shadow_deleted", 409);
    return agents.get(scope.agentId);
  }
}
