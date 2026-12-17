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
