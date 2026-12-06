# 账号级资源与独立模型网关实施计划

日期：2026-11-28（Asia/Singapore）。基于 `main` 的 `0ec2c521`。

状态：阶段 A 与阶段 0 已实施（分支 `worktree-account-resources`）。验证结果与未验证项见第 9 节。
托管容器计划（[2026-11-28-hosted-containers.md](2026-11-28-hosted-containers.md)）尚未开始。

本文包含两个连续的阶段：

- **阶段 A**：插件、Worker、模型配置的归属从 Agent 改为账号。
- **阶段 0**：模型插件（当前是 TRAE）从 Worker 搬到独立的模型网关进程，解除“只能跑在存账号的
  那台 Worker”的限制，Service 重启不中断模型调用，并去掉并发 429。

托管容器（阶段 1 到 5）依赖这两个阶段的结果，单独成文。

## 1. 目标

1. 用户在账号下维护一份自己的插件开关与配置、Worker、模型配置，名下所有 Agent 共用。
2. 模型插件登录一次，名下所有 Agent 的所有 Shadow 都能用，任务跑在哪台 Worker 都行。
3. 多个 Shadow 同时调用模型时，Luna 自己不再返回 429。
4. Service 更新、重启不中断进行中的模型调用。
5. 每个用户用自己登录的 TRAE 账号和配额。

## 2. 已确认的决定

| 决定 | 来源 |
| --- | --- |
| 插件、Worker、模型配置改为账号级，不绑定 Agent | 用户确认 |
| 同一账号下所有 Agent 的插件开关和配置完全一致，不留按 Agent 的例外 | 用户确认 |
| 一次性线下迁移，代码不保留旧逻辑 | 用户确认 |
| 模型插件运行在独立的模型网关进程里，部署在 Service 所在机器，不受 Service 重启影响 | 用户确认 |
| 每个用户使用自己登录的 TRAE 账号，配额算在 Agent 所有者账号上 | 用户确认 |
| Luna 自己的“每个 Agent 同时一个模型请求”限制必须去掉 | 用户确认 |

仍按 Agent 或 Shadow 的部分不变：Agent 当前启用哪个模型配置、Shadow 固定哪个模型配置、
Shadow 指定哪台 Worker、Shadow 的 root 开关、插件操作的授权规则、用户、群组、记忆、渠道。

## 3. 已核对的现状

| 资源 | 现状 | 位置 |
| --- | --- | --- |
| 模型配置 | `agent_profiles.agent_id` 必填；每个 Agent 一个启用指针；Shadow 可固定同 Agent 的某个修订 | `src/data/schema/agent-profiles.ts`、`src/agent-config/agent-profile-store.ts`、`src/agents/shadow-model-selection-store.ts` |
| 插件 | 安装是平台级；启用、配置、密钥按 `(agent_id, plugin_id)` 存，密钥密文绑定了 Agent | `src/data/schema/agent-plugin-configs.ts`、`src/plugins/agent-plugin-store.ts:85` |
| Worker | 归属记在 Runtime 库的 `worker_owners`；可用性按 Agent 记在 `agent_worker_access`，用 Agent 的绑定码逐个分配 | `src/runtime/worker-gateway.ts:72-160`、`src/agents/agent-worker-access-store.ts` |
| 调度准入 | Service 通过回调告诉 Runtime 某个 Shadow 允许哪些 Worker、绑定哪台 | `src/kernel/kernel.ts:522-540` |
| 模型插件 | 账号密文、插件子进程、登录、临时 Key、流式代发都在 Worker；任务被钉在存账号的那台 Worker | `apps/worker/src/model-providers/`、`src/runtime/context-preparation.ts:138`、`:152-161`、`src/runtime/scheduler.ts:70`、`:141`、`:172` |
| 模型请求与 Service 连接 | Worker 的模型端口要求 Service 连接在线，Service 重启会掐断进行中的流 | `apps/worker/src/service.ts:38`、`apps/worker/src/model-providers/manager.ts:134`、`:177` |
| 并发 429 | Luna 核心的限制，不是 TRAE 适配器的限制 | `apps/worker/src/model-providers/manager.ts:157`；适配器见 `luna-plugins/plugins/trae-provider/src/adapter.ts` |

未核对：HostA 线上数据（本机没有 Kerberos 票据，见第 8 节）。

## 4. 阶段 A：账号级资源

### 4.1 数据

| 表 | 变化 |
| --- | --- |
| `agent_profiles` | `agent_id` 改为 `account_id`（引用 `accounts`）；唯一约束改为 `(account_id, agent_type, name)`。表名不改，这里的 agent 指 Claude/Codex 类型 |
| `agent_profile_revisions`、`agent_profile_secrets` | 不变。密钥密文绑定的是配置 ID 和修订 ID，不含 Agent，无需重新加密 |
| `active_agent_config` | 仍是每个 Agent 一行。去掉指向 `agent_profiles(agent_id,id)` 的外键，写入时校验配置属于 Agent 所有者 |
| `shadow_model_selections` | 行不变。同样去掉含 `agent_id` 的配置外键，写入时校验 |
| `agent_plugin_configs` | 改为 `account_plugin_configs`，主键 `(account_id, plugin_id)`；密钥绑定改为账号 |
| `agent_worker_access` | 删除。新增 `account_workers(account_id, worker_id, paused, updated_by_account_id, updated_at)`，主键 `(account_id, worker_id)` |
| `shadow_worker_routing` | 行不变。去掉指向 `agent_worker_access` 的外键，写入时校验 Worker 属于 Agent 所有者 |
| Runtime 库 `worker_bind_targets` | 去掉 `agent_id` 列，绑定码只对应账号 |

规则：

- 同机 Worker（`homeWorkerId`）仍只给平台管理员使用，判断逻辑沿用 `canUse`。
- Worker 的暂停从“按 Agent”改为“按账号下的 Worker”。
- 删除模型配置前，检查该账号名下所有 Agent 的启用指针、Shadow 固定选择和未结算的调用。
- 账号删除沿用现有规则（先删名下 Agent），并清掉账号级的三类数据。

### 4.2 迁移（一次性，线下执行）

新增 `src/data/drizzle/0018_account_resources.sql`，在停机状态下随新版本启动执行一次：

1. 模型配置：`account_id` 取原 Agent 的所有者。同账号下类型和名称重复的，名称后追加
   「（原 Agent 名）」。
2. 插件配置：每个（账号，插件）保留一行。多个 Agent 都有配置时，取已启用且更新时间最新的一行。
3. Worker：由 `agent_worker_access` 中状态为 active 的行按（所有者账号，Worker）去重生成；
   该账号下所有分配都处于暂停时才记为暂停。
4. 重建去掉外键的三张表，删除旧表。

SQL 做不了的两件事：

- **插件密钥**：密文绑定了 Agent，换绑需要主密钥。默认做法是迁移时清空插件密钥，升级后由
  所有者重新填写；迁移前先列出线上有密钥的插件。如果线上条数多，改为加一个离线重加密脚本
  （做法与 `src/cli/commands/import-config.ts` 相同）。由第 8 节的线上数据决定。
- **Runtime 库**：`worker_bind_targets` 是代码内建表，绑定码十分钟过期。升级手册里加一步：
  停机后删除该表，新版本启动时按新结构重建。

`src/cli/commands/import-config.ts` 同步改为写入账号级的表。

### 4.3 Service

| 模块 | 改动 |
| --- | --- |
| `src/agent-config/agent-profile-store.ts` | 构造参数从 Agent 改为账号；列表、创建、修订、删除按账号 |
| `src/agent-config/active-agent-config-service.ts` | 启用、解析、固定引用的归属校验从“配置属于该 Agent”改为“配置属于该 Agent 的所有者” |
| `src/agents/shadow-model-selection-store.ts`、`src/runners/invocation-store.ts:40` | 同上 |
| `src/plugins/agent-plugin-store.ts` | 改为按账号读写；调度和资源快照仍传 Agent，由存储层换算成所有者（`src/plugins/dispatcher.ts:104-182`、`src/runners/agent-resource-builder.ts:27`） |
| `src/agents/agent-worker-access-store.ts` | 改为账号级的 Worker 存储；`allowed(agentId)` 返回所有者名下未暂停的 Worker |
| `src/agents/shadow-worker-routing-store.ts` | 指定 Worker 时校验其属于所有者 |
| `src/runtime/worker-gateway.ts` | 绑定码和绑定目标只含账号；绑定后回调写 `account_workers` |
| `src/kernel/kernel.ts:522-540` | 两个回调改用上面的账号级存储 |

接口：

| 现在 | 改后 |
| --- | --- |
| `/api/agent-config/*?agentId=`（全部要求 Agent） | 配置库的列表、创建、修订、测试、删除不再要求 Agent；`status` 和 `activate` 仍带 Agent |
| `/api/agents/:agentId/plugins[/:pluginId]` | `/api/account/plugins[/:pluginId]` |
| `/api/agents/:agentId/workers`、`/binding-code`、`/:workerId`、`/upgrade`、`/drain`、`/resume` | `/api/account/workers` 下的同名接口 |
| `/api/agents/:agentId/shadows/:shadowId/worker-routing`、模型选择 | 不变 |
| `/api/agents/:agentId/containers` | 路径不变，内部改用账号级 Worker 列表 |

插件自身代码不用改：调用时仍带 Agent 和 Shadow，拿到的配置和密钥改为取自所有者账号。

阶段 A 期间模型插件仍在 Worker 上运行，只做让它继续工作的最小适配，阶段 0 再整体搬迁。

### 4.4 Dashboard

- 新增账号级菜单「我的资源」，包含三个页面：模型配置、插件、Worker。内容来自现有的
  `apps/dashboard/src/app/settings/agent-config-dashboard.tsx`、
  `apps/dashboard/src/app/plugins/agent-plugins.tsx`、
  `apps/dashboard/src/app/settings/workers.tsx`、
  `apps/dashboard/src/components/bind-worker-dialog.tsx`。
- Agent 设置里原来的模型配置页（`settings/agents.tsx`）只保留“当前启用哪个配置”，从账号的
  配置库里选。
- Agent 下的插件页和 Worker 页移除。Shadow 的 Worker 路由和模型选择保持原位。
- 平台管理员的「插件管理」（安装与版本）不变。

实施时的调整（2026-11-28，用户确认）：

- 三个页面放在最左侧导航栏，与 Agents 同级：模型（`/account/models`）、插件
  （`/account/plugins`）、Workers（`/account/workers`）。Agent 侧边栏去掉这三项，原地址跳转到
  账号页面。
- 模型页的默认模型、插件页的 Worker 模型登录仍按 Agent，页面上有 Agent 选择器（多于一个 Agent
  时显示）；阶段 0 后插件页的选择器去掉。
- 平台级功能拆成独立的「平台管理」后台，只对平台管理员显示，带自己的菜单：插件管理、账号管理、
  平台设置。导航栏上原来的平台插件按钮和用户菜单里的「设置」去掉。

### 4.5 完成条件

1. 相关测试、`bun run typecheck`、`bun run build` 通过。受影响的现有测试约 15 个文件
   （`tests/runtime/` 下 agent-profile、plugin、worker-access、shadow-placements、
   shadow-worker-routing、operation-dispatcher、agent-resource-builder 等）。
2. 迁移测试：用含两个 Agent、重名配置、同一插件两份配置的旧库跑 0014，核对结果符合 4.2。
3. 停掉 8090 上的旧 Service，用当前构建重启，`lsof -nP -iTCP:8090 -sTCP:LISTEN` 确认监听。
4. 浏览器登录真实 Dashboard：同一账号建两个 Agent，确认两者看到同一套 Worker、插件和模型
   配置库；在账号页绑定一台 Worker 后两个 Agent 都可用；各跑通一个真实任务。
5. 列表类页面至少滚动一次再截图取证。

## 5. 阶段 0：独立模型网关

### 5.1 结构

```text
模型请求
  容器里的 Codex
    → 模型网关（独立进程，部署在 Service 所在机器；校验任务的临时 Key、转发流）
    → 网关拉起的插件子进程（每个登录一个）
    → TRAE

管理请求（只走本机回环）
  浏览器 → Service（接口和登录回调地址不变）→ 网关管理端口 → 插件子进程
  Service → 网关管理端口：发 Key、续期、作废、启动后对账
```

- Service 不在模型请求的路径上，Service 更新、重启不中断模型调用。
- 仍会中断的情况：网关自身更新、插件版本升级。Service 重启的几秒里，任务中依赖 Service 的
  动作（发消息、读写记忆等）仍会失败或重试，这与现状一致。
- 网关主进程不执行插件代码。子进程崩溃只影响当前这一次请求，下次请求重新拉起。
- 子进程没有 CPU 和内存上限，v1 不做限制，写进设计文档。

### 5.2 进程、数据与端口

| 项 | 内容 |
| --- | --- |
| 代码 | 新应用 `apps/model-gateway`（`@luna/model-gateway`），独立 manifest、typecheck、build，产物 `dist/luna-model-gateway.js`。只依赖公共包，不引用 Service 或 Worker 内部代码 |
| 运行 | 独立 systemd 单元 `deploy/systemd/luna-model-gateway.service`。Service 更新时不重启它 |
| 数据 | `$LUNA_HOME/model-gateway/` 下：独立 SQLite（账号密文、修订、导入幂等、Key 记录）、0600 主密钥、各子进程的私有 HOME。不并入 Service 业务库 |
| 插件发布物 | 直接读同机 Service 已安装的发布物目录，按摘要校验后加载；Service 不再向任何地方传插件包 |
| 模型端口 | 容器访问用，只认任务的临时 Key。路由带固定前缀（`/model/v1/models`、`/model/v1/responses`），便于反向代理按路径转发 |
| 管理端口 | 只监听 `127.0.0.1`，只认 Service 的管理凭据。凭据由网关首次启动时生成到 0600 文件，Service 读取同一文件 |

端口默认值在实现时定，避开现有的 8090、8091、8092、8192 和 41000–41100。

### 5.3 搬迁与删除

从 Worker 搬到网关，改为按账号区分：

| 来源 | 说明 |
| --- | --- |
| `apps/worker/src/model-providers/accounts.ts` | 账号密文、修订、导入幂等。沿用现有表结构和独立主密钥，只把 Agent 列换成账号 |
| `apps/worker/src/model-providers/process.ts` | 插件子进程，原样搬 |
| `apps/worker/src/model-providers/logins.ts` | 登录流程，原样搬。浏览器回调仍先到 Service，再经管理端口转给网关 |
| `apps/worker/src/model-providers/manager.ts` | Key 的发放与校验、模型接口转发；去掉对 Worker 预约状态和 Service 连接的依赖，改由 5.4 的 Key 同步决定有效性 |

删除：

- Worker 的模型端口及配置（`modelPort`、`modelHost`）、`/v1/model-providers/*` 管理接口、
  `release.ts`、`test.ts`。
- `executor-proxy.ts` 里拦截任务凭据注入 Key 的分支；通用的转发部分保留并移出该目录。
- 协议里的 `JobRequest.input.modelProvider`、`Credentials.modelProvider`、准备请求里的
  `modelProvider`（`packages/runner-protocol/src/job.ts:33`、`:67`、`preparation.ts:10`）。
- 调度里所有钉 Worker 的判断（第 3 节列出的五处）和 `worker-model-provider-v1` 能力检查。
- 模型引用里的 `workerId`；模型配置页的 Worker 选择。
- `src/model-providers/service.ts` 里经 Worker 长连接转发的部分，改为调网关管理端口；接口里选
  Worker 的参数去掉。

### 5.4 Key 与账号

1. **绑定**：每个任务一把临时 Key，绑定 Agent 所有者账号、登录修订、模型、任务和到期时间。
   用哪个 TRAE 账号由 Key 决定，请求里改不了；请求体的模型必须与 Key 绑定的一致。没有兜底
   账号，没登录的用户用不了插件模型。
2. **发放**：Service 下发任务凭据时（`src/runners/runtime-agent-transport.ts:151-160`）先请网关
   发 Key，再把 `CODEX_PROVIDER_MODE=gateway`、网关地址、Key 和 `CODEX_WEB_SEARCH_MODE=disabled`
   写进凭据。Worker 原样转交，不再改写。
3. **续期**：Service 续期任务凭据时同步延长同一把 Key 的到期时间。
4. **作废**：任务进入终态时 Service 通知作废；通知失败持久化后重试。Service 启动后向网关取
   未作废的 Key 列表，把已结束任务的 Key 作废。
5. **Service 不在线时**：网关按 Key 自己的到期时间判断，进行中的任务照常调用模型。
6. **配额归属**：消耗的是 Agent 所有者登录的那个 TRAE 账号。多个 Agent、多个 Shadow 共用这一次
   登录和它的配额。
7. **网关不在线时**：使用插件模型的任务在下发凭据这一步失败，报明确的错误码；Service 其他功能
   和使用普通模型配置的任务不受影响。

### 5.5 网络

每台 Worker 的配置新增 `modelGatewayUrl`：它的容器访问网关模型端口用的地址。Worker 在准备任务时
随回报一起交给 Service，做法与现有的 Service 地址相同（`apps/worker/src/shadow-preparation.ts:40`）。

| Worker 位置 | 路径 | 配置 |
| --- | --- | --- |
| 与 Service 同机（HostA 本地 Worker、本地开发） | 容器 → `host.docker.internal:模型端口` | 默认推出，不用配 |
| 远程，标准 HTTPS 部署 | 容器 → 反向代理（443）按 `/model/` 前缀 → 网关模型端口 | 反向代理加一条转发规则；Worker 填地址 |
| 远程，HostB 这种 relay | 容器 → HostB 本机 relay 新入口 → 双向 TLS → HostA → 网关模型端口 | 两端 relay 各加一路；Worker 填地址 |

远程 Worker 没配地址时，其上使用插件模型的任务报明确的错误，不静默回落。

不变的通路：浏览器 → Service、Worker → Service 长连接、容器 → Service（`luna` 命令行）、
Executor 回调、Runtime 端口 8091。Service 不新开对外端口，也不直接连 TRAE。

### 5.6 其他新写

1. **并发**：删除“每个 Agent 同时一个请求”的限制，并发请求直接放行。
2. **空闲回收**：子进程 30 分钟没有请求就退出，下次请求再拉起。
3. **迁移** `0015_model_gateway.sql`：删除 Service 业务库里的 `agent_model_provider_accounts`，
   账号摘要改为经管理端口向网关读取。已有登录无法迁移（密文用各 Worker 的本地密钥加密），
   需要重新登录；引用旧登录的模型配置在重新登录并重新选择模型之前不可用，执行时给出明确报错。
4. **连接测试**：改用普通模型配置的测试器
   （`src/agent-config/agent-profile-connection-tester.ts`），请网关发一把只在测试期间有效的 Key。
   该测试器要求 Service 所在机器有 Docker 和 Runner 镜像，插件模型沿用同一前提。
5. **管理命令**：`luna service gateway start|stop|status`，与 `luna service` 的现有形式一致。

实现时要确认的细节：

- 网关模型端口对流式响应关闭空闲超时，并实测长时间无输出的推理不被切断。
- 请求体上限沿用 Worker 模型端口的 16 MiB。

### 5.7 Dashboard

`apps/dashboard/src/app/plugins/worker-models.tsx` 去掉 Worker 选择，登录、账号状态、模型目录
挂在账号级的插件页和模型配置页下。“从 Provider 添加”不再绑定 Worker。网关不在线时页面显示
明确状态。

### 5.8 完成条件

1. 测试、typecheck、build 通过；`tests/runtime/model-profile-integration.test.ts` 和
   `tests/runtime/worker-model-providers.test.ts` 按新结构重写，覆盖 Key 绑定、续期、作废、
   对账、Service 不在线时 Key 仍有效。
2. 本地启动网关和当前构建的 Service，确认 8090 和网关两个端口都在监听。
3. 本地登录一次 TRAE 账号。同一账号的两个 Agent、分别在两台 Worker 上的 Shadow，各跑通一个
   真实任务。
4. 任务结束后用旧 Key 请求模型端口，确认被拒绝。
5. 两个不同账号各自登录，确认各自任务的请求落在各自的 TRAE 账号上（以账号摘要和上游返回的
   用量核对）。
6. 并发实测：同一登录同时跑 3 个真实请求，记录 TRAE 上游的表现。
   - 上游不限：结束。
   - 上游限流：在网关处、返回任何内容之前等待并重发；持续超过 5 分钟才报错。这一项只在实测
     确认上游限流后才实现。
7. 重启实测：任务运行中重启 Service，模型流不中断、任务正常完成；Service 起来后对账正确。
8. 网关停止时，插件模型任务报明确错误，普通模型任务正常；网关重启后新任务恢复。
9. 远程 Worker 实测：HostB 的 relay 加路由后，容器经 relay 访问网关，长时间流式响应稳定。

## 6. 文档

同一次变更内更新 `docs/designs/`：

- `agent-configuration.md`、`plugins-and-marketplace.md`、`accounts-and-agent-users.md`、
  `database-schema.md`、`dashboard.md`：归属改为账号。
- `execution-runtime-foundation.md`、`worker-storage-layout.md`：Worker 绑定到账号；去掉 Worker
  模型端口、模型账号目录和钉 Worker 的描述。
- `model-gateway.md`：改写为模型网关的现状文档，改名为 `model-gateway.md`。
- `architecture-principles.md` 或 `docs/overview.md` 的运行拓扑：新增网关进程。
- `docs/runbooks/deploy-luna.md`：一次性迁移步骤；Service 和所有 Worker 必须一起升级
  （执行协议去掉了字段）；网关的 systemd 单元、端口、反向代理转发规则和远程 Worker 的
  `modelGatewayUrl`。
- `docs/local/remote-deployment.md`：HostA / HostB relay 新增的一路（Git 忽略的本地文档）。

## 7. 不做

- 按 Agent 覆盖账号级的插件配置。
- 多账号轮换、凭据自动续期、用量统计。
- 子进程的 CPU 和内存限制。

## 8. 待办与风险

| 项 | 状态 |
| --- | --- |
| HostA 线上数据：多少账号名下有多个 Agent、配置是否冲突、有多少插件密钥 | 未查。需要先在本机执行 `kinit` |
| HostA / HostB relay 的现场配置，加一路转发的具体做法 | 未查，需要 `kinit` 后看现场 |
| relay 能否稳定承载长时间的流式响应 | 未验证，阶段 0 完成条件第 9 项 |
| TRAE 上游对单账号的并发限制 | 未验证，阶段 0 完成条件第 6 项 |
| 网关成为插件模型的单点：网关挂了所有插件模型任务都用不了 | 已知，网关由 systemd 自动重启；不做多实例 |
| 凭据集中存放在平台机器上，平台管理员技术上可解密 | 已告知用户，未收到异议；写进设计文档 |

## 9. 实施记录（2026-11-28）

与计划的差异：

- 迁移编号：合入 main 时 main 已有 `0015`–`0017`（lineage 与 onboarding），本分支的迁移最终为
  `0018_account_resources`、`0019_model_gateway`、`0020_hosted_containers`，时间戳在 main 的 `0017` 之后。
- 网关以独立可执行文件 `luna-model-gateway` 和 systemd 单元 `luna-model-gateway.service` 运行，没有
  做 `luna service gateway` 子命令。
- 插件发布物经网关管理端口安装（沿用原 Worker 的校验代码），而不是由网关直接读 Service 目录。
- 登录回调跳转到账号级插件页；插件页的 Agent 选择器已去掉，模型页保留（用于设置某个 Agent 的默认模型）。

已验证：

- 全部类型检查、构建；相关测试（网关 9 项、迁移 2 项、Service 侧 8 项等）通过；与 `main` 对比没有新增失败。
- 在 8090 上用 `~/.luna` 的副本启动分支构建和网关：迁移执行；Dashboard 账号页、平台管理后台、旧地址跳转
  在浏览器中正常；网关状态在停止时显示不可用。
- 一个 15 秒的模型流经网关期间杀掉并重启 Service，15 段全部收到，未中断。
- Service 启动对账：已结束任务的 Key 被作废，旧 Key 返回 401。
- 分支迁移在本机真实库的副本上执行：15 → 17，无外键违规。

未验证（需要条件）：

- 真实 TRAE 登录（需要浏览器 SSO）与真实容器任务（本机 Docker 未运行、无本地 Worker）。
- TRAE 上游对单账号的并发限制（完成条件第 6 项）。
- HostB 经 relay 访问网关（需要 `kinit` 查看现场 relay 配置并加一路转发）。
