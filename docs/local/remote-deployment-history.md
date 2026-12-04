# HostA / HostB 历史部署记录

本文件保存旧部署文档中的一次性迁移和运维记录，不是当前部署步骤。记录中的旧 schema、Profile 类型、Runner 目录、挂载和命令可能已不适用，不能直接复制到当前版本执行。

当前操作入口为 [通用部署指南](../runbooks/deploy-luna.md) 和 [HostA / HostB 环境说明](remote-deployment.md)。当前代码不提供旧 Runtime / Worker 配置兼容或自动迁移。

历史记录中提到的密钥轮换属于当时记录的待办状态；本文不表示该事项已经完成，操作前应在目标主机确认。

## Legacy Agent Configuration Upgrade

The active host was upgraded from the legacy YAML Agent contract. New Luna
builds reject the old top-level `agents` key, and Agent type, model, environment,
and secrets now belong to database-backed Profiles. Do not deploy the new
service and merely delete the YAML key: migrate the complete legacy Agent
configuration first.

The original one-time migration for this host produced a validated legacy Profile with
type `codexfixedargs`, model `gpt-5.4`, and `resumeOnModelChange=true`.
`CODEX_FIXED_ARGS_ENV` was removed from `/var/lib/luna/.env` and encrypted in
`agent_profile_secrets`. The owner-only master key is
`/var/lib/luna/agent-config-master-key`, referenced through
`LUNA_AGENT_CONFIG_MASTER_KEY_FILE` in `.env`. The legacy runner type has
since been retired in favor of the shared gateway Profile above.

Before repeating a legacy migration on another database:

1. Stop Luna and back up the database, `config.yaml`, and `.env`.
2. Inspect the legacy Agent type, model, and every provider variable without
   printing secret values.
3. Apply the Agent Profile schema and any required runner-context columns using
   the schema from the exact Luna revision being deployed. The original
   baseline migration timestamp may already be recorded even when these newer
   tables are absent, so table existence must be checked explicitly.
4. Create one Profile revision, encrypt all sensitive fields with the configured
   master key, validate it through the real connection-test endpoint, activate
   it, and only then remove `agents` and migrated provider secrets from legacy
   files.
5. Verify that no provider plaintext remains in `.env` and that the connection
   test returns HTTP `200` with `Connection succeeded`.

Check the active state without exposing secrets:

```bash
ssh <SSH_TARGET> '
  sudo -u luna env HOME=/var/lib/luna sqlite3 -header -column \
    /var/lib/luna/data/luna.db \
    "select p.agent_type, r.model, r.validation_state,
            (select count(*) from agent_profile_secrets s
              where s.revision_id = r.id) as secret_count
       from active_agent_config a
       join agent_profiles p on p.id = a.profile_id
       join agent_profile_revisions r on r.id = a.revision_id
      where a.id = '\''current'\'';"
  test "$(grep -c '^CODEX_FIXED_ARGS_ENV=' /var/lib/luna/.env || true)" -eq 0
'
```

## Knowledge Repository Operations

The two deployed hosts may have different historical repository layouts. For
either host, inspect the live Luna configuration before operating on Knowledge.
`paths.repoRoot` must name the repository root, not its `knowledge` child or a
directory under the configured shared workspace; Luna resolves the managed workspace as
`<repoRoot>/knowledge`.

If a deliberate Knowledge migration is ever required, commit and push intended
changes from the source host first. Never hide a dirty tree with `reset --hard`:

```bash
ssh <SSH_TARGET> '
  sudo -u nimbus env HOME=/home/nimbus bash -lc "
    set -euo pipefail
    cd /home/nimbus/nimbus-data
    git status --short
    git diff --check
    # Review, then explicitly git add the intended paths.
    git commit -m \"docs: migrate current knowledge updates\"
    git push origin main
    test -z \"\$(git status --porcelain)\"
    test \"\$(git rev-parse HEAD)\" = \
      \"\$(git ls-remote origin refs/heads/main | cut -f1)\"
  "
'
```

Provision a dedicated read/write Codebase deploy key for `luna`; do not copy a
long-lived personal private key from the old host. Because the passwd home for
`luna` is `/nonexistent`, keep the key and host database under
`/var/lib/luna/.ssh` and configure Git with an explicit SSH command:

The temporary personal key copied during the 2026-07-17 migration must be
rotated because its material was exposed by a failed transfer command. Register
a dedicated replacement key, install it as `id_codebase`, update
`core.sshCommand`, verify `git ls-remote`, and then remove the old private key
from both hosts.

```bash
ssh <SSH_TARGET> 'sudo -n bash -s' <<'REMOTE'
set -euo pipefail
install -d -o luna -g luna -m 0700 /var/lib/luna/.ssh
# Install the approved deploy key as /var/lib/luna/.ssh/id_codebase mode 0600.
ssh-keyscan -H git.example.com > /var/lib/luna/.ssh/known_hosts
chown luna:luna /var/lib/luna/.ssh/known_hosts
chmod 0600 /var/lib/luna/.ssh/known_hosts
sudo -u luna env HOME=/var/lib/luna git config --global core.sshCommand \
  'ssh -i /var/lib/luna/.ssh/id_codebase -o IdentitiesOnly=yes -o UserKnownHostsFile=/var/lib/luna/.ssh/known_hosts'
sudo -u luna env HOME=/var/lib/luna git ls-remote \
  git@git.example.com:contributor/nimbus-data.git refs/heads/main
REMOTE
```

The preceding key belongs to Service's knowledge repository operations. Runner
Git credentials are configured separately on the Worker under
`/var/lib/luna-worker/runner-home/.ssh`; they are not synchronized from Service. When that
directory contains `known_hosts` and a supported private key, Worker mounts it
read-only into its Executor and supplies a passwd bridge for the Runner UID.
Provision only the credentials intended for that Worker's execution environment.

Configure the commit author independently in `/var/lib/luna/config.yaml`:

```yaml
git:
  authorName: contributor
  authorEmail: contributor@example.com
```

For Work and Task Runners, Luna materializes these values into the
read-only `/var/lib/luna-worker/runner-home/.runner-gitconfig` mount and points
`GIT_CONFIG_GLOBAL` at its runner-side path. Do not mount the operator's full
home `.gitconfig`; repository-local Git identity remains the supported
override. Verify both concerns independently with `git var GIT_AUTHOR_IDENT`
and `git ls-remote origin HEAD`.

Clone into a staging directory, verify it, then stop Luna and atomically replace
the repository. Back up any existing repository instead of merging unrelated
placeholder history:

```bash
ssh <SSH_TARGET> 'sudo -n bash -s' <<'REMOTE'
set -euo pipefail
repo=/var/lib/luna/nimbus-data
stage=/var/lib/luna/nimbus-data.migrating
ts=$(date +%Y%m%d%H%M%S)
backup=/var/lib/luna/migration-backups/$ts
rm -rf "$stage"
sudo -u luna env HOME=/var/lib/luna git clone --branch main --single-branch \
  git@git.example.com:contributor/nimbus-data.git "$stage"
test -z "$(sudo -u luna env HOME=/var/lib/luna git -C "$stage" status --porcelain)"
test "$(sudo -u luna env HOME=/var/lib/luna git -C "$stage" rev-parse HEAD)" = \
  "$(sudo -u luna env HOME=/var/lib/luna git -C "$stage" ls-remote origin refs/heads/main | cut -f1)"
mkdir -p "$backup"
systemctl stop luna
test ! -e "$repo" || mv "$repo" "$backup/nimbus-data-before"
mv "$stage" "$repo"
chown -R luna:luna "$repo"
systemctl start luna
echo "$backup"
REMOTE
```

Transfer memory through an owner-only staging archive, compare a sorted
per-file SHA-256 manifest from both hosts, and switch it only while Luna is
stopped. After restart, verify a Runner can read
`<runnerRoot>/memory/MAIN.md` but cannot write it. Keep the pre-migration memory
directory in `/var/lib/luna/migration-backups/<timestamp>/memory-before` until
the migration is accepted.


## 历史授权与插件迁移

For the operation authorization upgrade, stop Luna and back up its database
before the first new-code start. Startup refuses legacy parameter constraints
and exact CLI grants: these require a reviewed mapping, not a blanket allow.
On A/B the reviewed grants contain no parameter constraints, and each group
already has all legacy CLI command-family grants including Lark's separate
`drive.files.delete` grant. Convert those command-family grants to the same
path with `.*`; keep `.meta`, diagnosis, and workspace grants exact. Remove
obsolete `.exec` entry gates without translating them into namespace-wide
allows. Preserve subject, effect, expiration, and rule IDs. Keep the original
grant export alongside the database backup. The normal schema migration then
creates `authorization_rules` and removes the old capability tables.

Replace the standalone `argos`, `examplecli`, and `lark` installations with
`cli-proxy`. Move old installation
directories and records into the deployment backup before enabling cli-proxy,
so their command names do not conflict. Refresh the committed marketplace,
stage the `cli-proxy` release, and restart. Verify desired and active versions match,
pending actions are empty, and all migrated rules retain their original scope.
Neither provider Profiles nor their credentials need to change for this upgrade.

```bash
ssh <SSH_TARGET> 'sudo -u luna env HOME=/var/lib/luna sqlite3 -header -column /var/lib/luna/data/luna.db "
  select plugin_id, desired_version, active_version, pending_action, last_error
    from plugin_installations;
  select subject_type, match_type, effect, count(*) from authorization_rules
    group by subject_type, match_type, effect;
"'
```

