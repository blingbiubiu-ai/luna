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
