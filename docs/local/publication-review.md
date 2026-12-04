# Documentation publication review

Public documentation is English and describes reusable behavior or current
architecture. Local documentation retains host-specific details, private plugin
examples, superseded plans and chronological implementation evidence.

## Consolidation decisions

| Source | Decision | Reason |
| --- | --- | --- |
| Root README | Rewrite as a concise English entrypoint | Remove obsolete runner layouts and internal diagnosis references; link to maintained architecture and operations |
| Remote deployment history | Move to local | Specific fleet migration, key rotation and legacy data operations |
| Dashboard UI/UX redesign | Move to local proposals | Unimplemented proposal, not current UI documentation |
| Remote Worker proposal | Move to local proposals | Historical plan mixed with implementation/verification diary |
| Runner messaging proposal index | Remove public copy; preserve local archive | Redundant with overview and current session/task contracts |
| Worker storage | Rewrite current contract; preserve original archive | Remove retired migration scripts and contradictory progress reports |
| Plugins/marketplace | Keep generic architecture; archive original | Remove private CLI mappings, SSO/cookie export and external plugin rollout notes |
| Agents/Shadows | Consolidate ownership and execution contracts | Remove references to local test state and an unavailable implementation plan |
| Database schema | Consolidate baseline and constraints | Remove chronological schema-change narrative |
| Agent configuration and identities | Retain architecture; archive original | Remove deployment-specific conversion notes |
| Execution runtime | Consolidate scope, preparation and resource lifecycle | Remove incremental implementation status and stale resource/credential claims |
| Generic deployment | Promote from local and rewrite in English | Useful to every user; examples use the public general Runner image |
| Release checklist | Promote from local and rewrite in English | Reusable contributor and maintainer workflow |
| Private remote environment record | Keep unchanged in local | Explicit private document exception |
| Fleet provisioning and Lark access | Keep local | Internal OS/proxy details and retired access architecture |

## Retained public documents

- `docs/README.md`
- `docs/designs/agent-configuration.md`
- `docs/designs/architecture-principles.md`
- `docs/designs/artifacts.md`
- `docs/designs/auth-and-permissions.md`
- `docs/designs/cli-mcp-workspace.md`
- `docs/designs/dashboard.md`
- `docs/designs/database-schema.md`
- `docs/designs/end-to-end-flows.md`
- `docs/designs/execution-runtime-foundation.md`
- `docs/designs/identity-and-users.md`
- `docs/designs/messages-and-channels.md`
- `docs/designs/operations-and-debugging.md`
- `docs/designs/platform-agents-and-shadows.md`
- `docs/designs/plugins-and-marketplace.md`
- `docs/designs/runner-image-variants.md`
- `docs/designs/runner-sandbox.md`
- `docs/designs/session-command-runtime.md`
- `docs/designs/sessions-main-runner.md`
- `docs/designs/tasks-task-runner.md`
- `docs/designs/worker-storage-layout.md`
- `docs/overview.md`
- `docs/releasing.md`
- `docs/runbooks/deploy-luna.md`

## Verification scope

Review checks public Markdown links and heading anchors, English text, private
name/company markers, private IPv4 addresses and references into local docs.
Current CLI examples were checked against source. This was a documentation-only
change; no remote deployment or provider operation was executed.
