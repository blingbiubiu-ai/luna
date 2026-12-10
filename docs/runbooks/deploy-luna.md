# Deploy Luna

This guide covers a new Linux deployment with systemd. Examples use `/opt/luna`
for source and bundles, `/var/lib/luna` for Service home and
`/var/lib/luna-worker` for Worker home. Change commands, units and environment
settings together if you choose other paths. Host-specific configuration belongs
outside the public repository.

## Components and topology

| Component | Responsibility | Requirements |
| --- | --- | --- |
| Service | Dashboard, APIs, authorization, business data and embedded Runtime | Bun, Service bundle and Dashboard assets |
| Model Gateway | Plugin-model logins, per-Job keys and model proxy (`luna-model-gateway`, independent of Service restarts) | Bun and Model Gateway bundle on the Service host |
| Worker | Local execution configuration, Docker and outbound Service connection | Bun, Worker bundle and Runner image |
| Executor/Runner | Containerized execution | Executor and `luna` CLI ship inside the Worker bundle; system tools come from the Runner image |

Service can run without Docker or a colocated Worker. Each Worker initializes
its own environment and binds to Service separately. Multiple Workers may use
different images. Agent Worker authorization and routing determine placement.

```text
worker init  -> worker.json: image digest, ports, directories and local settings
worker bind  -> binding.json: Service origin and connection identity
worker start -> validate both files, check local readiness and connect
```

## Prerequisites and networking

Install Git and Bun 1.3.11 or later. Worker hosts also need Docker. The example
units use `/usr/local/bin/bun`; confirm that path is executable by the service
account. Building hosts need a clean checkout and access to dependency and image
sources. Workers and containers need access to the selected model and tool APIs.

```bash
/usr/local/bin/bun --version
git --version
# Worker and image-build hosts only.
docker info
```

Create a dedicated account and writable homes, if they do not exist:

```bash
sudo useradd --system --home-dir /nonexistent --shell /usr/sbin/nologin luna
sudo install -d -o luna -g luna -m 0700 /var/lib/luna
# Worker hosts only; the docker group must already exist.
sudo usermod -aG docker luna
sudo install -d -o luna -g luna -m 0700 /var/lib/luna-worker
```

Worker uses the host account's numeric runner identity unless configured
otherwise. Its persistent directories must be writable by that identity.

| Listener | Default | Exposure |
| --- | --- | --- |
| Public HTTPS | 443 | Reverse proxy to Service, with WebSocket Upgrade support |
| Service HTTP | 8090 | Prefer loopback |
| Embedded Runtime | 8091 | Local authenticated runtime/maintenance access |
| Worker control | 8092 | Loopback |
| Linux Executor callback | Worker port + 100, normally 8192 | Local Docker network; callback-only |
| Executor control | 41000–41100 | Local host |
| Model gateway, model API | 8095 | Containers of every Worker; per-Job keys only |
| Model gateway, admin | 8096 | Loopback; Service only |

Worker initiates the connection to `/api/worker/connect`. Service does not need
access to remote Worker control ports. Plugin models (TRAE) are served by the model
gateway on the Service host: install `deploy/systemd/luna-model-gateway.service`
next to `luna.service` (`systemctl enable --now luna-model-gateway`). Containers of the
same-host Worker reach it through the Docker host gateway without configuration. A
remote Worker needs a route to port 8095 — for example a reverse-proxy rule that
forwards `/model/` to `127.0.0.1:8095` — and a Service-level gateway URL in
Dashboard Platform Settings (`general.modelGatewayPublicUrl`, or
`modelGateway.publicUrl` in `config.yaml` / `LUNA_MODEL_GATEWAY_PUBLIC_URL`,
such as `https://luna.example.com`). Workers themselves do not configure gateway
URLs. Without a Service-level gateway URL, plugin-model Jobs on remote Workers fail
with `model_gateway_not_configured_for_worker`. Updating Service does not restart the
gateway; restart it only when updating the gateway bundle or plugin releases. Use an HTTPS Service origin without path,
query or fragment, such as `https://luna.example.com`. Docker Desktop uses
`host.docker.internal`; Linux uses a container-reachable host gateway. Adjust
`callbackHost`/`callbackPort` if the default callback route is unsuitable.

## Build source and image

Place the intended release checkout in `/opt/luna`. Build as an account with
write access and verify the exact tag or commit:

```bash
cd /opt/luna
git status --short
git rev-parse HEAD
bun install --frozen-lockfile
bun run typecheck
bun test
bun run build
```

Outputs include `dist/luna-client.js`, `dist/luna-service.js`,
`dist/luna-worker.js`, `dist/luna-model-gateway.js` and `apps/dashboard/dist/`.
Service needs its bundle, the model gateway bundle (for plugin models) and
static resources. A remote Worker can receive only its Worker bundle and final
Runner image; it does not need Dashboard, Model Gateway or a Service process.

Build a versioned public Runner image on a Docker host:

```bash
cd /opt/luna
./container/build.sh release-001 --variant general
docker image inspect luna-runner:release-001 --format '{{.Id}}'
bash container/test-container.sh luna-runner:release-001 general
```

Machine-specific Android builds require private local files; see
[Runner images](../../container/README.md). A public clone does not include them.
To transfer the final image between hosts:

```bash
# Build host: transfer this archive to the Worker host.
docker save -o luna-runner-release-001.tar luna-runner:release-001
# Worker host
docker load -i luna-runner-release-001.tar
```

A registry is another option. `LUNA_RUNNER_IMAGE_NAME` selects the repository.
Only the final Runner image is required on the execution host.

## Configure and start Service

Generate secrets only for a new deployment; preserve existing keys during
updates. The following command refuses to overwrite an environment file:

```bash
sudo -u luna /bin/bash <<'SETUP'
set -euo pipefail
umask 077
test ! -e /var/lib/luna/.env
{
  printf 'LUNA_SERVICE_HOST=127.0.0.1\n'
  printf 'LUNA_SERVICE_PORT=8090\n'
  printf 'LUNA_DASHBOARD_TOKEN=%s\n' "$(openssl rand -hex 32)"
  printf 'LUNA_DASHBOARD_SESSION_SECRET=%s\n' "$(openssl rand -hex 32)"
  printf 'LUNA_ACCESS_TOKEN_SECRET=%s\n' "$(openssl rand -hex 32)"
  printf 'LUNA_AGENT_CONFIG_MASTER_KEY=%s\n' "$(openssl rand -base64 32)"
} > /var/lib/luna/.env
SETUP
```

The configuration master key is a Base64-encoded 32-byte key. Back it up with the
database; do not regenerate it during an update. Alternatively use
`LUNA_AGENT_CONFIG_MASTER_KEY_FILE` with an owner-readable key file. Bootstrap
listener, path and logging overrides belong in `/var/lib/luna/config.yaml` (or
`/var/lib/luna/.env`); configure the public HTTPS/IP base URL, default timezone,
plugin marketplace source, memory maintenance, and execution limits in Dashboard
`/platform/settings` after signing in.

Initialize embedded Runtime once. This does not access Docker or select an image:

```bash
sudo -u luna env HOME=/var/lib/luna LUNA_HOME=/var/lib/luna \
  /usr/local/bin/bun /opt/luna/dist/luna-service.js runtime init \
  --home /var/lib/luna --host 127.0.0.1 --port 8091
```

Existing configuration returns `configuration_exists`. Do not repeat init during
routine upgrades. Set execution resource limits and concurrency to match the
host before sending real work.

Install and start the supplied units (`luna.service` declares `Wants=luna-model-gateway.service`, so starting Service also starts the model gateway while restarting Service leaves the gateway untouched):

```bash
sudo install -m 0644 /opt/luna/deploy/systemd/luna-model-gateway.service /etc/systemd/system/luna-model-gateway.service
sudo install -m 0644 /opt/luna/deploy/systemd/luna.service /etc/systemd/system/luna.service
sudo systemctl daemon-reload
sudo systemctl enable --now luna-model-gateway.service luna.service
sudo systemctl status luna-model-gateway.service luna.service --no-pager
curl --fail http://127.0.0.1:8090/api/health
```

Confirm `/api/health` reports `"status":"ok"` and `"modelGateway":"up"`.

Configure an HTTPS proxy to loopback Service and forward WebSocket Upgrade.
A unique Dashboard token is required even when the service listener is loopback.
For foreground diagnosis, stop the systemd instance first and run the current
Service bundle with `--foreground`; restore the unit afterward.

Sign in to Dashboard, configure the target Agent's model, Shadows, plugins and
channels. Login does not automatically grant platform administrator authority.
For initial administration, obtain the authenticated canonical user ID from
`/api/auth/session`, then run on the Service host:

```bash
sudo -u luna env HOME=/var/lib/luna LUNA_HOME=/var/lib/luna \
  /usr/local/bin/bun /opt/luna/dist/luna-service.js admin grant \
  --home /var/lib/luna --user-id YOUR_CANONICAL_USER_ID
```

## Initialize and bind Worker

Run init on each Worker host, including colocated Workers:

```bash
sudo -u luna env HOME=/var/lib/luna LUNA_WORKER_HOME=/var/lib/luna-worker \
  /usr/local/bin/bun /opt/luna/dist/luna-worker.js init \
  --home /var/lib/luna-worker --image luna-runner:release-001
```

Init pins the local image digest and stores directories, ports, resource limits
and numeric runner identity without connecting to Service. Each Worker requires
a separate home. Init will not overwrite an existing configuration.

For a colocated Worker, first register using Service's local Runtime configuration:

```bash
sudo -u luna env HOME=/var/lib/luna LUNA_WORKER_HOME=/var/lib/luna-worker \
  /usr/local/bin/bun /opt/luna/dist/luna-worker.js bind \
  --home /var/lib/luna-worker --local --service http://127.0.0.1:8090 \
  --runtime-config /var/lib/luna/runtime/runtime.json
```

Then generate a code on the Workers page (`/account/workers`) and
execute bind again without `--local`, using the same Service origin. Local
registration alone does not give any account execution access. A bound Worker
serves every Agent of the account that issued the code.

Remote Workers skip local registration and redeem the account's binding code:

```bash
sudo -u luna env HOME=/var/lib/luna LUNA_WORKER_HOME=/var/lib/luna-worker \
  /usr/local/bin/bun /opt/luna/dist/luna-worker.js bind \
  --home /var/lib/luna-worker --service https://luna.example.com
```

Bind writes `binding.json`, does not access Docker and does not change the image.
Additional Agent assignments must use the same Service origin and existing
Worker identity. Remote Workers do not need Service databases, private Runtime
configuration or management credentials.

### Prepare the data root for Shadow root access

A Shadow with root enabled gets `sudo` in its container only if the Worker data
root, which holds every Shadow HOME, is mounted `nosuid` on a Linux host. Without
it, container root could leave setuid programs in a HOME that host users could
run. Prepare it once per Worker host, before start:

```bash
sudo mount --bind /var/lib/luna-worker /var/lib/luna-worker
sudo mount -o remount,bind,nosuid /var/lib/luna-worker
echo '/var/lib/luna-worker /var/lib/luna-worker none bind,nosuid 0 0' | sudo tee -a /etc/fstab
sudo systemctl daemon-reload
findmnt -n -o OPTIONS /var/lib/luna-worker   # must include nosuid
```

Run the bind only once; repeating it stacks mounts. If the data root is already
its own filesystem, add `nosuid` to its existing fstab options instead. Worker
start logs a warning with these commands when the data root is not `nosuid`; it
still starts, and root-enabled Shadows show 「root 未生效」. After fixing a
running host, reset the system disk of root-enabled Shadows so their containers
are recreated with root. Docker Desktop (macOS) needs no preparation.

## Start and verify Worker

```bash
sudo install -m 0644 /opt/luna/deploy/systemd/luna-worker.service /etc/systemd/system/luna-worker.service
sudo systemctl daemon-reload
sudo systemctl enable --now luna-worker.service
sudo systemctl status luna-worker.service --no-pager
sudo -u luna env HOME=/var/lib/luna LUNA_WORKER_HOME=/var/lib/luna-worker \
  /usr/local/bin/bun /opt/luna/dist/luna-worker.js status --home /var/lib/luna-worker
```

Start validates local configuration and binding, checks Docker/image/directories,
and connects to Service. It does not repeat initialization or binding.

Verify the actual target environment:

1. Service health is normal and the Worker is online, ready and accepting work.
2. The Agent has Worker access and a successful model connection test.
3. A short real task creates a container, completes and returns a visible result.
4. A task file or artifact is readable through the normal access path.
5. Enabled channels receive and deliver a real message. Dashboard success alone
   does not establish channel integration readiness.

Placement does not automatically infer the toolchain a task needs. Use Agent
Worker authorization and Shadow routing to select an appropriate environment.

## Update, backup and rollback

Pause admission and wait for accepted work to settle before changing image or
mount configuration. Global Runtime drain is available on the Service host:

```bash
sudo -u luna env HOME=/var/lib/luna LUNA_HOME=/var/lib/luna \
  /usr/local/bin/bun /opt/luna/dist/luna-service.js runtime mode drain --home /var/lib/luna
```

Drain prevents new admission; it does not prove existing processes have stopped.
Back up SQLite with processes stopped or a reliable online backup tool. Preserve
a consistent snapshot of databases, keys, configuration, artifacts and work data.

| Data | Example locations |
| --- | --- |
| Service secrets and configuration | `/var/lib/luna/.env`, `config.yaml`, master key |
| Service business data and files | `/var/lib/luna/data/`, artifact and knowledge directories |
| Runtime configuration and state | `/var/lib/luna/runtime/` |
| Model gateway state and secrets | `/var/lib/luna/model-gateway/` (`gateway.sqlite*`, `secrets/master.key`, `admin.token`) |
| Worker connection and local settings | `worker.json`, `binding.json`, `.env` |
| Worker execution and work data | `worker.sqlite*`, `agents/`, project directories |

Deploy compatible bundles and static assets, restart the affected units, then
verify listeners, health, Worker readiness and a real task before resuming.

```bash
sudo systemctl restart luna.service
# Worker host only.
sudo systemctl restart luna-worker.service
sudo -u luna env HOME=/var/lib/luna LUNA_HOME=/var/lib/luna \
  /usr/local/bin/bun /opt/luna/dist/luna-service.js runtime mode resume --home /var/lib/luna
```

The Worker bundle embeds the Executor and the in-container `luna` CLI. At start
it installs them under `<Worker home>/runner-runtime/<version>` and every
container mounts that directory read-only at `/opt/luna-runtime`. Updating the
Worker therefore updates them without a new image: an idle container whose
Executor is older restarts at its next Job, keeping its system disk. Rebuild
the Runner image only for system software and container scripts.

### Upgrading to account-level resources (migration 0018)

This release moves model profiles, plugin configuration and Worker bindings from
Agents to their owner accounts. Service and every Worker must be upgraded
together: the Worker's rebind reply no longer carries an Agent ID.

1. Drain, stop Service and Workers, and back up the Service database as above.
2. Before upgrading, list plugin secrets that will be cleared (they were bound to
   an Agent and cannot be moved without re-entry):
   `sqlite3 /var/lib/luna/data/luna.db "SELECT agent_id, plugin_id, secrets_json <> '{}' FROM agent_plugin_configs"`.
3. Start the new Service once; migration `0018_account_resources` runs at startup.
   Profile names repeated across one account's Agents get the Agent name appended.
4. Owners re-enter any cleared plugin secrets from the Plugins page.
5. Pending Worker binding codes from before the upgrade are discarded; issue new ones.

### Platform-managed Workers and disk-limit hosts

Every Worker uses the same binary and `luna worker init` flow (there is no `--hosted`
flag); whether a Worker is account-managed or platform-managed is determined solely by
the binding code used to pair it. All Workers enforce ICC-disabled networking and the
quota-protecting seccomp profile automatically.

Disk limits (`dataDiskGib` / `systemDiskGib`) require XFS with project quotas. Platform
Workers **must** satisfy all three isolation checks before `WorkerSelector` will place
new Shadows on them (account Workers can run on any filesystem and skip disk limits with
a UI notice when XFS is absent):

1. Put the Worker data root (`/var/lib/luna-worker`) and Docker's data root on XFS
   mounted with `prjquota` (`/etc/fstab`: `... xfs defaults,prjquota 0 0`), with
   Docker's `overlay2` storage driver. Install `xfsprogs` on the host; the runner image
   must provide `nsenter` (`util-linux`).
2. Existing `luna-execution` networks with ICC enabled are automatically recreated
   isolated at Worker startup if no containers are attached; if containers remain
   attached, stop them and restart the Worker (or remove the network manually).
3. Initialize the Worker (`luna worker init --image ...`), issue a **platform** binding
   code from 平台管理 → 托管容器 → 托管节点 (`POST /api/workers/binding-code` with
   `{ "manager": "platform" }`), run `luna worker bind --service https://... --code ...`,
   and start the Worker.
4. In 平台管理 → 托管容器 → 托管节点, register the Worker's allocatable CPU, memory, and
   disk capacity (`PATCH /api/workers/:id`) and verify that all three isolation badges
   (data disk quota, system disk limit, network isolation) report ready; any missing
   prerequisite is shown in `reasons`.

Mount the data root `nosuid` as well if any placement may be allowed root.

### Upgrading Workers (migration 0027)

1. Deploy and start the new Service first; migration `0027_unified_workers.sql` converts
   `account_workers`, `hosted_workers`, `hosted_specs`, `shadow_worker_routing`, and
   `hosted_instances` into `workers`, `worker_specs`, and `shadow_placements` in one
   step, and Runtime updates `worker_owners` (`platform:hosted` → `platform`) and
   `worker_bind_accounts.mode` (`hosted` → `platform`).
2. Upgrade each managed remote Worker from its Dashboard card (`POST /api/workers/:id/upgrade`,
   forwarding `POST /v1/upgrade` over the reverse WebSocket channel). Unmanaged Workers
   (source/manual installs without `bin/current`) are updated by replacing `luna-worker.js`
   or rerunning `install.sh` and restarting.
3. On first start, the new Worker automatically removes the retired `hosted` key from
   `worker.json` before strict validation. During the upgrade window before a Worker is
   restarted, account Workers continue running normally, existing pinned platform
   placements continue running on their current Worker, and unupgraded platform Workers
   stop receiving new placements until they report `health.isolation`.

### Upgrading to the model gateway (migration 0019)

Plugin-model logins move from Workers to the model gateway. Service, gateway and every
Worker must be upgraded together (Job requests and credentials no longer carry a model
source).

1. Drain and stop Service and Workers; back up as above.
2. The new Worker removes retired keys (`modelPort`, `modelHost`, `modelGatewayUrl`) from its
   `worker.json` when it reads the file, so Workers upgraded remotely with one-click upgrade keep
   starting. Configure the gateway's external URL once in Dashboard Platform Settings for remote Workers.
3. Install and start `luna-model-gateway.service`, then start Service; migration
   `0019_model_gateway` runs at startup.
4. Owners sign in to TRAE again on the Plugins page and re-select the model in each
   plugin Profile; old logins were encrypted with Worker keys and cannot be moved.
5. Worker directories `plugins/releases`, `model-provider-secrets` and
   `agents/*/model-providers` are unused and can be removed after verification.

Restore any account Worker admission settings paused for the update. To switch a
Worker image, drain and stop it, back up its data, resolve the new digest with
`docker image inspect`, update `worker.json.imageDigest` with owner-only
permissions, restart and verify. Init and bind do not replace an existing image.

Rollback must match code, database baseline, configuration and encryption keys.
Do not use `db reset --yes` as an upgrade repair: it deletes data. Retired combined
Worker configuration and Runtime image fields have no automatic migration path.
Stop and drain work before restoring a prior digest or compatible data snapshot.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| `worker_not_initialized` | Init in the selected Worker home |
| `worker_not_bound` | Bind after init; check adjacent `binding.json` |
| `configuration_exists` | Inspect existing settings; do not delete production state to repeat init |
| `worker_service_mismatch` | Use the original Service origin |
| Offline Worker | HTTPS, certificates, WebSocket proxy and outbound network |
| Unready Worker | Docker permissions, image digest and local directories |
| No task admission | Agent assignment, pause/drain, capacity and context ownership |
| Non-loopback startup rejected | Set a unique token or use loopback with a secured proxy |
| Environment changes not applied | Check the component home and restart it |
| Shadow card shows 「root 未生效」 | Data root not `nosuid`: see *Prepare the data root for Shadow root access*, then reset the Shadow's system disk |

```bash
sudo journalctl -u luna.service -n 100 --no-pager
sudo journalctl -u luna-worker.service -n 100 --no-pager
sudo ss -ltnp
```
