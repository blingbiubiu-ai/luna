# Luna Dashboard UI/UX Redesign

> Status: Proposal  
> Scope: All Dashboard web surfaces, including authentication and artifact preview  
> Target users: Luna operators, administrators, developers, and support engineers

## 1. Design Outcome

The redesigned Dashboard is an operations workspace, not a collection of database views. Every screen should help an operator answer three questions in order:

1. What is happening now?
2. What needs attention?
3. What is the safest next action?

The design keeps Luna's existing runtime concepts, but progressively reveals implementation details. Normal operation uses task-oriented summaries; raw IDs, prompts, runner attempts, payloads, and traces remain available in an explicit **Inspect** mode.

## 2. Product Principles

- **Action before inventory:** show failures, blocked work, pending restarts, and expiring credentials before totals.
- **One object, one canonical workspace:** Task, Session, User, Group, Plugin, and Capability each have a stable detail workspace.
- **Progressive disclosure:** operator summary first; diagnostic internals behind an inspector or Debug mode.
- **State is visible:** every mutation shows pending, success, failure, retry, and final effective state inline.
- **Safe administration:** destructive and service-affecting operations explain impact and require confirmation.
- **URLs preserve context:** filters, tabs, selected rows, and Debug mode are addressable and shareable.
- **Consistent language:** use one locale per session. Product nouns stay consistent across pages.

## 3. Users And Primary Jobs

| Role | Primary jobs | Default depth |
| --- | --- | --- |
| Operator | Find failures, monitor work, retry or cancel safely | Summary |
| Administrator | Configure agents, plugins, access, users, and groups | Configuration |
| Developer | Inspect prompts, runner decisions, traces, and artifacts | Debug |
| Support engineer | Trace a user message through session, task, run, and artifact | Investigation |

## 4. Information Architecture

```mermaid
flowchart LR
  O[Overview]
  W[Work] --> T[Tasks]
  W --> S[Sessions]
  I[Intelligence] --> K[Knowledge]
  I --> M[Memory]
  I --> SK[Skills]
  R[Runtime] --> A[Agents]
  R --> P[Plugins]
  R --> C[Capabilities]
  R --> U[Usage]
  AD[Administration] --> US[Users]
  AD --> G[Groups]
  AD --> TK[Tokens]
```

Sidebar order:

1. Overview
2. Work — Tasks, Sessions
3. Intelligence — Knowledge, Memory, Skills
4. Runtime — Agents, Plugins, Capabilities, Usage
5. Administration — Users, Groups, Tokens

The current user menu contains profile, appearance, language, keyboard shortcuts, and log out. It must not contain a non-functional Settings item.

## 5. Global Application Shell

```text
┌──────────────┬──────────────────────────────────────────────────────────────┐
│ Luna         │ Breadcrumbs                         Search  Help  Status  Me │
│              ├──────────────────────────────────────────────────────────────┤
│ Overview     │ Page title                         Page-level primary action │
│ Work         │ Subtitle / scope / last refreshed                          │
│  Tasks       ├──────────────────────────────────────────────────────────────┤
│  Sessions    │ Filter bar / tabs / saved view                             │
│ Intelligence │                                                              │
│ Runtime      │ Main workspace                                               │
│ Admin        │                                                              │
│              │                                          Optional inspector  │
└──────────────┴──────────────────────────────────────────────────────────────┘
```

### 5.1 Header

- Breadcrumbs are links, with the current object as plain text.
- Global search opens a command palette for Task ID, Session ID, user, plugin, and capability.
- Runtime status opens a compact popover showing Agent, Channel, database, runner, and pending restart state.
- Page title and primary action live in the page header, not inside a card.

### 5.2 Navigation

- Groups are collapsible but remember their state.
- Collapsed sidebar shows tooltips and preserves group separators.
- Badges are reserved for actionable counts: failed tasks, pending restart, expiring tokens.
- On mobile, the sidebar becomes a sheet; detail inspectors become bottom sheets.

### 5.3 List Pattern

All directory/list pages use the same structure:

```text
Title + primary action
Search | structured filters | sort | saved view | result count
Bulk actions (only after selection)
Table/list with whole-row navigation
Pagination or incremental load
```

- Search is debounced and reflected in the URL.
- Filters use human labels, not internal enum values.
- Empty results distinguish “no data yet” from “no filter matches.”
- The table header is sticky; row action menus do not replace row navigation.

### 5.4 Detail Workspace Pattern

Object detail pages share:

- identity header: title, status, essential metadata, primary action;
- overview strip: current state and next action;
- content tabs for normal operation;
- right-side Inspector for IDs, raw values, provenance, and copy actions;
- activity feed for auditable changes.

### 5.5 Feedback And Safety

| Event | UI behavior |
| --- | --- |
| Fetch | skeleton matching final geometry; no layout jump |
| Background refresh | subtle timestamp spinner; retain current data |
| Mutation | disable only affected control; show inline pending state |
| Success | update effective state inline; toast is supplementary |
| Failure | keep input; show reason and Retry beside the failed action |
| Destructive action | confirmation includes object, impact, and reversibility |
| Long-running action | persistent operation panel with progress and logs |
| Unsaved edit | dirty indicator, route-leave warning, Save/Discard actions |

### 5.6 Display Modes

- **Standard mode:** business labels, summaries, actionable errors.
- **Inspect mode:** IDs, timestamps, payload metadata, provenance, copy controls.
- **Debug mode:** raw prompts, runner output, parsing errors, event JSON, traces.

Inspect and Debug state is explicit, URL-backed, and never activated only by hover.

## 6. Visual System

### 6.1 Foundation

- 8 px spacing rhythm; 16–20 px page gutters; maximum readable text width of 72 characters.
- Body text 14 px/20 px, weight 400; labels 12–13 px; headings use weight 500–600.
- One restrained Luna accent for selected navigation, focus, links, and primary actions.
- Neutral surfaces establish hierarchy. Avoid nested bordered cards.
- Status color is always paired with icon and text.

### 6.2 Component Hierarchy

- Page canvas: no border.
- Toolbar: bottom divider only.
- Data table: one outer boundary or row dividers, not both.
- Card: only for bounded summaries, alerts, or selectable entities.
- Badge: state or category only; never use a badge as ordinary body text.
- Monospace: IDs, paths, versions, environment keys, and code only.

### 6.3 Status Vocabulary

Use the same state words everywhere:

- Neutral: Draft, Idle, Disabled, Not configured
- In progress: Queued, Running, Validating, Applying
- Success: Healthy, Completed, Active, Validated
- Warning: Waiting, Degraded, Expiring, Pending restart
- Failure: Failed, Disconnected, Invalid, Revoked

## 7. Page Specifications And Wireframes

### 7.1 Login (`/login`)

**Goal:** authenticate with the safest available method and explain the target environment.

```text
┌──────────────────────────────────────────────┐
│ ✦ Luna                                      │
│ Sign in to Luna                             │
│ Production · 192.0.2.10                   │
│                                              │
│ [ Continue with SSO                      ]  │
│ ─────────────── or ───────────────────────  │
│ ▸ Use an access token                       │
│                                              │
│ Authentication help                         │
└──────────────────────────────────────────────┘
```

- SSO is primary when configured; token input is collapsed by default.
- Submitting shows progress in the button and an inline error without clearing the token.
- Preserve the requested destination after authentication.
- Show environment name and host to prevent signing into the wrong deployment.

### 7.2 CLI Authorization

**Goal:** let a signed-in user approve a CLI/device request with clear scope.

```text
┌──────────────────────────────────────────────┐
│ Authorize Luna CLI                           │
│ Code  F7KD-29QM                              │
│ Requested by luna-cli on MacBook Pro         │
│                                              │
│ Permissions: read tasks, create sessions     │
│                                              │
│ [Deny]                         [Authorize]    │
└──────────────────────────────────────────────┘
```

- Code, requester, expiry, and permissions are visible before approval.
- Success replaces controls with “Authorized — return to your terminal.”
- Expired and already-used codes have dedicated states.

### 7.3 Overview (`/`)

**Goal:** triage Luna in under ten seconds.

```text
Runtime healthy · Agent active · Feishu connected       Refreshed 8s ago
┌ Attention ───────────────────────────────────────────────────────────────┐
│ 2 failed tasks     1 plugin pending restart       [Review all]          │
└──────────────────────────────────────────────────────────────────────────┘
Running now                         Recent activity
▸ Summarize Q3 feedback  63%        10:42 Task completed…
▸ Rebuild knowledge      waiting    10:40 Token created…
Task flow: 4 queued → 2 running → 18 completed → 2 failed
```

- Runtime health is a compact strip, not three equal badges.
- Attention appears only when action is needed and sorts by severity.
- “Running now” links directly to the relevant Task/Session.
- Activity events use plain-language summaries and reveal raw event data in Inspect mode.
- Metrics show independent facts; do not repeat active-task count under multiple labels.

### 7.4 Tasks (`/tasks`)

**Goal:** find, prioritize, and act on durable work.

```text
Tasks                                                     [Create task]
[Search…] [Status ▾] [Priority ▾] [Type ▾] [Owner ▾] [Last 24h ▾]
☐ Task                         Status       Owner       Updated       ⋯
☐ Summarize Q3 feedback        ● Running    Luna        2m ago        ⋯
☐ Rebuild knowledge index      ! Failed     Scheduler   9m ago        ⋯
```

- Default sort: requires attention, active, then recent.
- Filters and sort are encoded in URL query parameters.
- Whole row opens detail; selection enables bulk retry/cancel only when valid.
- Status filter supports multi-select; saved views include “Active,” “Failed,” and “Mine.”
- Row menu offers context-valid actions and never hides the primary navigation target.

### 7.5 Task Detail (`/tasks/:taskId`)

**Goal:** understand current state, unblock work, and inspect execution.

```text
← Tasks  Rebuild knowledge index              Failed  [Retry] [More ▾]
Failure: repository authentication failed             [View log]
Overview | Runs | Timeline | Report | Artifacts | Context
──────────────────────────────────────────────────────────────────────
Current run                         Inspector
Step 3 of 5 · Clone repository      Task ID      copy
Started 9m ago                     Trigger      Feishu
Error summary…                     Working dir  /luna-runner/…
```

- Add an Overview tab before diagnostic tabs.
- Header primary action changes with state: Cancel, Retry, Resume, or none.
- Failure banner summarizes cause and recommended action; raw stack trace stays in Debug.
- Runs render as a vertical sequence with duration and outcome, not a wide raw table.
- Timeline groups events by run and supports type filtering.
- Report prefers rendered output; Artifacts groups previewable outputs with size and provenance.
- Context is divided into Input, Participants, Known facts, Assumptions, Questions, and Context packs.

### 7.6 Sessions (`/sessions`)

**Goal:** locate a conversation surface and identify its current activity.

```text
Sessions
[Search…] [Channel ▾] [Surface ▾] [Has task ▾] [Updated ▾]
Session / latest message                 Tasks       Messages     Updated
产品讨论群 · “请总结一下…”                2 active    184          1m ago
Alice · direct message                  —           24           18m ago
```

- Add channel, surface, linked-task, participant, and date filters.
- Display a human title first; move Session ID to Inspector/copy action.
- Show linked task count and active state rather than many wrapping badges.
- Whole row opens the Session workspace.

### 7.7 Session Detail (`/sessions/:sessionId`)

**Goal:** follow the conversation and trace how it produced work.

```text
← Sessions  产品讨论群 / Thread “季度总结”       Feishu · Connected
Conversation | Tasks | Context                         [Debug mode]
──────────────────────────────────────────────────────────────────────
Alice 10:31   请总结一下 Q3 的反馈…           │ Inspector
Luna  10:31   已创建任务 “Summarize…”          │ Session ID
              [Open task]                     │ Surface
System        Context refreshed               │ Participants
Luna  10:42   总结完成 [Open report]           │ Anchor
```

- Render conversation messages as the dominant content.
- System controls, imported history, references, and live messages have distinct labeled treatments.
- Turns are visible separators; detailed Turn metadata is opened by click/focus, never hover-only.
- Runner attempts are hidden in Standard mode and expanded in Debug mode.
- Related Tasks are a tab and an inline event at the point they were created.
- Deep-link to a message or turn and preserve it in the URL.

### 7.8 Users (`/users`)

**Goal:** find an identity, understand mapping health, and manage access.

```text
Users
[Search name or external ID…] [Provider ▾] [Status ▾] [Group ▾]
User                         Provider       Groups      Sessions    Status
Alice Zhang                  Feishu         3           12          Active
Unknown user 8a2…            Feishu         —           1           Needs review
```

- Prioritize display name and avatar; expose canonical/external IDs in Inspector.
- “Needs review” covers unresolved identity, duplicate mapping, or disabled access.
- Add filters for provider, group, status, and recent activity.

### 7.9 User Detail (`/users/:userId`)

**Goal:** review identity provenance and manage group/capability relationships.

```text
← Users  Alice Zhang                               Active  [Actions ▾]
Overview | Sessions | Tasks | Access | Activity
Identity             Memberships              Effective capabilities
Feishu / alice…      Product, Operators       12 granted · 2 inherited
```

- Overview explains canonical identity and linked providers.
- Access tab separates direct grants from inherited group grants.
- Group assignment uses a searchable picker with effective-change preview.
- Removing access shows what capabilities will be lost before confirmation.
- Activity records who changed identity or authorization state.

### 7.10 Groups (`/groups`)

**Goal:** browse authorization groups and identify risky or empty groups.

```text
Groups                                                   [Create group]
[Search…] [Type ▾] [Capability ▾]
Group                 Members     Direct grants     Updated
Operators             8           14                today
Knowledge editors     3           4                 2d ago
```

- Support search and filters; do not show groups as an unstructured card stack.
- Create group opens a focused dialog with name, description, and optional initial members.
- Empty group state explains whether no groups exist or filters removed all results.

### 7.11 Group Detail (`/groups/:groupId`)

**Goal:** manage membership and grants with an effective-access preview.

```text
← Groups  Operators                              8 members  [Edit group]
Members | Capabilities | Activity
[Add members]
Alice Zhang       Direct member        Effective grants 14       [Remove]
```

- Tabs keep membership, capability grants, and audit activity separate.
- Add-member dialog supports multi-select and excludes existing members.
- Grant capability dialog previews namespace, action, scope, and affected members.
- Removal confirmation names downstream access changes.

### 7.12 Capabilities (`/capabilities`)

**Goal:** understand what actions exist, who can invoke them, and recent use.

```text
Capabilities
[Search…] [Namespace ▾] [Plugin ▾] [Risk ▾]
Registry                         Detail
▸ knowledge.read                Description and source plugin
  knowledge.write               Subjects with access
  task.cancel                   Recent invocations and failures
```

- Keep master-detail layout, but make the selected capability URL-addressable.
- Add text search and risk classification: Read, Write, Destructive, Administrative.
- Detail shows source plugin/version, input scope, direct grants, inherited grants, and recent invocation outcome.
- Invocation failures link to related Task/Session when available.

### 7.13 Knowledge (`/knowledge`)

**Goal:** search and read the knowledge repository, then understand repository state.

```text
Knowledge                         main · Clean       [Sync] [Repository ▾]
[Search repository…]
Files / Results                README.md
▾ wiki                         Preview | Source | History
  architecture.md              Rendered markdown…
  operations.md                ───────────────────────────
                               Git changes / commit details
```

- Search switches the left pane from tree to ranked results; it does not permanently stack both.
- Directories are collapsible and remember expansion.
- Markdown defaults to Preview; code/text defaults to Source.
- Git status is a compact repository-level panel, not two permanent cards below every file.
- Dirty state supports Diff and Commit workflow only for authorized users.
- Sync shows pull/push progress, conflicts, and recovery actions.

### 7.14 Memory (`/memory`)

**Goal:** safely edit long-term behavior and overlays.

```text
Memory                                         Saved 2m ago   [Save]
Scope: [Shared ▾] [Runner ▾]
SOUL.md             │ Editor | Preview | History
USER.md             │ # Behavior
MAIN.md             │ …
TASK.md             │
```

- Clearly distinguish shared memory from runner-specific overlays.
- Add Editor/Preview/History tabs and a side-by-side Diff before save.
- Autosave is not assumed; dirty state is persistent and route-leave guarded.
- Save confirmation identifies scope and affected runners.
- API conflict presents local/server comparison rather than overwriting silently.

### 7.15 Skills (`/skills`)

**Goal:** understand installed runner skills and where they came from.

```text
Skills                                  18 installed   [Refresh]
[Search…] [Source ▾] [Status ▾]
Skills                     Skill detail
▸ browser                  Overview | SKILL.md | Files
  imagegen                 Source plugin, version, path, availability
```

- Add search, source, plugin, and availability filters.
- Detail starts with human summary, trigger conditions, source, and compatibility.
- Raw `SKILL.md` is a secondary tab with rendered/source modes.
- Disabled or invalid skills explain the remediation path.

### 7.16 Agent Configuration (`/settings/agents`)

**Goal:** configure, validate, activate, and roll back the runtime Agent safely.

```text
Agents                                        Active: Production Claude
Profiles                                           [Create profile]
Production Claude     Active · Validated      [Open]
Staging OpenAI        Draft · Not tested      [Open]

Profile workspace: Details → Credentials → Test → Review → Activate
```

- Replace the always-open raw form with a profile list and focused creation wizard.
- Wizard fields come from the Agent type descriptor; custom `KEY=value` input lives under Advanced.
- Credentials use one field per secret, reveal only presence, and explain write-only behavior.
- Test connection shows stages, latency, endpoint, model response, and actionable failure.
- Activation review summarizes model change, resume behavior, affected work, and rollback target.
- Profile detail shows revision history and supports compare, activate, and rollback.

### 7.17 Plugins / Marketplace (`/plugins`)

**Goal:** discover, install, update, disable, and apply plugin changes.

```text
Plugins                          1 action required      [Apply changes]
Installed | Marketplace | Updates
[Search…] [Status ▾] [Provides ▾]
nimbus-diagnosis     v2.4 → v2.5     Update available    [Review update]
browser              v1.8            Enabled             [Open]
```

- Split Installed, Marketplace, and Updates into tabs.
- Search and filter by status and contribution type.
- Plugin rows show display name and purpose; IDs and release paths move to Inspector.
- Enable/upgrade/disable changes enter a visible pending-change tray.
- “Apply changes” explains whether a Luna restart is required, shows downtime impact, and tracks restart completion.

### 7.18 Plugin Detail (`/plugins/:pluginId`)

**Goal:** inspect a plugin version and safely change its effective installation.

```text
← Plugins  Nimbus Diagnosis             Enabled · v2.4      [Actions ▾]
Overview | Contributions | Versions | Configuration | Activity
Update available: v2.5                         [Review changes]
Capabilities 12 · Skills 4 · MCP servers 1 · Apps 0
```

- Overview shows purpose, source, active/desired version, validation, and pending action.
- Contributions are grouped by capability, skill, MCP server, app, hook, and command.
- Versions show changelog, validation result, compatibility, and rollback availability.
- Version action opens a review dialog; it does not immediately mutate runtime state.
- Pending desired and active versions are always shown together until restart completes.

### 7.19 Tokens (`/settings/tokens`)

**Goal:** issue and revoke credentials with least privilege.

```text
Access tokens                                      [Create token]
[Status ▾] [Source ▾] [Expires ▾]
Luna CLI / MacBook     CLI     Last used 2h ago     Expires 28d    ⋯
Luna MCP               MCP     Never used           No expiry      ⋯
```

- Creation wizard covers name, source, scopes, expiry, and final review.
- Default to a finite expiry and least-privilege scopes.
- The one-time token result blocks dialog dismissal until copy confirmation or explicit acknowledgement.
- Row menu supports revoke and rotate; both explain client impact.
- Highlight unused, expiring, and suspiciously old tokens.

### 7.20 Usage (`/usage`)

**Goal:** understand consumption, limits, and the source of spikes.

```text
Usage                                      Last updated 10:42  [Refresh]
[7 days ▾] [All models ▾] [All agents ▾]
Token usage over time ─────────────────────────────────────────
Jul 11  ▂▃▅▇▃▂  Jul 17       Weekly limit 68%
Breakdown: Model | Agent | Task type | User
```

- Replace disconnected status cards with a time-series and directly related limit marker.
- Filters cover time range, model, agent profile, task type, and user.
- Breakdown rows drill into the contributing Tasks.
- Extra usage control explains billing impact and requires confirmation.
- Loading, stale, and provider-unavailable states retain the last successful data with timestamp.

### 7.21 Artifact Preview (`/artifacts/:id/preview`)

**Goal:** inspect an output safely and return to its provenance.

```text
Artifact: quarterly-summary.md                 [Download] [Open original]
Created by Task “Summarize Q3” · Run 3                 [Open task]
Preview | Source | Metadata
──────────────────────────────────────────────────────────────────────
Rendered artifact content
```

- Header includes artifact name, type, size, created time, and provenance.
- Preview/Source/Metadata tabs adapt by render mode.
- Image and PDF viewers support fit, zoom, and download.
- Expired links explain how to request a fresh link; unauthorized and missing states remain distinct.
- Standalone signed-link view hides privileged provenance when not authorized.

## 8. Cross-Page Interaction Flows

### 8.1 Investigate A Failed Task

```mermaid
flowchart LR
  A[Overview attention] --> B[Task overview]
  B --> C{Failure understood?}
  C -- Yes --> D[Retry / fix configuration]
  C -- No --> E[Run detail]
  E --> F[Timeline filter]
  F --> G[Debug inspector]
  G --> D
```

The selected run, timeline filter, and Debug mode remain encoded in the URL so the investigation can be shared.

### 8.2 Trace A User Message To Output

```mermaid
flowchart LR
  U[User] --> S[Session message]
  S --> T[Created task]
  T --> R[Task run]
  R --> A[Artifact]
```

Every edge is bidirectional in the UI: User ↔ Session ↔ Task ↔ Run ↔ Artifact.

### 8.3 Apply A Plugin Update

```mermaid
flowchart LR
  A[Review update] --> B[Validate release]
  B --> C[Stage desired version]
  C --> D[Review pending changes]
  D --> E[Restart Luna]
  E --> F[Health verification]
  F --> G[Active version updated]
```

If health verification fails, offer rollback to the previous active version and preserve logs.

## 9. Responsive Behavior

| Width | Behavior |
| --- | --- |
| ≥ 1280 px | Sidebar + main workspace + optional inspector |
| 768–1279 px | Collapsible sidebar; inspector is an overlay drawer |
| < 768 px | Navigation sheet; lists become two-line rows; filters open a sheet |

- Tables prioritize identity, state, and updated time; secondary columns collapse into row detail.
- Editors and viewers remain full-width; file trees become a switchable pane.
- Destructive actions never move into gesture-only interactions.

## 10. Accessibility And Keyboard Interaction

- Meet WCAG 2.2 AA contrast for text, focus, controls, and status indicators.
- All interactive elements use visible focus and native keyboard semantics.
- `Cmd/Ctrl+K`: global search; `/`: page search; `g then t`: Tasks; `g then s`: Sessions.
- `j/k`: next/previous row when list focus is active; `Enter`: open; `Esc`: close drawer/dialog.
- Announce mutation progress and results through an ARIA live region.
- Do not rely on color, hover, truncation tooltip, or icon alone for essential meaning.
- Respect reduced motion; use animation only for spatial continuity and progress.

## 11. Content Guidelines

- Use sentence case: “Agent configuration,” not “Agent Configuration.”
- Prefer human descriptions: “Repository authentication failed,” then expose raw error in Debug.
- Relative time is paired with exact time in a tooltip or Inspector.
- IDs show a short form with copy action; full IDs never dominate the page.
- Buttons describe outcomes: “Activate revision,” “Apply and restart,” “Revoke token.”
- Confirmations name the object and impact; avoid generic “Are you sure?” dialogs.

## 12. Component Inventory

Build or standardize these reusable components before page migration:

- `PageHeader`, `RuntimeStatusPopover`, `GlobalSearch`
- `FilterBar`, `SavedViewPicker`, `DataTable`, `RowActionMenu`
- `ObjectHeader`, `StatusBanner`, `InspectorDrawer`, `ActivityFeed`
- `AsyncActionButton`, `OperationProgress`, `ConfirmImpactDialog`
- `EmptyState`, `ErrorState`, `StaleDataNotice`, `UnsavedChangesGuard`
- `CodeViewer`, `DiffViewer`, `ArtifactViewer`, `Timeline`
- `EntityPicker`, `CapabilityGrantPreview`, `SecretField`

## 13. Delivery Plan

### Phase 1 — Foundation

- Navigation grouping, page shell, typography, status vocabulary, feedback states.
- Global search and Runtime status popover.
- Login redesign.

### Phase 2 — Core Operations

- Overview, Tasks list/detail, Sessions list/detail.
- Standard/Inspect/Debug modes and cross-object links.

### Phase 3 — Runtime Administration

- Agent profile wizard, Plugins/Marketplace, Plugin detail, Capabilities, Usage.

### Phase 4 — Identity And Knowledge

- Users, Groups, Tokens, Knowledge, Memory, Skills, Artifact preview.

### Phase 5 — Hardening

- Mobile behavior, keyboard shortcuts, accessibility audit, performance, visual regression tests.

## 14. Acceptance Criteria

- Every current Dashboard and standalone web route is represented in the new information architecture.
- An operator can reach any failed Task from Overview in one click.
- A support engineer can navigate User → Session → Task → Run → Artifact without manually copying an ID.
- Normal views contain no raw JSON, full IDs, raw prompts, or release filesystem paths by default.
- Every mutation has visible pending, success, and failure states beyond a toast.
- Filters and selected detail tabs survive refresh and can be shared by URL.
- Agent activation and plugin restart show impact before execution and effective state afterward.
- All pages have designed loading, empty, filtered-empty, stale, error, unauthorized, and not-found states.
- Desktop and mobile flows are keyboard and screen-reader operable.

