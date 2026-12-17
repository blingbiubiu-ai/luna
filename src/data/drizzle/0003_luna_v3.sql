-- Consolidated Luna v3 migration. Retains the former 0006 timestamp so completed v3 databases skip replay.
-- 0003_plugin_platform_scope
-- Plugins are enabled only on the platform. Account-level activation, configuration and secrets
-- are removed; no released plugin declared configuration or secrets.
DROP TRIGGER IF EXISTS account_plugin_config_scope_immutable;
--> statement-breakpoint
DROP TABLE IF EXISTS account_plugin_configs;
--> statement-breakpoint
-- 0004_teams
-- Team spaces. A team is a set of accounts; a team Agent (luna_agents.team_id) uses the team's
-- model library and Workers instead of any member's own. See docs/designs/teams.md.
CREATE TABLE teams (
 id TEXT PRIMARY KEY NOT NULL,
 name TEXT NOT NULL CHECK(length(trim(name)) BETWEEN 1 AND 100),
 avatar_url TEXT,
 status TEXT NOT NULL CHECK(status IN ('active','deleted')),
 created_by_account_id TEXT NOT NULL REFERENCES accounts(id),
 created_at INTEGER NOT NULL,
 updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE team_invites (
 id TEXT PRIMARY KEY NOT NULL,
 team_id TEXT NOT NULL REFERENCES teams(id),
 token_hash TEXT NOT NULL UNIQUE,
 token TEXT,
 label TEXT NOT NULL DEFAULT '',
 role TEXT NOT NULL CHECK(role IN ('admin','member')),
 max_uses INTEGER CHECK(max_uses IS NULL OR max_uses > 0),
 used_count INTEGER NOT NULL DEFAULT 0,
 expires_at INTEGER,
 status TEXT NOT NULL CHECK(status IN ('active','revoked')),
 created_by_account_id TEXT NOT NULL REFERENCES accounts(id),
 created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX team_invites_team_idx ON team_invites(team_id, status);
--> statement-breakpoint
CREATE TABLE team_memberships (
 team_id TEXT NOT NULL REFERENCES teams(id),
 account_id TEXT NOT NULL REFERENCES accounts(id),
 role TEXT NOT NULL CHECK(role IN ('owner','admin','member')),
 status TEXT NOT NULL CHECK(status IN ('active','removed')),
 invite_id TEXT REFERENCES team_invites(id),
 created_at INTEGER NOT NULL,
 updated_at INTEGER NOT NULL,
 PRIMARY KEY(team_id, account_id)
);
--> statement-breakpoint
CREATE INDEX team_memberships_account_idx ON team_memberships(account_id, status);
--> statement-breakpoint
CREATE TABLE agent_owner_transfers (
 id TEXT PRIMARY KEY NOT NULL,
 agent_id TEXT NOT NULL REFERENCES luna_agents(id),
 from_account_id TEXT NOT NULL REFERENCES accounts(id),
 to_account_id TEXT NOT NULL REFERENCES accounts(id),
 actor_account_id TEXT NOT NULL REFERENCES accounts(id),
 created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX agent_owner_transfers_agent_idx ON agent_owner_transfers(agent_id, created_at);
--> statement-breakpoint
ALTER TABLE luna_agents ADD COLUMN team_id TEXT REFERENCES teams(id);
--> statement-breakpoint
CREATE INDEX luna_agents_team_idx ON luna_agents(team_id);
--> statement-breakpoint
-- Team model library: a team profile names its team; account_id keeps the account that created it.
-- Personal libraries are the profiles without a team.
ALTER TABLE agent_profiles ADD COLUMN team_id TEXT REFERENCES teams(id);
--> statement-breakpoint
DROP INDEX agent_profiles_type_name_unique;
--> statement-breakpoint
CREATE UNIQUE INDEX agent_profiles_type_name_unique ON agent_profiles(account_id,agent_type,name) WHERE team_id IS NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX agent_profiles_team_type_name_unique ON agent_profiles(team_id,agent_type,name) WHERE team_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX agent_profiles_team_idx ON agent_profiles(team_id);
--> statement-breakpoint
DROP TRIGGER agent_profiles_immutable_scope;
--> statement-breakpoint
CREATE TRIGGER agent_profiles_immutable_scope BEFORE UPDATE OF account_id,team_id ON agent_profiles
WHEN OLD.account_id IS NOT NEW.account_id OR OLD.team_id IS NOT NEW.team_id
BEGIN SELECT RAISE(ABORT,'profile_scope_immutable'); END;
--> statement-breakpoint
DROP TRIGGER active_agent_config_owner_insert;
--> statement-breakpoint
-- A personal Agent uses its owner's library; a team Agent uses its team's library.
CREATE TRIGGER active_agent_config_owner_insert BEFORE INSERT ON active_agent_config
WHEN NOT EXISTS (SELECT 1 FROM agent_profiles p JOIN luna_agents a ON a.id=NEW.agent_id WHERE p.id=NEW.profile_id AND ((a.team_id IS NULL AND p.team_id IS NULL AND p.account_id = a.owner_account_id) OR (a.team_id IS NOT NULL AND p.team_id = a.team_id)))
BEGIN SELECT RAISE(ABORT,'profile_scope_mismatch'); END;
--> statement-breakpoint
DROP TRIGGER active_agent_config_owner_update;
--> statement-breakpoint
-- A personal Agent uses its owner's library; a team Agent uses its team's library.
CREATE TRIGGER active_agent_config_owner_update BEFORE UPDATE OF agent_id,profile_id ON active_agent_config
WHEN NOT EXISTS (SELECT 1 FROM agent_profiles p JOIN luna_agents a ON a.id=NEW.agent_id WHERE p.id=NEW.profile_id AND ((a.team_id IS NULL AND p.team_id IS NULL AND p.account_id = a.owner_account_id) OR (a.team_id IS NOT NULL AND p.team_id = a.team_id)))
BEGIN SELECT RAISE(ABORT,'profile_scope_mismatch'); END;
--> statement-breakpoint
DROP TRIGGER shadow_model_selection_owner_insert;
--> statement-breakpoint
-- A personal Agent uses its owner's library; a team Agent uses its team's library.
CREATE TRIGGER shadow_model_selection_owner_insert BEFORE INSERT ON shadow_model_selections
WHEN NEW.profile_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM agent_profiles p JOIN luna_agents a ON a.id=NEW.agent_id WHERE p.id=NEW.profile_id AND ((a.team_id IS NULL AND p.team_id IS NULL AND p.account_id = a.owner_account_id) OR (a.team_id IS NOT NULL AND p.team_id = a.team_id)))
BEGIN SELECT RAISE(ABORT,'profile_scope_mismatch'); END;
--> statement-breakpoint
DROP TRIGGER shadow_model_selection_owner_update;
--> statement-breakpoint
-- A personal Agent uses its owner's library; a team Agent uses its team's library.
CREATE TRIGGER shadow_model_selection_owner_update BEFORE UPDATE OF agent_id,profile_id ON shadow_model_selections
WHEN NEW.profile_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM agent_profiles p JOIN luna_agents a ON a.id=NEW.agent_id WHERE p.id=NEW.profile_id AND ((a.team_id IS NULL AND p.team_id IS NULL AND p.account_id = a.owner_account_id) OR (a.team_id IS NOT NULL AND p.team_id = a.team_id)))
BEGIN SELECT RAISE(ABORT,'profile_scope_mismatch'); END;
--> statement-breakpoint
DROP TRIGGER agent_task_roles_owner_insert;
--> statement-breakpoint
-- A personal Agent uses its owner's library; a team Agent uses its team's library.
CREATE TRIGGER agent_task_roles_owner_insert BEFORE INSERT ON agent_task_roles
WHEN NOT EXISTS (SELECT 1 FROM agent_profiles p JOIN luna_agents a ON a.id=NEW.agent_id WHERE p.id=NEW.profile_id AND ((a.team_id IS NULL AND p.team_id IS NULL AND p.account_id = a.owner_account_id) OR (a.team_id IS NOT NULL AND p.team_id = a.team_id)))
BEGIN SELECT RAISE(ABORT,'profile_scope_mismatch'); END;
--> statement-breakpoint
DROP TRIGGER agent_task_roles_owner_update;
--> statement-breakpoint
-- A personal Agent uses its owner's library; a team Agent uses its team's library.
CREATE TRIGGER agent_task_roles_owner_update BEFORE UPDATE OF agent_id,profile_id ON agent_task_roles
WHEN NOT EXISTS (SELECT 1 FROM agent_profiles p JOIN luna_agents a ON a.id=NEW.agent_id WHERE p.id=NEW.profile_id AND ((a.team_id IS NULL AND p.team_id IS NULL AND p.account_id = a.owner_account_id) OR (a.team_id IS NOT NULL AND p.team_id = a.team_id)))
BEGIN SELECT RAISE(ABORT,'profile_scope_mismatch'); END;
--> statement-breakpoint
DROP TRIGGER agent_task_default_models_owner_insert;
--> statement-breakpoint
-- A personal Agent uses its owner's library; a team Agent uses its team's library.
CREATE TRIGGER agent_task_default_models_owner_insert BEFORE INSERT ON agent_task_default_models
WHEN NEW.profile_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM agent_profiles p JOIN luna_agents a ON a.id=NEW.agent_id WHERE p.id=NEW.profile_id AND ((a.team_id IS NULL AND p.team_id IS NULL AND p.account_id = a.owner_account_id) OR (a.team_id IS NOT NULL AND p.team_id = a.team_id)))
BEGIN SELECT RAISE(ABORT,'profile_scope_mismatch'); END;
--> statement-breakpoint
DROP TRIGGER agent_task_default_models_owner_update;
--> statement-breakpoint
-- A personal Agent uses its owner's library; a team Agent uses its team's library.
CREATE TRIGGER agent_task_default_models_owner_update BEFORE UPDATE OF agent_id,profile_id ON agent_task_default_models
WHEN NEW.profile_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM agent_profiles p JOIN luna_agents a ON a.id=NEW.agent_id WHERE p.id=NEW.profile_id AND ((a.team_id IS NULL AND p.team_id IS NULL AND p.account_id = a.owner_account_id) OR (a.team_id IS NOT NULL AND p.team_id = a.team_id)))
BEGIN SELECT RAISE(ABORT,'profile_scope_mismatch'); END;
--> statement-breakpoint
DROP TRIGGER runner_invocation_config_scope;
--> statement-breakpoint
CREATE TRIGGER runner_invocation_config_scope BEFORE INSERT ON runner_invocations
WHEN NEW.agent_config_json IS NOT NULL AND (
 json_extract(NEW.agent_config_json,'$.agentId') IS NOT NEW.agent_id OR
 NOT EXISTS (
  SELECT 1 FROM agent_profiles p JOIN agent_profile_revisions r ON r.profile_id=p.id
  JOIN luna_agents a ON a.id=NEW.agent_id AND ((a.team_id IS NULL AND p.team_id IS NULL AND p.account_id = a.owner_account_id) OR (a.team_id IS NOT NULL AND p.team_id = a.team_id))
  WHERE p.id=json_extract(NEW.agent_config_json,'$.profileId')
  AND r.id=json_extract(NEW.agent_config_json,'$.revisionId') AND p.deleted_at IS NULL
  AND r.validation_state='validated' AND p.agent_type=json_extract(NEW.agent_config_json,'$.agentType')
  AND r.model=json_extract(NEW.agent_config_json,'$.model')
  AND r.config_fingerprint=json_extract(NEW.agent_config_json,'$.configFingerprint')
 ))
BEGIN SELECT RAISE(ABORT,'invocation_config_mismatch'); END;
--> statement-breakpoint
-- Moving an Agent between a person and a team (or transferring it) must first clear model pointers
-- that would fall outside its new library.
CREATE TRIGGER luna_agents_model_scope BEFORE UPDATE OF team_id,owner_account_id ON luna_agents
WHEN EXISTS (
  SELECT 1 FROM (
   SELECT profile_id FROM active_agent_config WHERE agent_id=NEW.id
   UNION ALL SELECT profile_id FROM shadow_model_selections WHERE agent_id=NEW.id AND profile_id IS NOT NULL
   UNION ALL SELECT profile_id FROM agent_task_roles WHERE agent_id=NEW.id
   UNION ALL SELECT profile_id FROM agent_task_default_models WHERE agent_id=NEW.id AND profile_id IS NOT NULL
  ) ref JOIN agent_profiles p ON p.id=ref.profile_id
  -- Null-safe: a personal profile has no team, so `p.team_id IS NEW.team_id` stays false rather than unknown.
  WHERE NOT ((NEW.team_id IS NULL AND p.team_id IS NULL AND p.account_id IS NEW.owner_account_id) OR (NEW.team_id IS NOT NULL AND p.team_id IS NEW.team_id))
)
BEGIN SELECT RAISE(ABORT,'profile_scope_mismatch'); END;
--> statement-breakpoint
-- Team-managed Workers: a third manager kind beside account and platform.
CREATE TABLE workers_next (
  worker_id TEXT PRIMARY KEY NOT NULL,
  manager_kind TEXT NOT NULL CHECK(manager_kind IN ('account','platform','team')),
  manager_account_id TEXT REFERENCES accounts(id),
  manager_team_id TEXT REFERENCES teams(id),
  paused INTEGER NOT NULL DEFAULT 0 CHECK(paused IN (0,1)),
  cpus REAL,
  memory_mib INTEGER,
  disk_gib INTEGER,
  updated_by_account_id TEXT NOT NULL REFERENCES accounts(id),
  updated_at INTEGER NOT NULL,
  CHECK((manager_kind='account') = (manager_account_id IS NOT NULL)),
  CHECK((manager_kind='team') = (manager_team_id IS NOT NULL)),
  CHECK((cpus IS NULL) = (memory_mib IS NULL) AND (cpus IS NULL) = (disk_gib IS NULL)),
  CHECK(cpus IS NULL OR (cpus > 0 AND memory_mib > 0 AND disk_gib > 0))
);
--> statement-breakpoint
INSERT INTO workers_next (worker_id,manager_kind,manager_account_id,manager_team_id,paused,cpus,memory_mib,disk_gib,updated_by_account_id,updated_at) SELECT worker_id,manager_kind,manager_account_id,NULL,paused,cpus,memory_mib,disk_gib,updated_by_account_id,updated_at FROM workers;
--> statement-breakpoint
CREATE TABLE shadow_placements_next (
  id TEXT PRIMARY KEY NOT NULL,
  agent_id TEXT NOT NULL REFERENCES luna_agents(id),
  shadow_id TEXT NOT NULL,
  manager_kind TEXT NOT NULL CHECK(manager_kind IN ('account','platform','team')),
  worker_id TEXT REFERENCES workers_next(worker_id) ON DELETE SET NULL,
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
INSERT INTO shadow_placements_next SELECT id,agent_id,shadow_id,manager_kind,worker_id,spec_id,cpus,memory_mib,data_disk_gib,system_disk_gib,reserved,root_allowed,status,requested_by_account_id,decided_by_account_id,created_at,updated_at FROM shadow_placements;
--> statement-breakpoint
DROP TABLE shadow_placements;
--> statement-breakpoint
DROP TABLE workers;
--> statement-breakpoint
ALTER TABLE workers_next RENAME TO workers;
--> statement-breakpoint
ALTER TABLE shadow_placements_next RENAME TO shadow_placements;
--> statement-breakpoint
CREATE INDEX workers_manager ON workers(manager_kind, manager_account_id);
--> statement-breakpoint
CREATE INDEX workers_team_manager ON workers(manager_team_id) WHERE manager_team_id IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX shadow_placements_open ON shadow_placements(shadow_id) WHERE status IN ('pending','active','releasing');
--> statement-breakpoint
CREATE INDEX shadow_placements_worker ON shadow_placements(worker_id, status);
--> statement-breakpoint
-- 0005_task_status_cards
-- Task-scoped status cards: at most one active card per (task_id, subscription_id).
-- Legacy task_run_notifications is kept intact for rollback safety and historical audit.
CREATE TABLE IF NOT EXISTS `task_status_cards` (
  `id` text PRIMARY KEY NOT NULL,
  `task_id` text NOT NULL,
  `subscription_id` text NOT NULL,
  `session_id` text NOT NULL,
  `channel_type` text NOT NULL,
  `channel_id` text NOT NULL,
  `group_id` text,
  `thread_key` text,
  `root_message_key` text,
  `surface_key` text,
  `status_card_style` text DEFAULT 'native' NOT NULL,
  `status_message_id` text,
  `current_run_id` text NOT NULL,
  `current_run_index` integer NOT NULL,
  `state` text NOT NULL,
  `created_at` integer NOT NULL,
  `updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `task_status_cards_active_subscription_unique`
  ON `task_status_cards` (`task_id`, `subscription_id`)
  WHERE `state` = 'active';
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `task_status_cards_channel_message_unique`
  ON `task_status_cards` (`channel_type`, `channel_id`, `status_message_id`)
  WHERE `status_message_id` IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `task_status_cards_task_idx` ON `task_status_cards` (`task_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `task_status_cards_run_idx` ON `task_status_cards` (`current_run_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `task_status_cards_subscription_idx` ON `task_status_cards` (`subscription_id`);
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS task_status_cards_reject_deleted_task BEFORE INSERT ON task_status_cards
WHEN EXISTS (SELECT 1 FROM task_deletions WHERE task_id = NEW.task_id)
BEGIN
  SELECT RAISE(ABORT, 'deleted_task_write_rejected');
END;
--> statement-breakpoint
-- Backfill currently active cards from task_run_notifications (latest active row per task+subscription).
INSERT OR IGNORE INTO `task_status_cards` (
  `id`, `task_id`, `subscription_id`, `session_id`, `channel_type`, `channel_id`,
  `group_id`, `thread_key`, `root_message_key`, `surface_key`, `status_card_style`,
  `status_message_id`, `current_run_id`, `current_run_index`, `state`, `created_at`, `updated_at`
)
SELECT
  trn.`id`, trn.`task_id`, trn.`subscription_id`, trn.`session_id`, trn.`channel_type`, trn.`channel_id`,
  trn.`group_id`, trn.`thread_key`, trn.`root_message_key`, trn.`surface_key`, trn.`status_card_style`,
  trn.`status_message_id`, trn.`task_run_id`, trn.`run_index`, trn.`state`, trn.`created_at`, trn.`updated_at`
FROM `task_run_notifications` trn
WHERE trn.`state` = 'active'
  AND NOT EXISTS (SELECT 1 FROM `task_deletions` dt WHERE dt.`task_id` = trn.`task_id`)
  AND trn.`id` = (
    SELECT t2.`id`
    FROM `task_run_notifications` t2
    WHERE t2.`task_id` = trn.`task_id`
      AND t2.`subscription_id` = trn.`subscription_id`
      AND t2.`state` = 'active'
    ORDER BY t2.`run_index` DESC, t2.`created_at` DESC, t2.`id` DESC
    LIMIT 1
  );
--> statement-breakpoint
-- 0006_drop_task_run_notifications
-- Status-card reads and writes now exclusively use task_status_cards.
-- Migration 0005 already backfilled the active legacy cards.
DROP TABLE IF EXISTS `task_run_notifications`;
