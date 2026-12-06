-- 0002_agent_settings
CREATE TABLE `agent_settings` (
  `agent_id` text PRIMARY KEY NOT NULL REFERENCES luna_agents(id),
  `settings` text NOT NULL,
  `updated_by_account_id` text NOT NULL REFERENCES accounts(id),
  `updated_at` integer NOT NULL
);
--> statement-breakpoint
-- 0003_agent_profile_execution_driver
ALTER TABLE `agent_profile_revisions` ADD COLUMN `execution_driver` text NOT NULL DEFAULT 'stdio';
--> statement-breakpoint
ALTER TABLE `agent_profile_revisions` ADD COLUMN `config_files_json` text;
--> statement-breakpoint
-- 0004_platform_auth_settings
CREATE TABLE `platform_auth_settings` (
  `provider` text PRIMARY KEY NOT NULL,
  `enabled` integer NOT NULL DEFAULT 1,
  `app_id` text NOT NULL,
  `secret` text NOT NULL,
  `feishu_host` text NOT NULL DEFAULT 'https://open.feishu.cn',
  `public_base_url` text NOT NULL DEFAULT '',
  `updated_by_account_id` text NOT NULL REFERENCES accounts(id),
  `updated_at` integer NOT NULL
);
--> statement-breakpoint
-- 0005_ambient_listening
ALTER TABLE `session_inbox` ADD `lane` text NOT NULL DEFAULT 'direct';
--> statement-breakpoint
ALTER TABLE `session_inbox` ADD `due_now` integer NOT NULL DEFAULT 0;
--> statement-breakpoint
CREATE TABLE `chat_listening` (
  `shadow_id` text NOT NULL,
  `chat_id` text NOT NULL,
  `enabled` integer,
  `silent_streak` integer NOT NULL DEFAULT 0,
  `updated_by_user_id` text,
  `updated_at` integer NOT NULL,
  PRIMARY KEY(`shadow_id`, `chat_id`)
);
--> statement-breakpoint
-- 0006_account_identity_claims
CREATE TABLE `account_identity_claims` (
	`account_id` text NOT NULL REFERENCES `accounts`(`id`) ON DELETE CASCADE,
	`identity_namespace` text NOT NULL,
	`identity_kind` text NOT NULL,
	`identity_value` text NOT NULL,
	`identity_scope` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`account_id`, `identity_namespace`, `identity_kind`, `identity_value`, `identity_scope`)
);
--> statement-breakpoint
CREATE INDEX `account_identity_claims_lookup_idx` ON `account_identity_claims` (`identity_namespace`, `identity_kind`, `identity_value`, `identity_scope`);
--> statement-breakpoint
UPDATE `accounts` SET `display_name` = 'Local dashboard user', `avatar_url` = NULL WHERE `id` = 'local-dashboard-user';
--> statement-breakpoint
-- 0007_platform_settings
CREATE TABLE `platform_settings` (
  `id` text PRIMARY KEY NOT NULL CHECK (`id` = 'default'),
  `settings` text NOT NULL,
  `updated_by_account_id` text REFERENCES `accounts`(`id`),
  `updated_at` integer NOT NULL
);
--> statement-breakpoint
INSERT INTO `platform_settings` (`id`, `settings`, `updated_by_account_id`, `updated_at`)
SELECT
  'default',
  json_object('general', json_object('publicBaseUrl', trim(`public_base_url`))),
  `updated_by_account_id`,
  `updated_at`
FROM `platform_auth_settings`
WHERE `provider` = 'feishu' AND trim(`public_base_url`) <> '';
--> statement-breakpoint
-- 0008_thread_parent_session
CREATE INDEX `sessions_parent_session_idx` ON `sessions` (`parent_session_id`);
--> statement-breakpoint
INSERT OR IGNORE INTO `sessions` (
  `id`,
  `agent_id`,
  `shadow_id`,
  `binding_id`,
  `surface_key`,
  `channel_type`,
  `channel_id`,
  `group_id`,
  `root_message_key`,
  `thread_key`,
  `parent_session_id`,
  `title`,
  `bot_user_id`,
  `status`,
  `kind`,
  `created_by_user_id`,
  `created_at`,
  `updated_at`,
  `last_activity_at`
)
SELECT
  lower(
    hex(randomblob(4)) || '-' ||
    hex(randomblob(2)) || '-4' ||
    substr(hex(randomblob(2)), 2) || '-' ||
    substr('89ab', abs(random()) % 4 + 1, 1) ||
    substr(hex(randomblob(2)), 2) || '-' ||
    hex(randomblob(6))
  ),
  g.`agent_id`,
  g.`shadow_id`,
  g.`binding_id`,
  json_array('v2', g.`binding_id`, g.`channel_type`, g.`channel_id`, g.`group_id`, 'channel', 'rootless'),
  g.`channel_type`,
  g.`channel_id`,
  g.`group_id`,
  NULL,
  NULL,
  NULL,
  NULL,
  (SELECT s.`reply_user_id` FROM `agent_shadows` s WHERE s.`id` = g.`shadow_id` AND s.`agent_id` = g.`agent_id`),
  'active',
  'main',
  NULL,
  g.`first_created_at`,
  g.`first_created_at`,
  g.`first_created_at`
FROM (
  SELECT
    t.`agent_id`,
    t.`shadow_id`,
    t.`binding_id`,
    t.`channel_type`,
    t.`channel_id`,
    t.`group_id`,
    MIN(t.`created_at`) AS `first_created_at`
  FROM `sessions` t
  WHERE t.`kind` = 'main'
    AND t.`status` != 'deleted'
    AND t.`channel_type` != 'dashboard'
    AND t.`binding_id` IS NOT NULL
    AND t.`group_id` IS NOT NULL
    AND t.`thread_key` IS NOT NULL
    AND t.`parent_session_id` IS NULL
    AND EXISTS (
      SELECT 1 FROM `agent_shadows` s
      WHERE s.`id` = t.`shadow_id`
        AND s.`agent_id` = t.`agent_id`
        AND s.`reply_user_id` IS NOT NULL
        AND EXISTS (SELECT 1 FROM `users` u WHERE u.`id` = s.`reply_user_id` AND u.`agent_id` = t.`agent_id`)
    )
    AND EXISTS (
      SELECT 1 FROM `shadow_bot_bindings` b
      WHERE b.`id` = t.`binding_id`
        AND b.`agent_id` = t.`agent_id`
        AND b.`shadow_id` = t.`shadow_id`
        AND b.`channel_config_id` = t.`channel_id`
    )
    AND NOT EXISTS (
      SELECT 1 FROM `sessions` p
      WHERE p.`kind` = 'main'
        AND p.`status` != 'deleted'
        AND p.`binding_id` = t.`binding_id`
        AND p.`channel_type` = t.`channel_type`
        AND p.`channel_id` = t.`channel_id`
        AND p.`group_id` = t.`group_id`
        AND p.`thread_key` IS NULL
    )
  GROUP BY t.`agent_id`, t.`shadow_id`, t.`binding_id`, t.`channel_type`, t.`channel_id`, t.`group_id`
) g;
--> statement-breakpoint
INSERT OR IGNORE INTO `session_surface_aliases` (`alias_key`, `session_id`, `created_at`)
SELECT p.`surface_key`, p.`id`, p.`created_at`
FROM `sessions` p
WHERE p.`kind` = 'main'
  AND p.`status` != 'deleted'
  AND p.`thread_key` IS NULL
  AND p.`surface_key` IS NOT NULL;
--> statement-breakpoint
INSERT OR IGNORE INTO `session_channel_bindings` (`id`, `session_id`, `channel_type`, `channel_id`, `surface_id`, `thread_id`, `root_message_id`)
SELECT
  'binding:' || p.`id` || ':' || p.`channel_id`,
  p.`id`,
  p.`channel_type`,
  p.`channel_id`,
  p.`group_id`,
  NULL,
  NULL
FROM `sessions` p
WHERE p.`kind` = 'main'
  AND p.`status` != 'deleted'
  AND p.`channel_type` != 'dashboard'
  AND p.`group_id` IS NOT NULL
  AND p.`thread_key` IS NULL;
--> statement-breakpoint
UPDATE `sessions`
SET `parent_session_id` = (
  SELECT p.`id`
  FROM `sessions` p
  WHERE p.`kind` = 'main'
    AND p.`status` != 'deleted'
    AND p.`binding_id` IS `sessions`.`binding_id`
    AND p.`channel_type` = `sessions`.`channel_type`
    AND p.`channel_id` = `sessions`.`channel_id`
    AND p.`group_id` = `sessions`.`group_id`
    AND p.`thread_key` IS NULL
    AND p.`id` != `sessions`.`id`
  ORDER BY (p.`root_message_key` IS NULL) DESC, p.`created_at` ASC, p.`id` ASC
  LIMIT 1
)
WHERE `kind` = 'main'
  AND `status` != 'deleted'
  AND `group_id` IS NOT NULL
  AND `thread_key` IS NOT NULL
  AND `parent_session_id` IS NULL;
--> statement-breakpoint
-- 0009_unified_progress
ALTER TABLE timeline_events ADD COLUMN task_run_id text;
--> statement-breakpoint
ALTER TABLE timeline_events ADD COLUMN updated_at integer NOT NULL DEFAULT 0;
--> statement-breakpoint
UPDATE timeline_events SET updated_at = created_at, task_run_id = json_extract(
  CASE WHEN json_valid(data) THEN CASE WHEN json_type(data) = 'text' AND json_valid(json_extract(data, '$')) THEN json_extract(data, '$') ELSE data END ELSE '{}' END, '$.taskRunId');
--> statement-breakpoint
CREATE INDEX timeline_task_run_created_idx ON timeline_events(task_id, task_run_id, created_at, id);
--> statement-breakpoint
CREATE INDEX timeline_task_run_updated_idx ON timeline_events(task_id, task_run_id, updated_at, id);
--> statement-breakpoint
-- 0010_agent_proactivity
CREATE TABLE `shadow_heartbeats` (
  `shadow_id` text PRIMARY KEY NOT NULL REFERENCES `agent_shadows`(`id`),
  `agent_id` text NOT NULL REFERENCES `luna_agents`(`id`),
  `session_id` text NOT NULL,
  `cursor_at` integer NOT NULL DEFAULT 0,
  `covered_from` integer NOT NULL DEFAULT 0,
  `last_queued_at` integer NOT NULL DEFAULT 0,
  `command_id` text,
  `updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `schedule_failure_notifications` (
  `schedule_id` text PRIMARY KEY NOT NULL,
  `last_failed_occurrence_id` text NOT NULL,
  `last_failed_at` integer NOT NULL,
  `last_reason` text NOT NULL,
  `last_notified_at` integer,
  `notification_command_id` text,
  `updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `correlated_requests` (
  `id` text PRIMARY KEY NOT NULL,
  `kind` text NOT NULL,
  `agent_id` text NOT NULL REFERENCES `luna_agents`(`id`),
  `shadow_id` text NOT NULL REFERENCES `agent_shadows`(`id`),
  `origin_session_id` text NOT NULL,
  `origin_turn_id` text,
  `target_address` text NOT NULL,
  `target_session_id` text NOT NULL,
  `target_user_id` text,
  `outbound_command_id` text,
  `outbound_message_id` text,
  `instruction` text NOT NULL,
  `context_summary` text,
  `options_json` text,
  `hops` integer NOT NULL DEFAULT 3,
  `status` text NOT NULL,
  `result_json` text,
  `resolved_by_user_id` text,
  `return_command_id` text,
  `expires_at` integer,
  `created_by_invocation_id` text,
  `created_at` integer NOT NULL,
  `updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `correlated_requests_shadow_status_idx` ON `correlated_requests` (`shadow_id`, `status`, `expires_at`);
--> statement-breakpoint
CREATE INDEX `correlated_requests_target_session_idx` ON `correlated_requests` (`target_session_id`, `status`);
--> statement-breakpoint
CREATE INDEX `correlated_requests_origin_session_idx` ON `correlated_requests` (`origin_session_id`, `created_at`);
--> statement-breakpoint
CREATE INDEX `correlated_requests_outbound_msg_idx` ON `correlated_requests` (`outbound_message_id`);
--> statement-breakpoint
CREATE INDEX `correlated_requests_outbound_cmd_idx` ON `correlated_requests` (`outbound_command_id`);
--> statement-breakpoint
-- 0011_compact_status_card_deliveries
WITH `superseded_status_dispatches` AS (
  SELECT `id` FROM (
    SELECT
      r.`id`,
      ROW_NUMBER() OVER (
        PARTITION BY r.`session_id`, json_extract(r.`receipt`, '$.targetMessageId')
        ORDER BY r.`created_at` DESC, r.`id` DESC
      ) AS `rn`
    FROM `session_reply_dispatches` r
    WHERE r.`receipt` IS NOT NULL
      AND json_valid(r.`receipt`)
      AND json_extract(r.`receipt`, '$.replyMode') = 'update_status_card'
      AND json_extract(r.`receipt`, '$.targetMessageId') IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM `session_channel_deliveries` d
        WHERE d.`dispatch_id` = r.`id` AND d.`status` NOT IN ('sent', 'skipped')
      )
  )
  WHERE `rn` > 1
)
DELETE FROM `session_channel_deliveries`
WHERE `dispatch_id` IN (SELECT `id` FROM `superseded_status_dispatches`);
--> statement-breakpoint
WITH `superseded_status_dispatches` AS (
  SELECT `id` FROM (
    SELECT
      r.`id`,
      ROW_NUMBER() OVER (
        PARTITION BY r.`session_id`, json_extract(r.`receipt`, '$.targetMessageId')
        ORDER BY r.`created_at` DESC, r.`id` DESC
      ) AS `rn`
    FROM `session_reply_dispatches` r
    WHERE r.`receipt` IS NOT NULL
      AND json_valid(r.`receipt`)
      AND json_extract(r.`receipt`, '$.replyMode') = 'update_status_card'
      AND json_extract(r.`receipt`, '$.targetMessageId') IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM `session_channel_deliveries` d
        WHERE d.`dispatch_id` = r.`id` AND d.`status` NOT IN ('sent', 'skipped')
      )
  )
  WHERE `rn` > 1
)
DELETE FROM `session_reply_dispatches`
WHERE `id` IN (SELECT `id` FROM `superseded_status_dispatches`);
--> statement-breakpoint
UPDATE `session_channel_deliveries`
SET
  `operation` = json_remove(`operation`, '$.nativeProgress', '$.progressUpdate', '$.statusCardSteps'),
  `receipt` = CASE
    WHEN `receipt` IS NOT NULL AND json_valid(`receipt`) AND json_type(`receipt`, '$.progressSnapshot') IS NULL
      THEN json_remove(`receipt`, '$.nativeProgress', '$.progressUpdate', '$.statusCardSteps')
    WHEN `receipt` IS NOT NULL AND json_valid(`receipt`)
      THEN json_remove(`receipt`, '$.nativeProgress', '$.progressUpdate')
    ELSE `receipt`
  END
WHERE `status` = 'sent'
  AND json_valid(`operation`)
  AND json_extract(`operation`, '$.replyMode') = 'update_status_card';
--> statement-breakpoint
UPDATE `session_reply_dispatches`
SET
  `signature` = CASE
    WHEN `signature` LIKE 'sha256:%' THEN `signature`
    ELSE 'legacy-compacted:' || `id`
  END,
  `receipt` = CASE
    WHEN json_type(`receipt`, '$.progressSnapshot') IS NULL
      THEN json_remove(`receipt`, '$.nativeProgress', '$.progressUpdate', '$.statusCardSteps')
    ELSE json_remove(`receipt`, '$.nativeProgress', '$.progressUpdate')
  END
WHERE `receipt` IS NOT NULL
  AND json_valid(`receipt`)
  AND json_extract(`receipt`, '$.replyMode') = 'update_status_card';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `session_reply_dispatches_session_idx` ON `session_reply_dispatches` (`session_id`, `created_at`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `session_channel_deliveries_receipt_id_idx` ON `session_channel_deliveries` (json_extract(`receipt`, '$.id'), `channel_id`, `updated_at`);
--> statement-breakpoint
-- 0012_unified_requests_and_task_waiting
ALTER TABLE `correlated_requests` ADD COLUMN `mode` text NOT NULL DEFAULT 'delegate';
--> statement-breakpoint
ALTER TABLE `correlated_requests` ADD COLUMN `origin_task_id` text;
--> statement-breakpoint
ALTER TABLE `correlated_requests` ADD COLUMN `origin_task_run_id` text;
--> statement-breakpoint
UPDATE `correlated_requests`
SET `mode` = CASE
  WHEN `kind` = 'ask' AND `options_json` IS NOT NULL AND `options_json` != 'null' THEN 'card'
  ELSE 'delegate'
END;
--> statement-breakpoint
UPDATE `correlated_requests` SET `kind` = 'request';
--> statement-breakpoint
UPDATE `correlated_requests` SET `status` = 'open' WHERE `status` = 'pending';
--> statement-breakpoint
UPDATE `correlated_requests` SET `status` = 'done' WHERE `status` = 'answered';
--> statement-breakpoint
CREATE INDEX `correlated_requests_origin_task_idx` ON `correlated_requests` (`origin_task_id`, `status`);
--> statement-breakpoint
CREATE TABLE `correlated_request_events` (
  `id` text PRIMARY KEY NOT NULL,
  `request_id` text NOT NULL REFERENCES `correlated_requests`(`id`) ON DELETE CASCADE,
  `seq` integer NOT NULL,
  `direction` text NOT NULL,
  `kind` text NOT NULL,
  `content` text NOT NULL,
  `metadata_json` text,
  `actor_user_id` text,
  `command_id` text,
  `created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `correlated_request_events_req_seq_unique` ON `correlated_request_events` (`request_id`, `seq`);
--> statement-breakpoint
CREATE INDEX `correlated_request_events_req_created_idx` ON `correlated_request_events` (`request_id`, `created_at`);
--> statement-breakpoint
ALTER TABLE `tasks` ADD COLUMN `wake_at` integer;
--> statement-breakpoint
ALTER TABLE `tasks` ADD COLUMN `wake_reason` text;
--> statement-breakpoint
CREATE INDEX `tasks_wake_at_idx` ON `tasks` (`status`, `wake_at`);
--> statement-breakpoint
ALTER TABLE `task_runs` ADD COLUMN `pause_reason` text;
--> statement-breakpoint
CREATE TABLE `task_inbox_events` (
  `id` text PRIMARY KEY NOT NULL,
  `task_id` text NOT NULL REFERENCES `tasks`(`id`) ON DELETE CASCADE,
  `seq` integer NOT NULL,
  `kind` text NOT NULL,
  `source` text NOT NULL,
  `correlation_id` text,
  `content` text NOT NULL,
  `payload_json` text,
  `delivered_context_id` text,
  `delivered_run_id` text,
  `delivered_at` integer,
  `created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `task_inbox_events_task_seq_unique` ON `task_inbox_events` (`task_id`, `seq`);
--> statement-breakpoint
CREATE INDEX `task_inbox_events_pending_idx` ON `task_inbox_events` (`task_id`, `delivered_context_id`, `seq`);
--> statement-breakpoint
-- 0013_worker_model_providers
ALTER TABLE agent_profile_revisions ADD COLUMN model_provider_json TEXT;
--> statement-breakpoint
CREATE TABLE agent_model_provider_accounts (
  agent_id TEXT NOT NULL REFERENCES luna_agents(id),
  worker_id TEXT NOT NULL,
  plugin_id TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  revision TEXT NOT NULL,
  summary_json TEXT NOT NULL,
  PRIMARY KEY (agent_id, worker_id, plugin_id, provider_id, revision)
);
--> statement-breakpoint
-- 0014_inherited_memory_lineage
CREATE TABLE agent_lineages (
  id TEXT PRIMARY KEY NOT NULL,
  source_agent_id TEXT NOT NULL UNIQUE REFERENCES luna_agents(id),
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  intake_guidelines TEXT NOT NULL DEFAULT '',
  allow_ancestor_lookup INTEGER NOT NULL DEFAULT 1,
  allow_member_invite INTEGER NOT NULL DEFAULT 0,
  template_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'archived')),
  created_by_account_id TEXT NOT NULL REFERENCES accounts(id),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE lineage_maintainers (
  lineage_id TEXT NOT NULL REFERENCES agent_lineages(id),
  account_id TEXT NOT NULL REFERENCES accounts(id),
  role TEXT NOT NULL DEFAULT 'reviewer' CHECK (role IN ('admin', 'reviewer')),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (lineage_id, account_id)
);
--> statement-breakpoint
CREATE TABLE lineage_invites (
  id TEXT PRIMARY KEY NOT NULL,
  lineage_id TEXT NOT NULL REFERENCES agent_lineages(id),
  token_hash TEXT NOT NULL UNIQUE,
  label TEXT NOT NULL DEFAULT '',
  require_approval INTEGER NOT NULL DEFAULT 0,
  max_uses INTEGER,
  used_count INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  created_by_account_id TEXT NOT NULL REFERENCES accounts(id),
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX lineage_invites_lineage_status_idx ON lineage_invites(lineage_id, status);
--> statement-breakpoint
CREATE TABLE lineage_subscriptions (
  id TEXT PRIMARY KEY NOT NULL,
  agent_id TEXT NOT NULL REFERENCES luna_agents(id),
  lineage_id TEXT NOT NULL REFERENCES agent_lineages(id),
  status TEXT NOT NULL CHECK (status IN ('pending_approval', 'active', 'left', 'revoked')),
  invite_id TEXT REFERENCES lineage_invites(id),
  approved_by_account_id TEXT REFERENCES accounts(id),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX lineage_subscriptions_active_agent_idx ON lineage_subscriptions(agent_id) WHERE status IN ('pending_approval', 'active');
--> statement-breakpoint
CREATE INDEX lineage_subscriptions_lineage_status_idx ON lineage_subscriptions(lineage_id, status);
--> statement-breakpoint
CREATE TABLE lineage_memories (
  id TEXT PRIMARY KEY NOT NULL,
  lineage_id TEXT NOT NULL REFERENCES agent_lineages(id),
  type TEXT NOT NULL CHECK (type IN ('procedure', 'feedback', 'reference', 'project')),
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived', 'deleted')),
  revision INTEGER NOT NULL DEFAULT 1,
  change_seq INTEGER NOT NULL,
  origin_kind TEXT NOT NULL CHECK (origin_kind IN ('owner_publish', 'contribution_approved', 'lineage_edit')),
  contributor_agent_id TEXT REFERENCES luna_agents(id),
  contributor_account_id TEXT REFERENCES accounts(id),
  approved_by_account_id TEXT NOT NULL REFERENCES accounts(id),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX lineage_memories_lineage_status_idx ON lineage_memories(lineage_id, status, updated_at);
--> statement-breakpoint
CREATE UNIQUE INDEX lineage_memories_change_seq_idx ON lineage_memories(change_seq);
--> statement-breakpoint
CREATE TABLE lineage_memory_revisions (
  memory_id TEXT NOT NULL REFERENCES lineage_memories(id),
  revision INTEGER NOT NULL,
  snapshot_json TEXT NOT NULL,
  change_kind TEXT NOT NULL CHECK (change_kind IN ('owner_publish', 'contribution_approved', 'lineage_edit', 'revert', 'archive', 'restore', 'delete')),
  changed_by_account_id TEXT NOT NULL REFERENCES accounts(id),
  contribution_id TEXT,
  reason TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (memory_id, revision)
);
--> statement-breakpoint
CREATE VIRTUAL TABLE lineage_memory_terms USING fts5(memory_id, title, description, body);
--> statement-breakpoint
CREATE TABLE lineage_memory_overrides (
  agent_id TEXT NOT NULL REFERENCES luna_agents(id),
  lineage_memory_id TEXT NOT NULL REFERENCES lineage_memories(id),
  mode TEXT NOT NULL CHECK (mode IN ('muted', 'overridden')),
  local_memory_id TEXT REFERENCES agent_memories(id),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (agent_id, lineage_memory_id)
);
--> statement-breakpoint
CREATE TABLE lineage_contributions (
  id TEXT PRIMARY KEY NOT NULL,
  lineage_id TEXT NOT NULL REFERENCES agent_lineages(id),
  source_agent_id TEXT NOT NULL REFERENCES luna_agents(id),
  source_owner_account_id TEXT NOT NULL REFERENCES accounts(id),
  source_local_memory_id TEXT REFERENCES agent_memories(id),
  origin_kind TEXT NOT NULL CHECK (origin_kind IN ('consolidation', 'manual_dashboard', 'manual_chat')),
  batch_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('add', 'update')),
  target_lineage_memory_id TEXT REFERENCES lineage_memories(id),
  base_revision INTEGER,
  proposed_type TEXT NOT NULL CHECK (proposed_type IN ('procedure', 'feedback', 'reference', 'project')),
  proposed_title TEXT NOT NULL,
  proposed_description TEXT NOT NULL,
  proposed_body TEXT NOT NULL,
  rationale TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL CHECK (status IN ('pending_owner', 'pending_lineage', 'approved', 'rejected_by_owner', 'rejected_by_lineage', 'cancelled', 'expired')),
  owner_request_id TEXT,
  lineage_request_id TEXT,
  reviewed_by_account_id TEXT REFERENCES accounts(id),
  review_comment TEXT,
  result_lineage_memory_id TEXT REFERENCES lineage_memories(id),
  result_revision INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX lineage_contributions_lineage_status_idx ON lineage_contributions(lineage_id, status, created_at);
--> statement-breakpoint
CREATE INDEX lineage_contributions_agent_status_idx ON lineage_contributions(source_agent_id, status, created_at);
--> statement-breakpoint
-- 0015_lineage_onboarding_proactive
CREATE TABLE lineage_shadow_onboardings (
  subscription_id TEXT NOT NULL REFERENCES lineage_subscriptions(id),
  shadow_id TEXT NOT NULL REFERENCES agent_shadows(id),
  session_id TEXT NOT NULL,
  triggered_at INTEGER NOT NULL,
  PRIMARY KEY (subscription_id, shadow_id)
);
--> statement-breakpoint
-- 0016_generic_shadow_onboardings
CREATE TABLE shadow_onboardings (
  scope_key TEXT NOT NULL,
  shadow_id TEXT NOT NULL REFERENCES agent_shadows(id),
  session_id TEXT NOT NULL,
  triggered_at INTEGER NOT NULL,
  PRIMARY KEY (scope_key, shadow_id)
);
--> statement-breakpoint
INSERT OR IGNORE INTO shadow_onboardings (scope_key, shadow_id, session_id, triggered_at)
SELECT 'lineage:' || subscription_id, shadow_id, session_id, triggered_at
FROM lineage_shadow_onboardings;
--> statement-breakpoint
DROP TABLE lineage_shadow_onboardings;
--> statement-breakpoint
-- 0017_default_shadow_uses_agent_name
UPDATE agent_shadows
SET name = (SELECT a.name FROM luna_agents a WHERE a.id = agent_shadows.agent_id)
WHERE name = '本体'
  AND id IN (SELECT default_shadow_id FROM luna_agents);
--> statement-breakpoint
UPDATE users
SET display_name = (
  SELECT sh.name FROM agent_shadows sh WHERE sh.reply_user_id = users.id
)
WHERE kind = 'shadow'
  AND display_name = '本体'
  AND id IN (
    SELECT sh.reply_user_id
    FROM agent_shadows sh
    INNER JOIN luna_agents a ON a.default_shadow_id = sh.id
  );
--> statement-breakpoint
-- 0018_account_resources
-- Model profiles, plugin configuration and Worker access move from the Agent to the owner account.
-- One-time offline migration; see docs/plans/2026-11-28-account-resources-and-service-model-providers.md.
CREATE TABLE agent_profiles_next (
 id TEXT PRIMARY KEY NOT NULL,
 account_id TEXT NOT NULL REFERENCES accounts(id),
 name TEXT NOT NULL,
 agent_type TEXT NOT NULL,
 deleted_at INTEGER,
 created_by_account_id TEXT REFERENCES accounts(id),
 created_at INTEGER NOT NULL,
 updated_at INTEGER NOT NULL
);
--> statement-breakpoint
INSERT INTO agent_profiles_next (id,account_id,name,agent_type,deleted_at,created_by_account_id,created_at,updated_at)
SELECT p.id, a.owner_account_id,
 CASE WHEN EXISTS (
  SELECT 1 FROM agent_profiles q JOIN luna_agents b ON b.id=q.agent_id
  WHERE b.owner_account_id=a.owner_account_id AND q.agent_type=p.agent_type AND q.name=p.name AND q.agent_id<>p.agent_id
 ) THEN p.name || '（' || a.name || '）' ELSE p.name END,
 p.agent_type, p.deleted_at, p.created_by_account_id, p.created_at, p.updated_at
FROM agent_profiles p JOIN luna_agents a ON a.id=p.agent_id;
--> statement-breakpoint
CREATE TABLE active_agent_config_next (
 agent_id TEXT PRIMARY KEY NOT NULL REFERENCES luna_agents(id),
 agent_type TEXT NOT NULL,
 profile_id TEXT NOT NULL REFERENCES agent_profiles_next(id),
 revision_id TEXT NOT NULL,
 activation_sequence INTEGER NOT NULL,
 activated_by_account_id TEXT REFERENCES accounts(id),
 activated_at INTEGER NOT NULL,
 FOREIGN KEY(profile_id,revision_id) REFERENCES agent_profile_revisions(profile_id,id)
);
--> statement-breakpoint
INSERT INTO active_agent_config_next SELECT agent_id,agent_type,profile_id,revision_id,activation_sequence,activated_by_account_id,activated_at FROM active_agent_config;
--> statement-breakpoint
CREATE TABLE shadow_model_selections_next (
 shadow_id TEXT PRIMARY KEY NOT NULL,
 agent_id TEXT NOT NULL,
 mode TEXT NOT NULL,
 profile_id TEXT REFERENCES agent_profiles_next(id),
 revision_id TEXT,
 updated_by_account_id TEXT NOT NULL REFERENCES accounts(id),
 updated_at INTEGER NOT NULL,
 FOREIGN KEY (agent_id,shadow_id) REFERENCES agent_shadows(agent_id,id),
 FOREIGN KEY (profile_id,revision_id) REFERENCES agent_profile_revisions(profile_id,id),
 CONSTRAINT shadow_model_selection_mode CHECK ((mode='inherit' AND profile_id IS NULL AND revision_id IS NULL) OR (mode='fixed' AND profile_id IS NOT NULL AND revision_id IS NOT NULL))
);
--> statement-breakpoint
INSERT INTO shadow_model_selections_next SELECT shadow_id,agent_id,mode,profile_id,revision_id,updated_by_account_id,updated_at FROM shadow_model_selections;
--> statement-breakpoint
DROP TABLE active_agent_config;
--> statement-breakpoint
DROP TABLE shadow_model_selections;
--> statement-breakpoint
DROP TRIGGER runner_invocation_config_scope;
--> statement-breakpoint
DROP TABLE agent_profiles;
--> statement-breakpoint
ALTER TABLE agent_profiles_next RENAME TO agent_profiles;
--> statement-breakpoint
ALTER TABLE active_agent_config_next RENAME TO active_agent_config;
--> statement-breakpoint
ALTER TABLE shadow_model_selections_next RENAME TO shadow_model_selections;
--> statement-breakpoint
CREATE UNIQUE INDEX agent_profiles_type_name_unique ON agent_profiles(account_id,agent_type,name);
--> statement-breakpoint
CREATE INDEX agent_profiles_account_idx ON agent_profiles(account_id);
--> statement-breakpoint
CREATE TRIGGER agent_profiles_immutable_scope BEFORE UPDATE OF account_id ON agent_profiles
WHEN OLD.account_id IS NOT NEW.account_id
BEGIN SELECT RAISE(ABORT,'profile_scope_immutable'); END;
--> statement-breakpoint
-- An Agent and its Shadows may only point at profiles of the Agent owner's account.
CREATE TRIGGER active_agent_config_owner_insert BEFORE INSERT ON active_agent_config
WHEN NOT EXISTS (SELECT 1 FROM agent_profiles p JOIN luna_agents a ON a.id=NEW.agent_id WHERE p.id=NEW.profile_id AND p.account_id=a.owner_account_id)
BEGIN SELECT RAISE(ABORT,'profile_scope_mismatch'); END;
--> statement-breakpoint
CREATE TRIGGER active_agent_config_owner_update BEFORE UPDATE OF agent_id,profile_id ON active_agent_config
WHEN NOT EXISTS (SELECT 1 FROM agent_profiles p JOIN luna_agents a ON a.id=NEW.agent_id WHERE p.id=NEW.profile_id AND p.account_id=a.owner_account_id)
BEGIN SELECT RAISE(ABORT,'profile_scope_mismatch'); END;
--> statement-breakpoint
CREATE TRIGGER shadow_model_selection_owner_insert BEFORE INSERT ON shadow_model_selections
WHEN NEW.profile_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM agent_profiles p JOIN luna_agents a ON a.id=NEW.agent_id WHERE p.id=NEW.profile_id AND p.account_id=a.owner_account_id)
BEGIN SELECT RAISE(ABORT,'profile_scope_mismatch'); END;
--> statement-breakpoint
CREATE TRIGGER shadow_model_selection_owner_update BEFORE UPDATE OF agent_id,profile_id ON shadow_model_selections
WHEN NEW.profile_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM agent_profiles p JOIN luna_agents a ON a.id=NEW.agent_id WHERE p.id=NEW.profile_id AND p.account_id=a.owner_account_id)
BEGIN SELECT RAISE(ABORT,'profile_scope_mismatch'); END;
--> statement-breakpoint
CREATE TRIGGER runner_invocation_config_scope BEFORE INSERT ON runner_invocations
WHEN NEW.agent_config_json IS NOT NULL AND (
 json_extract(NEW.agent_config_json,'$.agentId') IS NOT NEW.agent_id OR
 NOT EXISTS (
  SELECT 1 FROM agent_profiles p JOIN agent_profile_revisions r ON r.profile_id=p.id
  JOIN luna_agents a ON a.id=NEW.agent_id AND a.owner_account_id=p.account_id
  WHERE p.id=json_extract(NEW.agent_config_json,'$.profileId')
  AND r.id=json_extract(NEW.agent_config_json,'$.revisionId') AND p.deleted_at IS NULL
  AND r.validation_state='validated' AND p.agent_type=json_extract(NEW.agent_config_json,'$.agentType')
  AND r.model=json_extract(NEW.agent_config_json,'$.model')
  AND r.config_fingerprint=json_extract(NEW.agent_config_json,'$.configFingerprint')
 ))
BEGIN SELECT RAISE(ABORT,'invocation_config_mismatch'); END;
--> statement-breakpoint
-- Plugin configuration: one row per (account, plugin). Secrets were bound to the Agent and are cleared;
-- owners enter them again after the upgrade.
CREATE TABLE account_plugin_configs (
 account_id TEXT NOT NULL REFERENCES accounts(id),
 plugin_id TEXT NOT NULL,
 revision TEXT NOT NULL,
 enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
 config_json TEXT NOT NULL,
 secrets_json TEXT NOT NULL,
 updated_by_account_id TEXT NOT NULL REFERENCES accounts(id),
 updated_at INTEGER NOT NULL,
 PRIMARY KEY(account_id,plugin_id)
);
--> statement-breakpoint
INSERT INTO account_plugin_configs
SELECT account_id,plugin_id,revision,enabled,config_json,'{}',updated_by_account_id,updated_at FROM (
 SELECT a.owner_account_id AS account_id,c.plugin_id,c.revision,c.enabled,c.config_json,c.updated_by_account_id,c.updated_at,
  ROW_NUMBER() OVER (PARTITION BY a.owner_account_id,c.plugin_id ORDER BY c.enabled DESC,c.updated_at DESC) AS rank
 FROM agent_plugin_configs c JOIN luna_agents a ON a.id=c.agent_id
) WHERE rank=1;
--> statement-breakpoint
DROP TABLE agent_plugin_configs;
--> statement-breakpoint
CREATE TRIGGER account_plugin_config_scope_immutable BEFORE UPDATE OF account_id,plugin_id ON account_plugin_configs
WHEN OLD.account_id IS NOT NEW.account_id OR OLD.plugin_id IS NOT NEW.plugin_id
BEGIN SELECT RAISE(ABORT,'plugin_config_scope_immutable'); END;
--> statement-breakpoint
-- Worker access: Workers belong to the owner account and serve all of its Agents.
CREATE TABLE account_workers (
 account_id TEXT NOT NULL REFERENCES accounts(id),
 worker_id TEXT NOT NULL,
 paused INTEGER NOT NULL DEFAULT 0 CHECK(paused IN (0,1)),
 updated_by_account_id TEXT NOT NULL REFERENCES accounts(id),
 updated_at INTEGER NOT NULL,
 PRIMARY KEY(account_id,worker_id)
);
--> statement-breakpoint
INSERT INTO account_workers
SELECT a.owner_account_id,w.worker_id,MIN(w.paused),MAX(w.updated_by_account_id),MAX(w.updated_at)
FROM agent_worker_access w JOIN luna_agents a ON a.id=w.agent_id
WHERE w.status='active' GROUP BY a.owner_account_id,w.worker_id;
--> statement-breakpoint
CREATE TABLE shadow_worker_routing_next (
 shadow_id TEXT PRIMARY KEY NOT NULL,
 agent_id TEXT NOT NULL,
 mode TEXT NOT NULL,
 worker_id TEXT,
 updated_by_account_id TEXT NOT NULL REFERENCES accounts(id),
 updated_at INTEGER NOT NULL,
 FOREIGN KEY (agent_id,shadow_id) REFERENCES agent_shadows(agent_id,id),
 CONSTRAINT shadow_worker_routing_mode CHECK ((mode='automatic' AND worker_id IS NULL) OR (mode='bound' AND worker_id IS NOT NULL))
);
--> statement-breakpoint
INSERT INTO shadow_worker_routing_next SELECT shadow_id,agent_id,mode,worker_id,updated_by_account_id,updated_at FROM shadow_worker_routing;
--> statement-breakpoint
DROP TABLE shadow_worker_routing;
--> statement-breakpoint
ALTER TABLE shadow_worker_routing_next RENAME TO shadow_worker_routing;
--> statement-breakpoint
DROP TABLE agent_worker_access;
--> statement-breakpoint
-- 0019_model_gateway
-- Plugin models move from Worker-held logins to the model gateway; one-time offline migration.
-- Logins cannot be moved (they were encrypted with each Worker's key): owners sign in again.
-- Stored references drop the Worker; they keep naming the old login until it is replaced,
-- and the gateway rejects them with model_account_revision_missing.
DROP TABLE IF EXISTS agent_model_provider_accounts;
--> statement-breakpoint
UPDATE agent_profile_revisions
SET model_provider_json=json_set(json_remove(model_provider_json,'$.workerId'),'$.kind','gateway-plugin')
WHERE model_provider_json IS NOT NULL;
--> statement-breakpoint
DROP TRIGGER runner_invocation_config_immutable;
--> statement-breakpoint
UPDATE runner_invocations
SET agent_config_json=json_set(json_remove(agent_config_json,'$.modelProvider.workerId'),'$.modelProvider.kind','gateway-plugin')
WHERE json_extract(agent_config_json,'$.modelProvider') IS NOT NULL;
--> statement-breakpoint
CREATE TRIGGER runner_invocation_config_immutable BEFORE UPDATE OF agent_config_json ON runner_invocations
WHEN OLD.agent_config_json IS NOT NEW.agent_config_json
BEGIN SELECT RAISE(ABORT,'invocation_config_immutable'); END;
--> statement-breakpoint
-- 0020_hosted_containers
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
--> statement-breakpoint
-- 0021_simplify_lineage_onboarding_markdown
UPDATE agent_lineages
SET template_json = json_remove(
  template_json,
  '$.onboarding.autoInitiate',
  '$.onboarding.personaChecklist',
  '$.onboarding.tools',
  '$.onboarding.gitSshGuide',
  '$.onboarding.repos',
  '$.onboarding.customInstructions'
)
WHERE json_type(template_json, '$.onboarding') = 'object';
--> statement-breakpoint
-- 0022_lineage_invite_token
ALTER TABLE `lineage_invites` ADD `token` text;
--> statement-breakpoint
-- 0023_agent_task_roles
CREATE TABLE `agent_task_roles` (
  `id` text PRIMARY KEY NOT NULL,
  `agent_id` text NOT NULL REFERENCES `luna_agents`(`id`) ON DELETE CASCADE,
  `slug` text NOT NULL,
  `name` text NOT NULL,
  `description` text NOT NULL,
  `profile_id` text NOT NULL REFERENCES `agent_profiles`(`id`),
  `revision_id` text NOT NULL,
  `prompt_instructions` text,
  `enabled` integer DEFAULT 1 NOT NULL CHECK(`enabled` IN (0, 1)),
  `sort_order` integer DEFAULT 0 NOT NULL,
  `updated_by_account_id` text NOT NULL REFERENCES `accounts`(`id`),
  `created_at` integer NOT NULL,
  `updated_at` integer NOT NULL,
  FOREIGN KEY (`profile_id`, `revision_id`) REFERENCES `agent_profile_revisions`(`profile_id`, `id`)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `agent_task_roles_agent_slug_unique` ON `agent_task_roles` (`agent_id`, `slug`);
--> statement-breakpoint
CREATE INDEX `agent_task_roles_agent_sort_idx` ON `agent_task_roles` (`agent_id`, `sort_order`, `created_at`);
--> statement-breakpoint
CREATE TRIGGER `agent_task_roles_owner_insert` BEFORE INSERT ON `agent_task_roles`
WHEN NOT EXISTS (
  SELECT 1 FROM `agent_profiles` p JOIN `luna_agents` a ON a.id = NEW.agent_id
  WHERE p.id = NEW.profile_id AND p.account_id = a.owner_account_id
)
BEGIN SELECT RAISE(ABORT, 'profile_scope_mismatch'); END;
--> statement-breakpoint
CREATE TRIGGER `agent_task_roles_owner_update` BEFORE UPDATE OF `agent_id`, `profile_id` ON `agent_task_roles`
WHEN NOT EXISTS (
  SELECT 1 FROM `agent_profiles` p JOIN `luna_agents` a ON a.id = NEW.agent_id
  WHERE p.id = NEW.profile_id AND p.account_id = a.owner_account_id
)
BEGIN SELECT RAISE(ABORT, 'profile_scope_mismatch'); END;
--> statement-breakpoint
ALTER TABLE `tasks` ADD COLUMN `task_role_id` text REFERENCES `agent_task_roles`(`id`) ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE `tasks` ADD COLUMN `task_role_slug` text;
--> statement-breakpoint
-- 0024_agent_memory_use_count
ALTER TABLE `agent_memories` ADD `use_count` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
-- 0025_registration_invites
CREATE TABLE `registration_invites` (
	`id` text PRIMARY KEY NOT NULL,
	`token_hash` text NOT NULL,
	`token` text,
	`label` text DEFAULT '' NOT NULL,
	`max_uses` integer,
	`used_count` integer DEFAULT 0 NOT NULL,
	`expires_at` integer,
	`status` text DEFAULT 'active' NOT NULL,
	`created_by_account_id` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`created_by_account_id`) REFERENCES `accounts`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `registration_invites_token_hash_unique` ON `registration_invites` (`token_hash`);
--> statement-breakpoint
CREATE INDEX `registration_invites_status_idx` ON `registration_invites` (`status`);
--> statement-breakpoint
-- 0026_agent_memory_core_scopes
ALTER TABLE `agent_memories` ADD `core_scopes_json` text;
--> statement-breakpoint
-- 0027_unified_workers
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
--> statement-breakpoint
-- 0028_agent_task_default_model
CREATE TABLE `agent_task_default_models` (
  `agent_id` text PRIMARY KEY NOT NULL REFERENCES `luna_agents`(`id`) ON DELETE CASCADE,
  `mode` text NOT NULL,
  `profile_id` text REFERENCES `agent_profiles`(`id`),
  `revision_id` text,
  `updated_by_account_id` text NOT NULL REFERENCES `accounts`(`id`),
  `updated_at` integer NOT NULL,
  FOREIGN KEY (`profile_id`, `revision_id`) REFERENCES `agent_profile_revisions`(`profile_id`, `id`),
  CHECK((`mode` = 'inherit' AND `profile_id` IS NULL AND `revision_id` IS NULL) OR (`mode` = 'fixed' AND `profile_id` IS NOT NULL AND `revision_id` IS NOT NULL))
);
--> statement-breakpoint
CREATE TRIGGER `agent_task_default_models_owner_insert` BEFORE INSERT ON `agent_task_default_models`
WHEN NEW.profile_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM `agent_profiles` p JOIN `luna_agents` a ON a.id = NEW.agent_id
  WHERE p.id = NEW.profile_id AND p.account_id = a.owner_account_id
)
BEGIN SELECT RAISE(ABORT, 'profile_scope_mismatch'); END;
--> statement-breakpoint
CREATE TRIGGER `agent_task_default_models_owner_update` BEFORE UPDATE OF `agent_id`, `profile_id` ON `agent_task_default_models`
WHEN NEW.profile_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM `agent_profiles` p JOIN `luna_agents` a ON a.id = NEW.agent_id
  WHERE p.id = NEW.profile_id AND p.account_id = a.owner_account_id
)
BEGIN SELECT RAISE(ABORT, 'profile_scope_mismatch'); END;
