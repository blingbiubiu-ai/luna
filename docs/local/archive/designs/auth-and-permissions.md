# Auth And Permissions

## Identity Sources

Luna requests can be authenticated through Dashboard user sessions, CLI tokens, MCP/service tokens, or runner tokens. The runtime should resolve each request to one of:

- a canonical user.
- a runner scope.
- an internal service authority.
- an unauthenticated signed-link holder.

Channel identities are display and provider-debug records. They are not authorization subjects.

## Dashboard User Access

Dashboard uses authenticated user/session access. User identity is resolved to a canonical user and then evaluated through group membership, operation grants, and resource-specific policies.

Dashboard should not read local databases or files directly. It must use Luna Service APIs so authorization, audit, and artifact signing remain centralized.

## Listener startup safety

The public development Dashboard token is allowed only on literal loopback
listeners (`127.0.0.1` and `::1`). CLI option resolution, runtime option
resolution and HTTP server startup reject non-loopback binding when
`LUNA_DASHBOARD_TOKEN` is missing, blank or equal to the development default.
Explicitly setting the default does not bypass the guard. DNS hostnames are not
assumed to resolve to loopback. A loopback listener exposed by a reverse proxy
still requires an operator-configured unique token and HTTPS; the listener guard
cannot detect proxy exposure.

## Service Bearer Token

Service bearer token is a service operation. It should not be documented or treated as a blanket user-facing resource-access model.

Internal service callers may perform service-owned operations, but user-visible resource access should still be explainable through related user, operation grants, runner scope, or signed links.

## Runner Token

Runner tokens are scoped runtime credentials:

- Main Runner token is scoped to its session.
- Task Runner token is scoped to its task.
- Runner tokens cannot spoof arbitrary session/task ownership.
- Runner artifact access is restricted to the current runner context and its artifact allowlist.

Runner tokens should be enough for runner operations such as `luna artifacts register` and `luna artifacts materialize`, but they should not become unrestricted artifact readers.

## Operations and authorization rules

An operation is a stable dotted action identifier, such as
`workspace.knowledge.read` or `examplecli.tcc.config.get`. There is no persisted
operation definition/policy catalogue and no standalone capability management
page. Builtin operation metadata lives in code; plugin operations and dynamic
namespace ownership live in the loaded plugin registry. Input/output schemas
belong to execution contracts, never authorization rules.

`authorization_rules` stores only `id`, `subject_type`, `subject_id`,
`match_type` (`exact` or `prefix`), `target`, `effect`, `expires_at`, and
timestamps. A prefix target `examplecli.tcc` is displayed as `examplecli.tcc.*`.
It matches the prefix itself and dot-delimited descendants, not `examplecli.tcc2`.
Bare/interior wildcards are rejected. No rule expansion or foreign key to an
operation catalogue is needed. Plugin disable/removal and restart preserve rules.

Creation validates the owning namespace and subject type. Dynamic namespaces
accept future operation paths without per-action registration. Static plugin and
builtin exact targets must be known; prefixes must cover a known operation.
`system.admin` remains user-only. Knowledge HTTP/MCP actions keep their builtin
checks even though they are not plugins.

For a canonical user, collect direct rules and active-group rules within the authorized scope; ignore expired
rules and rules incompatible with the operation's subject types. Any matching
deny wins, then any matching allow, then the operation's plugin/builtin default.
Request parameters, row limits, resource identifiers, and schemas never affect
this evaluation. Resource-specific ownership and runner boundaries remain
separate checks. API writes reject legacy parameter-constraint fields.

Dashboard Users and Groups pages edit rules through a shared dialog: choose a
scope, enter/select an operation path, choose exact/prefix, allow/deny, and optional
expiry. The dialog previews the resulting target. `GET /api/operations` supplies
builtin/static suggestions and dynamic scopes; it is not a management table.
`/api/authorization-rules` and its batch endpoint persist rules.

Plugin invocation audits record `operation_id`, execution result, and
`authorization_json` containing the decision, reason, matched rule IDs and rule
snapshots. Rules remain understandable after subsequent edits/deletion.

## Database baseline

Fresh databases create scoped `authorization_rules` directly. Capability-era
storage and data conversion are not supported. The single SQL baseline retains
all authorization constraints and triggers; startup validates its Drizzle hash
before reopening a database. See [database schema](database-schema.md).
Capability-era plugin manifests are rejected at registration; packages must use
the operations contract.

## Artifact Access Policy

Artifact access combines general identity with resource-specific checks:

- Authenticated human reads require ownership of the Agent. MCP callers use the same user policy.
- Runner reads additionally require the artifact to remain in the calling Shadow and match the claimed resource or invocation artifact allowlist; an owner or related-user identity does not widen Runner access.
- Main and Work register artifacts in their session. Task registers artifacts in its task. Main processing a task result reads task artifacts through the invocation allowlist.
- A valid signed URL permits content/preview sharing until expiry. Authenticated non-Runner readers may create signed URLs.
- Deletion requires readable access and either the Agent owner or the explicit related user. Runners cannot delete or create sharing URLs.

This model keeps short-lived sharing simple while still allowing related users to recover access after a link expires.

## Signed Link

Signed artifact links are generated by Service and expire after 2 hours.

A valid signed link grants access until expiry to whoever holds the URL. After expiry:

- anonymous access fails.
- authenticated unrelated users are denied.
- authenticated related users can continue through normal artifact authorization.
- internal service callers can still perform service-owned operations.

The frontend must request links from Service. It must not compute signatures.

## Threat Model

| Caller | Without signed link | With valid signed link |
| --- | --- | --- |
| External unauthenticated user | Denied | Can read signed artifact content/preview until expiry |
| Authenticated unrelated user | Denied | Can read signed artifact content/preview until expiry |
| Admitted Agent user | Can read artifacts owned by an accessible session/task | Can read signed artifact content/preview until expiry |
| Main Runner token | Can operate only within its session scope and allowlist | Can read signed artifact content/preview until expiry |
| Task Runner token | Can operate only within its task scope and allowlist | Can read signed artifact content/preview until expiry |
| MCP user token | Same Agent and resource checks as its human actor | Can read signed artifact content/preview until expiry |

## Primary Code Paths

- `src/server/auth.ts`
- `src/server/auth/access-token-service.ts`
- `src/server/auth/token-scope.ts`
- `src/server/artifact-access-policy.ts`
- `src/server/routes/artifacts.ts`
- `src/permissions/permission-engine.ts`
- `src/server/policy/authorization-rule-store.ts`
- `src/server/policy/authorization-subject.ts`

## Session commands and trigger runtime

The current shared dispatcher, durable trigger ledger, asynchronous message
commands, handoffs and schedules are documented in
[Session command runtime](session-command-runtime.md). Runner side effects remain
Service-owned; the runner submits commands and does not call provider SDKs.

### Session command authentication

Session commands no longer use per-target `authority-id` grants. A live,
authenticated Main invocation may submit cross-session sends, handoffs, schedules
and group operations. The service validates the active actor, target and artifact
availability at acceptance and execution. Dashboard administrative endpoints still
require admin authentication; provider permissions remain enforced externally.
Session commands and schedules persist the actor and session scope used for these checks.

## Worker bindings

Worker protocol endpoints `/api/worker/*` have their own authentication before Dashboard middleware. Binding requires an unexpired one-time 256-bit code; Service consumes it transactionally and stores only the hash of the issued Worker token. The private Worker configuration stores the token. Each WebSocket is bound to that authenticated Worker; replacement connections invalidate old pending calls. Event ingestion checks Job/Worker/Executor assignment identity. Downloads require a valid binding. Pausing or resuming an assigned Worker requires Agent ownership and either ownership of the local Worker or a valid platform `system.admin` grant. Dashboard pause and resume apply to the selected Agent–Worker assignment. Runtime operator controls can drain the entire Worker for maintenance. Local automatic enrollment uses the existing private Runtime admin credential and Worker configuration; it is not an unauthenticated localhost registration endpoint.

## Agent authorization foundation (current worktree)

Authorization rules now carry an explicit platform or Agent scope. The rule store filters reads, writes, deletion and effective-grant collection by that scope; omitting it fails with `authorization_scope_required`. Platform rule creation only accepts `system.admin`. Agent rule creation rejects platform operations. Agent grants govern operations for active users, including tool calls triggered by Feishu messages. Dashboard visibility requires Agent ownership.

Groups have a required Agent owner and a unique `(agent_id, slug)` key. Granting a foreign Agent's group is rejected. Group membership creation checks the user and the group’s Agent are active. Dashboard permission-group reads require the Agent owner. Group mutations also require platform administration. Agent self-service rule routes derive scope from their authorized Agent path.

`requireAdmin` now checks an active human canonical user and evaluates `system.admin` with normal expiry and deny precedence. A Dashboard cookie alone is insufficient. The authenticated middleware supplies the policy database through server-side request context; missing context fails closed. Agent ownership does not imply platform administration.

Plugin dispatch now requires Agent/Shadow scope, Agent enablement and scoped operation grants; unaudited manifests cannot enable Agent execution. Its runtime wrappers revalidate scope/configuration/grants before side effects. Knowledge HTTP/MCP now share a boundary that requires Agent ownership for human requests and scoped business grants for Runners and use independent Agent Git roots. Runner knowledge calls derive scope from an active persisted invocation and require business grants even when the human actor owns the Agent; they never inherit owner management access. Human requests must explicitly select agentId. The `luna knowledge`, `luna workspace knowledge`, and `luna service mcp bridge --stdio` commands accept `--agent-id <id>` or `LUNA_AGENT_ID`. HTTP MCP uses `/mcp?agentId=<id>`. Runner tokens derive the Agent from their active invocation and reject a conflicting Agent selection. The local Service uses the platform schema and a fresh database. The previous local database is archived.


## Scoped session, task and artifact HTTP access

`ResourceRouteAccess` guards session and task routes. Human access requires Agent ownership. Lists require `agentId` and optionally validate `shadowId`. Runner requests remain limited to the resource claimed by their invocation. DELETE also requires Dashboard authentication.

Runner access to these HTTP resources is additionally constrained to the exact claimed session/task. A Runner carrying an owner's user ID does not receive owner-wide lists. Actual authentication middleware still verifies active invocation authority before routing. Runner tokens carry Agent and Shadow claims and are checked against the persisted invocation.

Artifact policy now receives the database and resolves the artifact's actual session/task owner. Authenticated human access requires ownership of the artifact’s Agent. MCP tokens have no global internal-service exemption. Runner own-resource and allowlist reads stay inside the Runner's Shadow. Runner registration, metadata, and preview responses use authenticated content URLs. Preview resolves nested signed links only within the source artifact’s Shadow. Preview opened without a signed URL also checks the viewer’s access to each referenced artifact. Dashboard signing no longer grants every logged-in user a URL for any artifact. Registration routes authorize the requested session/task before writing. Valid explicit signed content/preview URLs retain their existing expiry/sharing semantics.

Artifacts retain polymorphic owner fields and also persist Agent and Shadow IDs. Managed storage is partitioned by Agent and Shadow. Deletion and surviving-reference handling use the artifact's persisted scope. Dashboard and CLI resource requests supply Agent scope or derive it from the authenticated invocation.

## Agent 可用 Worker 授权

Service 的 `agent_worker_access` 按 `(agent_id,worker_id)` 保存 active/disabled、接单是否暂停和修改人/时间；Worker 注册身份仍由 Runtime 管理。`AgentWorkerAccessStore` 不给本地或全局 Worker 隐式准入，新执行只使用 active 且未暂停的绑定。暂停保留绑定、分身的位置以及已接单任务所需的文件和资源访问。Agent 被停用时该内部查询失败。

Agent 所有者可在 Dashboard 创建一次性绑定码。Runtime 保存发码用户和 Agent，在 Worker 兑换时重新验证 Agent 所有权与启用状态，并注册私有 Worker、为目标 Agent 写入授权。Worker 的凭据和所有权绑定在 `workerId` 上。再次执行 bind 时，Runtime 校验已有 Worker 凭据及其所有者与发码用户一致，再为绑定码对应的单个 Agent 写入授权。所有者可在 Dashboard 取消普通 Worker 在某个 Agent 上的分配。Runtime 配置中的 `homeWorkerId` 标识同机 Worker，其分配受服务端保护。首次通过 Runtime 管理凭据注册的同机 Worker 可用已有 Worker 凭据和目标 Agent 的绑定码建立所有权并完成分配。所有权和目标 Agent 都由服务端核对。

`/api/agents/:agentId/workers` 提供 Agent 所有者的 Worker 列表、发码、暂停或恢复接单和取消分配操作。每张绑定码必须关联一个 Agent。

`requireAdmin` 使用 `isPlatformAdministrator`：必须是活跃 human，且平台 scope 的 system.admin 有效；Agent 业务 grant 或 Runner 身份不提升为平台管理员。

空库首次启动后，候选管理员先登录 Dashboard。Service 主机运维从 `GET /api/auth/session` 取得该账号的 canonical 用户 ID，再通过 `luna service admin grant --home <Service home> --user-id <canonical user ID>` 写入平台授权。命令要求目标数据库可写、当前数据库 baseline 已就绪且目标为活跃人类。同一用户可重复执行，显式 deny 继续优先。登录与创建 Agent 均不会自动提升权限。

Runtime 准备执行时读取该 Agent 的授权集合。撤销授权本身不会取消已有 Job 或释放 placement，排空与结算仍由执行链路管理。

Dashboard 会话页通过 URL 取得 Agent ID，所有者可选择分身新建或查询会话。React Query 按 Agent 和 Shadow 区分列表缓存。会话详情同时校验 Agent 归属和所有者身份。

Dashboard 权限组列表、详情和成员列表要求显式的 `agentId`，并验证当前用户为该 Agent 的所有者。权限组修改同时要求平台管理员权限。用户详情的群组选择限于当前 Agent。

Dashboard 总览和任务页复用 Agent/Shadow 选择器。任务列表将选择传给后端的既有授权查询，列表缓存以资源类型、Agent 和 Shadow 分开。总览的会话与任务统计使用同一选择。任务详情继续按固定任务 ID 独立授权。

用户列表和详情均要求 Dashboard 会话和显式的 `agentId`，仅该 Agent 的所有者可读取。平台管理员也遵循同一范围。目录包含所有者、分身、消息参与者、关联通道身份和群组成员，详情仅返回当前 Agent 的身份、活动、群组和授权规则。删除用户和修改平台权限要求平台管理员。
