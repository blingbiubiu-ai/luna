import { existsSync } from "node:fs";
import { join } from "node:path";
import { and, asc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { readPrivateJson } from "@luna/execution-store";
import type { DrizzleDB } from "@/data";
import { shadowPlacements, workers, type WorkerManagerKind } from "@/data/schema";
import { AgentError, type ResourceOwner } from "@/agents/agent-store";
import { TeamStore } from "@/teams/team-store";
import { RuntimeConfig } from "@/runtime/config";
import { config } from "@/shared/config";
import { isPlatformAdministrator } from "@/server/policy/platform-administrator";
import { policyFor } from "./manager-policy";

const HOLDING_STATUSES = ["active", "releasing"] as const;

export interface WorkerCapacity {
  cpus: number;
  memoryMib: number;
  diskGib: number;
}

export const WorkerCapacityInput = z.object({
  cpus: z.number().positive().max(4096),
  memoryMib: z.number().int().positive(),
  diskGib: z.number().int().positive(),
}).strict();

export const WorkerPatchInput = z.object({
  paused: z.boolean().optional(),
  capacity: WorkerCapacityInput.nullable().optional(),
}).strict();

export type WorkerRow = typeof workers.$inferSelect;
export type WorkerWithUsage = WorkerRow & { allocated: WorkerCapacity; activePlacements: number };

function configuredHomeWorkerId(): string | undefined {
  const file = config.sandbox.runtimeConfigFile ?? join(config.paths.home, "runtime", "runtime.json");
  return existsSync(file) ? RuntimeConfig.parse(readPrivateJson(file)).homeWorkerId : undefined;
}

/** Unified store for account-managed and platform-managed Workers. */
export class WorkerStore {
  private readonly configuredHomeWorkerId = configuredHomeWorkerId();

  constructor(
    private readonly db: DrizzleDB,
    private readonly homeWorkerId?: string | (() => string | undefined),
  ) {}

  localWorkerId(): string | undefined {
    return (typeof this.homeWorkerId === "function" ? this.homeWorkerId() : this.homeWorkerId) ?? this.configuredHomeWorkerId;
  }

  /** The deployment's same-host Worker is reserved for platform administrators. */
  canUse(accountId: string, workerId: string): boolean {
    const localId = this.localWorkerId();
    return workerId !== localId || isPlatformAdministrator(this.db, accountId);
  }

  requireWorkerAccess(accountId: string, workerId: string): void {
    if (!this.canUse(accountId, workerId)) {
      throw new AgentError("local_worker_admin_required", 403);
    }
  }

  get(workerId: string): WorkerRow | undefined {
    return this.db.select().from(workers).where(eq(workers.workerId, workerId)).get();
  }

  require(workerId: string): WorkerRow {
    const worker = this.get(workerId);
    if (!worker) throw new AgentError("worker_not_found", 404);
    return worker;
  }

  allocated(workerId: string, exceptPlacementId?: string): { allocated: WorkerCapacity; activePlacements: number } {
    const rows = this.db.select({
      id: shadowPlacements.id,
      cpus: shadowPlacements.cpus,
      memoryMib: shadowPlacements.memoryMib,
      dataDiskGib: shadowPlacements.dataDiskGib,
      systemDiskGib: shadowPlacements.systemDiskGib,
    })
      .from(shadowPlacements)
      .where(and(
        eq(shadowPlacements.workerId, workerId),
        eq(shadowPlacements.reserved, true),
        inArray(shadowPlacements.status, [...HOLDING_STATUSES]),
      ))
      .all()
      .filter(row => row.id !== exceptPlacementId);

    const allocated = rows.reduce<WorkerCapacity>((sum, row) => ({
      cpus: sum.cpus + (row.cpus ?? 0),
      memoryMib: sum.memoryMib + (row.memoryMib ?? 0),
      diskGib: sum.diskGib + (row.dataDiskGib ?? 0) + (row.systemDiskGib ?? 0),
    }), { cpus: 0, memoryMib: 0, diskGib: 0 });

    return { allocated, activePlacements: rows.length };
  }

  list(filter: { manager: "account"; accountId: string } | { manager: "platform" } | { manager: "team"; teamId: string }): WorkerWithUsage[] {
    const rows = filter.manager === "platform"
      ? this.db.select().from(workers)
          .where(eq(workers.managerKind, "platform"))
          .orderBy(asc(workers.workerId))
          .all()
      : filter.manager === "team"
      ? this.db.select().from(workers)
          .where(and(eq(workers.managerKind, "team"), eq(workers.managerTeamId, filter.teamId)))
          .orderBy(asc(workers.workerId))
          .all()
      : this.db.select().from(workers)
          .where(and(eq(workers.managerKind, "account"), eq(workers.managerAccountId, filter.accountId)))
          .orderBy(asc(workers.workerId))
          .all()
          .filter(row => this.canUse(filter.accountId, row.workerId));
    return rows.map(row => ({ ...row, ...this.allocated(row.workerId) }));
  }

  ownsAccountWorker(accountId: string, workerId: string): boolean {
    if (!this.canUse(accountId, workerId)) return false;
    const row = this.get(workerId);
    return !!row && row.managerKind === "account" && row.managerAccountId === accountId;
  }

  ownsTeamWorker(teamId: string, workerId: string): boolean {
    const row = this.get(workerId);
    return !!row && row.managerKind === "team" && row.managerTeamId === teamId;
  }

  /**
   * The Workers an Agent may run on when it has no fixed placement: its owner's personal Workers,
   * or its team's Workers. Every "which Workers can this Agent use" lookup goes through here.
   */
  allowedFor(owner: ResourceOwner, options?: { includePaused?: boolean }): string[] {
    return owner.kind === "team" ? this.allowedForTeam(owner.id, options) : this.allowedForAccount(owner.id, options);
  }

  /** A team's unpaused Workers; the deployment's local Worker is never a team Worker. */
  allowedForTeam(teamId: string, options?: { includePaused?: boolean }): string[] {
    const local = this.localWorkerId();
    return this.db.select({ workerId: workers.workerId }).from(workers)
      .where(and(eq(workers.managerKind, "team"), eq(workers.managerTeamId, teamId),
        options?.includePaused ? undefined : eq(workers.paused, false)))
      .orderBy(asc(workers.workerId)).all().map(row => row.workerId).filter(id => id !== local);
  }

  /** Internal admission lookup for an account's personal Workers. */
  allowedForAccount(accountId: string, options?: { includePaused?: boolean }): string[] {
    return this.db.select({ workerId: workers.workerId })
      .from(workers)
      .where(and(
        eq(workers.managerKind, "account"),
        eq(workers.managerAccountId, accountId),
        options?.includePaused ? undefined : eq(workers.paused, false),
      ))
      .orderBy(asc(workers.workerId))
      .all()
      .map(row => row.workerId)
      .filter(id => this.canUse(accountId, id));
  }

  /** Record or update a Worker when paired via a binding code. */
  bind(target: { accountId: string; manager: WorkerManagerKind; teamId?: string }, workerId: string): WorkerRow {
    if (target.manager === "account") {
      this.requireWorkerAccess(target.accountId, workerId);
    }
    if (target.manager === "team") return this.bindTeam(target.accountId, target.teamId, workerId);
    const now = Date.now();
    return this.db.transaction(() => {
      const existing = this.get(workerId);
      if (!existing) {
        const row: WorkerRow = {
          workerId,
          managerKind: target.manager,
          managerAccountId: target.manager === "account" ? target.accountId : null,
          managerTeamId: null,
          paused: false,
          cpus: null,
          memoryMib: null,
          diskGib: null,
          updatedByAccountId: target.accountId,
          updatedAt: now,
        };
        this.db.insert(workers).values(row).run();
        return row;
      }
      if (target.manager === "platform") {
        if (existing.managerKind !== "platform") {
          const { activePlacements } = this.allocated(workerId);
          if (activePlacements > 0) throw new AgentError("worker_in_use", 409);
        }
        this.db.update(workers).set({
          managerKind: "platform",
          managerAccountId: null,
          updatedByAccountId: target.accountId,
          updatedAt: now,
        }).where(eq(workers.workerId, workerId)).run();
        return this.require(workerId);
      }
      // target.manager === "account"; a team Worker is never rebound to a person.
      if (existing.managerKind === "platform" || existing.managerKind === "team") {
        throw new AgentError("worker_access_denied", 403);
      }
      if (existing.managerAccountId !== target.accountId) {
        const { activePlacements } = this.allocated(workerId);
        if (activePlacements > 0) throw new AgentError("worker_in_use", 409);
        this.db.update(workers).set({
          managerAccountId: target.accountId,
          updatedByAccountId: target.accountId,
          updatedAt: now,
        }).where(eq(workers.workerId, workerId)).run();
      }
      return this.require(workerId);
    });
  }

  /**
   * Pairs a Worker with a team. A team Worker is never moved to another team; a personal Worker of
   * the binding account may become a team Worker while nothing runs on it.
   */
  private bindTeam(accountId: string, teamId: string | undefined, workerId: string): WorkerRow {
    if (!teamId) throw new AgentError("team_scope_required", 400);
    if (workerId === this.localWorkerId()) throw new AgentError("local_worker_not_team", 409);
    const now = Date.now();
    return this.db.transaction(() => {
      if (!new TeamStore(this.db).isManager(accountId, teamId)) throw new AgentError("team_manager_required", 403);
      const existing = this.get(workerId);
      if (!existing) {
        const row: WorkerRow = { workerId, managerKind: "team", managerAccountId: null, managerTeamId: teamId, paused: false,
          cpus: null, memoryMib: null, diskGib: null, updatedByAccountId: accountId, updatedAt: now };
        this.db.insert(workers).values(row).run();
        return row;
      }
      if (existing.managerKind === "team" && existing.managerTeamId === teamId) return existing;
      if (existing.managerKind !== "account" || existing.managerAccountId !== accountId) throw new AgentError("worker_access_denied", 403);
      if (this.allocated(workerId).activePlacements > 0) throw new AgentError("worker_in_use", 409);
      this.db.update(workers).set({ managerKind: "team", managerAccountId: null, managerTeamId: teamId, updatedByAccountId: accountId, updatedAt: now })
        .where(eq(workers.workerId, workerId)).run();
      return this.require(workerId);
    });
  }

  /** Check that `actor` has permission to manage `workerId` according to its manager policy. */
  authorizeManage(actor: string, workerId: string): WorkerRow {
    const worker = this.require(workerId);
    const policy = policyFor(worker.managerKind);
    if (policy.workerAdmin === "platform_admin") {
      if (!isPlatformAdministrator(this.db, actor)) {
        throw new AgentError("platform_admin_required", 403);
      }
      return worker;
    }
    if (policy.workerAdmin === "team_manager") {
      if (!worker.managerTeamId || !new TeamStore(this.db).isManager(actor, worker.managerTeamId)) throw new AgentError("worker_access_denied", 403);
      return worker;
    }
    this.requireWorkerAccess(actor, workerId);
    if (worker.managerAccountId !== actor) {
      throw new AgentError("worker_access_denied", 403);
    }
    return worker;
  }

  update(actor: string, workerId: string, raw: unknown): WorkerWithUsage {
    const input = WorkerPatchInput.parse(raw);
    return this.db.transaction(() => {
      this.authorizeManage(actor, workerId);
      const updates: Partial<WorkerRow> = { updatedByAccountId: actor, updatedAt: Date.now() };
      if (input.paused !== undefined) updates.paused = input.paused;
      if (input.capacity !== undefined) {
        const { allocated, activePlacements } = this.allocated(workerId);
        if (input.capacity === null) {
          if (activePlacements > 0) throw new AgentError("worker_capacity_below_allocated", 409);
          updates.cpus = null;
          updates.memoryMib = null;
          updates.diskGib = null;
        } else {
          if (
            allocated.cpus > input.capacity.cpus + 1e-9 ||
            allocated.memoryMib > input.capacity.memoryMib ||
            allocated.diskGib > input.capacity.diskGib
          ) {
            throw new AgentError("worker_capacity_below_allocated", 409);
          }
          updates.cpus = input.capacity.cpus;
          updates.memoryMib = input.capacity.memoryMib;
          updates.diskGib = input.capacity.diskGib;
        }
      }
      this.db.update(workers).set(updates).where(eq(workers.workerId, workerId)).run();
      const updated = this.require(workerId);
      return { ...updated, ...this.allocated(workerId) };
    });
  }

  requireUpgradeAccess(actor: string, workerId: string): WorkerRow {
    return this.authorizeManage(actor, workerId);
  }

  unbind(actor: string, workerId: string): WorkerRow {
    return this.db.transaction(() => {
      const worker = this.authorizeManage(actor, workerId);
      const holding = this.db.select({ id: shadowPlacements.id, reserved: shadowPlacements.reserved, status: shadowPlacements.status })
        .from(shadowPlacements)
        .where(and(eq(shadowPlacements.workerId, workerId), inArray(shadowPlacements.status, [...HOLDING_STATUSES])))
        .all();
      if (holding.some(row => row.reserved || row.status === "releasing")) {
        throw new AgentError("worker_in_use", 409);
      }
      this.db.delete(workers).where(eq(workers.workerId, workerId)).run();
      return worker;
    });
  }

  /** Remove all account-managed Workers owned by an account being deleted (best-effort for non-reserved ones). */
  unbindAllForAccount(accountId: string): string[] {
    return this.db.transaction(() => {
      const owned = this.db.select({ workerId: workers.workerId })
        .from(workers)
        .where(and(eq(workers.managerKind, "account"), eq(workers.managerAccountId, accountId)))
        .all();
      const removed: string[] = [];
      for (const { workerId } of owned) {
        const holding = this.db.select({ id: shadowPlacements.id, reserved: shadowPlacements.reserved, status: shadowPlacements.status })
          .from(shadowPlacements)
          .where(and(eq(shadowPlacements.workerId, workerId), inArray(shadowPlacements.status, [...HOLDING_STATUSES])))
          .all();
        if (holding.some(row => row.reserved || row.status === "releasing")) continue;
        this.db.delete(workers).where(eq(workers.workerId, workerId)).run();
        removed.push(workerId);
      }
      return removed;
    });
  }
}
