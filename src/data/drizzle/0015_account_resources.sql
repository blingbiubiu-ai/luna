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
