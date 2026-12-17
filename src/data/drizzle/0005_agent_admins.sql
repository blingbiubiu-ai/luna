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
