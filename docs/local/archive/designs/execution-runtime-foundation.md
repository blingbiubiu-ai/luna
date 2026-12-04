# Luna Execution Runtime

Shared execution modules are Bun workspace packages. Consumers declare
`workspace:*` dependencies and import `@luna/runner-protocol`,
`@luna/execution-store`, or `@luna/execution-transport` through their package
exports, rather than referencing package source directories. Protocol helpers
use explicit subpath exports such as `@luna/runner-protocol/reply` and
`@luna/runner-protocol/runner-assets`. The container builder installs the same
package manifests in a minimal workspace before bundling Executor entry points.

Luna Service owns an embedded Runtime scheduler. Business code calls the typed
`ExecutionRuntime` interface implemented by `Runtime`; Job submission,
credentials, file operations, cancellation, queries and event iteration use no
Service-to-Runtime HTTP or SSE connection. Runtime retains its own `runtime.sqlite`
and private credential files, separate from Service business tables.

Deployable applications live under `apps/`; shared libraries live under
`packages/`. Service, its embedded Runtime and the Service CLI remain in root
`src/` (`src/cli/server-main.ts`). `apps/cli` owns the user-facing `luna` HTTP
client and commands; `apps/executor` owns Executor and its container-side Runner.
Neither application imports Service internals or another application. CLI
utilities and HTTP helpers live in `@luna/cli-support`; shared API schemas,
artifact helpers and schedule calculations live in `@luna/service-client`.
Stream framing and provider failure types live in `@luna/runner-protocol`.

Each application declares its workspace dependencies and has independent
`build` and `typecheck` scripts. `apps/cli/dist/luna-client.js` is copied to root
`dist/` by the root build for existing deployment and npm packaging. Executor
builds `executor.js`, `job-main.js` and `job-process.js` under its own `dist/`;
the Docker builder installs only Executor and its shared packages, then copies
these bundles to `/app/agent-runner/dist`. `container/` holds image definitions,
wrapper scripts and environment setup, not application source.
Worker lives in `apps/worker` as `@luna/worker`, with its own CLI,
manifest, typecheck and build. Service remains in `src/` and does not import
Worker implementation code; Runtime communicates with it through the execution
HTTP protocol. `luna worker bind|init|start|status` owns Worker administration;
`luna service` owns Service lifecycle and Runtime administration. The client CLI
forwards these namespaces to standalone component processes, preserving stdin,
stdout, stderr, exit status and SIGINT/SIGTERM. It resolves sibling bundles first,
then installed `luna-worker` / `luna-service` executables on PATH; source checkouts
also support their source entrypoints. The old executables remain compatible.
The client bundle does not import Service or Worker implementations; installations
with only the client report a missing component for local deployment commands.
Shared host
configuration, workspace path validation and managed Git helpers live in
`@luna/host-runtime`, which depends on neither Service nor Worker. Worker depends
only on this neutral package, execution protocol/store/transport and Zod.

Run `bun run --cwd apps/worker build` to produce
`apps/worker/dist/luna-worker.js`. The root build also copies this standalone
bundle to `dist/luna-worker.js` for existing deployment scripts. The Worker
bundle can run on a separate host with Bun, Docker and its private configuration,
without Service sources or Service dependencies.

Service loads `$LUNA_HOME/runtime/runtime.json`, overridable with `sandbox.runtimeConfigFile`. The same file defines the Runtime identity and any shared project metadata.


```mermaid
flowchart LR
 subgraph ServiceProcess[Service process]
 S[Business modules] -->|ExecutionRuntime interface| R[Runtime scheduler]
 R -->|Async event iterator| S
 end
 W[Worker process] -->|Outbound authenticated WebSocket / bidirectional RPC| R
 W -->|Docker lifecycle and local Job API| E[Executor in Docker]
 E -->|Local event callback HTTP| W
 E <-->|Subprocess stdio| P[Main / Work / Task Runner]
```

Service also owns the configured Runtime callback/admin listener (default 8091).
It accepts Executor events and authenticated deployment commands; Service-facing
Job/file HTTP routes do not exist. `runtime start` is retired; start Service
instead. The standalone `luna-runtime` executable and build entry are removed;
use `luna service runtime` for initialization and administration. Before upgrading, stop the old standalone Runtime and disable its service
unit. Keep existing IDs, configuration, database and credentials. Port conflicts
fail startup with a migration instruction rather than silently attaching remotely.
The obsolete Service HTTP client, Job/file HTTP routes, SSE transport and standalone
Runtime test host have been deleted. Kernel injects the same `Runtime` object that
it starts and closes; there is no alternate production Runtime implementation.

Startup opens Runtime before business recovery and API admission. Shutdown detaches
Service observers, stops scheduling and waits for in-flight local calls and scheduler
work before closing Runtime storage. It does not cancel durable Jobs or stop their
containers. While Service is down, Runtime scheduling/event collection also stops;
Executor processes may continue, subject to available credentials and Service API
dependencies. On restart, persisted assignments and cursors reconnect to the same
execution and reconcile its current/terminal snapshot. Live output emitted during
the outage is not replayed by Executor.

## Placement and execution

Runtime persists scheduling state and assigns Jobs to a ready registered Worker, local or remote. Worker prepares the environment. Registered Workers maintain an outbound authenticated WebSocket to Service; Runtime sends Executor control operations through that connection and Worker forwards them to its local Executor. Legacy direct registration remains for existing protocol tests and administration compatibility. Executor manages Runner process trees, credentials, retries, and terminal state. On missed terminal events, Runtime queries the assigned Executor and closes the Job using its snapshot. Executor keeps only accepted Jobs and process attempts in SQLite until Runtime confirms their terminal state and releases them. Service persists invocation authority and settles the business result it receives.

Platform Runtime uses `shared` within each Shadow. One persistent container serves that Shadow’s contexts. `runtime mode drain` pauses new admission while existing Jobs settle, and `runtime mode resume` reopens admission. Runtime startup, the mode API, and the CLI reject `isolated`. The offline converter writes `shared` into the replacement Runtime configuration.

Container names use `luna-exec-shared-<16 hex characters>`. The suffix hashes the Worker ID and the Shadow environment ID so names remain stable across restarts.

## Project and context storage

Worker gives Runner subprocesses its host UID and GID. Both modes bind-mount Worker-local persistent HOME and Runner directories. Service supplies logical context/runner identifiers, role and dynamic context JSON. Worker resolves its own paths and renders instructions from synchronized templates. Service records the returned instruction fingerprint before submitting a Job; a changed fingerprint invalidates the old provider session. Executor sets `cwd` to the Worker-resolved directory. Service and Worker host paths need not match. When resolving a session or task context without a Runtime origin, Service atomically clears the old provider session ID and last run ID and records the current Runtime origin. The next invocation starts a fresh CLI session, just as after an incompatible model change. Context identity, conversation records and working files remain in place; old provider history is not resumed or migrated. This reset happens once, before preparing the invocation. Contexts already owned by another Runtime remain rejected. The Service validates the resulting Runtime origin before provisioning a Job.

Worker mounts public commands, Memory, Skills and projects below HOME. User-level software and provider configuration are persisted in each Shadow’s host HOME at `agents/<agentId>/shadows/<shadowId>/`. Session and task working files are stored in the Shadow’s `runners/` directory. See [Runner layout and mount configuration](runner-sandbox.md#files-and-tools).

Worker `projects: [{ projectId, hostPath }]` retains host-side project configuration and project IDs for routing and context affinity. The Executor mounts the Shadow HOME and selected resources. Runner working files live under the context’s `workspace/`. Existing host project files stay in place.

Executor's control credentials and SQLite ledger are root-only. Each Job's Service token is scoped and checked against its durable invocation. Executor injects the token and Service URL into that Runner's environment, which the existing CLI reads directly. A running process keeps its launch-time token. New attempts use the latest supplied credentials.

## Transport and recovery

Control endpoints use HTTP and role-specific bearer credentials. Worker and its published Executor control ports listen on loopback. The Service listener accepts Worker binding, resource downloads and authenticated WebSocket connections at `/api/worker/*`; remote bindings require HTTPS (normally terminated by a reverse proxy supporting WebSocket upgrades). Worker registration credentials are independent of Dashboard sessions and Job credentials. Service and the Runtime callback port must be reachable from the local Docker environment. Executor reports events to Worker using local HTTP POST; Worker relays them over its authenticated Service connection. Runtime provides a cursor-based async event iterator to Service. A Service restart also restarts its embedded scheduler and reattaches to the same durable Job. A container restart records unfinished Jobs as interrupted. Executor snapshots replace provisional streamed text with the provider-confirmed final answer on success, persisting it in `finalText` and `result`. Codex requires `turn.completed`; Claude uses its successful `result` event. Service reads the confirmed `finalText` after completion or reattachment, including an explicitly empty result. A succeeded snapshot without this field is a protocol failure; aggregated logs and streamed commentary are never fallback replies. Main and Work accept valid final replies into the existing message command queue before settling their invocation.

Job cancellation signals the Job's subreaper. It terminates only that process tree, including detached descendants, so concurrent Jobs can share the Worker UID. Rate-limit retry uses the same Job and an Executor-managed retry budget.

For local setup and pairing, see the [README](../../README.md#启动-luna-service).

## Execution storage and cleanup

Executor has exactly two durable tables: `executor_jobs` (request, binding, snapshot and retry state) and `executor_attempts` (attempt times, process identity and exit facts). Runtime owns the historical terminal result. After Runtime persists that result, Worker verifies the terminal state, releases the reservation and removes the Executor Job and attempts. Retrying release also retries cleanup. Runtime removes the Job credential file and marks the record outside the indexed pending queue only after release succeeds.

Executor credentials, context registrations, event batches and callback configuration live in memory. Worker supplies control credentials and instance identity in deployment configuration; it re-registers the working directory when preparing an environment. Runtime supplies invocation credentials and callback credentials. Container restart marks accepted unfinished Jobs interrupted; it never resumes their Runner processes or reuses saved credentials. A terminal snapshot remains queryable until release, including when its live event was lost. Live events use a bounded per-Job memory queue and are never replayed.

Runtime and Executor query indexed pending/active records during scheduling, rather than parsing historical Jobs on every tick. Removing a drained Shadow container releases its published port and deployment credentials; a later environment can reuse that port.

File operations use a Service → Runtime interface call followed by Runtime → Worker → Executor HTTP calls. Worker holds the environment lock through a synchronous Executor file request and a completion barrier before releasing occupancy. A lost response is not background-replayed. The barrier revokes an in-memory file lease, so a delayed request cannot execute after occupancy is released. On Worker restart, lease revocation (or a confirmed stopped container) lets Worker release abandoned file occupancy. File writes remain atomic replacements; file requests and results have no durable operation ledger.

Deleting a session or task removes its Service invocation/job payloads, resource pins and context origin in the deletion transaction. The existing deletion manifest retains only Runtime/Job identifiers until Runtime cleanup succeeds, including after Service restart or Runtime downtime. Runtime deletes event, request and result bodies, retaining only the released Job ID to reject stale resubmission. Runtime can finish releasing a persisted preparation after the settled Service invocation is deleted. The Worker still checks its reservations before releasing it. Task-owned executions retain their task ownership and original session ID when only the associated session is deleted. These are explicit deletion/release rules, not timed retention or settlement-ACK protocols.

## Local and remote Worker registration

Local pairing is explicit: `luna worker bind --local --service http://127.0.0.1:8090` reads the Service Runtime admin configuration once, registers over its authenticated local API, and persists the binding in Worker home. Service startup never scans Worker files; Worker startup never reads Service files. Deployments may run Service without a local Worker. When deployed, the configured home Worker is protected from unbinding; Dashboard pause or resume changes admission for that Agent only. Jobs already assigned to a Worker can finish. Runtime maintenance can drain the entire Worker. A local Worker still needs an explicit Agent assignment using that Agent’s binding code. Remote `luna worker bind --service https://…` consumes a ten-minute, single-use code issued from the target Agent’s Workers page and persists a distinct Worker credential in `$LUNA_WORKER_HOME/worker.json`. Worker starts its outbound connection and sends health every ten seconds. Dashboard shows connection state, readiness, desired/applied resources, capacity, projects and pause/resume controls. Disconnected or unready Workers do not receive new placements. Existing contexts normally retain affinity; idle contexts and unreserved jobs can rebuild after the bounded failure checks below.

Service publishes immutable scoped resource snapshots. Worker downloads only the snapshot authorized for its Shadow placement; the former global resource download and in-place synchronization are removed. Invocation preparation references remain until trusted Service settlement and reservation release, without a timeout-based expiry. Job selection must match the prepared snapshot and mounted environment. Executor images must still be provisioned on each host with the configured digest; resource downloads do not distribute images.

Project names are scoped by the selected Worker for reverse-connected Workers; two Workers advertising `shared` do not imply shared files. The scheduler chooses an eligible node for a new context and normally preserves that choice; recovery can explicitly replace it before execution reservation. The first release uses capacity/project readiness selection; explicit per-task Worker selection is not exposed in Dashboard.

Resource payloads currently use a bounded JSON/base64 download (128 MiB decoded), rather than incremental blob transfer. Local deployments sharing the same resource paths reuse matching content. Such shared source files retain their existing Service edit semantics; immutable per-version resource directories are intentionally not introduced. Remote consumers apply updates after draining. Intermediate events can be lost during disconnection; durable terminal snapshots reconcile results.

On Linux, Executor event callbacks use a separate authenticated callback-only listener, default Worker port + 100 (8192), configurable with `callbackHost` / `callbackPort`. It must be reachable from the local Docker network, not from the public Internet. It accepts only Executor event POSTs and rejects control operations. Worker and Executor control listeners remain loopback-only. Docker Desktop uses the existing host-gateway callback path.

### Capacity admission and queued jobs

Service Runtime persists waiting jobs in `scheduled_jobs` and retries them on
scheduler ticks. Context routing and preparation establish stable Worker
ownership without reserving execution capacity, so a full but ready Worker can
prepare a new context before its job enters the queue. Routing prefers Workers
with free capacity when possible.

Before reserving **every** unassigned job (including jobs in existing contexts),
the scheduler checks the global `maxConcurrentJobs` limit and the selected
Worker's readiness, heartbeat, drain state and `capacity`. Checks and the durable
reservation share one SQLite transaction. Worker occupancy is conservatively
counted as the maximum of reported active reservations and nonterminal jobs
already reserved by Service, covering dispatch before the next heartbeat.
A capacity shortage leaves the job `queued`, with no Worker reservation, for a
later tick; an unavailable affinity Worker is replaced only through the explicit pre-execution recovery flow below. Failed admission
does not consume global capacity or prevent other eligible queued jobs from
being considered. Already reserved jobs continue reconciliation and cancellation
without re-admission. Queued cancellation needs no free slot. Terminal jobs
release Service capacity; stale Worker occupancy may delay admission until the
next heartbeat. These rules apply to both local and remote Workers.

### Bounded delivery and context rebuilding

Runtime stores the last observed heartbeat separately from WebSocket connectivity:
a closed connection prevents admission immediately, but does not erase a recent
heartbeat. Context preparation makes at most two calls to the original Worker
(total, not two additional retries). Explicit client/authorization rejections are
not retried. Two transient failures with a heartbeat in the last 30 seconds fail
preparation with `worker_delivery_failed`. If the heartbeat has expired, Runtime
persists the new context owner before preparing a ready replacement advertising
the same project. Preparation retries and restart use that persisted owner.
Recovery of the old Worker does not move the context back. No old project files
or provider session data are copied.

The existing `runtime_prepared_contexts` table also stores the preparation input.
It supports rebuilding a job still in the Service queue, before it has a Worker
reservation. Preparing a context with an outstanding reserved job never changes
its owner. The replacement contributes its paths, environment and resource
revision. A Worker-qualified instruction fingerprint invalidates the previous
provider session through the existing Service context rebuild path. For queued
jobs, Runtime removes the old provider session ID and prefixes the supplied
prompt with an environment-reset notice; it does not invent missing history or
assume old filesystem changes exist. Original submission hashes are retained for
caller idempotency while effective dispatch hashes describe the rebuilt input.

Executor delivery reuses the same job/assignment IDs and durably counts at most
two submission attempts, including across Service restart. A failed response is
followed by a query; a reservation with sequence zero is not an accepted job.
Confirmed acceptance resumes tracking without resubmission. After two failed
sends, an unreachable or unqueryable attempt remains `reconnecting` with
`execution_state_unknown`, retaining its reservation and owner. Further recovery
is query-only (five-second backoff), not a third POST or a fresh job elsewhere.
A negative query is fenced by confirmed cancellation before reporting delivery
failure, so a late POST cannot start the abandoned attempt. This initial version
only automatically switches before execution reservation; dispatched attempts
are reconciled or failed on their original Worker. There is no execution lease
or automatic replay of uncertain external effects.

## 分身调度与会话分流

Runtime SQLite 用 `shadow_placements` 记录分身身份和首次分配，用 `shadow_context_routes` 记录每个 Runner context 当前的 Worker。现有 context 在升级时继承原分身的 Worker。新 context 先筛选 Agent 已授权、在线、就绪、协议能力满足且支持所需项目的 Worker。相同分身已有执行归属且有空位的 Worker 优先。分配时会计入尚未预约的 context 准备请求。其容量用尽时，新 context 可以分流到有空位的其他 Worker；全部满载时按现有预约流程等候。已分配的 context 继续使用自己的 Worker。

每台 Worker 为同一分身复用一套 HOME 和容器。Service 的会话记录、Agent 共享记忆和分身资源仍由 Service 管理。Worker 本地工作目录、用户安装的工具和模型会话状态随 Worker 存储。

### 离线重试

ContextPreparationManager 通过 `/v2/context-prepare` 在原 Worker 上对可重试的请求最多尝试两次。原 Worker 已不可用且 30 秒无心跳时，未预约的 context 可切换到另一台符合条件的 Worker，其他 context 保留原归属。排空、容量不足、资源等待和明确拒绝沿用各自处理。已预约或执行状态未知的 Job 继续与原 Worker 对账。仍在执行文件操作的 context 也保留原归属。

切换会使原准备缓存失效，目标 Worker 重新准备目录与固定资源快照。原 Worker 的准备记录进入清理队列。排队但尚未预约的 Job 可在目标 Worker 继续，以原请求 hash 接受 Service 幂等重试，实际执行使用更新后的请求，清除旧模型会话 ID 并加上环境重建提示。Worker 本地文件留在原节点。准备和预约检查 context 归属，资源下载验证请求 Worker 在该分身的归属及 Agent 授权。分身停用时 Runtime 清理该分身使用过的 Worker 上的执行环境。

### Job v2 的范围与资源固定

`JobRequest` 现在只接受 version=2，必填 `scope:{agentId,shadowId,placementGeneration}`、`resources:ResourceSelection` 和与 digest 一致的 resourceRevision。公共范围 schema 独立于 Job/prepare，避免协议模块循环依赖。Service RuntimeAgentTransport 从 invocation 的已固定资源和准备结果构造 Job；无准备结果、其他分身或其他快照均拒绝。

InvocationStore.createJob 再校验 Job 的业务 owner、Agent/Shadow 和持久 invocation_resource_snapshots 对应的完整 selection，缺少资源引用不能创建新 Job。Runtime 对旧版本返回 unsupported_protocol，派发前核对完整 scope/selection 与 prepared context，不只比较资源摘要。已预约 Job 按原请求恢复。离线换机仅允许在预约前重建实际执行请求，Service 仍以原请求 hash 重试。

这只是 Job 接受/持久化/派发边界的切换。EnvironmentSpec/Handle、文件维护与 Executor 容器配置的完整范围校验及挂载消费尚在实施；不得从协议测试推断端到端隔离已完成。

### Assignment 与预约范围

Assignment 和 job 类型的 Occupant 必填 ExecutionScope。Runtime 创建 Worker 预约时从已接受 Job 复制范围，收到 EnvironmentHandle 后校验 occupant 范围一致；Worker EnvironmentManager 从持久预约恢复相同 scope，不能从最新 context 缓存重新推导。SchedulerStore.bind 要求 assignment 与 Job 的 Agent/Shadow/generation 相同。

ExecutorStore.submit 同时核对 Job scope、assignment scope 和请求 hash；即使 hash 正确，跨 Shadow assignment 仍拒绝。后续 query/cancel/credentials 的既有完整 assignment 比较随之包含 scope。此处未改变环境复用键；EnvironmentSpec、maintenance 文件预约、容器配置及目录注册的范围绑定仍待完成，当前不能声明一个 Shadow 一个容器已实际生效。

### Shadow 环境账本

EnvironmentSpec 必须为 protocolVersion=2，携带 ExecutionScope 与 resourceSelection；resources 仍表示 CPU/内存/PID 限额。仅接受 shared 模式。environmentKey 由环境 namespace 与完整 ExecutionScope 生成，忽略 session/task scopeKey；配置比较保留固定资源选择。同分身的其他 generation/namespace 环境只要尚未 stopped 或仍有预约就拒绝并行创建，不能让同一个 HOME 双活。

job 和 maintenance Occupant 均携带 scope，PrepareRequest 验证其与 spec 一致；若提供 resourceRevision，也必须等于 selection.digest。EnvironmentHandle 顶层回传 scope，Runtime 检查其与 Job 一致。持久环境读取重新解析 v2 spec，不兼容旧环境记录。共享环境释放后保持存在，旧 isolated 自动回收分支已删除，显式排空/销毁仍受占用约束。

RuntimeFiles 从 `contextId` 对应的准备结果取得固定 Worker 和容器配置。Worker 使用该配置选择已有的 Shadow 环境，Executor 在容器的注册目录内执行文件操作。

### Executor 的固定范围与维护接口

DockerDriver 写出的 ExecutorDeployment 为 protocolVersion=2，包含 scope 与 resourceSelection。createExecutor 校验这些字段，将 scope 固定在控制卷的 executor_scope 表；同一卷不能重开为其他 Agent/Shadow/generation，已有任务 binding 也必须匹配。资源版本由部署配置固定，Job 提交时验证完整 selection，不能仅凭正确的 request hash 使用另一个挂载版本。

Worker 的 context 注册和 Job 预约传入环境身份，Executor 对照本容器配置验证；Runtime context 查询和 Job 提交同样检查。文件操作及 file lease 不携带 scope/generation，通过已有 context 路由并在该容器的注册目录内执行。已有完整 assignment 授权继续保护 inspect/query/cancel/credentials。文件 lease 撤销仍是同步文件操作的屏障。health 回报 scope、资源选择及 shadow-scope-v2 capability；Worker 等待就绪时核对这些值和 instanceId，不能将错误容器报告为 ready。

此链路已在 Linux Docker 中以真实 HTTP、临时控制卷和子进程回归验证，覆盖匹配 Job 接受、跨范围拒绝、错误资源拒绝、文件 lease、取消/恢复。该测试容器使用当前源码，不是完整 Service→Worker 三分身 Docker 挂载验收；准备引用释放已接入下述结算流程；Worker capability 发布及资源排空仍待完成。

### Invocation 准备引用与结算释放

ContextPreparation 和 Job occupant 必须携带 invocationId。Runtime 在请求 Worker 前持久化 runtime_preparation_intents，记录原 Worker、generation 和完整输入；断连或丢失回复不丢失释放责任。Service 提供可信的 invocation settledAt 查询；只有业务结算完成且该 invocation 无未终结 Runtime Job，调度循环才向原 Worker 请求 `/v2/context-preparations/release`。请求失败保存错误并在后续循环或重启后重试，不能仅凭单个 Job 终态提前释放。

Worker 的 ShadowPreparationStore 按 invocationId 保存准备状态。EnvironmentManager 接受 Job 前核验 invocation/context/scope/generation/资源，已释放的准备不能重新执行。释放时拒绝仍有 preparing/ready/cancelling Job 预约的 invocation；成功后保留 released 墓碑，包括尚未到达的准备请求。下载返回后、写 HOME 或 context 前再次检查引用，阻止取消期间的迟到请求写入。新 invocation 可以在旧引用释放后复用 context，重复旧释放不能影响新引用。

该释放仅管理执行准备引用，不删除资源快照，也不代表容器资源版本排空切换或文件 lease 生命周期已经完整验收。Git 凭据、Worker 项目配置与共享来源继续沿用现有机制；只实施已经明确确认的拆分。

### 资源版本切换的环境入口

EnvironmentManager 不再只处理镜像差异，也检查 resourceSelection。新版本 Job 必须有仍然有效的 invocation 准备记录；旧版本未释放准备引用会在 ShadowPreparationStore 阻止新版本准备。环境存在任何活跃 Job 或 maintenance 预约时返回 environment_mount_pending，运行容器仍有 activeJobs 时也等待。通过这些检查后才移除旧容器并保存目标 spec，后续 ensure 以新挂载重建同一逻辑环境。Docker I/O 前后重新验证准备引用，取消期间释放的 invocation 不获得新预约。maintenance 请求不能主动改变资源版本。

当前测试验证环境入口、预约和取消竞态，Docker 操作采用测试替身；尚未证明完整持久 draining 状态机、队列公平性及真实多分身版本切换。不能将该入口检查视为排空验收全部完成。

### 换版目标的持久恢复

worker_environments 的 pendingSpec 保存尚未完成的换版目标。EnvironmentStore.beginReplacement 在无活跃预约时原子记录目标并进入 draining；该状态拒绝新预约，不将未知执行当作已完成。EnvironmentManager 在 Docker I/O 前持久化此状态，确认没有活跃进程后移除旧容器，再由 finishReplacement 原子切换 spec、清空旧容器句柄并进入 stopped。下一次准备进入 creating/ready。移除失败保留旧 spec 和 pendingSpec，不伪报目标已生效。

后续 prepare 和周期 maintenance sweep 都恢复未完成的 pendingSpec，故发起换版的 invocation 被取消也不会遗留永久 draining。恢复只完成容器移除与目标记录切换，不接受已经释放的 invocation，也不自动执行业务 Job。当前 SQLite/管理器测试覆盖失败重试、管理器重建、取消及无后续 Job 的 sweep；真实 Docker 崩溃恢复和队列公平性仍需运行验收。

### 分身 Worker 分流规则

Service 的 `ShadowWorkerRoutingStore` 保存每个分身（包括本体）的自动或绑定
规则，只有 Agent 所有者可修改。绑定目标必须是该 Agent 的有效 Worker 分配；
规则不会授予 Worker 权限，也不会恢复暂停接单。Runtime 通过可信的 Service
回调取得绑定目标，请求体不能覆盖此规则。

自动模式保留按节点就绪、负载和分身亲和性选择的行为。
在新 invocation 准备阶段，若自动模式的已有 context 原 Worker 已暂停接单或
不再获准执行，则从当前获准的就绪节点中重新选择，清除旧准备缓存并重建模型
上下文。已有有效路由保留亲和性；没有获准候选时报告失败，不使用未授权节点。
此重新分流同样受 Job 预约、当前 invocation 和文件操作的空闲屏障保护。
绑定模式的新 context
只选指定节点，离线、未就绪、暂停或授权失效时拒绝执行，不自动故障转移。
已有 context 在下一次新 invocation 的准备阶段才修改 `shadow_context_routes`
中的 Worker。已保留 Job 预约、正在准备的 invocation 和文件操作不会被搬走。
切换成功清除旧准备缓存；包含 Worker ID 的 instruction fingerprint 变化会清除
provider resume ID，并由现有 Main/Task 上下文流程重建输入，不复制旧运行目录。
已有预约与不确定执行仍由原 Worker 结算。恢复自动模式不会立即搬迁已有 context，
后续新 context 和安全故障转移重新使用自动规则。

### Worker v2 握手与就绪

ServiceLink 与 WorkerGateway 的 desired 消息只包含 protocolVersion=2，不再发布全局资源 revision。Worker 完成本地项目目录/Docker 健康检查、连接已打开且协议握手完成后报告 ready，并宣告 shadow-scope-v2；握手拒绝旧格式。环境准备和文件请求受此 readiness 门控，取消、结算释放仍可处理。资源可用性由具体 Shadow 的下载、prepare 和挂载校验决定，不因另一个 Shadow 的资源变化使整个 Worker 更新资源。

删除了全局 `/api/worker/resources` 下载路由、Worker 全局 sync、worker_resource_state/worker_prepared_inputs 的运行时创建及全局 revision 校验。仅保留带摘要与 placement 范围的下载路由。真实 WebSocket 测试验证握手与健康状态、无全局下载和 v2 capability；真实 HTTP 测试验证旧路由对已认证 Worker 也返回 404。完整生产部署、旧数据库离线迁移及三分身 Docker 验收尚未完成。

### 文件操作

每个 Shadow 容器只挂载自己的私有目录及约定共享的资源。文件请求按 `contextId` 进入对应容器，文件请求与 file lease 均无需调用方提供 Agent、Shadow 或 generation。服务间沿用既有认证、路径越界检查和 lease 完成屏障。RunnerFileStore 使用 Worker 已解析的 context 路径。

Job 前的 provision 只在确认 context 和固定 Worker 路由后返回已准备的 HOME/cwd，不创建 maintenance 预约或启动容器。ShadowPreparation 已创建目录与指令；正式 Job 的环境准备负责实际容器创建、挂载和资源切换。这样避免新资源 Job 在提交前被“维护请求不能换版”阻挡。其他文件读写仍进入对应容器执行。

### 旧执行库的离线转换

Runtime 和 Worker 启动时检查各自执行库的 `platform_execution_state`。空库初始化新版记录，存量库须经离线转换。转换阶段从校验过的备份生成独立 Runtime 和 Worker 库，保留可验证的 Worker 注册和绑定，并按审阅映射写入分身 placement、context 路由及现有项目引用。Worker 的健康状态通过启动后的心跳重新建立。

旧 Job 必须已终结，Worker 环境及预约必须排空。终态 Job 转成按 Agent 和 Shadow 查询的迁移历史，并保留 Job ID 的释放记录，防止重新提交旧执行。原始执行记录仍可在备份中审阅。旧准备缓存、Executor 凭据与容器记录由新环境在首次使用时重建。

## Worker 独立镜像配置

镜像属于 Worker 的本地执行环境。Worker init 的 --image 在本机解析并保存 digest；RuntimeConfig 不保存 imageDigest，Service 初始化不访问 Docker。心跳上报 Worker 的 digest，Job 和文件准备请求使用对应 Worker 的 digest，Docker driver 校验请求与本地配置一致。不同 Worker 可以使用不同镜像。旧 Runtime 镜像字段和旧握手镜像字段不提供兼容。调度仍按 Agent 授权、context 归属、协议、项目、就绪和容量选择 Worker，不自动识别 Android 工具链需求。

Worker 的本地环境初始化与绑定分开：init 仅保存 worker.json（镜像 digest、目录、端口等），bind 仅保存 binding.json（Worker/Runtime 标识、Service 地址、凭据）。start/status 验证两份文件并组合内存 WorkerConfig。bind 不检查 Docker，也不覆盖本地配置；旧合并配置不做兼容。
