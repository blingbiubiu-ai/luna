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
