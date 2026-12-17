# Workers and Placements

Luna has a single Worker model differentiated only by its **manager**:

- **Account-managed (`account`)**: managed by a single platform account, serving only that account's Agents under permissive rules.
- **Platform-managed (`platform`)**: managed by platform administrators, open to requests from any signed-in user under strict capacity, approval, and isolation rules.

Where a Shadow runs and what resource limits apply to its container are described by a single **placement** record (`shadow_placements`), following one lifecycle: request → approve → run → resize → release. All behavioral differences between account and platform Workers derive from one pure policy function (`policyFor(managerKind)` in `src/workers/manager-policy.ts`).

```text
Worker (manager_kind = 'account' | 'platform' | 'team')
├─ account: serves manager_account_id's Agents (automatic or pinned, optional limits)
└─ platform: serves approved Shadow placements across users (pinned, reserved limits, full isolation)
```

## Manager policy

`policyFor(managerKind)` (`src/workers/manager-policy.ts`):

| Rule | `account` | `platform` |
| --- | --- | --- |
| Who may place | Agent owner = `manager_account_id` | Any signed-in user (for their own Agent) |
| Approval | Auto-approved (`active` in the same transaction) | Platform administrator |
| Resource limits | Optional; omitted uses Runtime defaults | Required (from `worker_specs` or limits) |
| Fixed Worker | Optional; omitted schedules automatically across owner's unpaused Workers | Required; selected or verified on approval |
| Capacity accounting | Enforced when limits are set and the pinned Worker has registered capacity; otherwise unreserved (overcommit allowed) | Always enforced (`reserved = 1`, no overcommit) |
| Isolation requirement | None (disk limits skipped with UI notice if unsupported) | Data-disk quota, system-disk limit, and network isolation must all be ready |
| Container root | Shadow switch + host `nosuid` check | Above two plus placement `root_allowed` |
| Data purge on release | Default `purge = false` (files remain); caller may pass `purge = true` to run the releasing sweep | Always purged (`releasing` sweep); capacity returns on completion |
| Worker management (pause, capacity, upgrade, unbind) | `manager_account_id` | Platform administrator |

The deployment's same-host local Worker (`homeWorkerId`) remains account-managed and keeps the restriction that only platform administrators (`system.admin`) may bind, list, use, or manage it.

### Team Workers

A third manager kind, `team` (`policyFor("team")`), serves a team's Agents. It
behaves like `account` (auto-approved, optional limits, automatic scheduling across
the team's unpaused Workers, no isolation requirement) but is managed by the team's
owners and admins (`workerAdmin: "team_manager"`). A team Agent places Shadows only on
`team` or `platform` Workers (`team_agent_requires_team_worker`); a personal Agent never
on `team` Workers. Binding codes carry `manager: "team"` and the team id; Runtime
records the Worker's owner as `team:<id>`. A team Worker is never rebound to a person
or another team; an account may hand its own idle Worker to a team it manages; the
deployment's local Worker cannot be a team Worker. See [Teams](teams.md).

## Data model

Service database migration `0027_unified_workers.sql` replaces `account_workers`, `hosted_workers`, `hosted_specs`, `shadow_worker_routing`, and `hosted_instances` with three tables:

| Table | Purpose |
| --- | --- |
| `workers` | Unified Worker registry: `worker_id`, `manager_kind` (`account` \| `platform` \| `team`), `manager_account_id` (non-null iff `account`), `manager_team_id` (non-null iff `team`, migration `0004`), `paused`, optional registered allocatable capacity (`cpus`, `memory_mib`, `disk_gib`, all null or all set), audit columns |
| `worker_specs` | Platform-maintained preset container size catalog (`name`, `cpus`, `memory_mib`, `disk_gib`, `system_disk_gib` default 10, optional `max_instances`, `status`). Readable by all signed-in users; editable by administrators at any time because placements snapshot their limits |
| `shadow_placements` | Per-Shadow placement: `agent_id`, `shadow_id`, `manager_kind`, optional `worker_id` (null = automatic scheduling), optional `spec_id` (provenance), snapshotted limits (`cpus`, `memory_mib`, `data_disk_gib`, `system_disk_gib`), `reserved` (`0` \| `1`), `root_allowed`, `status` (`pending` \| `active` \| `releasing` \| `released` \| `rejected`), actor and timestamps |

Key invariants:

- A partial unique index (`shadow_placements_open`) permits at most one open (`pending`, `active`, or `releasing`) placement per Shadow.
- A Shadow with no open placement is equivalent to account-managed automatic scheduling with Runtime default limits.
- **Snapshotted limits**: requesting, approving, or resizing copies the effective CPU, memory, data-disk, and system-disk numbers into `shadow_placements`. Editing `worker_specs` never mutates existing placements.
- **Capacity accounting**: on any Worker, the sum of `cpus`, `memory_mib`, and `data_disk_gib + system_disk_gib` across placements with `reserved = 1` and `status IN ('active', 'releasing')` must never exceed its registered capacity. Approval, resize, and Worker capacity updates check and write in the same SQLite transaction; there is no overcommit for reserved placements.
- **Runtime database**: `worker_owners.owner_user_id` stores `'platform'` for platform-managed Workers (replacing `'platform:hosted'`), and `worker_bind_accounts.mode` stores `'account' | 'platform'`.

## Placement lifecycle and scheduling

`PlacementStore` (`src/workers/placement-store.ts`), `WorkerStore` (`src/workers/worker-store.ts`), `WorkerSpecStore` (`src/workers/spec-store.ts`), `WorkerSelector` (`src/workers/worker-selector.ts`), and `ServicePlacementResolver` (`src/workers/placement-resolver.ts`) own the Service-side logic:

1. **Request (`request`).** The Agent owner configures placement (`PUT /api/agents/:agentId/shadows/:shadowId/placement`).
   - Account-managed requests take effect immediately (`active`); clearing both `workerId` and limits releases any open account placement so the Shadow returns to automatic scheduling with default limits.
   - Platform-managed requests create a `pending` placement; until approval the Shadow keeps its normal routing.
2. **Approve (`approve`).** A platform administrator approves a `pending` placement (`POST /api/placements/:id/approve`), optionally naming a `workerId` and `rootAllowed`. `WorkerSelector` verifies or selects a candidate Worker and reserves capacity in the same transaction; `max_instances` on the spec is also checked.
3. **Reject (`reject`).** An administrator moves a `pending` placement to `rejected`.
4. **Resize (`resize`) / Root (`setRoot`).** Administrators update limits (from a spec or custom values, re-checking capacity on the same Worker and spec `max_instances`) or toggle `root_allowed` on an `active` placement.
5. **Release (`release`) and releasing sweep (`releasing` / `finishRelease`).**
   - Withdrawing a `pending` placement moves it directly to `released`.
   - Releasing an `active` placement transitions it to `releasing` whenever `purge` applies (always true for `platform`; opt-in via `purge=true` for `account` when a target Worker is known), or directly to `released` otherwise.
   - Once `releasing`, the Shadow immediately returns to normal routing. The kernel's once-a-minute releasing sweep asks Runtime to purge the Shadow's data from that Worker (`purgeShadowFromWorker`), refused while any of the Shadow's work runs there. On success, `finishRelease` sets `status = 'released'` and `reserved = 0`, returning capacity. Deleting a Shadow or Agent triggers the same release path.

Moving onto or off a pinned Worker does not migrate files: contexts rebuild on the new Worker and provider sessions restart.

### `WorkerSelector`

`WorkerSelector` (`src/workers/worker-selector.ts`) takes a `WorkerLiveStateProvider` injected from Runtime's `WorkerRegistry` (keeping `src/workers/` decoupled from Runtime internals). Candidate filtering excludes Workers that are paused, offline, unready, missing any isolation guarantee (when `policy.requiresIsolation` is true), or unable to fit the requested CPU, memory, and disk (`dataDiskGib + systemDiskGib`) when `reserve` is true. Eligible candidates are sorted by highest remaining headroom ratio (`min(remCpu/reqCpu, remMem/reqMem, remDisk/reqDisk)`), tie-broken by remaining CPU, memory, disk, and `workerId`.

### `PlacementResolver`

`PlacementResolver` (`src/runtime/placement-resolver.ts`, implemented by `ServicePlacementResolver`) is the single Service-to-Runtime contract passed to `Runtime.start`:

- `allowedWorkers(scope, options?)`: if the Shadow has an `active` placement with a fixed `worker_id`, returns `[worker_id]`; otherwise returns the Agent's own Workers through `WorkerStore.allowedFor(resourceOwnerOf(agent))`: the owner's account-managed Workers for a personal Agent, the team's Workers for a team Agent (excluding paused unless `includePaused` is set).
- `boundWorker(scope)`: returns the `active` placement's `worker_id`, if any.
- `resources(scope)`: returns the `active` placement's snapshotted `ResourceLimits` (`cpus`, `memory`, `dataDiskGib`, `systemDiskGib`), or `undefined` to fall back to Runtime defaults.
- `onBound(target, workerId)`: persists a newly paired Worker into `workers` under `target.manager` (`account` or `platform`).

## Worker-side unified isolation

Workers no longer have a `--hosted` flag or `worker.json.hosted` key; a Worker's manager is determined solely by the binding code used to pair it. On upgrade from an older Worker, `readWorkerLocalConfig` (`apps/worker/src/config.ts`) strips retired keys (`hosted`, `modelHost`, `modelPort`) from `worker.json` once and writes the cleaned file back before strict schema validation.

Every Worker runs the same baseline hardening (`apps/worker/src/disk-quota.ts`, `apps/worker/src/seccomp.ts`, `apps/worker/src/docker-driver.ts`):

| Guarantee | Mechanism | Requirement |
| --- | --- | --- |
| Network isolation | Worker creates its Docker bridge network with `com.docker.network.bridge.enable_icc=false`. At startup, if an existing network has ICC enabled and no containers are attached, Worker removes and recreates it isolated; if containers are attached, it leaves the network intact and reports it in `reasons`. | Docker bridge network without attached containers on legacy network |
| Seccomp profile | Every container launches with Docker's default seccomp profile (moby v28.0.0, `apps/worker/src/seccomp-default.json`) modified to deny `ioctl(FS_IOC_FSSETXATTR)` (`apps/worker/src/seccomp.ts`), written under `dataRoot` named by its SHA-256 hash. | Linux with seccomp (Docker default) |
| Data disk quota | Applied on demand when `dataDiskGib` is set and `dataDiskQuota` is ready: XFS project quota on Shadow HOME via a one-shot privileged `nsenter` helper container running host `xfs_quota`. Project IDs start at 100000 in `worker_quota_projects`; purge lifts the limit and clears the project before deleting HOME. | Worker `dataRoot` on XFS mounted with `prjquota`, `xfsprogs` on host, `nsenter` in image |
| System disk limit | Applied on demand when `systemDiskGib` is set and `systemDiskLimit` is ready: `docker run --storage-opt size=<N>G`. | Docker `overlay2` on XFS mounted with `prjquota` |

At startup, `DiskQuota.check()` probes host mounts (`/proc/self/mountinfo`), `docker info`, and `docker network inspect`, and every heartbeat reports `health.isolation: { dataDiskQuota, systemDiskLimit, networkIsolation, reasons }`.

- **Platform Workers** must report all three flags `true` to be selected by `WorkerSelector`.
- **Account Workers** run on any filesystem (including ext4 and macOS APFS). If an account placement sets disk limits on a Worker without quota support, CPU and memory limits still apply, disk limits are skipped, and the Shadow UI surfaces a `diskLimitIneffective` notice with the Worker's `reasons`.
- Changing CPU or memory limits applies in place via `docker container update` once idle; changing `dataDiskGib` applies immediately; changing `systemDiskGib` replaces the container once idle because `--storage-opt size` is a launch option.
- The Executor ledger volume `/data` is not quota-limited; `/tmp` is a tmpfs counted against container memory.
- Container listings report `dataDiskUsedBytes` from a 60-second batched `xfs_quota` report cache.

### Worker upgrade path

Remote upgrades use the existing `worker-upgrade-v1` capability (`apps/worker/src/upgrade.ts`):

1. Deploy the new Service, which serves `/api/worker/release/manifest.json` and `/api/worker/release/luna-worker.js`.
2. Trigger an upgrade from the Dashboard Worker card (`POST /api/workers/:id/upgrade`), forwarding `POST /v1/upgrade` over the reverse WebSocket channel.
3. Managed Workers download the new bundle, verify SHA-256, atomically swap `bin/current` (keeping `bin/previous`), and exit for the host supervisor to restart. Unmanaged deployments update `luna-worker.js` or rerun `install.sh` manually.

Service ignores unknown heartbeat fields (such as legacy `health.hosted`) so older Workers stay connected during the upgrade window: account Workers continue serving jobs, existing pinned platform placements continue running on their current Worker, and unupgraded platform Workers are excluded from new placements until they upgrade and report `health.isolation`.

## Container resource awareness

When starting a container, `DockerEnvironmentDriver` (`apps/worker/src/docker-driver.ts`) computes the effective CPU and memory limits (capped by host capacity) and injects resource environment variables:

- `LUNA_CPUS` — effective CPU count
- `LUNA_MEMORY_BYTES` — effective memory limit in bytes
- `OMP_NUM_THREADS` — `max(1, floor(effectiveCpu))`
- `MAKEFLAGS` — `-j<threads>`
- `UV_THREADPOOL_SIZE` — `clamp(threads * 2, 4, 16)`
- `GOMAXPROCS` — `<threads>`

Executor (`apps/executor/src/executor/processes.ts`) forwards these six variables into every Runner subprocess through its explicit environment allowlist. During invocation preparation (`src/runners/prepare-runner-files.ts`), Service also writes `stableContext.containerResources` (`cpus`, `memory`, and optional `dataDiskGib` / `systemDiskGib`) into `.luna/runner-context.json`, and `src/prompts/shared/directories.md` instructs Runners to stay within `$LUNA_CPUS` and `$LUNA_MEMORY_BYTES`.

## APIs and Dashboard

Unified routes (`src/server/routes/workers.ts`):

| Endpoint | Purpose | Authorization |
| --- | --- | --- |
| `GET /api/workers?manager=account\|platform` | List managed Workers with live state, allocated capacity, and `isolation` | `account`: signed-in user; `platform`: platform admin |
| `POST /api/workers/binding-code` `{ manager }` | Issue a 10-minute single-use binding code | `account`: signed-in user; `platform`: platform admin |
| `PATCH /api/workers/:id` `{ paused?, capacity? }` | Pause/resume or register/clear allocatable capacity (refuses below allocated) | Worker manager |
| `POST /api/workers/:id/upgrade` | Remote binary/image upgrade | Worker manager |
| `DELETE /api/workers/:id` | Unbind Worker (refuses local Worker or Workers with reserved/releasing placements) | Worker manager |
| `GET /api/worker-specs` | List active specs with live `availableCount` and `inUseCount` (`?includeDisabled=true` for admins) | Signed-in user |
| `POST /api/worker-specs`, `PATCH /api/worker-specs/:id` | Create or edit specs | Platform admin |
| `GET /api/agents/:agentId/shadows/:shadowId/placement` | Current open placement, owner's Workers, available specs, disk usage, and `diskLimitIneffective` | Agent owner |
| `PUT /api/agents/:agentId/shadows/:shadowId/placement` | Create or update account placement, or submit pending platform request | Agent owner |
| `DELETE /api/agents/:agentId/shadows/:shadowId/placement?purge=` | Withdraw `pending` or release `active` placement | Agent owner |
| `GET /api/placements?manager=&status=` | List placements with live `dataDiskUsedBytes` | Platform admin |
| `POST /api/placements/:id/approve`, `/reject`, `/resize`, `/root` | Approve, reject, resize, or toggle root | Platform admin |
| `POST /api/placements/:id/release` | Release placement (`purge` body or query) | Platform admin or Agent owner |

Dashboard surfaces:

- **Shadow editor 「运行位置」**: unified section switching between 「我的 Worker」 (automatic or specific Worker, optional spec or custom CPU/memory/disk limits, release dialog with opt-in data purge) and 「平台托管」 (spec selection, pending/active/releasing status, disk usage, and release).
- **Shared Worker card & binding dialog**: reused across 「我的 Worker」 (`/account/workers`) and 「平台管理 → 托管容器 → 托管节点」 (`/platform/hosted`), displaying online/ready state, capacity bars, isolation badges, pause, capacity editing, upgrade, and unbind. The binding dialog takes a `manager` parameter (`account` vs `platform`).
- **平台管理 → 托管容器**: keeps its four tabs (审批列表, 托管实例, 托管节点, 容器规格), backed by the unified `/api/workers`, `/api/worker-specs`, and `/api/placements` APIs.

## Known limits

- Containers of different users share the host kernel (plain Docker isolation); a container with root could escape through a kernel flaw. Accepted for internal users.
- Disk quotas currently require XFS with `prjquota` (`xfs_quota`). Other filesystems (such as ext4 project quotas) are not implemented yet.
- Verified on Linux (loop-mounted XFS with `prjquota`): quotas enforce ENOSPC, live increases apply immediately, `df` inside the container reflects limits, usage is reported, removal lifts quotas, ICC-disabled networks block container-to-container traffic while keeping the host gateway reachable, and the seccomp profile blocks 64-bit, `int 0x80`, and `x32` `ioctl(FS_IOC_FSSETXATTR)` calls with EPERM while standard tools (`chattr`, `lsattr`, git, npm, bun, Python venv/pip, tar, PTYs) work normally.
- No account-to-account Worker sharing, billing, expiry, per-account quota, data migration, or VM backend.
