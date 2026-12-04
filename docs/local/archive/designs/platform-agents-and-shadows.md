# Agent 与 Shadow 基础存储

Service 以 Agent 管理归属、配置及共享记忆，以 Shadow 管理机器人绑定、会话和执行归属。Runtime 调度到已授权的 Worker，Worker 挂载对应 Shadow 的 HOME 并运行容器。本机以新版空库启动，旧部署目录保留。平台化验收范围见 [改造方案](../plans/2026-11-12-luna-platformization.md)。

## 领域与持久化

分身（含本体）的模型选择由 `ShadowModelSelectionStore` 和
`shadow_model_selections` 保存。缺少配置时跟随 Agent 当前激活的配置；固定模式
指向同一 Agent 已通过验证的 Profile revision，不只覆盖 model 字符串，也使用
该版本自己的 provider、凭据及 resume 策略。所有者修改分身选择不改变 Agent
的激活指针。固定选择保持保存时的版本，Profile 后续修改可在分身设置中重新
选择并保存。仍被非删除分身使用的 Profile 不可删除。

Kernel 为新 invocation 解析分身选择，并通过既有 AgentExecutionReference
冻结配置。已入站并开始执行的 invocation 使用原快照，不因分身选择或激活
指针变化而改用另一组凭据。下一次执行使用新选择，复用既有 provider/model
指纹及上下文兼容性流程。默认激活配置不再是分身新执行的唯一模型来源。

分身的 Worker 分流配置由 `ShadowWorkerRoutingStore` 和
`shadow_worker_routing` 保存；没有记录时为自动模式。Agent 所有者可在分身设置
（含本体）选择自动或绑定已分配 Worker。绑定配置通过同 Agent 的复合外键和
写入时的有效分配校验，不能作为新增 Worker 授权。修改后在每个会话或任务的
下一次新执行准备中生效；Runtime 只在上下文空闲时切换节点，通过指令指纹重建
模型上下文，不搬迁原 Worker 文件。完整调度及预约屏障见
[执行运行时](execution-runtime-foundation.md)。

`src/agents/agent-store.ts` 通过现有 Drizzle 数据连接管理 Agent、Shadow 和创建请求回执。表定义在 `src/data/schema/luna-agents.ts`，平台表直接由 `0001_luna_baseline.sql` 创建，不包含旧用户准入表。

Agent 由一个活跃 human 用户拥有；创建时同一事务建立默认 Shadow（本体）、专属 system 回复用户和幂等回执。本体与其他 Shadow 使用相同表。每个 Shadow 的回复用户唯一，不复用全局 `luna:bot`。

Agent 的 `(id, default_shadow_id)` 通过延迟检查的复合外键引用 Shadow 的 `(agent_id, id)`。事务可以先插入 Agent 再插入本体，但提交时不能留下缺失或属于其他 Agent 的本体。延迟外键由手写 SQL 声明，后续 schema 生成时必须保留 `DEFERRABLE INITIALLY DEFERRED`；Drizzle schema 本身没有表达该延迟属性。

## 权限边界

`requireOwner` 限制 Dashboard 的 Agent 访问和管理。飞书消息按已启用的机器人绑定进入对应 Shadow，活跃人类用户可直接对话。`requireAccess` 校验用户和 Agent 状态，`requireScope` 再校验 Shadow 的归属和状态。插件及工具操作继续按 Agent 范围校验业务规则。

创建接口的幂等键按 actor 与 operation 隔离，回执保存规范化请求摘要；同键不同内容冲突，同键同内容返回既有实体。多个 Agent 与 Shadow 的创建不会共享回复身份。

## 自助管理

`src/server/routes/platform-agents.ts` 挂载在 `/api/agents`，提供创建、查询 Agent 和 Shadow。创建要求 Dashboard 登录、合法名称和 Idempotency-Key。Agent owner 可通过该 API 管理本 Agent 的业务授权规则，平台级授权由平台入口管理。Agent 列表只返回当前用户拥有的 Agent，按 createdAt/id 游标分页。

Dashboard 根路径 `/` 列出当前用户拥有的 Agent，并提供创建入口。创建后进入 `/agent/<agentId>`，页首显示 Agent 名称。会话、任务、定时任务、知识库、记忆、群组、数字分身与模型配置等子页面沿用 `/agent/<agentId>/…`，由父路由加载当前 Agent。业务列表与操作使用路由中的 Agent ID，会话和任务详情也验证记录属于该 Agent。页面可在当前 Agent 内按分身筛选。服务端创建 Agent 时自动生成本体，所有者可在 `/agent/<agentId>/settings/channels` 的「数字分身」页面添加飞书机器人并同时创建对应分身，也可管理分身状态，或在 `/agent/<agentId>/settings/agents` 配置模型。重试同一份创建表单沿用原幂等键。


## 机器人绑定与回复身份

渠道身份关联发生冲突时，写入事务回滚，Service 在 `identity-directory` 日志记录冲突类型、渠道、身份摘要及涉及的 claim 类型，供运维核验。日志不写入飞书外部 ID 原值或用户资料。

飞书入站、目录查询与历史回填使用实际机器人 App ID 作为 open_id 范围。Service 运维可在 `$LUNA_HOME/config.yaml` 的 `messaging.feishu_developers` 配置 App ID 到已核实开发商标识的映射。同一开发商的应用填写同一个标识，应用配置表单和入站载荷不能指定该映射。缺少映射时不会使用 union_id 做自动关联。显式使用 union_id 发送还需要目标应用观察过该身份，并且证据范围与当前开发商映射一致。

`channel_configs.agent_id` 是必填的配置归属。`BotBindingStore` 管理不可覆盖的绑定历史，活跃记录分别对 Shadow、机器人配置唯一；复合外键同时约束两端属于同一 Agent。本体不能绑定机器人。重新绑定必须先退休旧记录，revision 递增，历史绑定不改写。

`ChannelConfigStore.save` 要求 actor、agentId、shadowId，验证 owner、范围和应用身份，并在事务中保存凭据、绑定与渠道身份。外部验证结束后再次核对配置归属，避免异步验证期间同 ID 被另一 Agent 占用。管理接口要求 Agent owner，列表要求 agentId。凭据保持加密存储；运行时只加载启用且 Agent/Shadow/绑定均有效的配置。

`recordShadowBotIdentity` 将已验证的渠道机器人关联到当前 Shadow 的 system 回复用户，不合并或删除其他 Shadow 的回复用户，也不重写历史消息。Kernel 已移除启动时从旧配置导入机器人的路径；旧 `channel_config_state` 由一次性 schema 切换删除。存量机器人只能经离线映射进入新模型。

会话保存历史 bindingId。适配器回调和持久发送命令在执行时检查当前活跃绑定，重绑后保留旧会话历史。

Agent owner 在通道设置解绑机器人。Service 按绑定 ID 退休该记录、停用通道并重新加载适配器。重试旧绑定的解绑请求只核对原记录，后续新绑定保留。未绑定机器人保留已加密的凭据，可从通道设置绑定到可用分身。

## 会话归属与上下文边界

`sessions` 记录 agent_id、shadow_id 和外部会话的 binding_id。Dashboard 会话创建和读取仅限 Agent 所有者，创建时未指定 shadowId 则使用本体。Runner 执行仍按实际会话归属与参与关系授权。Dashboard 按 Agent/Shadow 缓存列表，会话时间线使用带鉴权的 HTTP 轮询。

外部表面解析从活跃机器人绑定推导范围；surface key/alias 使用 v2 并含 bindingId，重新绑定后的同群/同线程不会复用历史会话。数据库触发器校验 Shadow 回复身份及 binding 归属，禁止修改已有会话的 Agent、Shadow、绑定、回复用户和原始渠道。SQLite ALTER 无法追加复合约束，因此这部分跨表一致性由 SQL 迁移内触发器实现，后续 schema 生成不得丢失。迁移工具必须在插入历史行前准备完整身份映射。

SessionStore.requireReplyUserId 校验 Agent/Shadow 状态与当前绑定；原绑定退休后，旧会话仍可读取历史，但不能借新机器人发送。Channel bindings 不再在读取时惰性补旧数据。bindSessionBot 只关联本会话 Shadow 的渠道身份，不再写全局 luna:bot。

SessionTimelineStore 的跨会话引用和 LaunchContextBuilder 的线程上下文要求相同 Agent/Shadow/binding，防止重新绑定后将旧消息带入新分身。私信入站匹配只考虑当前 binding 的 recipient 会话。消息具有独立范围并按绑定去重。上下文包写入口、后台消费者和资源 API 按持久化实体校验归属。

## 消息范围与重新绑定

`messages` 持久化必填 agentId/shadowId 和可空 bindingId；ownerSessionId 为空也不丢失消息归属。当前正常写入口要求真实会话，历史无会话消息只允许离线迁移依据明确映射生成范围。SQL 触发器检查 Shadow、binding 与 owner session 一致，禁止更新范围；owner 可在同范围会话合并中调整或在删除处理时置空。

消息唯一键包含 Agent/Shadow/`coalesce(bindingId,'')`、渠道、外部消息 ID 和角色。同一绑定内的跨会话消息仍去重；机器人退休重绑后，同外部 ID 不会复用旧记录。`findByExternalMessageId` 必须传入 sessionId，从持久化会话推导查询范围，线程根消息/父消息、重投及回复处理完成标记均已升级。新绑定的线程找不到旧锚点时跳过旧上下文。

MessageStore append 将目录更新、消息、时间线和 mentions 放在同一事务；正文更新也校验输入会话范围。SessionTimelineStore 按消息持久化范围校验引用，因此同范围的无owner历史消息可以引用，跨范围拒绝；表级触发器对原始 timeline insert/update 执行同样约束。回复寻址中“曾回复机器人”检测仅查看当前绑定的消息。

Kernel 启动使用各 Shadow 的 system 回复用户。消息写入和会话绑定按所属 Shadow 校验回复身份。

## 任务归属与副作用准备

`tasks.agent_id/shadow_id` 必填且不可变；主会话必须属于相同 Agent/Shadow。TaskScopeResolver 从持久化会话或任务解析范围并验证活跃状态；任务的原机器人绑定已退休时拒绝继续执行，不能转借新绑定。

TaskResolver 从 source session 推导范围，无 source 时要求显式 scope；source/primary session/显式 scope 必须一致。指定 taskId/sourceTaskId 复用时验证范围，文本中的任务 ID 只在当前 Shadow 内查找。提供 creator 时检查用户和 Agent 状态。TaskEngine 直接附加已有结果的分支也执行范围检查。

TaskCommandService 在准备和派发阶段分别校验来源、目标会话和任务范围，并检查 actor 和 Agent 状态。ContextPackStore.appendTaskSourceItem 验证任务、来源会话及消息真实 owner session 同属一个 Shadow，防止通过伪造 source session 引用其他分身消息。TaskSubscriptionStore 校验任务/会话/渠道一致性，表级触发器也约束插入和修改；按外部表面查订阅时过滤已退休 binding。

SessionReplyDispatcher 发送前使用会话 Shadow 的回复身份和机器人绑定。会话直发地址来自调用方显式传入的投递参数，机器人必须与会话绑定一致。渠道入站事件中的原始数据不能指定直发地址。重试核对同一投递参数并复用已记录的回执。已有话题任务、进度卡、取消、重试及恢复路径通过 FakeFeishu 集成测试验证，不代表真实飞书投递已验证。

任务恢复通过原 invocation 和任务归属解析 Agent、Shadow 和执行配置。

## 上下文包及持久化会话命令

ContextPackStore 的通用创建、批量追加、合并迁移和 Runner seed 记录统一调用 ContextPackScope。该策略从 session/task owner 解析范围，并逐项读取消息、timeline entry 或 artifact 的真实所属实体；伪造 sourceSessionId/sourceMessageId 无法覆盖真实归属。触发消息/条目、条目和消息的对应关系均须一致；未知 item kind、缺失实体、删除消息和不可用产物被拒绝。

addItems 整批先校验，再在同一个事务写入；其中任何一项无效或与已有条目冲突，批量写入回滚。recordSeed 验证 Runner context 的 owner 等于声明 owner，pack 在相同范围，seed item ID 属于该 pack，entry ID 属于相同范围。Service Runner token 携带显式 Agent/Shadow claims。Runtime Job 记录调度范围，Worker 将该 Shadow 目录挂载到对应容器。

SessionCommandService.authorize 由受理、实际执行共同调用，要求来源和目标 session 同 Agent/Shadow、actor 为活跃人类用户、两端原绑定和回复身份有效；显式 artifact refs 也按存储 owner 校验。外部路由另行校验会话可见性、Runner invocation claims 和操作授权。

## 新库初始化

Service 使用单一初始 SQL baseline，不提供旧部署的离线转换、切换或回滚工具。
数据库由 Drizzle 首次创建；现有库必须匹配 baseline 的迁移记录，否则启动前拒绝，
不自动升级或删除数据。详见 [数据库结构](database-schema.md)。

## 当前 HTTP 资源范围

会话和任务列表要求 agentId，可按 shadowId 过滤。Dashboard 及人类 CLI/MCP 访问仅限 Agent 所有者。详情与产物从真实会话或任务归属校验。Runner 访问按 invocation 和 Shadow 校验，显式签名分享沿用有效期。


任务及产物的归属鉴权只查询实体标识与 Agent/Shadow 范围。任务详情投影独立处理展示字段，历史任务的内容 JSON 损坏时仍可检查归属并返回可读字段。

会话队列从持久消息读取发送者的 Luna 用户 ID，并将其传给 Runner。飞书外部 ID 仍保存在渠道身份中，供对应应用路由和展示使用。业务授权和会话命令使用 Luna 用户 ID。

## Runner 调用及令牌范围

`runner_invocations` 持久化必填 agentId/shadowId，身份、context、session/task/run 归属不可变。InvocationStore 注册在事务内从真实 Runner context 的 session/task owner 推导范围；context owner 必须与 runnerKind 及调用 owner 一致，其他关联会话、任务和 context pack 必须同 Shadow。actor 必须仍然获准使用 Agent，外部会话的原绑定必须有效。

`invocation-scope.ts` 同时校验持久化业务快照和调用记录的标识一致，防止恢复时解码出另一会话/任务。Main 消费任务结果时记录对应 taskRunId，但仍以 session 为运行 owner；只有 Task Runner 要求对应 run 是最新 running run。注册和每次 InvocationService 权限检查均重新执行范围验证。

AccessTokenService 从真实业务 owner 推导并签名 Agent/Shadow，token 行保存同一范围，验证时签名声明与持久化行必须一致。CLI/MCP 用户令牌没有固定 Agent，Runner 令牌则必须有 scope、runnerKind 和 runner role。续期不会扩大范围，用户或 Agent 停用后不能签发新 Runner 令牌；InvocationService 还检查令牌声明与 invocation 的范围一致。

Runtime/Worker 执行和挂载边界见 [Worker 存储布局](worker-storage-layout.md)。


## Runner context 与产物的持久化归属

`runner_contexts.agent_id/shadow_id` 必填。RunnerContextStore 在创建目录、记录 Runtime origin 前解析真实 session/task owner，并验证其仍可执行。SQL 插入触发器验证 owner 存在且范围一致；owner_type/owner_id/Agent/Shadow 写入后不可改变。InvocationScope 同时比较 context 持久化范围、真实 owner 范围和 Main 快照范围，不能从快照覆盖归属。执行目录由 Worker 返回，属于对应 Shadow 的目录布局。

`managed_artifacts.agent_id/shadow_id` 必填，ArtifactRegistry 从真实 session/task 推导；不存在的 owner 在写入托管文件前拒绝。Service 托管产物路径为 `artifacts/agents/<agentId>/shadows/<shadowId>/<ownerType>/<sha256(ownerId)>/<contentHash>-<name>`，同内容不在不同 Shadow 间共用文件。owner ID 使用摘要保持任意合法业务 ID 的路径无歧义。

数据库禁止产物改变 Agent/Shadow；仅允许改绑到同范围的真实 session/task。删除原 owner 时，同范围的存续引用可接管产物，跨 Shadow 的文本引用不形成接管权限。产物读取验证持久化范围与实际 owner 一致，并校验 Agent 所有者或 Runner 调用权限。显式签名分享沿用现有语义。

## 生命周期受理与待排空记录

AgentLifecycleStore 是状态变更的受理入口。仅 Agent owner 可以调用；支持 active/disabled/deleted，拒绝本体单独删除与跨 Agent Shadow。Agent 软删除同时将所属 Shadow 标为 deleted，保留会话及业务历史；停用 Agent 不改写各 Shadow 原状态。owner 在 Agent 停用后仍可列出 Shadow 以检查配置。 Dashboard 所有者可用已有 Agent、Shadow、会话或任务 ID 读取停用或软删除后的会话、任务历史和消息状态。该读取权限限于 Dashboard 会话。Runner、访问令牌和执行请求仍检查活动状态，普通成员的历史查询只包含活动分身。 历史会话和任务的产物链接继续使用 Dashboard 登录鉴权。停用后拒绝新建分享链接和删除产物，之前签发的链接按原有效期使用。

任务结果进入队列时检查所属任务、目标会话及机器人绑定。停用期间结算的结果保留取消记录，恢复后沿用该记录，防止旧结果再次触发 Main 或外发。

状态屏障、Runner token 撤销、invocation 撤销、会话 authority 撤销、计划关闭及待执行 command/trigger/inbox 取消，与 agent_lifecycle_jobs 审计行在一个事务提交。运行中的工作不在这里伪造终态。审计按 actor+幂等键唯一，payload 冲突拒绝，同一请求重试返回原 job；数据保留允许 owner 重试已接受的删除请求。

Agent-wide pending job 与其所有 Shadow 操作互斥；单 Shadow pending job 只阻止该 Shadow 与父 Agent 的变更，兄弟 Shadow 可独立受理。恢复要求没有相关 pending job，且父 Agent active；恢复不启用原计划、不重置已取消命令、不复活令牌。当前平台路由工厂增加状态 PUT 入口，pending 返回 202，仅表示受理。

「数字分身」提供 Agent 和分身的停用、恢复及软删除。已停用 Agent 仍可从首页进入管理页恢复，本体保留停用与恢复操作。页面对已受理的排空操作通过 `GET /api/agents/:agentId/lifecycle/:jobId` 查询进度和最近错误，查询仅对对应 Agent owner 开放。

Kernel 周期处理待完成的生命周期记录，先按当前绑定停止受影响渠道，再等待作用域内的 invocation 和已开始的命令结算。Runtime 等待该 Shadow 的 Job 预约、准备记录和文件操作释放，调用原 Worker 移除对应容器并保留 HOME。Worker 离线或无法确认排空时，保留 pending 和错误供重试。停用请求可用同一幂等键查询完成状态，恢复重新加载符合条件的渠道。重启后从持久记录继续处理。


## 运行中撤权与取消恢复

RuntimeAgentTransport 在入口、健康检查之后、context校验之后、准备返回之后、每次submit重试和每次凭据上传前重新检查InvocationService权威范围。异步等待期间发生停用或调用撤销时，已存在的提交意图改走原Job ID的cancelIntent，禁止再次submit或上传凭据。领域拒绝属于终态授权错误，不按网络错误无限重试。

事件流持续记录Runtime事实和终态，但在invocation失效后不再向Runner业务调用方投射provider输出或成功结果。保留终态消费使后续取消结算有真实证据；停止本地等待、撤销token或发送cancel请求都不代表远端已停止。

InvocationRecoveryPump 由 RuntimeAgentTransport 的维护周期驱动。cancelIntent 请求可以在活跃流仍占用会话队列时发出，JobReconciler 等流退出后在原会话队列结算。失败保留待处理记录，后续周期或重启继续。停机时等待这些工作结束后再关闭数据库。

## 适配器入站绑定检查

ChannelBindingGuard 在非Dashboard适配器注册时捕获active bindingId；回调验证消息channel与适配器一致、配置仍启用、Agent/Shadow仍active且当前绑定仍等于捕获值。command router返回后再次校验，防止其异步等待期间重绑后继续创建普通会话。真实Dashboard仅使用固定luna-dashboard入口，继续按目标session解析范围。

替换前退休旧guard，旧provider迟到回调拒绝；replacement启动失败时，只有原binding仍有效才能恢复原guard及原subscription。启动失败的replacement和整体stop都退休guard。Ingress同一channel替换串行化，stop等待已受理替换；Kernel配置读取/adapter创建/映射更新也按channel串行，避免两次reload的映射回滚互相覆盖。

启动后bot identity回写必须携带该adapter捕获的bindingId，旧callback不能关联到新Shadow；普通启动与reload共用这一入口。启动时历史会话的bot关联仅处理当前binding下的记录，不重写已退休绑定会话。

持久化消息和命令继续校验原 binding。生命周期处理停止渠道并等待已开始的命令结算。


## 模型 Profile 归属

agent_profiles新增必填且不可变agent_id，名称唯一键限定到Agent；AgentProfileStore必须显式指定Agent，列表/ID/revision修改/验证/删除均校验所属Profile。现有模型管理API要求agentId和Agent owner，不再仅凭平台管理员身份开放全局配置；连接测试与激活先校验revision归属，连接测试await后重新校验owner再写验证结果。

active_agent_config现以agent_id为主键，复合外键约束Profile与Revision归属。激活事务包含owner验证、序号更新和密钥解析，失败回滚；状态展示实际激活Revision而非最新草稿。Kernel执行必须提供Agent/Shadow，Main/Work从会话、Task从任务解析归属；任务结果回调与trigger从目标会话选择runner type，缓存键包含Agent与Revision。Runtime status不再返回全局模型。

Dashboard 模型设置按 Agent 选择和保存。Worker 执行使用已授权的 Shadow 容器。

会话详情显示该会话最近更新且已分配的 Runner context 的 Worker ID。未分配时显示「未绑定」。同一 Shadow 的新会话优先共用有容量的 Worker，高负载下可分流到其他已授权 Worker。


### Invocation模型版本固定

Invocation注册保存不含env/密钥正文的agent_config_json，固定Agent/Profile/Revision、activation sequence、模型与指纹。Main/Work恢复先查询原Invocation；Task恢复在准备context前选择原模型类型。Kernel拒绝缺引用或scope不匹配的既存Invocation，精确读取原revision并检查指纹，不回退当前active。真实Claude/Codex Transport拒绝缺引用、type/model不一致的调用。SQL插入触发器检查Agent/Profile/Revision关系，更新触发器禁止更换引用。未结算Invocation阻止删除其Profile；结算后仍保留历史引用，但不复活执行权限。

模型引用与记忆、人格及插件资源摘要分别保存。真实模型 Transport 要求有效的模型引用。


### Agent共享记忆与Shadow人格版本

AgentDocumentStore保存带范围摘要的不可变文档快照。Agent的memoryRevision指向共享记忆，Shadow的configRevision指向独立USER/SOUL；MAIN/TASK/WORK保留平台模板，不允许通过memory接口覆盖。无人格指针时返回本Shadow专属空人格摘要作为首次expectedRevision，不继承其他Shadow内容；共享记忆初始revision为null。

`/api/agents/:agentId/memory` GET/PUT仅允许 Dashboard 中的 Agent 所有者；`.../shadows/:shadowId/config` GET/PUT仅owner可用。当前HTTP入口要求Dashboard身份；CLI/MCP/Runner记忆写入入口仍待独立invocation scope接入。PUT必须带expectedRevision，旧版本返回409及本范围currentRevision。已删除Shadow不能编辑。

正文发布到Service的`agents/<agentId>/memory/<revision>`或`agents/<agentId>/shadow-resources/<shadowId>/config/<revision>`，不写Worker HOME。摘要含Agent/Shadow/kind和按确定顺序排列的文件；禁止绝对路径、父路径、反斜杠、符号链接根及人格/平台模板保留名称。先写临时文件、fsync、核验内容、原子rename，再在事务内写revision和切指针。失败不移动当前指针；未引用快照可留待GC，当前未启用删除。SQL保护revision不可修改、指针不可跨范围。

Dashboard 通过 Agent 文档 API 编辑记忆和人格。执行受理固定资源摘要，Worker 按摘要准备文件并挂载到 Shadow 容器。旧全局编辑入口已移除。


### Agent知识库与HTTP/MCP权限

`knowledge`仅是逻辑别名。createKnowledgeWorkspaceRepository要求Service home与明确Agent ID，创建并核对`agents/<agentId>/knowledge`内独立Git仓库；禁止回退父仓库、全局LUNA_REPO_ROOT或cwd。scope目录和.git不得为符号链接，Git顶层必须等于Agent知识根；Git子进程移除继承的GIT_*控制变量，避免GIT_DIR/WORK_TREE/INDEX_FILE把操作重定向到其他仓库。wiki/notes/archive/policies读写根规则保持，Agent之间Git diff/status/commit互不混用。

HTTP workspace与MCP使用同一个requireKnowledgeAgent边界。人类请求明确 agentId 并校验所有者，显式 deny 仍拒绝。Runner必须有有效未结算Invocation与active Job，从ledger解析Agent，query中的其他Agent拒绝；即使actor是owner，Runner仍须业务grant。授权检查在仓库构造/目录创建前，写请求在读取body的异步边界后重新解析权限。缺Agent的普通请求返回400，无scope兜底。

service-client知识配置支持--agent-id/LUNA_AGENT_ID并给workspace请求传agentId；Runner可省略并由有效token/Invocation推导。Dashboard 知识库选择器将 Agent ID 传给查询、文件和 Git 操作。


### Agent插件启用与调用边界

插件安装/重启加载仍是平台职责。AgentPluginStore独立保存Agent启用、config、CAS revision与AES-GCM secrets，管理API仅owner；不存在安装级config或进程env secret兜底。Manifest必须经审计声明agentScopeVersion=2，否则不能为Agent启用。现有实际插件仍待逐个升级，未自动批量声明支持。

Operation/command HTTP从真实Runner Invocation或明确的用户Agent/Shadow选择解析scope，校验业务资源；Dispatcher读取Agent config/grants，审计记录必含Agent/Shadow。Runtime wrapper重查scope/config/grants，工作目录与HOME按Agent/Shadow划分，host.exec不继承Service密钥，产物检查真实owner与读取权限。详细职责与剩余host进程取消/工具visibility/resource版本工作见[插件架构](plugins-and-marketplace.md)。
