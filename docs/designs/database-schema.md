# Database schema

`agent_profile_revisions.model_provider_json` (added in `0013`) holds a plugin model reference.
Migration `0019_model_gateway.sql` drops `agent_model_provider_accounts` and rewrites stored
references (revisions and invocation configuration) to the gateway form without a Worker. Logins,
credentials and keys live in the model gateway's own `gateway.sqlite` (`model_accounts`,
`model_current`, `model_imports`, `model_releases`, `model_grants`), never in the Service database.
See [Model Gateway](model-gateway.md).

Service stores its business database at `$LUNA_HOME/data/luna.db`.
`src/data/schema/` contains domain-specific TypeScript ORM definitions.
The migration catalog has three files: `0001_luna_baseline.sql` (initial schema),
`0002_luna_v2.sql` (consolidated v2 changes), and `0003_luna_v3.sql`
(platform-only plugins, team spaces, and task-scoped status cards). They apply on
open, in that order. The baseline and v2 hashes and timestamps remain unchanged.
The v3 file retains the former `0006` timestamp (`1797897600000`), so databases
that completed the old `0003`–`0006` sequence skip it without rewriting their
migration history. A v2 database applies the entire v3 migration transactionally,
including active-card backfill before the legacy table is dropped.
Databases created before platform accounts and per-Agent users
are refused (`database_baseline_mismatch`); a new database takes their configuration
with `luna service admin import-config` ([accounts and users](accounts-and-agent-users.md)).

## Initialization contract

The baseline creates the initial tables, indexes, foreign keys, CHECK constraints
and triggers directly. It does not replay retired deployment migrations.
Drizzle's `__drizzle_migrations` is the initialization record.

`DataConnection` accepts an empty database or a database whose first Drizzle
record matches the current baseline hash and timestamp. It validates the baseline
before schema writes. A database partway through the old v3 sequence
(`0003`–`0005`) fails with `database_v3_migration_incomplete` before any writes;
finish the old sequence using release `95fc20f` before opening it with this build.
It then enables WAL (`synchronous = NORMAL`, `journal_size_limit = 64 MiB`),
foreign keys, `busy_timeout = 5000`, a 128 MiB page cache (`cache_size = -131072`),
a 512 MiB `mmap_size` window, and in-memory temporary tables (`temp_store = MEMORY`),
and invokes the migrator.
Initialization failure closes the connection. Unknown or retired baselines fail
without automatic conversion or data deletion. The administrator CLI uses the
same check and requires an initialized database with an active human user.

## Scoped routing and configuration

Migration `0027_unified_workers.sql` unifies personal and platform-managed Workers
into `workers`, `worker_specs`, and `shadow_placements` (replacing `account_workers`,
`hosted_workers`, `hosted_specs`, `shadow_worker_routing`, and `hosted_instances`).
`workers` stores each Worker's manager (`manager_kind = 'account' | 'platform'`,
`manager_account_id`), `paused` state, and optional registered capacity (`cpus`,
`memory_mib`, `disk_gib`). `worker_specs` stores the platform preset size catalog.
`shadow_placements` stores per-Shadow placement, snapshotted resource limits,
capacity reservation (`reserved`), root approval (`root_allowed`), and lifecycle
status (`pending`, `active`, `releasing`, `released`, `rejected`), with a partial
unique index (`shadow_placements_open`) allowing at most one open placement per
Shadow. Missing placement defaults to account-managed automatic scheduling with
Runtime default limits; placement changes do not move historical session or task
data. See [Workers and Placements](workers-and-placements.md).

Migration `0018_account_resources.sql` moved model profiles (`agent_profiles.account_id`),
plugin configuration (`account_plugin_configs`) and legacy Worker access from
Agents to their owner accounts in one offline step, dropping `agent_plugin_configs`
and `agent_worker_access`.

The team section of `0003_luna_v3.sql` adds `teams`, `team_memberships`, `team_invites`,
`agent_owner_transfers`, `luna_agents.team_id` and `agent_profiles.team_id` (with
per-library name uniqueness), rewrites the profile-scope triggers so a team Agent uses
only its team's library (plus `luna_agents_model_scope` on team or owner changes), and
rebuilds `workers` and `shadow_placements` for `manager_kind = 'team'` and
`workers.manager_team_id`. See [Teams](teams.md).

The plugin section of `0003_luna_v3.sql` drops `account_plugin_configs`: plugins are
enabled only on the platform and have no account-level configuration or secrets. See
[Plugins and marketplace](plugins-and-marketplace.md).

`shadow_model_selections` defaults to following the Agent's active Profile.
Fixed mode references a validated revision owned by that Agent. Composite
constraints and triggers preserve ownership and prevent deletion of Profiles
still used by non-deleted Shadows. A saved selection retains its revision when
the Profile is edited. `agent_task_default_models` follows the same ownership
and revision-pinning model at the Agent level for Task runs when no enabled
Task Role (`agent_task_roles`) is selected.

Agent/default-Shadow references use deferred foreign-key checks so an atomic
creation transaction can insert both entities while rejecting an invalid final
ownership graph. Resource and invocation snapshot references preserve immutable
execution ownership and resource selection. Authorization stores rules rather
than a persisted catalogue of operation definitions.

## Operational boundaries

Service business state and Runtime scheduling state use separate connections and
schemas. Worker maintains its own local execution database. Do not copy a
Worker database into Service or use database reset as an upgrade procedure.
Backup and rollback must preserve compatible database, configuration, artifact
and encryption-key versions. See the [deployment guide](../runbooks/deploy-luna.md).

Schema changes must keep TypeScript definitions and SQL constraints consistent,
including deferred references, ownership checks and deletion guards. See
[Agents and Shadows](platform-agents-and-shadows.md) and
[Worker storage](worker-storage-layout.md).


Task progress shares `timeline_events`: `runner.tool` inserts on start and updates on result, while public text and state remain separate rows. Migration 0009 adds `task_run_id`, `updated_at` and Task/Run ordering indexes. See [Progress notifications](progress-notifications.md).

Migration 0010 (`0010_agent_proactivity.sql`) adds proactivity persistence: `shadow_heartbeats` (per-Shadow dedicated Heartbeat local session, activity cursor, covered window and latest command), `correlated_requests` (unified `ask` and `handoff` tracking with options, resolution payload, expiry and callback command), and `schedule_failure_notifications` (rate-limited owner DM notifications for failed schedules), alongside `task.run` schedule actions and `deferred` quiet-hours command state. See [Agent Proactivity](agent-proactivity.md).

Migration 0014 (`0014_inherited_memory_lineage.sql`) adds physically isolated inherited memory tables: `agent_lineages`, `lineage_maintainers`, `lineage_invites`, `lineage_subscriptions` (with a partial unique index limiting each Agent to at most one active/pending subscription), `lineage_memories`, `lineage_memory_revisions`, FTS5 `lineage_memory_terms`, `lineage_memory_overrides`, and `lineage_contributions`. See [Agent Memory](agent-memory.md).

Migrations 0015–0017 (`0015_lineage_onboarding_proactive.sql`, `0016_generic_shadow_onboardings.sql`, `0017_default_shadow_uses_agent_name.sql`) add `shadow_onboardings(scope_key, shadow_id, session_id, triggered_at)` to track per-Shadow onboarding launches (`scope_key = 'default'` or `'lineage:<subscriptionId>'`) and align existing default Shadow names with their parent Agent name.

Migration `0004_session_webhooks.sql` adds `session_webhooks` (`id`, `agent_id`, `shadow_id`, `session_id`, `user_id`, `name`, `mode`, `token_hash`, `token_prefix`, `keywords_json`, `ip_allowlist_json`, `signature_required`, `signing_secret`, `created_by_account_id`, `enabled`, `last_used_at`, `created_at`, `updated_at`, `revoked_at`) for channel-agnostic per-session incoming webhooks. See [Messages and channels](messages-and-channels.md).

## Process-data retention

`ProcessDataRetentionScheduler` (`src/data/process-data-retention.ts`) periodically prunes expired tool-call traces and associated progress-delivery state older than `platform_settings.settings.retention.retentionDays` (default 30 days, checked every `retention.intervalMinutes`, default 60 minutes, live-configurable on Dashboard `/platform/settings`): intermediate `runner.tool` rows in `timeline_events` on finished Tasks (preserving `runner.step`, lifecycle events, and artifact-linked rows, and recording one deterministic `timeline.tools_pruned` summary marker per affected Task Run so Dashboard timelines explicitly indicate pruned tool counts), sent/skipped status-card progress update rows (`update_status_card_progress` / `update_status_card`) in `notification_attempts` on finished Tasks (preserving `create_status_card` and `send_final_result`), settled `native_progress_deliveries` (preserving quarantined `$.pending` rows and active/waiting Task cards), and settled status-card / `progressSnapshot` rows in `session_reply_dispatches` and `session_channel_deliveries` (leaving ordinary chat replies and active session/task cards untouched), followed by a passive WAL checkpoint. Durable `messages`, `session_timeline_entries`, `tasks`, `artifacts`, prompts, runner attempts, and `agent_memories` are never pruned.
