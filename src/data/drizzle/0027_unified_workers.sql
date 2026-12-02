-- Unify personal and platform-managed Workers, specs, and Shadow placements.
-- One-shot cutover from account_workers, hosted_workers, hosted_specs, shadow_worker_routing, hosted_instances.
CREATE TABLE workers (
  worker_id TEXT PRIMARY KEY NOT NULL,
  manager_kind TEXT NOT NULL CHECK(manager_kind IN ('account','platform')),
  manager_account_id TEXT REFERENCES accounts(id),
  paused INTEGER NOT NULL DEFAULT 0 CHECK(paused IN (0,1)),
  cpus REAL,
  memory_mib INTEGER,
  disk_gib INTEGER,
  updated_by_account_id TEXT NOT NULL REFERENCES accounts(id),
  updated_at INTEGER NOT NULL,
  CHECK((manager_kind='account') = (manager_account_id IS NOT NULL)),
  CHECK((cpus IS NULL) = (memory_mib IS NULL) AND (cpus IS NULL) = (disk_gib IS NULL)),
  CHECK(cpus IS NULL OR (cpus > 0 AND memory_mib > 0 AND disk_gib > 0))
);
--> statement-breakpoint
CREATE INDEX workers_manager ON workers(manager_kind, manager_account_id);
--> statement-breakpoint
CREATE TABLE worker_specs (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL UNIQUE CHECK(length(trim(name)) BETWEEN 1 AND 64),
  cpus REAL NOT NULL CHECK(cpus > 0 AND cpus <= 256),
  memory_mib INTEGER NOT NULL CHECK(memory_mib >= 256),
  disk_gib INTEGER NOT NULL CHECK(disk_gib >= 1),
  system_disk_gib INTEGER NOT NULL DEFAULT 10 CHECK(system_disk_gib >= 1),
  max_instances INTEGER CHECK(max_instances IS NULL OR max_instances >= 0),
  status TEXT NOT NULL CHECK(status IN ('active','disabled')),
  created_by_account_id TEXT NOT NULL REFERENCES accounts(id),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE shadow_placements (
  id TEXT PRIMARY KEY NOT NULL,
  agent_id TEXT NOT NULL REFERENCES luna_agents(id),
  shadow_id TEXT NOT NULL,
  manager_kind TEXT NOT NULL CHECK(manager_kind IN ('account','platform')),
  worker_id TEXT REFERENCES workers(worker_id) ON DELETE SET NULL,
  spec_id TEXT REFERENCES worker_specs(id),
  cpus REAL,
  memory_mib INTEGER,
  data_disk_gib INTEGER,
  system_disk_gib INTEGER,
  reserved INTEGER NOT NULL DEFAULT 0 CHECK(reserved IN (0,1)),
  root_allowed INTEGER NOT NULL DEFAULT 0 CHECK(root_allowed IN (0,1)),
  status TEXT NOT NULL CHECK(status IN ('pending','active','releasing','released','rejected')),
  requested_by_account_id TEXT NOT NULL REFERENCES accounts(id),
  decided_by_account_id TEXT REFERENCES accounts(id),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (agent_id, shadow_id) REFERENCES agent_shadows(agent_id, id),
  CHECK(reserved = 0 OR (worker_id IS NOT NULL AND cpus IS NOT NULL)),
  CHECK(cpus IS NULL OR (cpus > 0 AND cpus <= 256)),
  CHECK(memory_mib IS NULL OR memory_mib >= 256),
  CHECK(data_disk_gib IS NULL OR data_disk_gib >= 1),
  CHECK(system_disk_gib IS NULL OR system_disk_gib >= 1)
);
--> statement-breakpoint
CREATE UNIQUE INDEX shadow_placements_open ON shadow_placements(shadow_id) WHERE status IN ('pending','active','releasing');
--> statement-breakpoint
CREATE INDEX shadow_placements_worker ON shadow_placements(worker_id, status);
--> statement-breakpoint
-- Migrate platform-managed (hosted) workers first; if a worker also exists in account_workers, platform wins.
INSERT INTO workers (worker_id, manager_kind, manager_account_id, paused, cpus, memory_mib, disk_gib, updated_by_account_id, updated_at)
SELECT worker_id, 'platform', NULL, CASE WHEN accepting = 1 THEN 0 ELSE 1 END, cpus, memory_mib, disk_gib, updated_by_account_id, updated_at
FROM hosted_workers;
--> statement-breakpoint
-- Migrate personal (account) workers not already registered as platform workers.
INSERT INTO workers (worker_id, manager_kind, manager_account_id, paused, cpus, memory_mib, disk_gib, updated_by_account_id, updated_at)
SELECT worker_id, 'account', account_id, paused, NULL, NULL, NULL, updated_by_account_id, updated_at
FROM (
  SELECT worker_id, account_id, paused, updated_by_account_id, updated_at,
    ROW_NUMBER() OVER (PARTITION BY worker_id ORDER BY updated_at DESC, account_id ASC) AS rank
  FROM account_workers
  WHERE worker_id NOT IN (SELECT worker_id FROM workers)
)
WHERE rank = 1;
--> statement-breakpoint
-- Copy specs catalog verbatim.
INSERT INTO worker_specs (id, name, cpus, memory_mib, disk_gib, system_disk_gib, max_instances, status, created_by_account_id, created_at, updated_at)
SELECT id, name, cpus, memory_mib, disk_gib, system_disk_gib, max_instances, status, created_by_account_id, created_at, updated_at
FROM hosted_specs;
--> statement-breakpoint
-- Migrate all hosted_instances history with snapshot limits copied from hosted_specs.
INSERT INTO shadow_placements (
  id, agent_id, shadow_id, manager_kind, worker_id, spec_id,
  cpus, memory_mib, data_disk_gib, system_disk_gib,
  reserved, root_allowed, status,
  requested_by_account_id, decided_by_account_id, created_at, updated_at
)
SELECT
  i.id, i.agent_id, i.shadow_id, 'platform', i.worker_id, i.spec_id,
  s.cpus, s.memory_mib, s.disk_gib, s.system_disk_gib,
  CASE WHEN i.status IN ('active', 'releasing') THEN 1 ELSE 0 END,
  i.root_allowed, i.status,
  i.requested_by_account_id, i.decided_by_account_id, i.created_at, i.updated_at
FROM hosted_instances i
JOIN hosted_specs s ON s.id = i.spec_id;
--> statement-breakpoint
-- Migrate bound shadow_worker_routing entries when the worker still exists and no open placement already exists for the shadow.
INSERT INTO shadow_placements (
  id, agent_id, shadow_id, manager_kind, worker_id, spec_id,
  cpus, memory_mib, data_disk_gib, system_disk_gib,
  reserved, root_allowed, status,
  requested_by_account_id, decided_by_account_id, created_at, updated_at
)
SELECT
  'routing-' || r.shadow_id, r.agent_id, r.shadow_id, 'account', r.worker_id, NULL,
  NULL, NULL, NULL, NULL,
  0, 0, 'active',
  r.updated_by_account_id, r.updated_by_account_id, r.updated_at, r.updated_at
FROM shadow_worker_routing r
WHERE r.mode = 'bound'
  AND r.worker_id IS NOT NULL
  AND EXISTS (SELECT 1 FROM workers w WHERE w.worker_id = r.worker_id)
  AND NOT EXISTS (
    SELECT 1 FROM shadow_placements p
    WHERE p.shadow_id = r.shadow_id AND p.status IN ('pending', 'active', 'releasing')
  );
--> statement-breakpoint
DROP TABLE hosted_instances;
--> statement-breakpoint
DROP TABLE hosted_workers;
--> statement-breakpoint
DROP TABLE hosted_specs;
--> statement-breakpoint
DROP TABLE shadow_worker_routing;
--> statement-breakpoint
DROP TABLE account_workers;
