ALTER TABLE `agent_profile_revisions` ADD COLUMN `execution_driver` text NOT NULL DEFAULT 'stdio';
--> statement-breakpoint
ALTER TABLE `agent_profile_revisions` ADD COLUMN `config_files_json` text;
