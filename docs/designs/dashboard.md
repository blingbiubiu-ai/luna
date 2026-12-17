# Dashboard

## Responsibility Boundary

Dashboard is the debugging and operations UI for Luna runtime facts. It displays sessions, tasks, timelines, runner decisions, prompts, status cards, result cards, users, grants, knowledge workspace state, and artifacts.

Dashboard must use Luna Service APIs. It must not read the database or Service-private artifact storage directly.

## Pages And APIs

Dashboard pages consume projections from Service routes:

- session routes for timeline, context, and session state.
- task routes for task detail, runs, status, source context, and artifacts.
- artifact routes for metadata, content, signed URLs, and preview data.
- user/group routes for identity and authorization rule administration; no standalone capability/operation management page.

Projection code should prepare stable UI data while keeping authorization and signing in Service.

List endpoints (`GET /api/sessions`, `GET /api/tasks`, `GET /api/users`, `GET /api/groups`) return lightweight summary projections computed from SQL aggregations and boundary rows without scanning full `messages` payloads or embedding detail subtrees. Heavy detail payloads — session `contextPacks` / `launchContextPacks` / `seedRecords`, task `timeline` / `contextPacks` / `runContextSummaries` / full `runs` (`materializedPrompt`, `inputSnapshot`) / inline `artifacts.content` / `subscriptions`, user group memberships and authorization grants, and group `members` — are returned only by their respective `/:id` detail endpoints.

## Platform Shell

Every page shows a platform rail at the far left: the Luna brand, which switches spaces
(see Spaces below), Agents (also active inside any Agent), 模型, Workers and 团队 of the current
space, then at the bottom 平台管理 (`/platform`, only when `GET /api/auth/me` reports
`isPlatformAdmin`) and the account menu (profile and log out). There is no Agent list page:
`/` opens the first Agent the user can access, or, when there is none, offers 新建
Agent. Agent pages (`/agent/*`, Agent router) add a collapsible Agent sidebar beside
the rail, headed by an Agent switcher listing the Agents of the current Agent's space (personal or its team; other spaces are reached through the space switcher) and 新建智能体 with an 归属 choice and grouped into
运行, 工作空间, 用户与权限 and 运行环境; a team member of a team Agent sees only 会话 and 任务. Account and platform pages show only the rail.
Account pages hold resources shared by all of the account's Agents. The model page
manages account-level profiles, connection tests, and Provider logins even before any
Agent exists; once the account has active Agents, activating a default model applies to
all of them (and `?agent=` selects which Agent's current default status is shown). The
plugin page and its model logins are account-level and need no Agent. The
former Agent addresses (`settings/agents`, `settings/workers`, `plugins`) open the account
page for that Agent, keeping query parameters such as a model login callback.

平台管理 is an administrator-only console with its own menu: 全局概览 (`/platform/overview`, backed by `GET /api/platform/overview` for cross-account runtime health, active jobs, channels, accounts/Agents/Shadows, global tasks/sessions/messages, platform-managed Worker capacity and pending placements, plugin status, attention alerts, recent active Agents, and Worker pool state), 插件管理 (`/platform/plugins`), 托管容器 (`/platform/hosted`, backed by the unified `/api/workers`, `/api/worker-specs`, and `/api/placements` APIs; see [Workers and Placements](workers-and-placements.md)), 账号管理 (`/platform/accounts`) and 平台设置
(`/platform/settings`); `/platform` opens the first (`/platform/overview`). The console checks the
administrator flag before mounting any section.
The rail stays mounted across all pages and the Agent router and platform pages share
one browser history, so rail and sidebar navigation switch content without a page load. Platform pages
check the administrator flag and the platform APIs enforce that authority themselves.

## Spaces

The Dashboard works in one space at a time: the account's personal space or one of its
teams ([Teams](teams.md)). The tile at the top of the rail is the space switcher: it shows the current space itself
(the team's mark in a team space, the Luna mark in the personal space) with an always-visible
switch badge in its corner, and no name under it (the full name is in the header badge and the
tooltip). It opens a menu of 个人空间, the
account's teams with its role in each, the current team's 设置 (for owners and admins), 创建团队 and 全部团队. The space is a
view choice only (`apps/dashboard/src/lib/space.ts`); the Service authorizes every request.

- **Which space is current.** A page that belongs to a space selects it: a team Agent or
  `/teams/:id` selects that team, a personal Agent, `/account/*` or the team list `/teams` the personal space. Other
  pages (`/`, platform pages) keep the last choice, remembered per browser.
- **Rail entries follow the space.** The rail holds 智能体, 模型, 节点 and 团队 (in the personal space)
  or 设置 (in a team space, for owners and admins), with 平台管理 (administrators only) at the bottom
  beside the account menu. 智能体 opens the first Agent of the space (a team without Agents opens its
  Agent tab for managers, or an empty notice for plain members); 模型 and 节点 open `/account/models`
  and `/account/workers` in the personal space and the team page's `?tab=models` and
  `?tab=workers` in a team space. 团队 opens the team list (create, join or leave a team) in the
  personal space, while 设置 opens the current team's management page (members, Agents, invites and
  team actions) for team owners and admins only. Plain team members get no 节点 or 设置 entry and are
  redirected to the team's Agents when visiting `/teams/:id` directly; the switcher menu follows the
  same visibility. Switching space keeps the same kind of page when available, falling back to 智能体.
- **The space is visible everywhere.** Each space has a colour (personal: Luna green; teams:
  a palette colour chosen from the team id) used for the switcher mark, the active rail
  indicator, a line along the top of the page header and a space badge beside the header
  actions. Agent breadcrumbs start with the Agent's team or 个人空间. Pages that belong to no
  space (platform, invites) show no badge.
- **Team spaces colour the chrome.** The personal space keeps the neutral Luna chrome; a team
  space washes the rail and the Agent sidebar in a light tint of its colour and thickens the
  header line, so coloured or not tells personal from team and the hue tells which team. The
  Agent sidebar starts with a space band (the team and your role there, linking to the team, or
  个人空间 · 仅你可见), and switching space shows a short 已切换到 … toast.
- New Agents default to the current space when the account may create Agents there.
- Chinese UI text calls an Agent 智能体; English UI text and identifiers keep "Agent".

## Plugins View

Plugin installation is a console section: 插件管理 (`/platform/plugins`, detail at
`/platform/plugins/:pluginId`) for platform administrators. Users have no plugin page: the
former `/account/plugins` address opens the model page. Model providers contributed by
plugins appear on the model page's 模型账号 card; 管理账号 / 去登录 open a side panel
(`?modelAccount=1`) where the owner signs in, refreshes the catalog or signs out, and a
provider's browser authorization returns to the same panel (`?modelLogin=`).

The platform plugin page presents a searchable list of compact plugin cards and an overview
of available, running, and pending-restart counts. Running state comes from
installation `activeState`; the enable switch represents `desiredState`. A
pending change never implies that the running plugin has already changed.

Version actions and detail links remain available on each card. Package paths and
version history are shown on the detail page. Mutations disable conflicting actions
while in flight, display failures inline, and reload installation state after success.
The service remains the source of truth for installation and restart semantics.

Platform settings (`/platform/settings`) are administrator-only, like platform
plugins and accounts, and are reached from the console menu. Direct navigation
checks that authority before mounting the settings workspace or querying its
configuration. The full `/api/platform-settings` read and all writes require
administrator authentication. Worker onboarding reads only the advertised
Service origin from `/api/platform-settings/worker-connection`, which remains
available to signed-in Dashboard accounts and exposes no other settings.

Agent plugin details use an installed-plugin sidebar and capability-driven overview,
model directory and configuration sections. Core renders these sections from the
generic Provider catalog; plugins do not supply Dashboard components. Enablement
and JSON/secret changes use revision-checked Service writes. Section changes retain
unsaved configuration and authorization polling, and a dirty draft prevents a
conflicting enablement change.

## Model Configuration

The model workspace shows the actual active revision separately from the latest
saved configurations. Saved rows retain connection validation, activation and
version semantics, while a Provider directory and account sidebar share the
Agent/plugin/Provider/Worker-scoped catalog with plugin details.

Adding a model uses two steps: choose a logged-in Provider model or enter manual
API connection fields, then confirm the name and execution options. Provider
selection binds the existing account/credential/release reference automatically.
Deep links preselect only an owned, ready source and a model in its catalog.
Manual edits preserve write-only secrets unless explicitly replaced; switching
to a Worker Provider clears retained manual gateway URL/Key. Saving creates a
revision; the real connection test must pass before that revision can activate.

The confirmation step exposes terminal type directly: TUI maps to the existing
`pty` execution driver, and stdio maps to `stdio`. New Dashboard configurations
default to TUI. Editing preserves the revision's saved driver, and legacy
revisions without a driver retain their stdio behavior. Existing configuration
and activation records are not migrated by this UI default.

## Session View

The session workspace is a two-column Feishu-style chat workbench (collapsing into separate list and detail screens below `760px`):

- **Left conversation list**: mixes group chats, direct chats, and local Dashboard sessions in one activity-ordered stream with filter tabs (`全部 / 群聊 / 私聊 / 旁听中`), search, and optional Historical Bindings toggle when retired bindings exist. Main topic sessions (`parentSessionId`) nest inline under their parent group chat: collapsed groups summarize topic and attention counts, while expanded groups rank active/waiting/failed topics ahead of idle ones (`3` shown initially, `+10` per expansion, keeping the currently open topic visible).
- **Right conversation detail**: displays the group/peer avatar, member count, topic breadcrumb back to the parent group, Shadow/channel/Worker metadata, per-group ambient listening switch (`旁听` / `旁听整个群`), Open TUI link, and a `⋯` menu (`复制会话 ID`, `查看 Runner 上下文`, and secondary-confirmed `删除会话`). Messages render as Feishu-style bubbles with inline quote blocks (`replyQuote`), dashed ambient-listening batch cards, rich status/final-answer cards, hover timestamps, and hover debug copy controls for timeline entry/message IDs and turn Main Runner prompts. The composer sends on `Enter` and inserts a newline on `Shift+Enter`.

The session timeline loads the newest page from Service on entry, then requests older pages with a cursor as the operator scrolls up. Pages preserve chronological order and keep turn groups intact. The dashboard preserves the visible position when prepending older entries.

Session view should preserve the distinction between:

- true messages that occurred in the session surface.
- reference entries projected from another surface.
- internal event entries such as conversation-control interruptions.
- artifact links or previews attached to message content.

Session timeline rendering should also expose message provenance that changes operator understanding, for example:

- history-import / backfill markers for imported group history
- system-style rendering for conversation-control events
- thread session anchors and root-session references

These distinctions matter for debugging because they explain why a message was visible to Runtime without implying that it was a live inbound event in that session.

## Task View

Task views show durable work state across two coordinated screens:

- **Task list (`/agent/:agentId/tasks`)**: displays live queue pulse status, clickable status summary tiles, segmented status tabs (`All / Running / Waiting / Completed / Failed / Cancelled`, deriving `Waiting` when `taskContext.pendingQuestions` is non-empty while idle, and distinguishing `Suspended` (`waiting_external` or scheduled `wakeAt`) from `Waiting` (`waiting_user` / confirmation questions) on individual task badges), type/priority/Shadow filters, and a toggle between grouped focus/archive view (`Active & needs attention` ahead of `Recently finished`) and flat activity-stream view. Each row surfaces linked session provenance, pause reason and next scheduled wake-up time (`wakeAt`) when suspended, latest run/runner/duration, artifact counts, participant avatars, and an `Open TUI` shortcut; clicking anywhere on a row opens its full task detail page directly.
- **Task detail (`/agent/:agentId/tasks/:taskId`)**: uses a full-width two-column workbench with a unified hero header (`Back to tasks`, status/type/priority pills distinguishing `Suspended` vs `Waiting`, vital run/artifact/activity metrics, `Open TUI`, copyable Task ID, contextual suspension/wake-up/waiting/error callouts, and `Operation Trace` summaries), localized main-stage tabs (`Timeline` with per-run filtering, `Report`, `Runs`, `Artifacts`, and `Context`), and a persistent right-hand inspector rail showing task overview metadata (including `blockReason` and next `wakeAt` timestamp when waiting), linked sessions (distinguishing `Primary session` from `Silent watcher` / `Result watcher` / `Progress watcher` and `Source session`), work session, participants, and channel notification subscriptions:
  - task status, block/wake metadata (`blockReason`, `wakeAt`, `wakeReason`), title, summary, context, and subscriptions.
  - task runs, materialized prompts, runner status, pause/cancel/error reasons, and terminal state.
  - source context packs and task timeline events.
  - artifact outputs, including reports, patches, logs, images, files, and previews.

Task artifacts should be listed independently from the LLM text body. Status cards may include direct LLM output, but complete report links should come from recorded task artifacts when they exist.

## Artifact Preview

Artifact preview uses a separated web/API design:

- `/artifacts/:id/preview` is a web route that renders the preview UI.
- `/api/artifacts/:id/preview` returns preview data.
- `/api/artifacts/:id/content` returns raw original content.

The preview page reads `id`, `expires`, and `sig` from the browser URL, calls the preview API with those values, then renders by `renderMode`.

Images embedded in Dashboard should use content URLs, not preview page URLs. Links that open a viewer should use preview URLs.

## Markdown Rendering

Dashboard Markdown rendering should preserve relative artifact routes such as `/artifacts/...` as clickable links.

For preview data:

- markdown content is rendered by the frontend.
- nested image references should point to signed content URLs.
- nested artifact links should point to signed preview URLs.
- unsupported or unauthorized nested refs remain visible as literal text.

The service returns preview data and projected links; the frontend owns Markdown-to-HTML rendering and viewer layout.

## Status Card Display

Status cards should display useful runner/LLM output and append deterministic artifact links when task artifacts exist.

Rules:

- Direct LLM output remains the status card body.
- Short reports can be summarized inline.
- Large reports should be linked as artifacts instead of copied into status cards.
- If a task has no report artifact, the status card still works with direct output.
- Artifact links should render as real links, not literal Markdown strings.

## Primary Code Paths

- `src/server/routes/sessions.ts`
- `src/server/routes/tasks.ts`
- `src/server/routes/artifacts.ts`
- `src/dashboard-api/sessions.ts`
- `src/dashboard-api/tasks.ts`
- `src/dashboard-api/local-paths.ts`
- `apps/dashboard/src/app/sessions/session-detail-view.tsx`
- `apps/dashboard/src/app/tasks/index.tsx`
- `apps/dashboard/src/app/tasks/task-detail-view.tsx`
- `apps/dashboard/src/artifact-preview-main.tsx`

## Removed usage dashboard

The dashboard no longer exposes `/agent/usage`, its sidebar entry, or either
`/api/usage/claude` or `/api/agent/usage/claude`. The dedicated Claude OAuth usage
lookup and macOS Keychain credential reader have been removed. Runner token
accounting and shared model-context UI components are independent of this page.

Knowledge search debounces input for 300 ms and waits for IME composition to finish.
The search form supports Enter and the search button. File browsing loads one
directory at a time on expansion. Filename and content search run on Service,
independent of expanded directories, and return bounded results separately; the
browser no longer downloads a recursive glob to filter filenames. Pending, empty, and failed
requests have explicit feedback; failed queries can be retried by submitting again.

The dashboard pages, shared forms and dialogs, and standalone artifact preview use a React locale context with
English and Simplified Chinese dictionaries. A header language menu persists the
choice in `luna-ui-language`; first use follows the browser language. Translation
applies to UI labels only, preserving document contents, paths, IDs, and raw errors.
The service-rendered login page (`/login`) shares the same language preference and provides its own selector. When Feishu OAuth is configured and enabled, `/login` promotes the primary Feishu Login button (`/api/auth/feishu/start`) and keeps local access-token login inside a collapsible fallback disclosure; when Feishu OAuth is not yet configured, `/login` leads with the access-token form and renders a secondary Feishu Login entry that guides the operator to configure Feishu credentials in `/platform/settings`. Platform administrators and the built-in Super Administrator (`local-dashboard-user`) manage platform-wide runtime settings on `/platform/settings` without restarting Service: general access & timezone (`general.publicBaseUrl` shared by Feishu OAuth callbacks and signed Feishu artifact preview links, `general.artifactSignedUrlTtlMs` controlling signed artifact preview/content link expiry across Dashboard, API, and Feishu, plus `general.timezone`), Feishu OAuth credentials (`App ID`, encrypted `App Secret`, `feishuHost`, and copyable Redirect URI), plugin marketplace Git source (`marketplace.gitUrl` and `branch`), execution & retry limits (`execution.containerTimeoutMs`, `execution.taskTimeoutMs`, and `maxTransientRetries`), memory maintenance intervals & quotas (`memory.*`), Feishu card step cap & `union_id` developer mappings (`messaging.maxVisibleSteps` and `feishuDevelopers`), expired process-data pruning (`retention.enabled`, `retention.retentionDays`, and `retention.intervalMinutes`), and orphan cleanup, along with the administrator entry to `/platform/accounts` for viewing platform accounts, granting/revoking Feishu platform administrators, and disabling or deleting accounts.
Dynamic presentation labels and counts use the locale context; authorization paths,
API payloads, user-entered names, models, document contents and diagnostics remain unchanged.

Workspace grep skips binary assets and files larger than 2 MiB, scans at most 32 MiB
of text per request, and returns at most 500 matches with bounded line previews.
Responses expose skipped-file counts and result truncation so the UI does not imply
an exhaustive search. These limits prevent archived media from blocking the service.

The Dashboard application lives in `apps/dashboard` as workspace package
`@luna/dashboard`. Build and typecheck it with `bun run --cwd apps/dashboard
build` and `bun run --cwd apps/dashboard typecheck`. Root builds include both
commands; browser sources use the Dashboard tsconfig rather than the backend
compiler scope. Service hosts `apps/dashboard/dist` at the existing `/agent`
routes. Release packages and systemd use the same static asset location.

## Workers

The Agent owner manages the default Dashboard identity and digital Shadows at `/agent/<agentId>/settings/channels`. Each
Shadow (the body first) is one card: name, bot binding and a "⋯" menu (edit settings, reset system
disk, disable or resume, delete), then its runtime environment: state (running, stopped or not
created), the root switch, Worker, resources, whether the image is current, active tasks, and
Terminal / Desktop / Root terminal buttons. Opening a console narrows the cards to a compact
column and shows the consoles as tabs beside it; a stopped or not-yet-created container is
provisioned first. There is no separate Containers page; `/settings/containers` redirects here. Live AI pseudo-terminal (PTY) sessions and dormant resumable runner contexts are inspected separately in the TUI Workbench at `/agent/<agentId>/terminals`, which resolves session titles from the live channel directory (group surface name or P2P peer identity/user display name) and task titles without duplicating the Shadow shell/desktop launcher cards. The creation form accepts a Shadow name and optional Feishu bot settings. If the bot cannot be bound after the Shadow is created, the form can retry the binding on the same Shadow.

Each Shadow card opens an editor with bot settings, lifecycle actions, and a unified **「运行位置」** placement section backed by `/api/agents/:agentId/shadows/:shadowId/placement`: owners switch between **我的 Worker** (automatic scheduling or a specific owned Worker, optional preset spec or custom CPU/memory/disk limits, and a release confirmation with an opt-in data-purge checkbox defaulting to off) and **平台托管** (spec selection, pending/active/releasing status, disk usage, and release). Removing the bot ends its binding and keeps the Shadow and its history. Deleting a Shadow (or
Agent) warns that its Worker data — container, HOME (login state, git/ssh, browser data,
files), installed software, resource snapshots and `/data` volume — is removed for good
while history stays, and requires typing the name to confirm. A saved bot configuration can be selected once its prior binding has been removed or its Shadow has been deleted.

The Workers page (`/account/workers`) and the platform hosted-nodes tab (`/platform/hosted`) share the same Worker card component (online/ready status, capacity bars, isolation badges, pause/resume, capacity editing, upgrade, and unbind) and the same binding dialog (parameterized by `manager: "account" | "platform"`). A pairing code binds a Worker to the account or to the platform manager. Running bind again with another code of the same manager keeps the Worker's identity. Unbinding removes a Worker from its manager (refused for the local Worker or while reserved/releasing placements exist).

Pausing or resuming a Worker stops or reopens new placements for all of the account's Agents; accepted Jobs finish. The 插件 and 模型 pages on the rail show account-level data the same way.


Task timeline uses `/api/tasks/:id/timeline/page`, polling loaded pages and loading older records on demand. Tool status updates one row and public text can be inspected in full. See [Progress notifications](progress-notifications.md).

## Proactivity Center, Settings And Direct Task Schedules

The Proactivity Center (`/agent/<agentId>/proactivity`, backed by `GET /api/proactivity/overview`, `POST /api/proactivity/heartbeats/:shadowId/trigger`, `POST /api/proactivity/requests/:requestId/answer`, and `POST /api/proactivity/requests/:requestId/cancel`) gives the Agent owner live visibility and manual controls over the Agent's self-layer and proactive communication loop without duplicating the Schedules page: per-Shadow heartbeat cursor, pending unread activity digest, latest summary, dedicated `"心跳"` session link and on-demand manual heartbeat wake-up; correlated `ask` and `handoff` ledger with interactive option buttons for pending asks, resolution status and cancellation; and quiet-hours `deferred` outbound queue plus recent `outbound_throttled` / `outbound_deferred` governance events. All scheduled work (`message.send`, `session.invoke`, and `task.run`) stays unified on `/agent/<agentId>/schedules`. The Agent Overview page (`/agent/<agentId>/`) also summarizes live proactivity counts, and the Sessions sidebar marks and filters self-driven (`心跳` / `记忆整理`) sessions under `自驱`.

Platform administrators configure platform-wide proactivity defaults (`proactivity.heartbeatIntervalMs`, `heartbeatApprovalRequired`, `outboundPerSessionPerHour`, `outboundPerRecipientPerDay`, `outboundDedupWindowMs`, `quietHours`, `askDefaultExpiresMs`, and `scheduleFailureNotifyIntervalMs`) on `/platform/settings`. Each Agent owner can inherit those defaults, override individual intervals/quotas or the heartbeat approval switch (`heartbeatApprovalRequired`), or explicitly disable platform quiet hours (`quietHours: false`) under `/agent/<agentId>/settings/general` ("主动").

The Schedules page (`/agent/<agentId>/schedules`) supports creating and editing direct background Task inspection schedules (`action.kind = "task.run"`, selecting a target Task of the scope) in addition to `message.send` and `session.invoke`, and displays a failure badge and detail banner whenever `lastFailure` is present on a schedule. Session timelines also surface `outbound_throttled` and `outbound_deferred` control events when proactive outbound governance intervenes. See [Agent Proactivity](agent-proactivity.md).
