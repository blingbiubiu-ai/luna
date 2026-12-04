# Plugins And Marketplace

## Purpose

Plugins keep Luna Core generic while allowing trusted extensions to contribute domain-specific operations, CLI commands, runner tools, and skills. Luna Core owns installation, authorization, runtime dispatch, artifact attribution, and Dashboard management. Plugin source code and release packages live outside the core repository.

The first supported distribution channel is a trusted Git marketplace. This is intentionally simpler than a public marketplace: Luna is configured with a Git URL, an operator refreshes it manually, and installed or enabled plugin changes take effect after the Luna Service restarts.

## Repository Model

The marketplace repository is a sibling repository, for example `luna-plugins`:

```text
luna-plugins/
  marketplace.json
  plugins/
    nimbus/
      manifest.json
      src/
      skills/
      release/
        0.1.1/
          nimbus-0.1.1.tgz
```

`marketplace.json` is the index Luna reads during refresh. Each plugin release points at an immutable `.tgz` package. The package is the installable artifact, similar to an npm package tarball: it extracts to a release root containing the compiled runtime entrypoint, the release manifest, checksums, package metadata, and runtime assets such as skills.

Luna Core must not import marketplace plugin source files. Core code only reads marketplace indexes and installed release packages through the plugin contracts.

## Configuration

Marketplace configuration belongs to Luna Service:

```yaml
plugins:
  marketplace:
    gitUrl: "/Users/example/ailab/luna-plugins"
    branch: "main"
```

The service keeps a cloned marketplace cache under `LUNA_HOME` and records marketplace releases, installations, enabled state, and pending operations in the runtime database. Marketplace refresh is manual from Dashboard or API. There is no background sync in the current architecture.

## Release Validation

Refresh validates the marketplace index and release packages before they are exposed:

- plugin ids and versions must match manifest metadata.
- release package paths must stay inside the marketplace checkout and point at `.tgz` archives.
- package checksums must match the archive bytes before extraction.
- `plugin.js`, `manifest.json`, and declared skill files must exist.
- checksums must match the release contents.
- manifests must use supported Luna plugin contract fields.

Invalid releases are rejected during refresh. They are not installable and should be fixed in the marketplace repository.

## Install And Enable Flow

```mermaid
sequenceDiagram
  participant Operator
  participant Dashboard
  participant Service
  participant Git as Marketplace Git
  participant Store as Runtime DB
  participant Cache as Installed Cache

  Operator->>Dashboard: refresh marketplace
  Dashboard->>Service: POST /api/plugin-marketplace/refresh
  Service->>Git: clone or fetch configured repository
  Service->>Service: validate marketplace releases
  Service->>Store: upsert available releases
  Operator->>Dashboard: install or enable plugin version
  Dashboard->>Service: POST install/enable
  Service->>Cache: copy validated release into installed cache
  Service->>Store: persist pending enabled state
  Operator->>Service: restart
  Service->>Cache: load enabled installed releases
  Service->>Service: register operations, commands, tools, and skills
```

Install and enable operations are recorded immediately. Runtime registration is restart-based in this phase. This avoids hot-unload edge cases for operation handlers, command parsers, skill discovery, and long-running runner processes.

## Runtime Contract

Installed plugin releases export a plugin definition from `plugin.js`. Luna accepts a default export, a `plugin` export, or a named export whose shape matches the plugin definition contract.

At service startup, the installed plugin loader imports enabled releases and passes a `PluginRuntimeContext` to each plugin:

- `plugin`: installed plugin id, version, source, and marketplace metadata.
- `config`: plugin-scoped runtime configuration from Luna config.
- `logger`: plugin-scoped logging adapter.
- `workspace`: temporary file helpers for service-side plugin work.
- artifact and operation host APIs exposed by the plugin contracts.

Plugin handlers should use host APIs for artifacts, logging, and operation results. They should not depend on Luna Core private modules.

## Authorization

Plugins declare operations in their manifest. Luna Core owns all authorization:

- operations are registered with provider type `plugin` and source plugin metadata.
- Dashboard can show which plugin contributes each operation.
- users or groups receive grants through Luna's operation policy model.
- a request without a grant is rejected before plugin code runs.
- invocation audit is generic for all operations and retained for seven days.

Plugins do not implement user-level authorization themselves. They can validate input and enforce upstream-specific constraints, but Luna decides whether the caller may invoke the operation.

## CLI Commands

Plugins may contribute CLI command namespaces. Luna CLI does not import plugin code. For service-backed plugin commands, the CLI forwards the raw command path and argv to Luna Service. The service resolves the installed plugin command parser and dispatches the resulting operation invocation after authorization.

This keeps service-side credentials and configuration in the service process. Plugin command arguments must not carry secrets such as upstream app ids or app secrets.

For a command invoked with a verified Runner token, Service resolves the
invocation's context. A local Worker supplies the physical working directory
it prepared for that context. Remote Worker calls and human calls use the
Service plugin workspace. Files on a remote Worker remain accessible through
the existing Worker file and artifact upload paths. Failed host commands
preserve their exit code, stdout, and stderr in the operation response.

## Skills

Plugins may include skills in their release package. The installed plugin loader contributes those skills to Luna's skill discovery surface with plugin attribution. Skills are versioned with the plugin release and are not stored under Luna Core.

At Service startup, Luna materializes runner-visible skills into `LUNA_HOME/.runner-skills`. That directory merges bundled skills, filesystem skills, and enabled plugin skills. Containers mount the merged tree read-only at `<runnerRootPath>/.agents/skills` and `<runnerRootPath>/.claude/skills`; those locations are ordinary container mount points rather than host-target symlinks. Release-local plugin skill paths are copied into the generated tree so containerized runners can read them without mounting plugin source or installed package paths directly.

## Primary Code Paths

- `packages/plugin-contracts/src/index.ts`
- `src/plugins/installed-loader.ts`
- `src/plugins/runner-skills.ts`
- `src/plugins/marketplace-service.ts`
- `src/plugins/marketplace-store.ts`
- `src/plugins/git-marketplace.ts`
- `src/plugins/release-validator.ts`
- `src/server/routes/plugin-marketplace.ts`
- `src/server/routes/plugins.ts`
- `apps/cli/src/commands/plugin-command.ts`
- `apps/dashboard/src/app/plugins/`

## Manifest default permission rules

`PluginManifest.defaultPermissionRules` optionally declares `{ pattern, effect }` rules.
Patterns are exact operation IDs or trailing `prefix.*` patterns in a top-level namespace declared by the plugin's
operation IDs. A trailing `.*` includes the prefix itself and all
dot-delimited descendants. Bare `*`, interior wildcards, foreign namespaces, and
effects other than `allow`/`deny` are rejected during registry/release validation.
Rules may cover future operations, but never register executable operations.

For an operation, resolve explicit `operation.defaultDecision` first, then any
matching default deny, any matching default allow, and finally deny. Rules use
static operation roots or explicitly declared dynamic namespaces. Defaults are
resolved in memory, including dynamically constructed operation descriptors.
User/group deny and allow rules take precedence over plugin defaults.

Example (operation definitions omit `defaultDecision` to inherit these rules):

```json
"defaultPermissionRules": [
  { "pattern": "examplecli.*", "effect": "allow" },
  { "pattern": "examplecli.tcc.*", "effect": "deny" }
]
```

## Configuration-driven CLI proxy distribution

The marketplace `cli-proxy` plugin packages the `examplecli`, `argos`, and `lark`
command entrances. Host binaries remain `examplecli`, `argos`, and `lark-cli`.
Their operation namespaces remain `examplecli.*`, `argos.*`, and `lark.*`; ownership
moves to `pluginId: cli-proxy` without changing grant IDs. The current marketplace
contains `cli-proxy` and `nimbus`. Git history retains the source and releases
of retired plugins, including `diagnosis`.

`cli-proxy` 2.0 declares `operations: []` and three
`operationNamespaces: [{ namespace, mode: "dynamic" }]` entries. It retains
the 26 bundled skills. Only root metadata operations default to allow; business
operations default to deny. There is no separate `.exec` entry permission.

`proxy-config.json` defines executable/command/namespace mapping, global option
arities, metadata tokens, normalization, and positional command selectors (Argos
tool category/action and Lark raw API method). It does not enumerate every command.
Build generates command contributions, executable allowlists, and runner shims.

Service-side parsing discovers command grammar by executing only a configured host
binary plus previously discovered command tokens and `--help`. No user option
values or payloads enter discovery. Help output is cached per process/path and
bounded by timeout/output size. Unsupported grammar or ambiguous flags fail
closed. Help parsing supports the installed Commander/Cobra-style CLIs; an upgrade
that changes help syntax requires parser verification. Metadata introspection can
occur before authorization; business execution cannot.

The parser emits the full canonical path, e.g. `examplecli.tcc.config.get`.
Options and positional payload values never become permission targets. Lark
shortcut `+create` normalizes to `create`; Argos tool category/action remain
command selectors. Root metadata markers cannot hide a following business path.
Runtime re-parses argv and requires equality with the authorized operation before
calling the configured host executable using argv without shell interpolation.

Namespace ownership is exclusive across loaded plugins; `workspace` and
`system` are reserved for core. Parser overrides cannot invoke another plugin's
operations. A `cli-proxy.*` rule does not authorize `examplecli.*`, `argos.*`, or
`lark.*`. Disable superseded standalone packages before enabling cli-proxy and
restarting. Existing wildcard rules preserve their namespaces and IDs. Already
running runners need regenerated assets/new sessions to pick up changed shims.

The `examplecli extend` commands use the existing examplecli shim and two static
operations, `examplecli.extend.username.read` and `examplecli.extend.sso_cookies.read`.
They read fixed examplecli cache files in the Service account's data directory.
A `examplecli.*` allow rule matches both operations. Raw cookie export also
requires `LUNA_examplecli_COOKIE_EXPORT_USER_ID` to match the authenticated Luna
caller. Cookie values are returned in command output and are excluded from the
plugin's summary and artifacts.

The current bundle includes the 27 skills embedded in lark-cli 1.0.53 and their
companion resources, the complete local examplecli skill directory, and the
examplecli runner guide. The log guide lives under the examplecli entrypoint with
the other nested subskills. Runner guidance uses the proxy commands and
delegates CLI maintenance and login to the host administrator.

A container command can declare a package-relative `runtimeDirectory` alongside
its launcher. Luna validates the directory inside the release and stages the
whole tree under `$HOME/.luna-resources/commands/.runtime/<binary>` in the read-only resource snapshot. Launcher names are unique across enabled plugins. Commands
without a runtime directory contribute a launcher alone.

Nimbus uses this mechanism for its locked npm runtime. Its launcher runs the
bundled Node.js CLI in the caller's working directory. The separate Nimbus
skill contribution contains the skills, and the installed plugin version
selects both trees for upgrade and rollback.

Plugin manifests must declare `operations` (an empty array is valid for dynamic
namespaces). Capability-era packages are rejected at registration before any
contributions are registered; there is no manifest, invocation or command-parser
adapter. Upgrade those packages to the operations contract before enabling them.
Static diagnosis operations retain execution schemas, while authorization uses
only their IDs.


## Platformization: Agent configuration and scoped execution

The installation registry remains platform-owned, but an installed plugin is not automatically enabled for any Agent. AgentPluginStore owns `(agent_id, plugin_id)` activation, configuration and a compare-and-swap revision. The owner API is `/api/agents/:agentId/plugins/:pluginId`; public responses contain configured secret key names only. AES-GCM associated data binds each secret to Agent/plugin/key and its encryption revision. Unchanged credentials retain their encrypted envelope, allowing disable/configuration edits without a decryption key. There is no fallback to registry installation configuration or Service environment secrets during dispatch.

A plugin must explicitly declare `agentScopeVersion: 2` after its code is audited for scoped configuration, credentials and host access. Legacy manifests remain installed/catalogued but cannot be enabled or dispatched for an Agent. Existing production plugins have not yet completed this audit/upgrade; this is a rollout gate, not a claim that their business functions have been migrated.

The Dashboard Plugins page lists loaded plugins for a selected Agent owned by the
signed-in user. `GET /api/agents/:agentId/plugins` returns the loaded version,
compatibility and Agent enablement. The editor saves ordinary configuration and
write-only secret changes against the revision it loaded. Agent and plugin
selection determine the cache and draft lifetime. A stale revision requires an
explicit reload. The platform marketplace retains its platform administrator
checks for installation and version changes. Personal CLI tokens select scope
with `LUNA_AGENT_ID` and `LUNA_SHADOW_ID`. Runner tokens derive scope from
their active invocation.

Offline platform migration reports a decision for each previously enabled or
pending installation. A retained release must declare Agent scope support and
pass package verification against the backup. The candidate starts incompatible
or unverifiable installations in the disabled state. Their packages and
pre-migration records remain available in the backup. Retained installations
still require explicit Agent enablement and operation grants.

HTTP operation and command requests resolve an authorized Agent and Shadow. Runner requests derive their scope and context from an active invocation and Job. The dispatcher checks resource ownership, enablement, and grants, then records the Agent and Shadow on the audit. Before host, workspace, artifact, or secret operations and before returning success, it rechecks the invocation, actor and scope status, current configuration, grants, and working directory. Context capabilities expire when dispatch returns.

Plugin temporary HOME and working files are under the selected Service Agent/Shadow. Host exec starts with a minimal PATH/HOME/LANG environment rather than the Service environment, and only explicitly allowed environment keys can be added. Service credential variables and HOME overrides are rejected. Artifact registration/materialization checks real owner scope and human resource access; Runner helpers restrict artifacts to their execution owner, and local-file registration must resolve inside the invocation workspace or validated Runner root.

These are trusted-plugin host boundaries, not an OS sandbox: audited plugin JavaScript executes in Service and can call Node APIs itself. Running host subprocess cancellation, artifact allowlist expansion within a Shadow, per-Agent tool/skill visibility and resource snapshots, plugin client scope propagation, and actual legacy plugin upgrades still need completion before platform cutover. Actual old deployment data and the real 8090 process have not been converted/restarted.
