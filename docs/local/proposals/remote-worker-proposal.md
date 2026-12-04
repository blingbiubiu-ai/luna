# Worker 本机与异地部署方案

状态：方案已确认，核心流程已实现。本文保留历史设计，当前目录结构见 [Service 与 Worker 存储边界](worker-storage-layout.md)。

## 目标与现状

同时支持本机和异地 Worker。本机初始化通过私有配置自动建立绑定，无需手动绑定码；异地首次使用一次性绑定码。两种部署均由 Worker 主动注册、连接 Service。Service 发布执行资源并展示 Worker 在线状态；Worker 管理自己的 Docker、项目、工作目录和缓存。第一阶段不提供工作目录跨 Worker 自动迁移，也不依赖共享文件系统。

当前 Service 内嵌 Runtime，Runtime 只接受 homeWorkerId 和回环地址，直接控制 Executor。Service 直接写本机 Runner 目录；Worker 挂载相同绝对路径。Worker 虽已独立打包，但这不等于当前支持异地执行。

## 组件职责

| 组件 | 权威数据与职责 |
| --- | --- |
| Service | 用户、会话、任务、插件、Memory、指令模板、动态执行上下文、Artifact、绑定授权、资源版本发布、Dashboard |
| 内嵌 Runtime | Worker 状态、调度、上下文归属、Job 指派、取消、结果持久化与恢复 |
| Worker | 主动连接、资源下载校验、本地目录布局、项目绑定、Docker 生命周期、Executor 控制转发、本地资源健康 |
| Executor | 执行上下文准备、Runner 进程管理、重试、运行状态与终态快照 |
| Runner | 使用工具完成任务，读写项目与工作文件，通过 Service API 访问业务能力及上传产物 |

Worker 不加载 Service 的业务插件，不维护业务数据库。它安装 Service 发布的执行资源；插件操作及权限校验仍在 Service。

## 网络拓扑

```mermaid
flowchart LR
  D[Dashboard] --> S[Service / embedded Runtime]
  W[Remote Worker] -->|主动建立 WSS 双向连接| S
  W -->|HTTPS 下载资源包| S
  W -->|本机控制 API| E[Executor]
  E -->|本机事件回报| W
  E --> R[Runner]
  R -->|HTTPS 业务 API / Artifact| S
```

Service 提供可达的 HTTPS/WSS 地址；Worker 无需公开入站控制端口，Executor 控制端口仍仅本机可达。Worker 和容器均需能访问 Service。模型服务及业务依赖的网络访问仍由部署环境保障。

Runtime 通过逻辑 WorkerTransport 调用 prepare/submit/query/cancel/release 等明确操作，Worker 转发到自己管理的 Executor。移除 Runtime 对远端 Executor URL 的直连依赖，不提供任意 URL 代理。控制连接有 requestId、超时、连接代次、消息大小限制及背压；大文件用 HTTPS 上传下载，不放入控制消息。

本机 Worker 最终也走相同注册与传输协议，不保留另一套业务执行逻辑。

## 绑定与注册

1. 管理员在 Dashboard 创建一次性绑定凭据，限定 Service、有效期和可用次数。
2. Worker 本地执行拟议命令 `luna worker bind --service https://luna.example.com`，交互输入凭据，避免长期凭据出现在命令行历史。
3. Worker 生成并持久化安装身份；Service 原子消费绑定凭据，签发绑定到 workerId/serviceId 的独立认证凭据。第一阶段一个 Worker 安装仅绑定一个 Service。
4. Worker 建立认证连接，上报协议版本、平台、镜像能力、容量、项目描述和当前资源版本。身份来自认证结果，不信任任意上报的 workerId。
5. Service 下发期望配置和资源版本；Worker 下载、校验、初始化并回报就绪状态。完成前不可调度。
6. 重启使用已有身份重连，增加 connectionEpoch 并替换旧连接；旧连接消息不能覆盖新状态。绑定凭据不用于日常通信。

绑定表示管理员信任该 Worker 执行获授权任务并接收相关数据。Worker 凭据只访问自身资源和执行接口，不能成为 Dashboard 管理凭据。支持轮换、撤销；撤销后立即拒绝新连接与新授权，在线时请求停止执行。离线机器上已有进程无法保证立即停止，Job 凭据需有时限及服务端撤销检查。

## 目录与数据归属

Worker 独立根目录为 `~/.luna-worker`（`--home` / `LUNA_WORKER_HOME`），Service 调度状态为 `~/.luna/runtime`。沿用内部资源和 Runner 子目录名；已有显式 `runnerLayout`、`runnerAssets` 配置仍可覆盖默认位置。

```text
LUNA_WORKER_HOME/
  .runner-skills/            # Service 同步的 Skills
  .runner-bin/               # Service 同步的命令及现有 .runtime 内容
  memory/                    # Service 同步的 Memory
  runner-home/               # 容器 HOME，与宿主机使用相同路径
    .runner_prompt/          # Service 同步的指令模板
    runners/<runnerId>/      # 真实会话工作目录，随 HOME 挂载
      AGENTS.md / CLAUDE.md
      .luna/runner-context.json
      workspace/
    .ssh/                    # Worker 本地配置，存在时挂载
    .runner-gitconfig         # Git 作者配置
  # 控制文件直接位于 Worker 根目录
  worker.json
  worker.sqlite
  runner-passwd             # 按需生成
  environments/<id>/executor.json
  projects/                 # 默认项目目录，可配置外部路径
```

projects 仍指向 Worker 配置的已有宿主机项目目录，不要求移入 LUNA_WORKER_HOME。Executor `/data` 仍使用原来的 Docker 命名卷。绑定信息使用现有私有配置文件，版本及同步进度使用现有 Worker 数据库，不额外创建 identity、state、resources 或 secrets 目录。

Worker 上的目录全部由 Worker 管理；Service 仅对下表明确列出的内容提供输入。

| 现有目录/文件 | 数据来源 | Service 是否参与 |
| --- | --- | --- |
| .runner-skills/ | Service 合并内置、插件和用户 Skills，Worker 同步并只读挂载 | 发布内容 |
| .runner-bin/ | Service 从插件 containerCommands 打包，Worker 同步并只读挂载 | 发布内容 |
| memory/ | Service 管理 Markdown，Worker 同步并只读挂载 | 发布内容 |
| runner-home/.runner_prompt/ | Service 发布角色模板和公共规则，Worker 同步 | 发布静态模板 |
| runner-home/runners/<runnerId>/AGENTS.md、CLAUDE.md | Worker 使用同步的模板和本地执行路径拼装生成 | 不逐次生成或下发成品文件 |
| runner-home/runners/<runnerId>/.luna/runner-context.json | Service 在执行准备时下发动态上下文，Worker 写入 | 下发动态执行输入 |
| runner-home/runners/<runnerId>/workspace/ | Runner 产生，Worker 本地保存 | 不管理；接收显式上传的 Artifact |
| runner-home/，包括工具缓存和 Provider 会话状态 | Worker 初始化，Runner 和工具运行产生 | 不参与 |
| projects 对应的宿主机目录 | 部署者提供，Worker 校验和挂载 | 只引用项目标识，不管理内容 |
| runner-home/.ssh/ | Worker 部署者配置 | 不参与 |
| runner-home/.runner-gitconfig | Worker 根据下发的 Git 作者信息生成 | 提供非敏感作者信息 |
| Worker 根目录的配置、数据库、runner-passwd 和 environments/ 下的 executor.json | Worker 自己生成和维护 | 只通过协议交互，不管理这些文件 |
| Executor /data 命名卷 | Worker 管理卷，Executor 写入 | 不管理卷内文件 |

容器内 runner-home 按相同绝对路径挂为 HOME，内部 runners 随 HOME 暴露，不再单独挂载。显式配置在 HOME 外的自定义 runners 路径仍使用独立挂载。命令挂到 $HOME/.luna-bin 和 /app/luna-bin，Skills 挂到 $HOME/.agents/skills 与 $HOME/.claude/skills，Memory 挂到 $HOME/memory，项目挂到 $HOME/projects。不引入 /luna/home 或 /luna/runners 等新路径。

Worker 根据本地挂载配置解析容器内路径，用 .runner_prompt 中的角色模板和公共规则生成 AGENTS.md / CLAUDE.md，保留现有指纹检查和 Claude/Codex 文本适配逻辑。模板目录供 Worker 生成文件使用，无需增加容器挂载。Service 不参与本地路径插值，不要求两台机器路径相等。contextId 继续作为协议标识使用，对应的磁盘位置为 runner-home/runners/<runnerId>，不新增 contexts 目录。

Service 数据库、配置文件、插件宿主凭据、整个 HOME 不进入资源同步。模型/业务访问凭据沿用独立的 Job 级注入，不能打包进资源快照或落入日志。

## 资源同步与版本切换

Service 保留现有 Skills/bin 的合并规则和输出目录，从 .runner-skills、.runner-bin、memory、.runner_prompt 生成一致的可发布快照。发布物包含 manifest 和文件包：协议版本、资源 digest、文件路径/大小/hash/mode、兼容的镜像或执行协议版本。发布文件可复用现有 Artifact 存储机制，通过 Worker 授权的下载接口提供，不新增资源目录体系。Docker 镜像由 Worker 从镜像仓库按 digest 拉取，不混入资源包。

每次发布先完整生成并校验，再切换 Service 的 desiredRevision。插件启停/升级、用户 Skills 修改、Memory 保存、指令模板更新应触发发布；外部直接修改文件需显式发布或有可靠变更检测。注册是首次同步入口，之后连接通知新版本，重连也比较 desiredRevision。

Worker 使用现有物化流程的临时目录方式下载和校验，检查 hash、总大小及兼容性，拒绝越界路径和逃逸链接。校验完成后等待排空，再更新现有 .runner-skills、.runner-bin、memory、.runner_prompt 目录，不创建 resources/<digest>。版本号和应用进度记录在 worker.sqlite 中；临时文件只用于同步事务，结束后清理。相同版本可直接复用，下载或校验失败不改现用目录，报告 syncError。资源包不可包含失效的 Service 绝对路径。

第一阶段每个 Worker 同时只激活一个环境资源版本：下载可后台进行；激活前停止分配新 Job，等待现有 Job、文件操作和预约释放，停止使用这些目录的容器，再更新目录并重建容器。不能原地覆盖运行中的挂载目录。多个目录的更新不是一次文件系统原子事务，因此先持久化 applying 状态，全部更新和检查成功后才推进 appliedRevision 并恢复接单。中途崩溃保持不可调度，重启后重新应用完整版本；不能把混合版本当作 ready。版本纳入容器配置标识，避免仅因挂载路径未变就复用旧容器。

Job 固定 resourceRevision/imageDigest/contextRevision；Worker 接受前再次检查。更新期间未接受的 Job 可重新准备，已接受的 Job 保持原版本。下载失败的 Worker 可完成旧任务，但不接受要求新版本的任务。Worker 不维护永久的多版本目录；需要回退时，从 Service 获取目标版本，按同样的排空流程重新应用。

shared HOME 跨版本继续保留，因此第一阶段不并发运行两个资源版本；后续若需要蓝绿执行，需另外解决 HOME/provider 状态的并发与隔离。

## 上下文准备、项目与调度

Service 在执行准备时传递 contextId、contextRevision、Runner 类型、动态 context JSON、逻辑 projectRef、资源版本与 Artifact 输入引用，不传 Service 本机 cwd。Worker 解析现有 Runner 标识与目录映射，准备 runners/<runnerId>，选择已同步的角色模板并填入本地执行路径，生成 AGENTS.md / CLAUDE.md；同时将动态上下文写入 .luna/runner-context.json。两类文件在 Agent 启动前准备完成，在没有该上下文运行任务时更新，内容未变则跳过写入，重复准备不会清空 workspace。

runner-context.json 不是注册时同步的公共资源。现有 Main/Work 在执行准备时写入，Task 在准备新执行时写入；恢复已有活跃 Job 的 Task 分支跳过写入。远程方案保持这个时机：首次准备创建文件，后续准备按内容变化更新；重连恢复已接受的 Job 不覆盖其执行上下文。

指令拼装函数当前只依赖角色类型、角色模板、runtime-confidentiality.md、HOME、Runner 根目录和用于跳过重复写入的旧指纹，不读取用户消息、历史记录或业务数据库。迁到 Worker 时显式传入本地布局与已同步模板位置，不能继续导入 Service 的全局 config 或回退读取 Service 源码模板。动态上下文和本轮 prompt 仍由 Service 单独提供，不混入静态指令生成。

保留指纹变化的会话失效语义：Worker 准备结果返回实际生成的 instructionFingerprint，Service 在提交新 Job 前调用现有 syncInstructionFingerprint 更新记录；指纹变化时清空旧 provider runner_session_id，重新构造需要依赖“新会话”标志的执行输入。旧指纹只是生成优化，可以在 Worker 按本地文件比较后重新计算，不是必须从 Service 获取的模板数据。恢复已有活跃 Job 不重新生成或切换其指令版本。

Runtime 持久化 contextId → workerId 归属；同一上下文第一阶段串行执行，保留 Provider 会话和本地文件。同一 Worker 上多个上下文仍可并发，共享项目的写入冲突不因远程化自动解决。

Worker 以本地配置管理 projects，注册时只报告标识、名称、可用性和能力。第一阶段保持当前单一项目根目录映射，使用 (workerId, projectId) 标识，避免多台机器都叫 shared 时发生冲突。不因为项目名称相同就认为文件相同。

Dashboard 创建任务或选择执行环境时可指定 Worker / 项目；未指定的全新上下文按在线、就绪、项目能力、版本、容量和管理员策略筛选，再由 Runtime 分配。已有上下文通常回到归属 Worker。当前简单恢复版本允许空闲上下文和未预约 Job 在旧 Worker 两次准备请求失败且 30 秒无心跳后，切换到项目匹配的新 Worker 并重建上下文；不迁移旧文件。已有预约或接单状态未知时保持原归属，不自动重跑。

当前 homeWorkerId 单 Worker 限制和全局 projectId → Worker 路由需要改造。Worker 重装丢失目录但身份仍在时，上报 context_missing，不能默默重新创建目录后继续旧 Provider 会话。

## 产物与插件跨机器语义

复用现有 `luna artifacts register/materialize` 上传下载协议。Runner 必须将用户可见文件上传后返回 artifact:id，Service 不读取远端宿主路径。现有 Service 端路径产物兜底需要改为由执行端上传，或明确返回未上传错误；不能继续按 Service 本机路径猜测。

插件 bin 可能是调用 Service 的代理，也可能在 Worker 执行本地工具。同步脚本不代表迁移命令执行地点：Service 代理操作仍只能看 Service 文件系统。涉及本地项目输入的操作应在 Worker 执行，或把输入上传为 Artifact 后调用 Service；需逐一审计现有命令。平台相关运行文件需声明支持的容器平台/镜像依赖，不允许把宿主机二进制盲目复制到另一架构。

## 心跳、离线与恢复

建议心跳每 10 秒一次，Service 以接收时间计算存活；连续 30 秒无有效心跳标记离线（参数可配置）。连接断开立即标记 disconnected 并停止新分配，不等超时才停止调度。

心跳报告容量、占用、镜像/资源版本、Docker 健康、磁盘及项目可用性；不承载原始凭据或完整文件。状态分维度保存：

- binding: active / revoked。
- connection: connected / disconnected / offline。
- readiness: syncing / ready / degraded。
- admission: accepting / draining / disabled。

断线不等于 Job 失败。已接受 Job 默认继续执行，但依赖 Service API 的调用可能失败。Runtime 标记失联/结果待确认，保持归属和预约，不在另一台机器重复执行。重连时对账 Job 与 Executor 终态快照；同一 jobId 重发必须幂等，提交响应丢失先查询，不能分配一个新 Job 掩盖不确定性。

终态只有在 Runtime 持久化后才确认并清理 Executor 记录；中间输出第一阶段允许断线丢失并显示缺口，不承诺完整重放。取消在失联时显示 cancel_pending，重连后执行；已成功结束则返回真实终态，不能显示为已成功取消。

协议保留 operationId、jobId、attemptId、connectionEpoch/指派代次，阻止过期连接和指派消息推进状态。Job 去重依赖持久化执行记录；文件准备依赖版本检查和幂等原子写入，不给所有文件操作增加无限重放语义。

## Dashboard

Worker 列表显示名称、在线状态、最近心跳、就绪状态、是否接单、运行/容量、当前与期望资源版本、同步错误和项目摘要。详情显示版本、Docker/磁盘健康、任务列表和最近连接错误。

操作包括生成绑定凭据、查看绑定命令、修改名称/标签、暂停接单、恢复接单、重试同步、撤销绑定。暂停接单不等于终止运行任务；撤销绑定不等于删除本机项目或 workspace。

“在线”只说明连接有效；只有连接有效、未撤销、允许接单、资源/镜像匹配、项目健康且容量充足，才可调度。详情区分同步失败、版本不兼容、项目缺失和 Worker 失联。

Service 重启后先将连接状态置为未知/断开，等待重连，不能沿用落盘 ready 状态立即接单。离线 Worker 仍保留在列表。删除记录前必须处理已有上下文和 Job 引用。

## 实施顺序与验收

1. 抽离 WorkerTransport，去掉 Runtime 直连 Executor；实现绑定、认证连接、心跳及 Dashboard 列表。
2. 实现资源发布、下载校验、desired/applied 版本及排空激活；本机 Worker 先跑通同一协议。
3. 将 Runner 上下文创建从 Service 本地文件操作改成远程准备；复用现有目录及挂载配置，解除 Service/Worker 路径相等约束，调整项目路由、产物兜底和依赖宿主路径的插件操作。
4. 完成多 Worker 调度、上下文归属、断线恢复、取消和重启对账；再启用远端任务执行。

验收必须使用两台无共享磁盘、目录前缀不同的机器，验证 Worker 无入站开放端口也能绑定和执行；覆盖首次同步、同步失败、执行中更新资源、提交应答丢失、断线取消、Service/Worker/容器重启、凭据撤销、项目不可用及 Artifact 预览。最终按仓库要求执行测试/typecheck/build，重启 8090 的真实 Service 并在登录 Dashboard 后验证状态与操作。

实施时同步更新 execution-runtime-foundation.md、runner-sandbox.md、artifacts.md、auth-and-permissions.md、dashboard.md 和部署文档，明确替换同机路径与回环控制假设。本文本次只新增提案，不将尚未实现的行为写成 current-state 文档。

## 本次实现与验证

已实现本机显式绑定（bind --local）、异地一次性绑定码、Worker 主动 WebSocket 连接、心跳和 Dashboard 列表、暂停/恢复/撤销、资源包同步、Worker 本地指令生成与指纹回传、动态上下文准备、Worker 转发 Executor 控制/事件、多 Worker 容量选择和上下文归属。沿用现有目录。既有环境在无预约和活跃进程时可替换为配置的新镜像。

当前资源通过有大小上限的 JSON/base64 包分发；版本和应用进度保存在已有 SQLite 中。镜像需部署者预先准备，不自动拉取。Dashboard 暂未提供按任务显式选择 Worker、标签管理或手动资源重试；同步失败自动重试。凭据支持撤销，未提供独立轮换 UI。共享源目录的本机部署复用现有内容，源文件仍遵循现有 Service 编辑行为，不声称具有异地快照更新的不可变性。

验证包括 Runtime 回归测试、绑定/资源/指令专项测试、独立 Service/Worker 目录与真实 Docker 下的任务接收及取消、类型检查、构建，以及重启真实 8090 服务后的本机自动注册、容器准备和登录 Dashboard 的暂停/恢复操作。异地协议在本机独立目录和进程中验证，尚未使用第二台物理机器或真实公网 TLS 代理实测。


### 已实现的简单故障恢复

旧 Worker 总共尝试两次准备请求；最近 30 秒仍有心跳则本次失败，心跳超时才为尚未预约的执行选择新 Worker。准备结果确认后更新归属，指纹包含 Worker 身份以清除旧 provider session；排队中的输入会附加环境重置说明，不假定旧文件仍然存在。
Executor 接单继续使用原 jobId / assignmentId，发送次数持久化，最多两次。回执丢失先查询，确认接单就继续跟踪；两次失败且查询不可达时记录 execution_state_unknown，之后只查询、不重投。查询未接单还需取消确认阻挡迟到投递，才能按投递失败结束。已预约的执行不跨 Worker 重跑，本版本不引入租约。
