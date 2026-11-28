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
