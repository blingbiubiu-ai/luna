import type { WorkerManagerKind } from "@/data/schema";

export interface ManagerPolicy {
  managerKind: WorkerManagerKind;
  /** Who may place a Shadow here: "owner" = Agent owner must equal managerAccountId; "any" = any logged-in user (for their own Agent). */
  placerRule: "owner" | "any";
  /** Whether new placements transition to `active` immediately in the same transaction. */
  autoApprove: boolean;
  /** Whether resource limits (spec or custom) are required on request. */
  requiresLimits: boolean;
  /** Whether an active placement must be pinned to a specific Worker. */
  requiresFixedWorker: boolean;
  /** When capacity accounting is enforced on the Worker's registered capacity. */
  capacityAccounting: "always" | "when_limits_and_capacity";
  /** Whether candidate Workers must report all host isolation checks ready. */
  requiresIsolation: boolean;
  /** Whether container root also requires placement-level `rootAllowed`. */
  requiresPlacementRootApproval: boolean;
  /** Default purge behavior when releasing an active placement. */
  defaultPurgeOnRelease: boolean;
  /** If true, release always purges Shadow data on the Worker (caller cannot opt out). */
  alwaysPurgeOnRelease: boolean;
  /** Who may manage Workers (pause, capacity, upgrade, unbind). */
  workerAdmin: "account" | "platform_admin";
}

const ACCOUNT_POLICY: Readonly<ManagerPolicy> = Object.freeze({
  managerKind: "account",
  placerRule: "owner",
  autoApprove: true,
  requiresLimits: false,
  requiresFixedWorker: false,
  capacityAccounting: "when_limits_and_capacity",
  requiresIsolation: false,
  requiresPlacementRootApproval: false,
  defaultPurgeOnRelease: false,
  alwaysPurgeOnRelease: false,
  workerAdmin: "account",
});

const PLATFORM_POLICY: Readonly<ManagerPolicy> = Object.freeze({
  managerKind: "platform",
  placerRule: "any",
  autoApprove: false,
  requiresLimits: true,
  requiresFixedWorker: true,
  capacityAccounting: "always",
  requiresIsolation: true,
  requiresPlacementRootApproval: true,
  defaultPurgeOnRelease: true,
  alwaysPurgeOnRelease: true,
  workerAdmin: "platform_admin",
});

/** Pure rule derivation by Worker manager kind. */
export function policyFor(managerKind: WorkerManagerKind): ManagerPolicy {
  return managerKind === "platform" ? PLATFORM_POLICY : ACCOUNT_POLICY;
}
