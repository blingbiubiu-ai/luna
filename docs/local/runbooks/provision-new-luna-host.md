# Provision A New Luna Host

> 当前标准部署流程见 [Luna 通用部署指南](../../runbooks/deploy-luna.md)。本文保留早期 veLinux provisioning、备份恢复和 OS 包管理记录；其中旧 Runtime / Worker 初始化、配置和目录示例不作为当前操作步骤。

Use this runbook to deploy or rebuild a Luna instance on a veLinux 2 server.
Ubuntu 24.04 is also supported, but veLinux GNU/Linux 2 is the deployed fleet
baseline. A fresh deployment creates an independent runtime. A rebuild may
restore only the explicit minimal-backup contract documented below. Both paths
clone the canonical Knowledge Git repository instead of copying an old host
workspace.

For the currently active host and its exact operational state, see
[Remote Deployment](../designs/remote-deployment.md). For evidence from the
first deployment using this layout, see the
[2026-07-15 deployment handoff](../superpowers/handoffs/2026-07-15-fresh-remote-luna-deployment.md).

## Deployment Contract

Every host uses the same filesystem and process boundaries:

| Purpose | Value |
| --- | --- |
| Runtime account | `luna` system user, no login shell or user home |
| Application source | `/opt/luna` |
| Plugin marketplace | `/opt/luna-plugins` |
| Mutable service state | `/var/lib/luna` |
| Knowledge repository | `/var/lib/luna/nimbus-data` |
| Knowledge workspace | `/var/lib/luna/nimbus-data/knowledge` |
| Shared memory | `/var/lib/luna/memory` |
| Runner home root | `/luna-runner` |
| systemd unit | `luna.service` |
| HTTP port | `8090` |
| Runner image | `luna-runner:latest` |

`luna` belongs to the `docker` group. Luna starts containers with the service
process's numeric UID/GID, so every writable bind mount remains owned by
`luna:luna`. Do not create `/home/luna`; passwd home is `/nonexistent` and the
shell is `/usr/sbin/nologin`.

## Inputs And Safety Rules

Decide these values before starting:

| Placeholder | Example | Notes |
| --- | --- | --- |
| `<SSH_TARGET>` | `operator@192.0.2.10` | Login account with passwordless sudo |
| `<PUBLIC_URL>` | `http://192.0.2.10:8090` | Luna public URL |
| `<FEISHU_APP_ID>` | `cli_xxx` | Unique application for this instance |
| `<FEISHU_CHAT_ID>` | `oc_xxx` | Default destination available to the new bot |
| `<AGENT_TYPE>` | `codex` | Must be supported by the container runner |
| `<AGENT_MODEL>` | `gpt-5.4` | Model configured for the selected runner |
| `<PLUGIN_REPO>` | `/work/luna-plugins` | Clean local plugin marketplace repository |
| `<KNOWLEDGE_GIT_HOST>` | `git.example.com` | SSH host serving the Knowledge repository |
| `<KNOWLEDGE_REPO_URL>` | `git@code.example:nimbus-data.git` | Canonical Knowledge Git repository |
| `<LOCAL_KNOWLEDGE_DEPLOY_KEY>` | `/secure/id_codebase` | Approved deploy key, outside every Git worktree |
| `<LOCAL_ENV>` | `/secure/luna-new-host.env` | Local secret file, outside every Git worktree |
| `<LOCAL_CONFIG>` | `/secure/luna-new-host.yaml` | Local host-specific configuration |

Rules:

- Use a different Feishu application when the old and new hosts will run at
  the same time.
- Never put App Secrets, provider tokens, or the Dashboard token in Git,
  command-line arguments, shell history, logs, or this document.
- Do not copy `/var/lib/luna/data`, `artifacts`, `memory`, `workspace`, or
  `/luna-runner` from another host for a fresh deployment. For a rebuild,
  restore only the files listed under "Restore A Minimal Rebuild Backup".
- Configuration may be used as a reference, but recreate it on the new host
  and explicitly replace all topology and channel credentials.
- Stop on a failed verification. Do not disable the old service until the new
  instance has passed every acceptance check.

## 1. Preflight The Target

From the operator workstation:

```bash
ssh <SSH_TARGET> '
  set -eu
  uname -a
  . /etc/os-release
  echo "$PRETTY_NAME"
  sudo -n true
  test ! -e /etc/systemd/system/luna.service
  test ! -e /var/lib/luna/config.yaml
  ! ss -ltn | awk "{print \$4}" | grep -Eq "(^|:)8090$"
'
```

The deployed fleet baseline is veLinux GNU/Linux 2 (`ID=velinux`) on x86-64.
Ubuntu 24.04 remains compatible, but it is not the current production
baseline. If Luna was partially provisioned already, inspect and reconcile it
instead of deleting unknown files.

Record clean local revisions before synchronization:

```bash
test -z "$(git status --porcelain)"
git rev-parse HEAD
test -z "$(git -C <PLUGIN_REPO> status --porcelain)"
git -C <PLUGIN_REPO> rev-parse HEAD
```

## 2. Install Host Dependencies

veLinux 2 currently ships `security-global-root-ca 1.0.0+example-company` with a
post-install OS-family check that recognizes Debian but not `ID=velinux`. When
another package transaction reconfigures it, `apt` can finish unpacking the
requested packages but return failure with:

```text
unsupported or unrecognized operating system: id=velinux
```

The compatibility edit below is the same guarded fix used by the deployed
veLinux hosts: it adds veLinux to the package's Debian-family case, keeps one
copy of the vendor file, and completes any interrupted `dpkg` configuration.
Skip it automatically on non-veLinux hosts or when a newer package already
contains the mapping.

```bash
ssh <SSH_TARGET> '
  set -euo pipefail
  . /etc/os-release
  ca_common=/usr/share/security-global-root-ca/lib/common.sh
  if [ "${ID:-}" = velinux ] &&
     [ -f "$ca_common" ] &&
     ! grep -Fq "velinux:*" "$ca_common"; then
    test -e "$ca_common.before-velinux-compat" ||
      sudo -n cp -a "$ca_common" "$ca_common.before-velinux-compat"
    sudo -n sed -i \
      "s/debian:\\* | ubuntu:\\*/velinux:* | debian:* | ubuntu:*/" \
      "$ca_common"
  fi
  sudo -n dpkg --configure -a
  sudo -n apt-get update
  sudo -n env DEBIAN_FRONTEND=noninteractive apt-get install -y \
    ca-certificates curl docker.io git jq lsof nodejs openssh-client \
    python3 ripgrep rsync sqlite3
  node --version
  npm --version
  sudo -n systemctl enable --now docker
  sudo -n systemctl is-active docker
'
```

The configured NodeSource `nodejs` package already includes npm. Do not install
Debian's separate `npm` package alongside it; the two packages conflict on
veLinux 2. The current host baseline is Node 22 with the npm version bundled by
NodeSource.

## 3. Create The Service Account And Directories

```bash
ssh <SSH_TARGET> '
  set -eu
  getent group luna >/dev/null || sudo -n groupadd --system luna
  if getent passwd luna >/dev/null; then
    sudo -n usermod --gid luna --append --groups docker \
      --home /nonexistent --shell /usr/sbin/nologin luna
  else
    sudo -n useradd --system --gid luna --groups docker \
      --home-dir /nonexistent --no-create-home \
      --shell /usr/sbin/nologin luna
  fi
  sudo -n install -d -o luna -g luna -m 0755 /opt/luna /opt/luna-plugins
  sudo -n install -d -o luna -g luna -m 0700 /var/lib/luna
  sudo -n install -d -o luna -g luna -m 0750 /luna-runner
  getent passwd luna
  id luna
  sudo -u luna env HOME=/var/lib/luna docker ps >/dev/null
  sudo -n stat -c "%U:%G %a %n" \
    /opt/luna /opt/luna-plugins /var/lib/luna /luna-runner
'
```

Do not assume numeric UID/GID values. They may differ by host; the runtime
derives them from the service process.

## 4. Configure The Optional Development Proxy

Skip this section when the host has unrestricted egress. example-company development
hosts use:

```text
HTTP_PROXY=http://proxy.example.com:8118
HTTPS_PROXY=http://proxy.example.com:8118
NO_PROXY=localhost,.example.com,example.com,.example.net,example.net,.feishu.cn,feishu.cn,127.0.0.0/8,169.254.0.0/16,100.64.0.0/10,192.0.2.0/24,192.0.2.0/24,192.0.2.0/24,::1,fe80::/10,fd00::/8,33.0.0.0/8,2605:340:CD00::/40,64:ff9b::/96,64:ff9b:1::/48
```

Install uppercase and lowercase variables in three places:

1. `/etc/systemd/system/docker.service.d/proxy.conf` for image pulls;
2. `/etc/systemd/system/luna.service.d/proxy.conf` for the host service;
3. `/var/lib/luna/.docker/config.json` for builds and Runner containers.

Install the tested profile with this command. It does not contain credentials:

```bash
ssh <SSH_TARGET> 'sudo -n python3 -' <<'PY'
import grp
import json
import os
import pwd
import tempfile

proxy = "http://proxy.example.com:8118"
no_proxy = "localhost,.example.com,example.com,.example.net,example.net,.feishu.cn,feishu.cn,127.0.0.0/8,169.254.0.0/16,100.64.0.0/10,192.0.2.0/24,192.0.2.0/24,192.0.2.0/24,::1,fe80::/10,fd00::/8,33.0.0.0/8,2605:340:CD00::/40,64:ff9b::/96,64:ff9b:1::/48"

def install(path, content, mode, uid=0, gid=0):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    descriptor, temporary = tempfile.mkstemp(prefix=".tmp-", dir=os.path.dirname(path))
    try:
        with os.fdopen(descriptor, "w") as handle:
            handle.write(content)
        os.chmod(temporary, mode)
        os.chown(temporary, uid, gid)
        os.replace(temporary, path)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)

drop_in = """[Service]
Environment="HTTP_PROXY={proxy}"
Environment="HTTPS_PROXY={proxy}"
Environment="NO_PROXY={no_proxy}"
Environment="http_proxy={proxy}"
Environment="https_proxy={proxy}"
Environment="no_proxy={no_proxy}"
""".format(proxy=proxy, no_proxy=no_proxy)

install("/etc/systemd/system/docker.service.d/proxy.conf", drop_in, 0o644)
install("/etc/systemd/system/luna.service.d/proxy.conf", drop_in, 0o644)

uid = pwd.getpwnam("luna").pw_uid
gid = grp.getgrnam("luna").gr_gid
docker_config = {
    "proxies": {
        "default": {
            "httpProxy": proxy,
            "httpsProxy": proxy,
            "noProxy": no_proxy,
        }
    }
}
install(
    "/var/lib/luna/.docker/config.json",
    json.dumps(docker_config, indent=2, sort_keys=True) + "\n",
    0o600,
    uid,
    gid,
)
PY
```

The systemd files must be `root:root 0644`; the Docker client config must be
`luna:luna 0600`.

After installing them:

```bash
ssh <SSH_TARGET> '
  set -eu
  sudo -n systemctl daemon-reload
  sudo -n systemctl restart docker
  sudo -n systemctl is-active docker
  sudo -u luna env HOME=/var/lib/luna docker ps >/dev/null
  sudo -u luna env HOME=/var/lib/luna docker pull node:22-slim
  sudo -u luna env HOME=/var/lib/luna \
    docker run --rm --entrypoint env node:22-slim \
    | sed -n "s/=.*//p" | grep -i proxy | sort -u
'
```

Only variable names should be printed. Verify public egress and an internal
URL separately; the internal URL must remain reachable with `NO_PROXY` set.

After either configuring or deliberately skipping the proxy, install the
pinned Bun version. On a host that needs the development proxy, use the second
command so this one-time download does not depend on interactive shell config:

```bash
# Host with unrestricted egress:
ssh <SSH_TARGET> '
  sudo -n npm install -g bun@1.3.13
  sudo -n install -d -m 0755 /usr/local/bin
  test "$(command -v bun)" = /usr/local/bin/bun ||
    sudo -n ln -sfn "$(command -v bun)" /usr/local/bin/bun
  /usr/local/bin/bun --version
'

# example-company development host that requires the proxy:
ssh <SSH_TARGET> '
  proxy=http://proxy.example.com:8118
  no_proxy=localhost,.example.com,example.com,.example.net,example.net,.feishu.cn,feishu.cn,127.0.0.0/8,169.254.0.0/16,100.64.0.0/10,192.0.2.0/24,192.0.2.0/24,192.0.2.0/24,::1,fe80::/10,fd00::/8,33.0.0.0/8,2605:340:CD00::/40,64:ff9b::/96,64:ff9b:1::/48
  sudo -n env HTTP_PROXY="$proxy" HTTPS_PROXY="$proxy" \
    http_proxy="$proxy" https_proxy="$proxy" \
    NO_PROXY="$no_proxy" no_proxy="$no_proxy" \
    npm install -g bun@1.3.13
  sudo -n install -d -m 0755 /usr/local/bin
  test "$(command -v bun)" = /usr/local/bin/bun ||
    sudo -n ln -sfn "$(command -v bun)" /usr/local/bin/bun
  /usr/local/bin/bun --version
'
```

Run exactly one install command. Expected Bun version is `1.3.13`. Pin the
version so the service and image are reproducible. NodeSource uses `/usr` as
the npm global prefix on the current veLinux image, while `luna.service`
intentionally executes `/usr/local/bin/bun`; the guarded symlink normalizes
both npm prefix layouts. Update this runbook deliberately when Luna changes its
baseline.

## 5. Synchronize Luna Source

Run from the clean Luna worktree:

```bash
rsync -az --delete \
  --exclude '.git/' \
  --exclude '.worktrees/' \
  --exclude 'node_modules/' \
  --exclude 'ui/node_modules/' \
  --exclude 'dist/' \
  --exclude 'apps/dashboard/dist/' \
  --exclude '.env' \
  --exclude '.playwright-mcp/' \
  --exclude '.DS_Store' \
  ./ <SSH_TARGET>:/tmp/luna-sync/

ssh <SSH_TARGET> '
  set -eu
  sudo -n rsync -a --delete /tmp/luna-sync/ /opt/luna/
  sudo -n chown -R luna:luna /opt/luna
  rm -rf /tmp/luna-sync
'
```

Build with the runtime account:

```bash
ssh <SSH_TARGET> '
  sudo -u luna env HOME=/var/lib/luna \
    PATH=/usr/local/bin:/usr/bin:/bin bash -c '\''
      set -eu
      cd /opt/luna
      bun install
      bun run typecheck
      bun run build
      test -f dist/luna-service.js
      test -f apps/dashboard/dist/index.html
    '\''
'
```

## 6. Install The Plugin Marketplace

Transfer Git history, not only working-tree files:

```bash
git -C <PLUGIN_REPO> bundle create /tmp/luna-plugins-main.bundle main
rsync -az /tmp/luna-plugins-main.bundle \
  <SSH_TARGET>:/tmp/luna-plugins-main.bundle
rm -f /tmp/luna-plugins-main.bundle

ssh <SSH_TARGET> '
  set -eu
  sudo -u luna env HOME=/var/lib/luna \
    git -C /opt/luna-plugins init -b main
  sudo -u luna env HOME=/var/lib/luna \
    git -C /opt/luna-plugins fetch /tmp/luna-plugins-main.bundle main
  sudo -u luna env HOME=/var/lib/luna \
    git -C /opt/luna-plugins checkout -B main FETCH_HEAD
  sudo -u luna env HOME=/var/lib/luna \
    git -C /opt/luna-plugins rev-parse HEAD
  rm -f /tmp/luna-plugins-main.bundle
'
```

For a redeploy, require a clean marketplace checkout and use `fetch` plus a
fast-forward merge. Never use `reset --hard` to hide remote drift.

## 7. Build And Test The Runner Image

Try the environment-neutral image first:

```bash
ssh <SSH_TARGET> '
  sudo -u luna env HOME=/var/lib/luna bash -lc \
    "cd /opt/luna/container && ./build.sh"
  sudo -u luna env HOME=/var/lib/luna \
    docker image inspect luna-runner:latest --format "{{.Id}} {{.Created}}"
  sudo -u luna env HOME=/var/lib/luna \
    docker image inspect luna-android-base:jdk17-ndk25 --format "{{.Id}} {{.Created}}"
'
```

If public Docker, Debian, or npm endpoints are unavailable, patch only the
remote deployment copy to use internal mirrors. Keep those changes out of the
repository; follow
[HostA / HostB 内部构建源](../designs/remote-deployment.md#42-内部镜像与包源).

Verify the built image with the same numeric UID/GID and writable bind-mount
shape used by the real Luna service. Do not use the image-default UID 1000 as a
host acceptance check: the `luna` system account commonly has another UID, and
the service deliberately passes that host identity with Docker `--user`.

```bash
ssh <SSH_TARGET> '
  set -eu
  uid=$(id -u luna)
  gid=$(id -g luna)
  cleanup() { sudo -n rm -rf /luna-runner/ownership-smoke; }
  trap cleanup EXIT
  sudo -u luna mkdir -p /luna-runner/ownership-smoke
  sudo -u luna env HOME=/var/lib/luna docker run --rm \
    --user "$uid:$gid" --entrypoint sh \
    -v /luna-runner/ownership-smoke:/luna-runner/ownership-smoke \
    luna-runner:latest \
    -c "
      set -eu
      git --version >/dev/null
      bun --version >/dev/null
      java -version >/dev/null 2>&1
      printf owned > /luna-runner/ownership-smoke/container-write
    "
  test "$(sudo -n stat -c %u /luna-runner/ownership-smoke/container-write)" = "$uid"
  test "$(sudo -n stat -c %g /luna-runner/ownership-smoke/container-write)" = "$gid"
  sudo -n stat -c "%U:%G %u:%g %a %n" \
    /luna-runner/ownership-smoke/container-write
'
```

## 8. Create Fresh Runtime Configuration

Create `/var/lib/luna/config.yaml` with `luna:luna 0600`. At minimum, replace
all placeholders below:

```yaml
timezone: Asia/Shanghai

service:
  host: 0.0.0.0
  port: 8090
  publicUrl: <PUBLIC_URL>

paths:
  repoRoot: /var/lib/luna/nimbus-data
  runtimeDir: /run/luna
  artifactsDir: /var/lib/luna/artifacts
  sharedWorkspaceDir: /var/lib/luna/workspace/nimbus-workspace

logging:
  level: info
  pretty: false

git:
  authorName: <GIT_AUTHOR_NAME>
  authorEmail: <GIT_AUTHOR_EMAIL>

plugins:
  marketplace:
    gitUrl: /opt/luna-plugins
    branch: main
  config: {}

messaging:
  default_channel_id: feishu-default
  max_visible_steps: 32
  channels:
    - id: feishu-default
      type: feishu
      name: Feishu
      description: Default Feishu channel
      params:
        app_id: <FEISHU_APP_ID>
        app_secret: $LUNA_FEISHU_APP_SECRET
        chat_id: <FEISHU_CHAT_ID>
```

Luna resolves environment references in YAML using `$VARIABLE`. Do not wrap
the variable name in braces.

Prepare `/var/lib/luna/.env` outside the repository, with mode `0600`. It must
contain exactly one assignment for each topology value and an Agent Profile
master key (or its owner-only key-file path). Provider credentials are entered
later in Dashboard:

```text
LUNA_HOME=/var/lib/luna
LUNA_RUNNERS_DIR=/luna-runner
LUNA_DASHBOARD_TOKEN=<secret>
LUNA_FEISHU_APP_SECRET=<secret>
LUNA_AGENT_CONFIG_MASTER_KEY=<32-byte-base64-secret>
```

Keep both files outside every Git worktree. Lock down their local permissions,
stage them in a newly created remote directory, install them, and remove the
staged copies in the same remote shell:

```bash
chmod 0600 <LOCAL_ENV> <LOCAL_CONFIG>
stage=$(ssh <SSH_TARGET> 'umask 077; mktemp -d /tmp/luna-config.XXXXXX')
rsync -a <LOCAL_ENV> <SSH_TARGET>:"$stage/luna.env"
rsync -a <LOCAL_CONFIG> <SSH_TARGET>:"$stage/config.yaml"
ssh <SSH_TARGET> "sudo -n env stage='$stage' bash -s" <<'REMOTE'
set -euo pipefail
trap 'rm -rf "$stage"' EXIT
test -f "$stage/luna.env"
test -f "$stage/config.yaml"
install -o luna -g luna -m 0600 "$stage/luna.env" /var/lib/luna/.env
install -o luna -g luna -m 0600 "$stage/config.yaml" /var/lib/luna/config.yaml
REMOTE
```

This transfer can still expose file contents to administrators of the target
host, which is inherent in installing a service secret there. It does not put
secret values in command arguments, terminal output, or shell history. Delete
the local secret file when your organization's secret-management policy
requires it; otherwise keep it in an approved encrypted store.

Validate presence without printing values:

```bash
ssh <SSH_TARGET> 'sudo -n python3 -' <<'PY'
import re

required = {
    "LUNA_HOME",
    "LUNA_RUNNERS_DIR",
    "LUNA_DASHBOARD_TOKEN",
    "LUNA_FEISHU_APP_SECRET",
}
values = {}
counts = {}
for line in open("/var/lib/luna/.env"):
    match = re.match(r"^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$", line.rstrip("\n"))
    if match:
        key, value = match.groups()
        counts[key] = counts.get(key, 0) + 1
        values[key] = value.strip().strip('"').strip("'")
for key in sorted(required):
    print(key, "count=" + str(counts.get(key, 0)), "nonempty=" + str(bool(values.get(key))))
    if counts.get(key) != 1 or not values.get(key):
        raise SystemExit(1)
PY
```

### Restore A Minimal Rebuild Backup

This is an alternative to creating fresh runtime state. A minimal rebuild
archive may contain only:

- a consistent SQLite snapshot at `data/luna.db`;
- shared Memory at `var/lib/luna/memory/`;
- `var/lib/luna/.env` and `var/lib/luna/config.yaml`;
- `var/lib/luna/agent-config-master-key`, when the restored Agent Profile
  revisions depend on that key.

Do not restore sample-app state, `/luna-runner`, Knowledge worktrees, SSH private
keys, plugin installation caches, or empty Artifacts content. Generate a new
dedicated Codebase key and clone Knowledge later in this section. Create a new
empty `/var/lib/luna/artifacts` directory.

Verify the archive checksum and SQLite snapshot locally before transfer. Stage
the archive owner-only, install individual paths rather than replacing
`/var/lib/luna`, and remove the staging directory:

```bash
shasum -a 256 <LOCAL_MINIMAL_BACKUP>
stage=$(ssh <SSH_TARGET> 'umask 077; mktemp -d /tmp/luna-restore.XXXXXX')
rsync -a <LOCAL_MINIMAL_BACKUP> <SSH_TARGET>:"$stage/luna-minimal-backup.tar.gz"
ssh <SSH_TARGET> "sudo -n env stage='$stage' bash -s" <<'REMOTE'
set -euo pipefail
trap 'rm -rf "$stage"' EXIT
extract="$stage/extracted"
mkdir -m 0700 "$extract"
tar -xzf "$stage/luna-minimal-backup.tar.gz" -C "$extract"
sqlite3 "$extract/data/luna.db" 'pragma quick_check;' | grep -Fx ok
install -d -o luna -g luna -m 0700 \
  /var/lib/luna/data /var/lib/luna/memory /var/lib/luna/artifacts
install -o luna -g luna -m 0600 \
  "$extract/data/luna.db" /var/lib/luna/data/luna.db
install -o luna -g luna -m 0600 \
  "$extract/var/lib/luna/.env" /var/lib/luna/.env
install -o luna -g luna -m 0600 \
  "$extract/var/lib/luna/config.yaml" /var/lib/luna/config.yaml
install -o luna -g luna -m 0600 \
  "$extract/var/lib/luna/agent-config-master-key" \
  /var/lib/luna/agent-config-master-key
rsync -a --delete --chown=luna:luna \
  "$extract/var/lib/luna/memory/" /var/lib/luna/memory/
REMOTE
```

Review the restored configuration and replace only host-topology values such
as `service.publicUrl`; do not transform encrypted database values or replace
the restored master key. Confirm the old host is stopped before starting the
same Feishu application credentials on the rebuilt host.

Install the approved Knowledge deploy key without printing it. The `luna`
passwd home remains `/nonexistent`, so Git must use an explicit key and
known-hosts path under the runtime home:

```bash
chmod 0600 <LOCAL_KNOWLEDGE_DEPLOY_KEY>
stage=$(ssh <SSH_TARGET> 'umask 077; mktemp -d /tmp/luna-knowledge-key.XXXXXX')
rsync -a <LOCAL_KNOWLEDGE_DEPLOY_KEY> <SSH_TARGET>:"$stage/id_codebase"
ssh <SSH_TARGET> "sudo -n env stage='$stage' bash -s" <<'REMOTE'
set -euo pipefail
trap 'rm -rf "$stage"' EXIT
install -d -o luna -g luna -m 0700 /var/lib/luna/.ssh
install -o luna -g luna -m 0600 "$stage/id_codebase" \
  /var/lib/luna/.ssh/id_codebase
ssh-keyscan -H <KNOWLEDGE_GIT_HOST> > /var/lib/luna/.ssh/known_hosts
chown luna:luna /var/lib/luna/.ssh/known_hosts
chmod 0600 /var/lib/luna/.ssh/known_hosts
sudo -u luna env HOME=/var/lib/luna git config --global core.sshCommand \
  'ssh -i /var/lib/luna/.ssh/id_codebase -o IdentitiesOnly=yes -o UserKnownHostsFile=/var/lib/luna/.ssh/known_hosts'
REMOTE
```

Clone the canonical repository at the repository root. Luna resolves its
managed Knowledge workspace from the repository's `knowledge/` child:

```bash
ssh <SSH_TARGET> 'sudo -n bash -s' <<'REMOTE'
set -euo pipefail
sudo -u luna env HOME=/var/lib/luna git ls-remote \
  <KNOWLEDGE_REPO_URL> refs/heads/main
sudo -u luna env HOME=/var/lib/luna git clone --branch main --single-branch \
  <KNOWLEDGE_REPO_URL> /var/lib/luna/nimbus-data
test -d /var/lib/luna/nimbus-data/.git
test -d /var/lib/luna/nimbus-data/knowledge
test -z "$(sudo -u luna env HOME=/var/lib/luna \
  git -C /var/lib/luna/nimbus-data status --porcelain)"
test -z "$(find /luna-runner -mindepth 1 -print -quit)"
REMOTE
```

For a fresh deployment, the database must be absent until first startup. For a
rebuild, run `PRAGMA quick_check` again on the installed database before
starting Luna.

## 9. Install And Start systemd

Install the source-controlled unit verbatim:

```bash
ssh <SSH_TARGET> '
  set -eu
  sudo -n install -o root -g root -m 0644 \
    /opt/luna/deploy/systemd/luna.service \
    /etc/systemd/system/luna.service
  sudo -n systemd-analyze verify /etc/systemd/system/luna.service
  sudo -n systemctl daemon-reload
  sudo -n systemctl enable luna
  sudo -n systemctl start luna
  for i in $(seq 1 20); do
    if sudo -n systemctl is-active --quiet luna && \
       sudo -n lsof -nP -iTCP:8090 -sTCP:LISTEN >/dev/null 2>&1; then
      exit 0
    fi
    sleep 1
  done
  sudo -n systemctl status luna --no-pager -l
  exit 1
'
```

If startup fails, inspect `journalctl -u luna`, stop only the new service, and
leave the old host untouched. A common configuration error is using
braces around `LUNA_FEISHU_APP_SECRET`; use `$LUNA_FEISHU_APP_SECRET` exactly.

When rebuilding from a minimal backup, the restored database still describes
enabled plugins but the intentionally omitted installation cache is empty.
After the first start, refresh the marketplace and stage every desired enabled
version again, then restart once. This recreates packages from the trusted
marketplace instead of restoring stale cache files:

```bash
ssh <SSH_TARGET> 'sudo -n bash -s' <<'REMOTE'
set -euo pipefail
set -a
. /var/lib/luna/.env
set +a
cookie=$(mktemp)
plugins=$(mktemp)
trap 'rm -f "$cookie" "$plugins"' EXIT
curl -fsS -c "$cookie" -H 'content-type: application/json' \
  -d "{\"token\":\"$LUNA_DASHBOARD_TOKEN\"}" \
  http://127.0.0.1:8090/api/auth/login >/dev/null
curl -fsS -b "$cookie" -X POST \
  http://127.0.0.1:8090/api/plugins/refresh >/dev/null
curl -fsS -b "$cookie" http://127.0.0.1:8090/api/plugins >"$plugins"
while IFS=$'\t' read -r plugin version; do
  test -n "$plugin" || continue
  curl -fsS -b "$cookie" -H 'content-type: application/json' \
    -d "$(jq -nc --arg version "$version" '{version:$version}')" \
    "http://127.0.0.1:8090/api/plugins/$plugin/upgrade" \
    | jq -e 'select(.status == "success" and .restartRequired == true)' \
    >/dev/null
done < <(jq -r '.plugins[]
  | select(.installation.desiredState == "enabled")
  | [.id, .installation.desiredVersion] | @tsv' "$plugins")
systemctl restart luna
REMOTE
```

After restart, every restored plugin installation must have
`pending_action = 'none'` and a null `last_error`.

## 10. Acceptance Gate

All checks below are required before declaring the deployment complete.

### Service and public endpoint

```bash
ssh <SSH_TARGET> '
  set -eu
  systemctl is-enabled luna
  sudo -n systemctl is-active luna
  sudo -n systemctl show luna \
    -p User -p Group -p SupplementaryGroups -p WorkingDirectory -p NRestarts \
    --no-pager
  sudo -n lsof -nP -iTCP:8090 -sTCP:LISTEN
  curl -fsS http://127.0.0.1:8090/api/health
'

curl -fsS <PUBLIC_URL>/api/health
curl -fsS <PUBLIC_URL>/login | grep -F '<title>Luna Login</title>'
```

### Authenticated Dashboard and channel status

Run inside a root-only remote shell so the token is never printed:

```bash
ssh <SSH_TARGET> 'sudo -n bash -s' <<'REMOTE'
set -euo pipefail
set -a
. /var/lib/luna/.env
set +a
cookie=$(mktemp)
body=$(mktemp)
trap 'rm -f "$cookie" "$body"' EXIT
curl -fsS -c "$cookie" -H 'content-type: application/json' \
  -d "{\"token\":\"$LUNA_DASHBOARD_TOKEN\"}" \
  http://127.0.0.1:8090/api/auth/login >/dev/null
curl -fsS -b "$cookie" http://127.0.0.1:8090/agent/ >"$body"
grep -F '<title>Luna</title>' "$body"
curl -fsS -b "$cookie" http://127.0.0.1:8090/api/runtime/status \
  | jq -e '
      select(
        .status == "ok"
        and ([
          .channels[]
          | select(
              .type == "feishu"
              and .inbound.state == "connected"
              and .inbound.reconnectAttempts == 0
            )
        ] | length > 0)
      )
      | {status, channels}
    '

REMOTE
```

Expected runtime status is `ok`, and the new Feishu channel is `connected`
with zero reconnect attempts. Verify the Agent model and Worker selection in
the Dashboard; Runtime status does not return an Agent execution profile.

### Real message and Runner path

Send a real message from the intended Feishu account to the configured bot.
Verify a non-empty reply, the matching Dashboard session timeline and the
assigned Worker's execution logs. Record the session and Job IDs without
copying message contents or secrets into the deployment report. The former
HTTP test-injection endpoint is removed; synthetic outbound captures do not
verify real provider delivery.

Then verify the live container and all persisted runner files:

```bash
ssh <SSH_TARGET> '
  set -eu
  name=$(sudo -u luna env HOME=/var/lib/luna \
    docker ps --format "{{.Names}}" | grep "^luna-" | head -1)
  test -n "$name"
  sudo -u luna env HOME=/var/lib/luna docker exec "$name" id
  mismatches=$(sudo -n find /luna-runner -xdev \
    \( ! -user luna -o ! -group luna \) -print)
  test -z "$mismatches"
  echo runner-ownership-clean
'
```

### Isolation and evidence

When deploying alongside an old host:

- confirm the old `luna.service` is still active;
- compare old configuration hashes or modification times captured before the
  deployment;
- verify no old database or runner path was copied;
- do not stop the old bot until an explicit cutover decision.

Record these values in a dated handoff under `docs/superpowers/handoffs/`:

- Luna source commit and source manifest;
- plugin marketplace commit;
- Bun version and Runner image ID;
- account and directory ownership;
- systemd status and listener;
- authenticated runtime and Feishu status;
- message-injection result and Runner root;
- recursive ownership scan;
- proxy checks when enabled;
- old-instance isolation evidence.
- Knowledge remote, branch, HEAD, clean status, and successful controlled read;
- memory file manifest and Runner read-only mount result when memory is migrated.

## Rollback

Rollback affects only the new host:

```bash
ssh <SSH_TARGET> '
  sudo -n systemctl stop luna
  sudo -n systemctl disable luna
'
```

Keep `/var/lib/luna`, `/luna-runner`, logs, the Runner image, and deployed
source until the failure is understood. Re-enable the service only after the
root cause is fixed and the full acceptance gate passes again.
