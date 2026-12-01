# Hosted Containers

Users without their own machine can run a Shadow in a container the platform
provides. A hosted container is an ordinary Shadow container on a platform-run
Worker, with the CPU, memory and disk of a preset spec. Terminals, desktop and Jobs
use the existing paths.

```text
Platform host
└─ hosted Worker (luna worker init --hosted, registered by an administrator)
   ├─ instance: Alice's Shadow A (S: 2 CPU / 4G / 20G)
   ├─ instance: Alice's Shadow B (M: 4 CPU / 8G / 50G)
   └─ instance: Bob's Shadow C   (S)
```

## Model

| Table (migration `0020_hosted_containers`) | Meaning |
| --- | --- |
| `hosted_specs` | Preset sizes: name, CPUs, memory (MiB), system disk (GiB, default 10), data disk (GiB), optional `max_instances` stock cap, active/disabled. Resource sizes are immutable while any open instance uses the spec; `name` and `max_instances` remain editable |
| `hosted_workers` | A registered platform Worker: allocatable CPUs, memory, disk, and whether it accepts new instances |
| `hosted_instances` | One per Shadow: spec, hosted Worker (set on approval), root allowance, status `pending` → `active` → `releasing` → `released`, or `rejected` |

A partial unique index allows one open (pending, active or releasing) instance per
Shadow. `HostedContainerStore` (`src/hosted/hosted-container-store.ts`) owns all rules.

## Lifecycle

1. **Request.** The Agent owner picks a spec in the Shadow editor
   (`POST /api/agents/:agentId/shadows/:shadowId/hosted`). Until approval the Shadow
   keeps its normal routing. The owner can withdraw a pending request.
2. **Approve.** A platform administrator approves in 平台管理 → 托管容器
   (`/api/platform/hosted/instances/:id/approve`), optionally choosing the Worker and
   allowing root. The store picks the first accepting Worker where the spec fits and
   reserves capacity in the same transaction; with none it refuses.
3. **Run.** While active, the Shadow runs only on that Worker with the spec's limits.
4. **Resize / root.** Administrators change the spec (it must still fit the same
   Worker) or the root allowance.
5. **Release.** Owner or administrator. The instance becomes `releasing`: the Shadow
   returns to normal routing at once, and the kernel's once-a-minute sweep asks Runtime
   to purge the Shadow's data from the hosted Worker (`purgeShadowFromWorker`), refused
   while any of the Shadow's work runs there. On success the instance is `released` and
   its capacity returns. Deleting the Shadow or Agent releases it the same way.

Moving onto or off a hosted Worker does not migrate files, like changing a Shadow's
bound Worker: contexts rebuild on the new Worker and provider sessions restart.

## Capacity

An instance holds capacity while `active` or `releasing`: its spec's CPUs and memory,
and its spec's data disk plus system disk (`diskGib + systemDiskGib`). The sum on a Worker never exceeds
what it was registered with; registering lower than the allocated amount is refused.
There is no overcommit.

## Scheduling and limits

Platform hosted Workers are bound directly into the shared `platform:hosted` pool
using a hosted binding code (`POST /api/platform/hosted/workers/binding-code`,
deployed via `install.sh --hosted` or `luna worker init --hosted`), so they never
enter any administrator's personal `account_workers` list and are visible to all
platform administrators for capacity registration and upgrades. Any legacy Worker
already in `hosted_workers` or reporting hosted mode in its heartbeat is also
excluded from `AccountWorkerStore.list()` and admission, so it never appears in
「我的 Worker」 or serves ordinary Agents. The kernel's Runtime
callbacks add one rule: a Shadow with an active instance is allowed and bound only to
the instance's Worker. Owners cannot change such a Shadow's Worker routing
(`hosted_instance_routes_shadow`).

Runtime resolves container limits per Shadow (`RuntimeScheduler.resources`): an active
instance supplies `cpus`, `memory`, `dataDiskGib` and `systemDiskGib`; other Shadows use
the Runtime-wide defaults. `pidsLimit` stays the default. The Worker applies CPU and
memory changes with `docker container update` once the container is idle, applies a
data-disk change immediately, and replaces the container when the system-disk size
changes (it is a launch option).

## Root

Root takes effect only when the owner's Shadow switch is on, the administrator allows
root for the instance, and the Worker's `nosuid` host check passes.
`ShadowRootAccessStore.enabled` applies the first two; the Dashboard root terminal
also refuses `hosted_root_not_allowed`.

## Hosted Workers

`luna worker init --hosted` writes `hosted: true` to `worker.json`. In hosted mode the
Worker (`apps/worker/src/hosted-disk.ts`):

| Guarantee | Mechanism | Requirement |
| --- | --- | --- |
| Data disk | XFS project quota on the Shadow HOME; writes beyond it fail with "no space" | Worker data root on XFS mounted with `prjquota`, `xfs_quota` on the host |
| System disk | `docker run --storage-opt size=<N>G` | Docker `overlay2` on XFS mounted with `prjquota` |
| Quota project | `--security-opt seccomp=<profile>` refusing `FS_IOC_FSSETXATTR` | Linux with seccomp (Docker's default) |
| Network | The Worker creates its network with `com.docker.network.bridge.enable_icc=false`; containers still reach the host gateway, Service and the Internet | An existing network is not changed; remove it so the Worker recreates it |

Setting quotas needs host root. The Worker runs a one-shot privileged container in
the host PID namespace that `nsenter`s into the host mount namespace and runs the
host's `xfs_quota`; paths are passed as positional arguments. Project IDs start at
100000 and are recorded per Shadow in `worker_quota_projects`; purge lifts the limit
and clears the project before deleting the HOME.

The Worker checks each guarantee at start (from `/proc/self/mountinfo`, `docker info`
and `docker network inspect`) and reports `hosted: { dataDiskQuota, systemDiskLimit,
networkIsolation, reasons }` in its heartbeat. A Worker that cannot enforce one still
runs; the administration page shows why (for example on macOS, where none apply).
Container listings report `dataDiskUsedBytes` from the quota, shown on the Shadow card.

The executor ledger volume `/data` is not limited, and `/tmp` is a tmpfs counted against
memory.

## Dashboard

- 平台管理 → 托管容器 (administrators): KPI summary strip (pending approvals,
  active/releasing instances, cluster CPU/memory/disk watermarks, node health) and
  four tabs:
  - **审批列表**: dedicated pending approval queue (always accessible even when empty,
    with live per-Worker remaining capacity and fit checks, root allowance tooltip,
    and reject confirmation) plus approval history (approved / rejected decisions with
    deciding administrator and timestamp).
  - **托管实例**: searchable/filterable instance list (active, releasing, released;
    resize dialog with capacity validation, confirmed root toggle, and `AlertDialog`
    release confirmation).
  - **托管节点**: one-click hosted Worker onboarding dialog (`install.sh --hosted` +
    hosted binding code), unregistered candidate banner visible to all platform admins,
    node cards with CPU/memory/disk progress bars, isolation guarantee badges, capacity
    editing (`PATCH /api/platform/hosted/workers/:workerId`), and remote Worker/image
    upgrades (`POST /api/platform/hosted/workers/:workerId/upgrade`).
  - **容器规格**: spec table with active instance counts, enable/disable toggle, and
    creation dialog.
- Shadow editor (owners): request, withdraw, status and release; routing is locked
  while active. The Shadow card shows the data-disk limit and usage.

## Known limits

- Containers of different users share the host kernel (plain Docker isolation); a
  container with root could escape through a kernel flaw. Accepted for internal users.
- Verified on a Linux host (loop-mounted XFS with `prjquota`): the quota is set through
  the helper, writes stop at the limit with ENOSPC, raising it applies at once, `df` in
  the container shows the limit, usage is reported, and removal lifts it. An ICC-disabled
  network blocks container-to-container traffic while the host gateway stays reachable.
- A file's owner could move it out of the quota by changing its project ID with
  `ioctl(FS_IOC_FSSETXATTR)`. Hosted containers therefore run with Docker's default
  seccomp profile (moby v28.0.0, vendored as `apps/worker/src/seccomp-default.json`) in
  which `ioctl` is allowed for every command except that one
  (`apps/worker/src/hosted-seccomp.ts`); the Worker writes it under its data root, named
  by its hash. Verified on Linux: the 64-bit, int 0x80 and x32 calls fail with EPERM and
  the project ID stays; `chattr`, `lsattr`, git, npm, bun, Python venv/pip, tar and
  pseudo-terminals work.
- `--storage-opt size` verified on a host whose Docker data root is on XFS `prjquota`:
  `df /` in the container shows the limit and writes stop at it.
- No billing, expiry, per-account quota, data migration or VM backend.
