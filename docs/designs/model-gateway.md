# Model Gateway

Plugin models (currently TRAE, `trae-provider` / `trae-code-cn`) are served by
`luna-model-gateway`, a process separate from Service that runs on the Service host.
Provider logins belong to a Luna account; every Agent, Shadow and Worker of that
account can use them. Containers call the gateway directly with a per-Job key, so
Service updates and restarts do not interrupt model calls.

Model providers are optional plugin contributions, independent of operation dispatch.
The manifest declares `workerModelProviders` with a unique provider ID, display name,
release-relative entrypoint and `responses` protocol. Service loads the ordinary
lightweight `plugin.js`; the gateway loads the model adapter in a Bun child process.
Core contains no provider-specific endpoints or SSO code.

## Processes and listeners

```text
Model requests
  container (Codex) → gateway model listener → adapter child (per login owner) → provider
Management (loopback only)
  browser → Service (/api/model-providers, login callbacks) → gateway admin listener
  Service → gateway admin listener: issue, renew and revoke Job keys; reconcile at startup
```

| Listener | Default | Access |
| --- | --- | --- |
| Model | `0.0.0.0:8095`, routes `/model/v1/models`, `/model/v1/responses`, `/model/v1/messages`, and `/model/v1/messages/count_tokens` | Per-Job key only (`Authorization: Bearer` or `x-api-key`); no idle timeout for streams |
| Admin | `127.0.0.1:8096` | `Bearer` token from `<gateway home>/admin.token` (0600, created at first start) |

The gateway home defaults to `<Luna home>/model-gateway` (`LUNA_MODEL_GATEWAY_HOME`
or `--home`). It holds `gateway.sqlite` (logins, imports, releases, keys),
`secrets/master.key` (0600), verified release copies under `plugins/releases/` and
each adapter child's private HOME under `owners/<account>/<plugin>`. Service reads the
admin token from the same file (`modelGateway.home`, `modelGateway.adminUrl`,
`modelGateway.modelUrl` in `config.yaml`) and holds no provider credentials.

Service never proxies model traffic and opens no new external port. A stopped
gateway makes plugin-model Jobs fail at credential delivery with a clear error;
other Service functions and ordinary gateway Profiles are unaffected. The gateway is
a single instance, restarted by systemd; `luna.service` declares a soft
`Wants=luna-model-gateway.service` / `After=luna-model-gateway.service` dependency
so starting Service starts the gateway automatically while restarting Service does
not restart it. Service also reports gateway reachability (`"up"` / `"down"`) in
`/api/health` and logs a startup warning when the gateway is unreachable. Its own
updates and plugin release changes do interrupt model calls.

## Logins and accounts

A login requires only that the platform has the provider's plugin loaded; there is
no account-level enablement, and signing in is the owner's choice to use it. Signing
out (`POST /api/model-providers/logout`, gateway `/v1/disable`) disables the owner's
login and revokes its keys; the login keeps its revision and is reported as
`signed_out` until the next sign-in replaces it. Service sends the installed release
(files and canonical checksums) over the admin listener; the gateway verifies digest,
manifest identity, listed assets, path containment and absence of symlinks before
caching it. It never downloads dependencies at startup.

Credential import is bounded, validated by the adapter, CAS-protected and idempotent
by request ID. Only a successful import changes the current login pointer. The
gateway stores AES-GCM ciphertext and immutable credential revisions; AAD binds the
owner account, plugin, provider, provider account and revision. Credentials cross
Service memory during import but are not persisted there or returned to Dashboard.
Old credential revisions stay available for pinned executions; there is no collector.

Providers may declare an OAuth login. Service creates a ten-minute flow bound to the
signed-in account, provider and plugin configuration revision, installs the release
and asks the gateway to start it. The adapter's authorization URL redirects to
Service's plugin-declared `login.callbackPath` (default
`/api/model-providers/login/callback`); core registers literal callback paths from
installed manifests and paths cannot claim built-in namespaces. The TRAE plugin
declares `/authorize`, which its upstream authorization page requires. The
authenticated callback relays bounded parameters to the gateway, whose adapter
forwards whitelisted fields to its own loopback receiver. Callbacks redirect to the
account Plugins page without credentials, with no-store/no-referrer headers. Login
flows are ephemeral and do not survive Service restart.

A login's owner is an account id or, for a team's library, `team:<id>`
([Teams](teams.md)). Job keys of an Agent use the login of its resource owner
(`resourceOwnerKey(resourceOwnerOf(agent))`). A team login is started by a team owner
or admin, who alone continues the flow; its browser callback returns to the team's
model page.

## Profiles and Job keys

A Profile revision's nullable `model_provider_json` names plugin, provider, provider
account, credential revision and release digest (`kind: "gateway-plugin"`); it names no
Worker. It is part of configuration and provider fingerprints and of the durable
invocation configuration, but not of Job requests, preparation or credentials sent to
Workers. Plugin-model Jobs are placed like any other Job.

Upgrading an installed plugin release (changing `releaseSha256` for the same
`pluginId` and `providerId`) does not invalidate existing logins or Profile
references: at Service startup, `reconcilePlugins` installs every loaded provider
release into the gateway, which records it as the active release in
`model_active_releases`. `validateReference` and `ModelAccountStore.credential`
check ownership, plugin, provider, account ID, credential revision and model
availability rather than requiring the saved `releaseSha256` to match the newest
installed release, and `ModelGatewayManager.process` runs the active release for
that `(pluginId, providerId)` (falling back to the reference's digest if none is
registered). Owners do not have to sign in again on plugin release upgrades, and
existing logins automatically run the upgraded adapter. In-flight OAuth logins
still abort if the plugin release changes mid-flow.

When Service delivers a Job's credentials it asks the gateway for a key bound to the
Job ID, the Agent owner's account, the reference, the model and the session
`<agentId>:<runnerContextId>`, expiring with the Job token. The key is an HMAC of that
identity, so renewal returns the same key and extends its expiry. For Codex Profiles,
Service adds `CODEX_PROVIDER_MODE=gateway`, `OPENAI_BASE_URL`, `OPENAI_API_KEY` and
`CODEX_WEB_SEARCH_MODE=disabled` to the credentials; for Claude Code Profiles, Service
adds `ANTHROPIC_BASE_URL` (the gateway model prefix without `/v1`) and
`ANTHROPIC_AUTH_TOKEN`. Workers pass them through unchanged. Upstream credentials
never enter a Runner.

`OPENAI_BASE_URL` is the gateway's model listener as the container sees it,
decided solely by Service (Workers do not configure or know about the model
gateway): for the same-host Worker, `modelGateway.modelUrl` with loopback
rewritten to `host.docker.internal`; for remote Workers, the platform-wide URL
configured in Dashboard Platform Settings
(`platform_settings.general.modelGatewayPublicUrl`, falling back to
`modelGateway.publicUrl` in `config.yaml` or `LUNA_MODEL_GATEWAY_PUBLIC_URL`). A
remote Worker when no Service-level gateway URL is configured fails with
`model_gateway_not_configured_for_worker`.

Each request checks the key's record and expiry and the referenced login, so keys
keep working while Service is down. Service revokes a key when its Job's event stream
ends (not when Service merely detaches) and, at startup, revokes keys whose Job is no
longer pending or active. Revocation aborts that key's open streams. Signing out
revokes the owner's keys for that plugin. When the platform stops providing a plugin,
Service reconciles at startup: plugins that the gateway reports with enabled logins
(`GET /v1/plugins`) but that are no longer loaded are disabled for every owner
(`POST /v1/disable-plugin`), which ends their logins and revokes their keys. Expired records are pruned.

## Requests

The gateway forwards Responses with backpressure and cancellation, preserves SSE,
forwards usage unchanged and keeps bounded `Retry-After` headers while filtering other
upstream headers. Client authorization and arbitrary client headers do not reach the
provider. There is no Luna concurrency limit: requests of one login run in parallel;
upstream rate limits surface as the provider's 429.

Each login owner, plugin and release gets one adapter child with a private HOME,
minimal environment, loopback API and bounded startup; keys are passed on stdin, not
argv. A crash fails the current request and the next request restarts the child. A
child idle for 30 minutes is stopped; adapter memory such as TRAE's per-credential
multi-turn `extra_info` cache is rebuilt afterwards. Children have no CPU or memory
limit: this is process isolation for trusted plugin code, not an OS sandbox. Provider
credentials of all accounts are on the Service host, decryptable by its operators.

## Dashboard and validation

The account Plugins and Model pages share provider catalog/account controllers with
browser authorization, masked login summary, expiry, catalog refresh and protocol
information. Data is cached per account. The gateway's availability is reported with
the provider catalog; while it is down the login panel says so. "Add from Provider"
opens a Codex Profile editor that selects an enabled provider, login and model and
omits manual API and secret fields.

Plugin Profile connection tests use the ordinary Service-side tester: Service issues
a 90-second key, runs the one-shot Codex container with the gateway environment and
revokes the key afterwards. Success requires the expected reply; failed tests cannot
activate.

## Adapter notes

`trae-provider` / `luna-byted` (`trae-code-cn`) is pinned to Magpie plugins 0.3.7 and
implements Dashboard browser SSO. Only OpenAI Responses text, streaming, client tools
and reasoning history are spoken natively by the adapter. Codex adapters apply
`web_search="disabled"` for plugin models, because the adapter provides client tools
rather than OpenAI-hosted web search. For Claude Code Profiles, `luna-model-gateway` serves `POST /model/v1/messages` and
`POST /model/v1/messages/count_tokens`: if the provider manifest declares `"anthropic"`
in `protocols`, `/model/v1/messages` is passed through natively to the adapter's
`messages()` handler without translation; if the provider declares only `"responses"`
(such as `trae-code-cn`), the gateway translates Anthropic Messages to and from OpenAI
Responses, including SSE streaming, tool use, thinking blocks, multimodal images and
exact cache usage subtraction (`input_tokens = max(0, responses.input_tokens - cached_tokens - cache_write_tokens)`).
No account rotation or automatic credential renewal is provided.

## Upgrading from Worker-held logins

Migration `0019_model_gateway` drops `agent_model_provider_accounts` and rewrites
stored references to the gateway form. Logins kept by Workers were encrypted with
each Worker's key and cannot be moved: owners sign in again, then re-select the model
in each plugin Profile. Until then such Profiles fail with
`model_account_revision_missing`. Worker files under `plugins/releases`,
`model-provider-secrets` and `agents/*/model-providers` are no longer used.
