import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import { openExecutionDatabase } from "@luna/execution-store";
import { TokenAuthority } from "@luna/execution-transport";
import { resolveMigrationsFolder } from "@/data/data-connection";
import { RuntimeConfig } from "@/runtime/config";
import { RuntimeScheduler } from "@/runtime/scheduler";
import { PLATFORM_MANAGER, WorkerGateway } from "@/runtime/worker-gateway";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function migrationsBefore(tag: string): string {
  const source = resolveMigrationsFolder();
  const root = mkdtempSync(join(tmpdir(), "luna-migrations-0027-"));
  roots.push(root);
  const journal = JSON.parse(readFileSync(join(source, "meta", "_journal.json"), "utf8")) as {
    entries: { tag: string }[];
  };
  const entries = journal.entries.slice(0, journal.entries.findIndex(entry => entry.tag === tag));
  mkdirSync(join(root, "meta"));
  writeFileSync(join(root, "meta", "_journal.json"), JSON.stringify({ ...journal, entries }));
  for (const entry of entries) {
    copyFileSync(join(source, `${entry.tag}.sql`), join(root, `${entry.tag}.sql`));
  }
  return root;
}

test("0027_unified_workers migrates account_workers, hosted_workers (platform wins overlap), specs, routing, and hosted_instances, then drops old tables", () => {
  const sqlite = new Database(":memory:");
  sqlite.run("PRAGMA foreign_keys = ON");
  migrate(drizzle(sqlite), { migrationsFolder: migrationsBefore("0027_unified_workers") });

  sqlite.run("PRAGMA foreign_keys = OFF");
  sqlite.exec(`
    INSERT INTO accounts VALUES
      ('admin','Admin',NULL,'active',1,1),
      ('alice','Alice',NULL,'active',1,1),
      ('bob','Bob',NULL,'active',1,1);
    INSERT INTO luna_agents VALUES
      ('a1','alice','Alice Agent','s-alice-1','active',1,1),
      ('b1','bob','Bob Agent','s-bob-1','active',1,1);
    INSERT INTO users (id,agent_id,kind,display_name,status,created_at,updated_at) VALUES
      ('u1','a1','bot','Default','active','1','1'),
      ('u2','a1','bot','WorkerBound','active','1','1'),
      ('u3','a1','bot','AutoShadow','active','1','1'),
      ('u4','b1','bot','BobHosted','active','1','1'),
      ('u5','b1','bot','BobPending','active','1','1'),
      ('u6','b1','bot','BobReleased','active','1','1');
    INSERT INTO agent_shadows (id,agent_id,name,reply_user_id,status,created_at,updated_at) VALUES
      ('s-alice-1','a1','Default','u1','active',1,1),
      ('s-alice-2','a1','WorkerBound','u2','active',1,1),
      ('s-alice-3','a1','AutoShadow','u3','active',1,1),
      ('s-bob-1','b1','BobHosted','u4','active',1,1),
      ('s-bob-2','b1','BobPending','u5','active',1,1),
      ('s-bob-3','b1','BobReleased','u6','active',1,1);

    -- Old account_workers (w-overlap also exists in hosted_workers!)
    INSERT INTO account_workers VALUES
      ('alice','w-personal',0,'alice',10),
      ('alice','w-paused',1,'alice',11),
      ('admin','w-overlap',0,'admin',12);

    -- Old hosted_workers (w-overlap is accepting=0 -> paused=1; w-plat is accepting=1 -> paused=0)
    INSERT INTO hosted_workers VALUES
      ('w-overlap',8,16384,200,0,'admin',20),
      ('w-plat',16,32768,500,1,'admin',21);

    -- Old hosted_specs
    INSERT INTO hosted_specs VALUES
      ('spec-s','Small',2,4096,20,10,5,'active','admin',10,10),
      ('spec-m','Medium',4,8192,40,15,NULL,'disabled','admin',11,11);

    -- Old shadow_worker_routing (bound + automatic + bound on shadow that also has active hosted instance)
    INSERT INTO shadow_worker_routing VALUES
      ('s-alice-2','a1','bound','w-personal','alice',30),
      ('s-alice-3','a1','automatic',NULL,'alice',31),
      ('s-bob-1','b1','bound','w-personal','bob',32);

    -- Old hosted_instances covering all 5 statuses
    INSERT INTO hosted_instances VALUES
      ('inst-active','b1','s-bob-1','spec-s','w-plat',1,'active','bob','admin',40,41),
      ('inst-pending','b1','s-bob-2','spec-s',NULL,0,'pending','bob',NULL,42,42),
      ('inst-releasing','a1','s-alice-1','spec-m','w-overlap',0,'releasing','alice','admin',43,44),
      ('inst-released','b1','s-bob-3','spec-s','w-plat',0,'released','bob','admin',45,46),
      ('inst-rejected','b1','s-bob-3','spec-s',NULL,0,'rejected','bob','admin',47,48);
  `);
  sqlite.run("PRAGMA foreign_keys = ON");

  migrate(drizzle(sqlite), { migrationsFolder: resolveMigrationsFolder() });

  // Foreign key integrity check on all new tables
  for (const table of ["workers", "worker_specs", "shadow_placements"]) {
    expect(sqlite.query(`PRAGMA foreign_key_check(${table})`).all()).toEqual([]);
  }

  // Old tables are dropped
  const tables = (sqlite.query("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map(r => r.name);
  for (const oldTable of ["account_workers", "hosted_workers", "hosted_specs", "shadow_worker_routing", "hosted_instances"]) {
    expect(tables).not.toContain(oldTable);
  }

  // Workers table: w-overlap became platform (paused=1 because accepting=0), personal workers preserved
  const workerRows = sqlite.query(
    "SELECT worker_id, manager_kind, manager_account_id, paused, cpus, memory_mib, disk_gib FROM workers ORDER BY worker_id",
  ).all();
  expect(workerRows).toEqual([
    { worker_id: "w-overlap", manager_kind: "platform", manager_account_id: null, paused: 1, cpus: 8, memory_mib: 16384, disk_gib: 200 },
    { worker_id: "w-paused", manager_kind: "account", manager_account_id: "alice", paused: 1, cpus: null, memory_mib: null, disk_gib: null },
    { worker_id: "w-personal", manager_kind: "account", manager_account_id: "alice", paused: 0, cpus: null, memory_mib: null, disk_gib: null },
    { worker_id: "w-plat", manager_kind: "platform", manager_account_id: null, paused: 0, cpus: 16, memory_mib: 32768, disk_gib: 500 },
  ]);

  // Specs copied verbatim
  const specRows = sqlite.query("SELECT id, name, cpus, memory_mib, disk_gib, system_disk_gib, max_instances, status FROM worker_specs ORDER BY id").all();
  expect(specRows).toEqual([
    { id: "spec-m", name: "Medium", cpus: 4, memory_mib: 8192, disk_gib: 40, system_disk_gib: 15, max_instances: null, status: "disabled" },
    { id: "spec-s", name: "Small", cpus: 2, memory_mib: 4096, disk_gib: 20, system_disk_gib: 10, max_instances: 5, status: "active" },
  ]);

  // Placements: 5 hosted_instances + 1 bound routing (s-alice-2); s-alice-3 (automatic) skipped; s-bob-1 routing skipped because hosted_instance is open
  const placements = sqlite.query(
    "SELECT id, shadow_id, manager_kind, worker_id, spec_id, cpus, memory_mib, data_disk_gib, system_disk_gib, reserved, root_allowed, status FROM shadow_placements ORDER BY id",
  ).all();
  expect(placements).toEqual([
    { id: "inst-active", shadow_id: "s-bob-1", manager_kind: "platform", worker_id: "w-plat", spec_id: "spec-s", cpus: 2, memory_mib: 4096, data_disk_gib: 20, system_disk_gib: 10, reserved: 1, root_allowed: 1, status: "active" },
    { id: "inst-pending", shadow_id: "s-bob-2", manager_kind: "platform", worker_id: null, spec_id: "spec-s", cpus: 2, memory_mib: 4096, data_disk_gib: 20, system_disk_gib: 10, reserved: 0, root_allowed: 0, status: "pending" },
    { id: "inst-rejected", shadow_id: "s-bob-3", manager_kind: "platform", worker_id: null, spec_id: "spec-s", cpus: 2, memory_mib: 4096, data_disk_gib: 20, system_disk_gib: 10, reserved: 0, root_allowed: 0, status: "rejected" },
    { id: "inst-released", shadow_id: "s-bob-3", manager_kind: "platform", worker_id: "w-plat", spec_id: "spec-s", cpus: 2, memory_mib: 4096, data_disk_gib: 20, system_disk_gib: 10, reserved: 0, root_allowed: 0, status: "released" },
    { id: "inst-releasing", shadow_id: "s-alice-1", manager_kind: "platform", worker_id: "w-overlap", spec_id: "spec-m", cpus: 4, memory_mib: 8192, data_disk_gib: 40, system_disk_gib: 15, reserved: 1, root_allowed: 0, status: "releasing" },
    { id: "routing-s-alice-2", shadow_id: "s-alice-2", manager_kind: "account", worker_id: "w-personal", spec_id: null, cpus: null, memory_mib: null, data_disk_gib: null, system_disk_gib: null, reserved: 0, root_allowed: 0, status: "active" },
  ]);

  sqlite.close();
});

test("Runtime WorkerGateway migrates legacy platform:hosted / hosted bind mode and ignores unknown heartbeat fields from old Workers", () => {
  const db = openExecutionDatabase(":memory:");
  try {
    const config = RuntimeConfig.parse({
      runtimeId: "runtime", serviceId: "service", environmentId: "env",
      dataRoot: "/unused", homeWorkerId: "local",
      serviceToken: "s".repeat(43), adminToken: "a".repeat(43),
    });
    const scheduler = new RuntimeScheduler(db, config, new TokenAuthority(db));

    // Seed legacy Runtime DB tables before constructing WorkerGateway
    db.exec(`
      CREATE TABLE worker_bind_codes(hash TEXT PRIMARY KEY, expires INTEGER NOT NULL);
      CREATE TABLE worker_bindings(worker_id TEXT PRIMARY KEY, token_hash TEXT UNIQUE NOT NULL, revoked INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE worker_bind_accounts(hash TEXT PRIMARY KEY REFERENCES worker_bind_codes(hash) ON DELETE CASCADE, account_id TEXT NOT NULL, mode TEXT NOT NULL DEFAULT 'account');
      CREATE TABLE worker_owners(worker_id TEXT PRIMARY KEY REFERENCES worker_bindings(worker_id), owner_user_id TEXT NOT NULL);
      INSERT INTO worker_bindings VALUES ('w-old', 'hash-old', 0);
      INSERT INTO worker_owners VALUES ('w-old', 'platform:hosted');
      INSERT INTO worker_bind_codes VALUES ('code-hash', 9999999999999);
      INSERT INTO worker_bind_accounts VALUES ('code-hash', 'admin', 'hosted');
    `);

    const gateway = new WorkerGateway(db, scheduler);
    expect(gateway.owner("w-old")).toBe(PLATFORM_MANAGER);
    expect(gateway.isPlatformManaged("w-old")).toBe(true);
    expect(gateway.platformManagedWorkerIds()).toEqual(["w-old"]);
    expect((db.prepare("SELECT mode FROM worker_bind_accounts WHERE hash='code-hash'").get() as { mode: string }).mode).toBe("platform");

    // Simulate an old Worker sending `health.hosted` in heartbeat: must be accepted, not rejected
    scheduler.workers.register({
      reverse: true, workerId: "w-old", endpoint: "http://127.0.0.1:1",
      controlToken: "t".repeat(43), executorHost: "127.0.0.1", executorPortStart: 41000, executorPortEnd: 41100,
    });
    let closed = false;
    const fakeWs = {
      data: { workerId: "w-old", gateway },
      send: () => 1,
      close: () => { closed = true; },
      terminate: () => {},
    } as any;
    gateway.open(fakeWs);
    gateway.message(fakeWs, JSON.stringify({
      type: "heartbeat",
      health: {
        workerId: "w-old",
        imageDigest: `sha256:${"a".repeat(64)}`,
        capacity: 4,
        occupied: 0,
        ready: true,
        projects: ["shared"],
        hosted: { dataDiskQuota: true, systemDiskLimit: true, networkIsolation: true, reasons: [] },
      },
    }));
    expect(closed).toBe(false);
    // Old Worker's `hosted` field is ignored, so `isolation` is undefined (not eligible for new platform placements until upgraded)
    expect(scheduler.workers.require("w-old").health?.isolation).toBeUndefined();
  } finally {
    db.close();
  }
});
