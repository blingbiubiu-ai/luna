import { afterEach, beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DataConnection } from "@/data/data-connection";
import * as schema from "@/data/schema";
import { setLunaHome } from "@/shared";
import { fixturePlatformAdmin, fixtureScope } from "../helpers/platform-fixtures";
import { AgentStore } from "@/agents/agent-store";
import { ShadowRootAccessStore } from "@/agents/shadow-root-access-store";
import {
  PlacementStore,
  policyFor,
  ServicePlacementResolver,
  WorkerSelector,
  WorkerSpecStore,
  WorkerStore,
  type WorkerLiveState,
} from "@/workers";

let home: string;
let connection: DataConnection<typeof schema>;
let alice: ReturnType<typeof fixtureScope>;
let bob: ReturnType<typeof fixtureScope>;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "luna-unified-workers-"));
  setLunaHome(home);
  connection = new DataConnection(schema);
  alice = fixtureScope(connection.db, "alice");
  bob = fixtureScope(connection.db, "bob");
  fixturePlatformAdmin(connection.db, "admin");
});

afterEach(() => {
  connection.close();
  rmSync(home, { recursive: true, force: true });
});

const READY_ISO = { dataDiskQuota: true, systemDiskLimit: true, networkIsolation: true, reasons: [] };
const NO_ISO = { dataDiskQuota: false, systemDiskLimit: true, networkIsolation: true, reasons: ["no xfs prjquota"] };

test("policyFor derives exact rules for account vs platform managers", () => {
  const account = policyFor("account");
  expect(account.autoApprove).toBe(true);
  expect(account.requiresLimits).toBe(false);
  expect(account.requiresFixedWorker).toBe(false);
  expect(account.capacityAccounting).toBe("when_limits_and_capacity");
  expect(account.requiresIsolation).toBe(false);
  expect(account.requiresPlacementRootApproval).toBe(false);
  expect(account.defaultPurgeOnRelease).toBe(false);
  expect(account.alwaysPurgeOnRelease).toBe(false);

  const platform = policyFor("platform");
  expect(platform.autoApprove).toBe(false);
  expect(platform.requiresLimits).toBe(true);
  expect(platform.requiresFixedWorker).toBe(true);
  expect(platform.capacityAccounting).toBe("always");
  expect(platform.requiresIsolation).toBe(true);
  expect(platform.requiresPlacementRootApproval).toBe(true);
  expect(platform.defaultPurgeOnRelease).toBe(true);
  expect(platform.alwaysPurgeOnRelease).toBe(true);
});

test("WorkerStore enforces local homeWorkerId admin restriction, capacity floor, and unbind protection", () => {
  const workers = new WorkerStore(connection.db, "local-home");

  // Non-admin cannot bind or use the local home worker
  expect(() => workers.bind({ accountId: "alice", manager: "account" }, "local-home")).toThrow("local_worker_admin_required");
  // Platform admin can bind local home worker
  workers.bind({ accountId: "admin", manager: "account" }, "local-home");
  expect(workers.list({ manager: "account", accountId: "admin" }).map(w => w.workerId)).toEqual(["local-home"]);

  // Alice binds a personal worker and registers capacity
  workers.bind({ accountId: "alice", manager: "account" }, "w-alice");
  const updated = workers.update("alice", "w-alice", { capacity: { cpus: 4, memoryMib: 8192, diskGib: 100 } });
  expect(updated.cpus).toBe(4);
  expect(updated.memoryMib).toBe(8192);
  expect(updated.diskGib).toBe(100);

  // Bob cannot modify Alice's worker
  expect(() => workers.update("bob", "w-alice", { paused: true })).toThrow("worker_access_denied");

  // Place Alice's shadow with reserved capacity on w-alice
  const placements = new PlacementStore(connection.db, { workerStore: workers });
  placements.request("alice", alice, {
    manager: "account",
    workerId: "w-alice",
    limits: { cpus: 2, memoryMib: 4096, dataDiskGib: 30, systemDiskGib: 10 },
  });

  // Cannot shrink capacity below allocated (2 CPU, 4096 MiB, 40 GiB)
  expect(() => workers.update("alice", "w-alice", { capacity: { cpus: 1, memoryMib: 8192, diskGib: 100 } })).toThrow("worker_capacity_below_allocated");
  expect(() => workers.update("alice", "w-alice", { capacity: null })).toThrow("worker_capacity_below_allocated");

  // Cannot unbind worker while reserved placement is active
  expect(() => workers.unbind("alice", "w-alice")).toThrow("worker_in_use");

  // After releasing placement, unbind succeeds
  placements.release("alice", alice, { purge: false });
  workers.unbind("alice", "w-alice");
  expect(workers.get("w-alice")).toBeUndefined();
});

test("WorkerSelector filters paused, offline, unready, isolation-deficient, and undersized workers, and sorts by most remaining capacity", () => {
  const workers = new WorkerStore(connection.db);
  for (const [id, cap, paused] of [
    ["w-offline", { cpus: 32, memoryMib: 65536, diskGib: 1000 }, false],
    ["w-unready", { cpus: 32, memoryMib: 65536, diskGib: 1000 }, false],
    ["w-paused", { cpus: 32, memoryMib: 65536, diskGib: 1000 }, true],
    ["w-no-iso", { cpus: 32, memoryMib: 65536, diskGib: 1000 }, false],
    ["w-small", { cpus: 1, memoryMib: 2048, diskGib: 20 }, false],
    ["w-med", { cpus: 8, memoryMib: 16384, diskGib: 200 }, false],
    ["w-large", { cpus: 16, memoryMib: 32768, diskGib: 400 }, false],
    ["w-tie-a", { cpus: 16, memoryMib: 32768, diskGib: 400 }, false],
  ] as const) {
    workers.bind({ accountId: "admin", manager: "platform" }, id);
    workers.update("admin", id, { capacity: { ...cap }, paused });
  }

  const liveMap: Record<string, WorkerLiveState> = {
    "w-offline": { online: false, ready: true, isolation: READY_ISO },
    "w-unready": { online: true, ready: false, isolation: READY_ISO },
    "w-paused": { online: true, ready: true, isolation: READY_ISO },
    "w-no-iso": { online: true, ready: true, isolation: NO_ISO },
    "w-small": { online: true, ready: true, isolation: READY_ISO },
    "w-med": { online: true, ready: true, isolation: READY_ISO },
    "w-large": { online: true, ready: true, isolation: READY_ISO },
    "w-tie-a": { online: true, ready: true, isolation: READY_ISO },
  };

  const selector = new WorkerSelector(workers, id => liveMap[id]);
  const selected = selector.selectCandidates({
    managerKind: "platform",
    limits: { cpus: 2, memoryMib: 4096, dataDiskGib: 20, systemDiskGib: 10 },
    reserve: true,
  });

  // w-tie-a and w-large have equal highest headroom -> tie-broken alphabetically by workerId ("w-large" < "w-tie-a")
  expect(selected.map(c => c.worker.workerId)).toEqual(["w-large", "w-tie-a", "w-med"]);
});

test("PlacementStore platform flow: request -> approve (via selector) -> spec editability -> resize -> setRoot -> release sweep -> finishRelease", () => {
  const workers = new WorkerStore(connection.db);
  workers.bind({ accountId: "admin", manager: "platform" }, "p1");
  workers.update("admin", "p1", { capacity: { cpus: 4, memoryMib: 8192, diskGib: 100 } });
  workers.bind({ accountId: "admin", manager: "platform" }, "p2");
  workers.update("admin", "p2", { capacity: { cpus: 8, memoryMib: 16384, diskGib: 200 } });

  const live: Record<string, WorkerLiveState> = {
    p1: { online: true, ready: true, isolation: READY_ISO },
    p2: { online: true, ready: true, isolation: READY_ISO },
  };
  const specs = new WorkerSpecStore(connection.db);
  const placements = new PlacementStore(connection.db, { workerStore: workers, specStore: specs, liveState: id => live[id] });

  const specSmall = specs.create("admin", { name: "Small", cpus: 2, memoryMib: 4096, diskGib: 20, systemDiskGib: 10 });
  const specLarge = specs.create("admin", { name: "Large", cpus: 6, memoryMib: 12288, diskGib: 60, systemDiskGib: 10 });

  // Alice requests platform placement -> starts pending
  const req = placements.request("alice", alice, { manager: "platform", specId: specSmall.id })!;
  expect(req.status).toBe("pending");
  expect(req.cpus).toBe(2);
  expect(req.reserved).toBe(false);

  // Admin approves -> WorkerSelector picks p2 (more remaining capacity than p1)
  const active = placements.approve("admin", req.id, { rootAllowed: false });
  expect(active.status).toBe("active");
  expect(active.workerId).toBe("p2");
  expect(active.reserved).toBe(true);
  expect(workers.allocated("p2").allocated).toEqual({ cpus: 2, memoryMib: 4096, diskGib: 30 });

  // Spec is freely editable even while active placements reference it, and does NOT mutate existing snapshots
  const edited = specs.update(specSmall.id, { cpus: 3, memoryMib: 6144 });
  expect(edited.cpus).toBe(3);
  expect(placements.require(req.id).cpus).toBe(2);

  // Root access requires placement.rootAllowed on platform placements
  const rootStore = new ShadowRootAccessStore(connection.db);
  rootStore.setEnabled("alice", alice, true);
  expect(rootStore.enabled(alice.shadowId)).toBe(false);
  placements.setRoot("admin", req.id, true);
  expect(rootStore.enabled(alice.shadowId)).toBe(true);

  // Resize updates snapshot and checks capacity on the same worker (p2 has 8 CPU -> 6 fits)
  const resized = placements.resize("admin", req.id, { specId: specLarge.id });
  expect(resized.cpus).toBe(6);
  expect(workers.allocated("p2").allocated).toEqual({ cpus: 6, memoryMib: 12288, diskGib: 70 });

  // Release platform placement always enters `releasing`, keeping capacity reserved until finishRelease
  const releasing = placements.release("alice", alice, { purge: false })!;
  expect(releasing.status).toBe("releasing");
  expect(releasing.reserved).toBe(true);
  expect(placements.releasing().map(p => p.id)).toEqual([req.id]);
  expect(workers.allocated("p2").allocated.cpus).toBe(6);

  placements.finishRelease(req.id);
  const done = placements.require(req.id);
  expect(done.status).toBe("released");
  expect(done.reserved).toBe(false);
  expect(workers.allocated("p2").allocated.cpus).toBe(0);
});

test("PlacementStore personal account flow: auto-approve, optional limits, purge=false vs purge=true, and ServicePlacementResolver", () => {
  const workers = new WorkerStore(connection.db);
  workers.bind({ accountId: "alice", manager: "account" }, "w1");
  workers.bind({ accountId: "alice", manager: "account" }, "w2");
  const placements = new PlacementStore(connection.db, { workerStore: workers });
  const resolver = new ServicePlacementResolver(connection.db, { workerStore: workers, placementStore: placements });

  // No placement -> automatic across Alice's unpaused workers, default resources
  expect(resolver.allowedWorkers(alice)).toEqual(["w1", "w2"]);
  expect(resolver.boundWorker(alice)).toBeUndefined();
  expect(resolver.resources(alice)).toBeUndefined();

  // Pin to w1 with custom limits (w1 has no registered capacity -> reserved=false, still enforces limits)
  const p = placements.request("alice", alice, {
    manager: "account",
    workerId: "w1",
    limits: { cpus: 2, memoryMib: 2048, dataDiskGib: 15 },
  })!;
  expect(p.status).toBe("active");
  expect(p.reserved).toBe(false);
  expect(resolver.allowedWorkers(alice)).toEqual(["w1"]);
  expect(resolver.boundWorker(alice)).toBe("w1");
  expect(resolver.resources(alice)).toEqual({ cpus: 2, memory: "2048m", dataDiskGib: 15, systemDiskGib: undefined });

  // Release with default purge=false goes straight to released
  const rel1 = placements.release("alice", alice)!;
  expect(rel1.status).toBe("released");
  expect(resolver.boundWorker(alice)).toBeUndefined();

  // Re-place and release with purge=true -> enters releasing sweep
  const p2 = placements.request("alice", alice, { manager: "account", workerId: "w2" })!;
  const rel2 = placements.release("alice", alice, { purge: true })!;
  expect(rel2.status).toBe("releasing");
  expect(rel2.workerId).toBe("w2");
  expect(placements.releasing().map(r => r.id)).toEqual([p2.id]);
  placements.finishRelease(p2.id);
  expect(placements.require(p2.id).status).toBe("released");

  // Deleting a shadow releases its open placement via releasing()
  const shadow2 = new AgentStore(connection.db).createShadow("alice", alice.agentId, { name: "Temp" }, "temp").id;
  placements.request("alice", { agentId: alice.agentId, shadowId: shadow2 }, { manager: "account", workerId: "w1" });
  connection.db.update(schema.agentShadows).set({ status: "deleted" }).where(
    eq(schema.agentShadows.id, shadow2),
  ).run();
  placements.releasing();
  expect(placements.openForShadow(shadow2)).toBeUndefined();
});
