-- Platform-provided containers: preset specs, hosted Workers with allocatable capacity, and one
-- instance per Shadow requested by its owner and approved by a platform administrator.
CREATE TABLE hosted_specs (
 id TEXT PRIMARY KEY NOT NULL,
 name TEXT NOT NULL UNIQUE CHECK(length(trim(name)) BETWEEN 1 AND 64),
 cpus REAL NOT NULL CHECK(cpus>0 AND cpus<=256),
 memory_mib INTEGER NOT NULL CHECK(memory_mib>=256),
 disk_gib INTEGER NOT NULL CHECK(disk_gib>=1),
 system_disk_gib INTEGER NOT NULL DEFAULT 10 CHECK(system_disk_gib>=1),
 max_instances INTEGER CHECK(max_instances IS NULL OR max_instances>=0),
 status TEXT NOT NULL CHECK(status IN ('active','disabled')),
 created_by_account_id TEXT NOT NULL REFERENCES accounts(id),
 created_at INTEGER NOT NULL,
 updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE hosted_workers (
 worker_id TEXT PRIMARY KEY NOT NULL,
 cpus REAL NOT NULL CHECK(cpus>0),
 memory_mib INTEGER NOT NULL CHECK(memory_mib>0),
 disk_gib INTEGER NOT NULL CHECK(disk_gib>0),
 accepting INTEGER NOT NULL DEFAULT 1 CHECK(accepting IN (0,1)),
 updated_by_account_id TEXT NOT NULL REFERENCES accounts(id),
 updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE hosted_instances (
 id TEXT PRIMARY KEY NOT NULL,
 agent_id TEXT NOT NULL REFERENCES luna_agents(id),
 shadow_id TEXT NOT NULL,
 spec_id TEXT NOT NULL REFERENCES hosted_specs(id),
 worker_id TEXT REFERENCES hosted_workers(worker_id),
 root_allowed INTEGER NOT NULL DEFAULT 0 CHECK(root_allowed IN (0,1)),
 status TEXT NOT NULL CHECK(status IN ('pending','active','releasing','released','rejected')),
 requested_by_account_id TEXT NOT NULL REFERENCES accounts(id),
 decided_by_account_id TEXT REFERENCES accounts(id),
 created_at INTEGER NOT NULL,
 updated_at INTEGER NOT NULL,
 FOREIGN KEY (agent_id,shadow_id) REFERENCES agent_shadows(agent_id,id),
 CHECK((status IN ('active','releasing')) = (worker_id IS NOT NULL) OR status='released')
);
--> statement-breakpoint
-- At most one open request or instance per Shadow.
CREATE UNIQUE INDEX hosted_instances_open_shadow ON hosted_instances(shadow_id) WHERE status IN ('pending','active','releasing');
--> statement-breakpoint
CREATE INDEX hosted_instances_worker ON hosted_instances(worker_id,status);
