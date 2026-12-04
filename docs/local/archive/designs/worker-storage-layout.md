# Service 与 Worker 存储边界

Service 默认根目录为 `~/.luna`，调度配置和数据库直接放在 `runtime/`，不再保留 `execution/` 层。Worker 默认根目录为 `~/.luna-worker`；本机和异地部署使用同一套目录及绑定机制。

| 位置 | 负责方与内容 |
| --- | --- |
| Service `runtime/` | Service 管理 Runtime 配置、调度数据库和 Worker 注册信息 |
| Service 公共资源目录 | Service 维护 Skills、指令模板、命令及 Memory 的源数据并同步给 Worker |
| Worker `worker.json`、`worker.sqlite` | Worker 保存绑定身份、令牌、环境和执行状态 |
| Worker `agents/<agentId>/shadows/<shadowId>/` | 分身容器的 HOME。其 `runners/` 保存各会话和任务的运行目录 |
| Worker `agents/<agentId>/shadow-resources/<shadowId>/` | Worker 保存资源包、只读挂载源和执行凭据 |
| 分身资源目录下的 `environments/<envId>/executor.json` | Worker 生成的 Executor 启动配置，单文件只读挂载到容器的 `/run/luna/executor.json` |
| Worker `projects/` | Worker 配置使用的宿主机项目路径 |

Worker 从各分身目录解析 HOME 和资源挂载。宿主机的项目目录、`.ssh/` 和 `.runner-gitconfig` 均留在宿主机。

Worker 移除 Executor 时一并删除对应的 `environments/<envId>/`。从根目录旧布局升级时，排空执行后重建 Executor 容器，保留 Docker 数据卷。确认容器使用新的挂载路径后即可清理旧的根目录 `environments/`。

Worker 根目录选择顺序为 `--home`、`LUNA_WORKER_HOME`、默认 `~/.luna-worker`；兼容单独指定 `--config`，未指定根目录时可从配置文件所在目录推导。已有配置中的显式数据路径仍生效。Worker 只加载自己根目录中的 `config.yaml` 和 `.env`。项目默认路径可在绑定或初始化时通过 `LUNA_WORKER_PROJECTS_DIR` 覆盖。

本机首次运行 `luna worker bind --local --service http://127.0.0.1:8090`，可通过 `--runtime-config` 指定 Service 的 Runtime 配置。只有这次显式配对读取 Service 的管理凭据；后续启动使用 Worker 自己保存的绑定。同机配对完成后，使用 Agent 页面生成的绑定码再次执行 bind，将 Worker 分配给该 Agent。异地绑定直接使用 Dashboard 生成的一次性绑定码。Agent 所有者从该 Agent 的 Workers 页面发码时，兑换后会自动分配给这个 Agent。同一用户可以从另一个 Agent 的详情页发码，再到同一 Worker 执行 `luna worker bind`。后续绑定沿用本地配置中的 Worker 身份和凭据，每张绑定码只分配一个 Agent。Service 不扫描 Worker 文件，Worker 启动不读取 Service 目录。

Service 中的 Runner 路径元数据用于识别 Runner；实际执行路径由 Worker 的配置和上下文准备结果决定。本机产物读取使用准备结果中的实际工作目录。旧的绝对执行路径缓存在迁移时清空，由后续准备流程重建。

## 历史版本的离线目录迁移

先排空任务，停止 Service、Worker 和相关 Executor 容器（保留 Docker 数据卷），然后从仓库运行：

```bash
bun scripts/migrations/separate-worker-home.ts \
  --service-home ~/.luna \
  --worker-home ~/.luna-worker \
  --service http://127.0.0.1:8090
```

脚本拒绝覆盖已有目标目录或迁移活动任务。先备份旧 `execution/` 与 Service 配置，再移动 Runtime、Worker、`runners/` 和 `runner-home/`。公共资源复制给 Worker，Service 源文件保留；项目配置中的外部路径不变。原 Worker 身份与令牌保留，无需重新绑定。脚本更新配置及数据库中的执行路径，输出备份目录。自定义旧 Runner 布局需显式设计路径映射，脚本不会擅自迁移。

上述脚本先完成 Service/Worker 分离；接着执行下节的 runners 收敛迁移。

随后运行 `luna service start --port 8090` 和 `luna worker start`。旧容器的挂载路径已失效，后续环境准备会按新挂载配置重建容器，沿用原有数据卷。

回退前先停止新进程及容器。将 Worker 下的 `runners/`、`runner-home/` 移回 Service 原位置，移开新 `runtime/` 和 Worker 根目录，再从备份恢复 `execution/`、`config.yaml`、`.env`，最后启动旧版本。备份包含控制数据和配置；大型 Runner 树采用原样移动，不额外复制。

### 旧版 runner-home 迁移

旧版默认 `runnerLayout.home` 和 `homeSource` 都是 `<workerHome>/runner-home`，`runners` 是其中的 `runners/`。宿主机与容器使用相同绝对执行路径；一条 HOME 挂载即可暴露会话数据。Worker 控制配置和数据库仍在 HOME 外。Skills、命令和 Memory 仍单独只读挂载；外部项目路径不变。显式配置在 HOME 外的自定义 runners 保持独立挂载兼容。

排空任务并停止 Service、Worker 和 Executor 容器后运行：

```bash
bun scripts/migrations/nest-worker-runners.ts \
  --worker-home ~/.luna-worker \
  --runtime ~/.luna/runtime
```

脚本备份 Worker 配置及双方控制数据库，将外层 `runners/` 移入 `runner-home/runners/`，只接受空的目标占位目录。指令模板、SSH 和 Git 作者配置（存在时）移入新的 HOME；资源同步继续使用根目录的 Skills、命令和 Memory。脚本更新 Worker 中的会话路径并清空准备缓存；后续执行重新生成指令和动态上下文。原绑定和会话内容保留，容器在下次准备时按新挂载重建。

迁移后重启双方。回退时先停进程和容器，将 runners 及迁移清单中的 HOME 资源移回原处，再恢复备份的 `worker.json`、`worker.sqlite` 和 Runtime 数据库，启动旧版本。不要在新任务执行后直接覆盖数据库回退。

## 平台化资源包实现进度

`packages/host-runtime/src/scoped-runner-resources.ts` 定义 v2 资源包，包含 Agent、Shadow 和四个内容版本：公共资源、Agent memory、Agent tools、Shadow config。路径仅接受 `public/`、`agent/memory/`、`agent/tools/`、`shadow/config/`；组合摘要绑定 Agent/Shadow，空包也有明确版本。构造时规范排序，校验时比较来自已认证执行请求的 scope 和完整 selection，拒绝旧格式、未知字段、路径穿越、大小超限、文件/目录冲突和大小写别名。公共内容可以复用版本；私有分区摘要包含对应范围。

`ScopedResourceStore` 将包存入 Worker 控制目录 `agents/<agentId>/shadow-resources/<shadowId>/bundles/<digest>/`，其中 `manifest.json` 保存完整清单，`files/` 是待选择挂载的资源。使用独占临时目录、文件及目录 fsync、rename 发布；重复发布先验证已有内容，绝不覆盖旧版本。重启读取重新检查清单、文件字节、权限和符号链接。新旧版本保留，不在此模块自动 GC。该目录是受控下载源，不能整体挂入 Shadow HOME。

目前这两个模块已通过独立文件系统测试。Service 已接入 placement 下载授权及 invocation 快照引用；Worker service-link、容器排空切换、实际分类挂载和 GC 尚未接入。这不是已完成的多 Shadow 执行隔离；现有全局同步代码需要在 P3 调用链切换后删除，不作为新版兼容路径保留。资源生产方还须按 Agent 启用配置选择工具，禁止将明文密钥放入包；内容摘要不替代授权或秘密数据筛选。

Service 的 `AgentResourceBuilder.capture(actor, scope)` 已负责生成 v2 包：先验证用户、Agent 和 Shadow 状态，在同一数据库事务视图中读取 Agent memory、Shadow USER/SOUL 及已启用插件。无自定义人格时明确生成空 USER/SOUL 文件，不借用其他分身。公共资源只来自明确指定的平台随包 skills/templates，排除 Service 的全局生成目录和个人 filesystem skills；插件 skills/commands 只从已启用且声明 scope v2 的安装清单读取。源树拒绝符号链接、特殊文件与大小超限，生成后再次经过 v2 路径和摘要校验，公共/plugin skill 名称冲突直接失败。

Agent 工具 catalog 仅包括安装清单的工具/命令元数据和配置 revision，不复制安装级配置、Agent 配置正文或加密/明文 secret。配置变更会改变工具资源版本；实际调用仍由 Service dispatcher 校验授权并读取该 Agent 配置。`AgentDocumentStore.execution` 是内部资源读取入口，不替代外部 API 授权。生产调用链已接入 invocation 固定快照及持久引用，Worker 消费仍待接入；资源生产测试不等同于 Runner 执行验收。

### Invocation 资源固定

`buildLunaServiceRunnerEnv` 为带 Agent 模型配置的真实执行调用 `InvocationResources.pin`，完成资源持久发布和范围引用后才签发 token。首次固定从真实 invocation owner 解析 Agent/Shadow；重复调用读取已有包，不重新读取最新文档、插件配置或安装文件。已经有 Job 却缺少资源引用的 invocation 明确失败，不在恢复期间填入当前版本。

Service 新表 `runner_resource_snapshots` 记录不可变范围和 selection，`invocation_resource_snapshots` 记录每个 invocation 的唯一选择。SQL 拒绝跨范围引用、修改快照/引用和删除未结算 invocation 的引用。磁盘发布先于数据库提交，数据库失败留下的内容地址候选可在重试时校验复用。`retainedReferences` 从未结算 invocation 计算持有数，撤销、断连或单个 Job 终态不等同于 invocation 已结算；只有已有结算流程确认所有 Job 结束后才不再计入持有。当前保留所有快照及历史引用，尚未提供自动 GC。

此处已接入生产 token 签发，Runtime prepare 已传递固定 selection，Worker 下载器已校验该 selection；JobRequest、ServiceLink 和实际挂载尚未完成切换，不能把 Service 的固定证据当成容器内版本一致性的验收。

### Shadow 路径解析（协议接入前）

`apps/worker/src/shadow-layout.ts` 的 `WorkerShadowLayouts` 已实现 Worker 自己解析和持久绑定物理目录：HOME/homeSource 为 `agents/<agentId>/shadows/<shadowId>`，runners 为 HOME 下 `runners/`；控制资源及凭据根是 sibling `agents/<agentId>/shadow-resources/<shadowId>/`。不增加 `runner-home`。

`worker_shadow_layouts` 记录不可变的 Shadow→Agent/HOME/runners，`worker_shadow_context_paths` 记录不可变 context→Shadow/cwd。context cwd 只允许是所选 runners 的直接子目录。重启继续使用原映射，已有 HOME/runners/context 丢失时报 storage_missing，不静默重建空的历史执行目录。每段受控子目录均检查 symlink/目录类型及真实路径。执行环境 ID 由部署环境 ID、Agent、Shadow 和 placement generation 生成，不含 session/task，因此同 Shadow 的执行可定位同一环境。

该解析器已通过真实本地文件系统和 SQLite 测试，但已成为 DockerEnvironmentDriver 的生产布局来源。Driver 已切换 Shadow layout；完整资源排空链路仍待接通；当前不能据此声明实际容器隔离完成，也不能开放多用户运行验收。

### 准备顺序

Main、Work、Task 的真实模型执行现在先注册 invocation／固定资源／签发 token，再调用 `prepareRunnerFiles`。Main 的环境变量只构建一次并复用于后续 stream；Work 在已登记 invocation 的执行分支准备文件；Task 在真实 stream 前准备，恢复已有 Job 时不重写其上下文。mock Task 保留本地测试准备路径。

有 Runtime 的 `prepareRunnerFiles` 强制要求 invocation ID，验证活跃状态、context/runner kind 和真实业务归属，并确认持久资源包存在后才调用 Worker；每次等待重试重新检查，异步返回后再次检查，已撤销执行不继续使用返回结果。没有资源引用时直接失败。Runtime prepare 已切换到 v2 scope/selection 传输；Worker 处理器及实际挂载尚待接入。

### 按 placement 下载固定版本

Service 已接入 `GET /api/worker/resources/<digest>?agentId=…&shadowId=…&placementGeneration=…`。WorkerGateway 先验证独立 Worker bearer 绑定，再核对固定 placement 的 Worker/generation 和当前 Agent Worker 授权，之后才调用 Service 的资源读取器。只返回精确范围、仍被未结算 invocation 引用的快照；未知/其他范围/已无执行引用的摘要不返回文件。回包前再次校验 manifest 范围、内容摘要和请求 digest。

Worker 的 `WorkerResourceDownload` 通过该 HTTP 接口下载，禁止重定向，限制响应体大小，校验预期 scope/selection 后写入 ScopedResourceStore 的不可变目录。重复同步仍经过服务端权限检查；下载不会创建或改写 Shadow HOME，也不会重建容器。历史快照仍可在 Service 内审计读取，但没有执行引用时不再作为 Worker 下载资源暴露。

这条 HTTP 下载链已以临时真实 HTTP 服务和本地 Worker 文件目录验证；ServiceLink 的旧全局同步尚未替换为该下载器。后续 v2 Worker prepare 和 environment manager 必须在持有 preparation reservation 的情况下调用下载，再按 Shadow 排空切换挂载，不能把“下载完成”视为“运行生效”。旧无 scope 下载接口及全局资源 desired 通知将在 ServiceLink 切换时删除。

### 固定版本的挂载源

`materializeShadowMountSources` 从已校验的资源快照生成挂载源，位置为 `agents/<agentId>/shadow-resources/<shadowId>/mounts/v3/<digest>/`。六个分类根为 `memory/`、`config/`、`skills/`、`commands/`、`prompts/`、`tools/`；即使类别为空也创建目录。公共与 Agent 工具在 skills/commands 中合并，路径重名、大小写别名及文件/目录冲突全部拒绝。配置目录只包含该 Shadow 的人格资源，记忆来自所属 Agent。

源包和派生挂载树共用 `ImmutableResourceDirectory` 的临时目录、文件/目录 fsync、rename 发布及完整性校验；文件为 0444，执行文件为 0555，manifest 为 0400。重复使用时验证字节、模式和目录结构，损坏或符号链接直接失败，不就地修补活跃快照。新版本使用新目录，旧版本保留；文件模式本身不代替 Docker 的只读 mount。

Worker 将整个派生快照只读挂载到 `$HOME/.luna-resources/`。Claude 用 `--plugin-dir` 加载 Luna Skills。Codex 从本地 marketplace 安装同一份插件到自己的插件缓存。用户在各自的 Skills 目录安装个人 Skills。Executor 把 `.luna-resources/commands` 加入 PATH，Worker 从快照的 `prompts/` 生成 Runner 指令，指令从快照的 `config/` 和 `memory/` 读取人格和记忆。Worker 会清理之前创建的 Skills 链接。

### 分身挂载清单与共享例外

`WorkerShadowMounts.prepare` 组合 WorkerShadowLayouts 与固定版本资源，生成当前 Shadow HOME 的读写挂载及资源快照的一条只读挂载。准备嵌套目标逐段拒绝符号链接，禁止 Runner 将 .agents 等挂载点指向兄弟 HOME。该模块已接入 DockerDriver.ensure 的实际挂载参数构造。


### Worker v2 context preparation（环境切换仍在实施）

ServiceLink 已将 `/v2/context-prepare` 路由到 `ShadowPreparation`，拒绝旧 `/v1/context-prepare`；旧的全局路径渲染方法已删除。新入口严格校验协议，要求 runnerId/contextId 一致，在 SQLite `worker_shadow_preparations` 按 invocationId 固定 context、Agent/Shadow/generation/digest/input hash，再经认证下载器读取指定资源。相同 Shadow 的不同资源版本返回 `shadow_resources_pending`，同 invocation 不同输入返回冲突，同 context 的其他未释放 invocation 返回占用；不以超时推断准备占用已结束。

资源验证后通过 WorkerShadowMounts/WorkerShadowLayouts 解析 HOME/cwd，从不可变 prompts 源生成 AGENTS/CLAUDE，写入当前 context JSON（无输入时明确写空对象）。挂载目标及上下文文件拒绝 symlink/非普通文件；已有指令文件还拒绝硬链接。prepared reply 持久化，重试仍重新执行下载权限和路径/资源完整性校验，但不改写已准备的指令和上下文。Worker 回复提供 Service URL。

准备记录按 invocation 保留至 Service 结算且 Job 预约释放；EnvironmentManager 接受 Job 前核验对应准备记录。释放机制已接入，资源排空切换仍未完成，因此不能声明端到端执行就绪。ServiceLink 已删除全局 resource sync；完成 v2 握手和本地健康检查后发布 shadow-scope-v2 capability。资源依固定 Shadow 快照下载，不再使用全局 revision。远程 Worker 旧测试中的 v1 prepare/Docker 场景也须按新版链路更新后重新验收。

### DockerDriver 的 Shadow 布局接入

DockerEnvironmentDriver.prepareContext 必须接收 scope，使用 WorkerShadowLayouts 解析 cwd，调用者提供的 cwd 只作为等值断言。contextPath 仅读取 worker_shadow_context_paths，不回退旧全局路径表。

ensure 通过 mountPlan 消费当前 EnvironmentSpec 的 scope/resourceSelection，挂载 Shadow HOME 和该版本资源，Executor runnerLayout 使用相同 HOME/runners。容器标签包含 Agent、Shadow 和 placement generation，inspect 检查全部身份字段。Worker 全局 HOME、全部 agents 父目录不作为 Runner 挂载源。

项目 ID 仍可用于 Worker 路由和上下文归属。容器的可写工作文件位于分身 HOME。

文件请求按 `contextId` 路由到对应容器，调用方无需提供 Agent、Shadow 或 generation。容器挂载提供分身文件隔离，文件读写沿用容器内的路径越界检查。

### 真实 Docker 挂载验证

当前源码的 Executor 已打包进入本地测试镜像，通过真实 Worker 反向连接、授权资源下载、context 准备、Job 预约/取消/释放创建了同 Worker 上的三个分身容器（其中两个同属一个 Agent，另一个属于其他 Agent）。docker inspect 和容器内文件操作确认：各自 HOME 可写、其他分身 HOME 不存在、config 子挂载只读；同一 Shadow 增加另一个 context 后仍共用原容器，总环境数保持三个。该证据覆盖实际挂载与取消链路，不覆盖模型调用、在线资源换版或真实部署数据迁移。

真实 Docker 换版测试覆盖了旧准备引用阻止新快照、结算释放后重新准备、同一逻辑环境换容器并读取新版 SOUL。分身 HOME 中的文件在换版后仍可读，其他两个分身的容器 ID 保持一致。Runtime 将 Worker 返回的资源待切换状态交给 Runner 准备重试，直到旧引用释放或调用被取消。

## Service 数据库初始化

Service 仅支持当前初始 baseline 的新库。旧平台化数据转换及其备份、暂存、切换脚本
已删除；Worker 的目录结构与运行期资源隔离保持不变。
参见 [数据库结构](database-schema.md)。
