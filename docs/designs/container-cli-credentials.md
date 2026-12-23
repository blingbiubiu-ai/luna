# Container CLI Credentials

Platform-managed CLI credential injection allows each Luna Agent (both personal Agents and Team Agents) to authorize external CLI identities (such as `bytedcli`, `lark-cli`, and `bytedcli meego`) or configure a dedicated Git SSH key once in its **CLI Credentials** settings page, while Service maintains long-lived refresh state and rotates short-lived access tokens (~2h TTL) into all running Shadow containers of that Agent without restarting them.

## Architecture and Ownership

CLI credentials are **Agent-scoped** (`agent_id` in `cli_credential_accounts` with `ON DELETE CASCADE` to `luna_agents`):
- All Shadows belonging to the same Agent share that Agent's configured CLI credentials.
- Different Agents (including personal Agents and Team Agents) are strictly isolated from one another—creating a new Agent starts with zero external CLI credentials.
- Shadow-bound Feishu bot TAT (`--as bot`) remains per-Shadow via `shadowChannelType`.

Luna Core contains no vendor-specific OAuth, SSO, or CLI token logic:

- **Plugin contract (`packages/plugin-contracts`)**: Plugins with `agentScopeVersion: 2` may declare `cliCredentialProviders` (`device_flow` or `oauth_redirect`), optional non-sensitive `containerStaticEnv`, optional `shadowChannelType`, and optional `containerCommands` shims.
- **Luna Service (`src/cli-credentials/`)**:
  - Registers both plugin-contributed providers (`device_flow` / `oauth_redirect`) and the vendor-neutral built-in **Git SSH Key** provider (`luna-core:git-ssh`, `authMode: "ssh_key"`):
    - Generates a dedicated per-Agent `ed25519` keypair (or validates/imports an unencrypted user-provided private key) via `src/cli-credentials/git-ssh.ts`, stores the private key encrypted in `cli_credential_accounts`, and exposes only the public key + SHA256 fingerprint to the Dashboard.
    - Injects `/run/secrets/luna-cli/ssh/id_ed25519.key` (`0600`, read-only) and sets `GIT_SSH_COMMAND` to use that key when present while transparently falling back to default `ssh` when not configured.
  - Stores encrypted refresh state and cached short-lived material in `cli_credential_accounts` (`luna.db`, AES-256-GCM via `AgentSecretCipher`, AAD bound to `agentId + pluginId + providerId`).
  - Executes provider adapters in per-Agent isolated Bun subprocesses with private `HOME` under `<lunaHome>/cli-credentials/agents/<agentHash>/<pluginId>/<providerId>` (`0700`) and `LUNA_CLI_CREDENTIAL_OWNER_KEY`, ensuring CLI vaults (e.g. `bytedcli` via `--profile`) never cross-contaminate across Agents.
  - Runs a 60-second refresh scheduler with per-`(agentId, pluginId, providerId)` mutexes so single-use rotating refresh tokens (such as Feishu `refresh_token`) are persisted atomically before short-lived files are pushed to Workers.
  - **Two-step expiry & bot-assisted authorization**:
    - On `reauth_required`, sends a one-time reminder (without a pre-expiring URL) to that exact Agent's most recently active Feishu-bound Shadow (falling back to its Dashboard Shadow).
    - Runners can call `luna credentials status` and (in owner direct chat once confirmed) `luna credentials auth <providerId>` (`/api/runner/credentials/*`) to mint a fresh 10-minute authorization URL scoped to that Runner's Agent.
    - Device flows initiated by a Runner run a 4-second background auto-poller; OAuth callbacks carry a short-lived `flowToken` so users can complete approval directly from Feishu without an existing Dashboard login cookie, after which Service syncs all running Shadows of that Agent and sends a completion notice back to the chat.
  - Pushes updated secret bundles on auth completion, scheduled refresh (default 600s before expiry), runner preparation (`prepareRunnerFiles`), and clears them immediately on logout.
  - Exposes `/api/agents/:agentId/cli-credentials/*` (guarded by `AgentStore.requirePermission(accountId, agentId, "settings")`) and plugin-declared OAuth callback paths for the Dashboard `/$agentId/settings/credentials` page.
- **Luna Worker (`apps/worker/src/cli-secrets.ts`, `docker-driver.ts`, `server.ts`)**:
  - Maintains one read-only memory-backed directory per Shadow: `/dev/shm/luna-cli-secrets/<workerHash>/<agentId>/<shadowId>` on Linux Workers (`tmpfs`, never written to disk), or `<dataRoot>/runtime-cli-secrets/<agentId>/<shadowId>` on macOS Docker Desktop.
  - Bind-mounts that directory read-only at `/run/secrets/luna-cli` in every Shadow container and sets static `LUNA_CLI_SECRETS_DIR=/run/secrets/luna-cli`.
  - Exposes `PUT /v1/shadows/:agentId/:shadowId/cli-secrets` (path-validated atomic temp-file + `renameSync` + stale pruning) and `DELETE /v1/shadows/:agentId/:shadowId/cli-secrets` (clears files without unmounting the directory).
  - Purges the Shadow secret directory when the Shadow is purged.

## Security Model

- Refresh tokens, `app_secret` values, and CLI SDK vaults never enter Workers or containers.
- Containers only receive short-lived access tokens (~2h) or the Agent's dedicated read-only SSH private key mounted at `/run/secrets/luna-cli`.
- Credentials are strictly isolated per Agent (`agent_id` with `ON DELETE CASCADE`); Team Agents never inherit any individual's personal credentials.
- Non-sensitive path pointers (such as `BYTECLOUD_USER_JWT_DIR=/run/secrets/luna-cli/bytecloud`) are passed as static runner env vars; CLIs that only read env vars (such as `lark-cli` or `bytedcli meego`) use lightweight `containerCommands` shims that read the rotated secret file on each invocation and inject env vars only into that single child process.
- For dual-identity CLIs like `lark-cli` in `luna-byted`, Agent-scoped user UAT (`user`) and Shadow-bound Feishu bot TAT (`bot`, minted on Service without exposing `app_secret`) live side-by-side in `/run/secrets/luna-cli/lark.json`, and the shim switches `LARKSUITE_CLI_APP_ID` + token cleanly between default/user mode and `--as bot`.
