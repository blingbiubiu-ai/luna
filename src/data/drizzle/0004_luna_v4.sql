CREATE TABLE IF NOT EXISTS `session_webhooks` (
	`id` text PRIMARY KEY NOT NULL,
	`agent_id` text NOT NULL REFERENCES `luna_agents`(`id`),
	`shadow_id` text NOT NULL REFERENCES `agent_shadows`(`id`),
	`session_id` text NOT NULL REFERENCES `sessions`(`id`),
	`user_id` text NOT NULL REFERENCES `users`(`id`),
	`name` text NOT NULL,
	`mode` text DEFAULT 'notify' NOT NULL,
	`token_hash` text NOT NULL,
	`token_prefix` text NOT NULL,
	`keywords_json` text DEFAULT '[]' NOT NULL,
	`ip_allowlist_json` text DEFAULT '[]' NOT NULL,
	`signature_required` integer DEFAULT 0 NOT NULL,
	`signing_secret` text,
	`created_by_account_id` text NOT NULL,
	`enabled` integer DEFAULT 1 NOT NULL,
	`last_used_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`revoked_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `session_webhooks_token_hash_idx` ON `session_webhooks` (`token_hash`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `session_webhooks_session_idx` ON `session_webhooks` (`session_id`,`revoked_at`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `session_webhooks_scope_idx` ON `session_webhooks` (`agent_id`,`shadow_id`);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `agent_admins` (
	`agent_id` text NOT NULL REFERENCES `luna_agents`(`id`),
	`account_id` text NOT NULL REFERENCES `accounts`(`id`),
	`permissions_json` text DEFAULT '[]' NOT NULL,
	`granted_by_account_id` text NOT NULL REFERENCES `accounts`(`id`),
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`agent_id`, `account_id`)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `agent_admins_account_idx` ON `agent_admins` (`account_id`);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `space_default_models` (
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
CREATE INDEX IF NOT EXISTS `space_default_models_profile_idx` ON `space_default_models` (`profile_id`);
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS space_default_models_owner_insert BEFORE INSERT ON space_default_models
WHEN NOT EXISTS (
	SELECT 1 FROM agent_profiles p
	WHERE p.id = NEW.profile_id
		AND ((NEW.team_id IS NULL AND p.team_id IS NULL AND p.account_id = NEW.account_id)
			OR (NEW.team_id IS NOT NULL AND p.team_id = NEW.team_id))
)
BEGIN SELECT RAISE(ABORT, 'profile_scope_mismatch'); END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS space_default_models_owner_update BEFORE UPDATE OF owner_key, account_id, team_id, profile_id ON space_default_models
WHEN NOT EXISTS (
	SELECT 1 FROM agent_profiles p
	WHERE p.id = NEW.profile_id
		AND ((NEW.team_id IS NULL AND p.team_id IS NULL AND p.account_id = NEW.account_id)
			OR (NEW.team_id IS NOT NULL AND p.team_id = NEW.team_id))
)
BEGIN SELECT RAISE(ABORT, 'profile_scope_mismatch'); END;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `cli_credential_accounts` (
	`id` text PRIMARY KEY NOT NULL,
	`agent_id` text NOT NULL,
	`plugin_id` text NOT NULL,
	`provider_id` text NOT NULL,
	`status` text NOT NULL,
	`account_label` text,
	`refresh_state_ciphertext` text,
	`material_ciphertext` text,
	`material_expires_at` integer,
	`last_refreshed_at` integer,
	`last_error` text,
	`alerted_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`agent_id`) REFERENCES `luna_agents`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `cli_credential_accounts_agent_provider_idx` ON `cli_credential_accounts` (`agent_id`,`plugin_id`,`provider_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `cli_credential_accounts_status_expires_idx` ON `cli_credential_accounts` (`status`,`material_expires_at`);
