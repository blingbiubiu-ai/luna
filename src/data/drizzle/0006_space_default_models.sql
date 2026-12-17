CREATE TABLE `space_default_models` (
	`owner_key` text PRIMARY KEY NOT NULL,
	`account_id` text REFERENCES `accounts`(`id`),
	`team_id` text REFERENCES `teams`(`id`),
	`agent_type` text NOT NULL,
	`profile_id` text NOT NULL REFERENCES `agent_profiles`(`id`),
	`revision_id` text NOT NULL,
	`activation_sequence` integer NOT NULL,
	`activated_by_account_id` text,
	`activated_at` integer NOT NULL,
	CHECK (
		(`account_id` IS NOT NULL AND `team_id` IS NULL AND `owner_key` = `account_id`)
		OR (`account_id` IS NULL AND `team_id` IS NOT NULL AND `owner_key` = 'team:' || `team_id`)
	),
	FOREIGN KEY (`profile_id`, `revision_id`) REFERENCES `agent_profile_revisions`(`profile_id`, `id`)
);
--> statement-breakpoint
CREATE INDEX `space_default_models_profile_idx` ON `space_default_models` (`profile_id`);
--> statement-breakpoint
CREATE TRIGGER space_default_models_owner_insert BEFORE INSERT ON space_default_models
WHEN NOT EXISTS (
	SELECT 1 FROM agent_profiles p
	WHERE p.id = NEW.profile_id
		AND ((NEW.team_id IS NULL AND p.team_id IS NULL AND p.account_id = NEW.account_id)
			OR (NEW.team_id IS NOT NULL AND p.team_id = NEW.team_id))
)
BEGIN SELECT RAISE(ABORT, 'profile_scope_mismatch'); END;
--> statement-breakpoint
CREATE TRIGGER space_default_models_owner_update BEFORE UPDATE OF owner_key, account_id, team_id, profile_id ON space_default_models
WHEN NOT EXISTS (
	SELECT 1 FROM agent_profiles p
	WHERE p.id = NEW.profile_id
		AND ((NEW.team_id IS NULL AND p.team_id IS NULL AND p.account_id = NEW.account_id)
			OR (NEW.team_id IS NOT NULL AND p.team_id = NEW.team_id))
)
BEGIN SELECT RAISE(ABORT, 'profile_scope_mismatch'); END;
