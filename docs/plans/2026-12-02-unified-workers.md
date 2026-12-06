# Worker 统一方案

日期：2026-12-02（Asia/Shanghai）。基于 `main` 的 `523d7055`。

状态：已完成（分支 feat/unified-workers，已通过测试、构建及 8090 真实服务验证）。

**一次切换，不做过渡**：不双写，不保留旧表、旧 API、旧心跳字段和旧 CLI 参数。旧数据由一次性迁移转换，
Service、Worker、Dashboard 同版本发布。

## 1. 核心思路

只有**一种 Worker**，区别只在**管理人**：

- **个人管理**：管理人是某个账号，只服务这个账号的 Agent，规则宽松。
- **平台管理**：管理人是平台，由平台管理员管理，所有用户都能申请，规则严格。（即原来的“托管 Worker”）

同一管理人名下的 Worker 自然成为一组。Shadow 在哪运行、用多少资源，统一由一条**放置（Placement）**
记录描述，走同一套流程：申请 → 批准 → 运行 → 改规格 → 释放。差异全部来自一个按管理人推导规则的纯函数。

不做：个人 Worker 共享给他人（以后再加，见第 10 节）、计费、到期、数据迁移、VM 后端。

## 2. 现状与要删除的东西

| 现在 | 统一后 |
| --- | --- |
| `account_workers` + `hosted_workers` 两张表；`AccountWorkerStore` 里排除托管 Worker | `workers` 一张表，`manager_kind` 区分 |
| `hosted_specs`，有实例在用时规格数值不能改 | `worker_specs`；放置记录保存限额快照，规格可以随时改 |
| `shadow_worker_routing` + `hosted_instances` 两套 | `shadow_placements` 一张表 |
| `kernel.ts:525-555` 4 个回调，各自写 `hosted.limits()` 分支 | `PlacementResolver` 一个对象 |
| 托管审批时选“第一台放得下的”，不看是否在线 | `WorkerSelector`：在线、就绪、隔离达标、容量放得下，挑剩余最多的 |
| Worker `--hosted` 模式、`worker.json.hosted`、心跳 `health.hosted` | 删除。所有 Worker 都探测并上报 `health.isolation`；管理人由绑定码决定 |
| `/api/account/workers*`、`/api/platform/hosted/*`、`…/worker-routing`、`…/hosted`、`…/hosted-specs` | `/api/workers*`、`/api/worker-specs*`、`…/placement`、`/api/placements*` |
| Dashboard `worker-routing-fields` + `hosted-container-section` 两块 | 一个「运行位置」组件 |

## 3. 管理人规则

`src/workers/manager-policy.ts`，纯函数 `policyFor(managerKind)`：

| 规则 | 个人管理 `account` | 平台管理 `platform` |
| --- | --- | --- |
| 谁能放置 | Agent 所有者 = 管理人 | 任意登录用户 |
| 审批 | 自动通过（同一事务内直接 `active`） | 平台管理员 |
| 规格 | 可选；不设就用 Runtime 默认值 | 必须 |
| 固定到某台 Worker | 可选；不固定就在名下 Worker 间自动调度 | 必须，批准时选定 |
| 容量核算 | 设了规格且所选 Worker 登记了容量时核算；否则只设上限，允许超卖 | 必须，不超卖 |
| 隔离要求 | 无 | 数据盘配额、系统盘上限、网络隔离都要就绪，否则不能当候选 |
| root | Shadow 开关 + 宿主机 `nosuid` | 以上两条，外加放置的 `root_allowed` |
| 释放时清理数据 | 默认不清理，文件留在原处；释放时可勾选「同时清理」，对当时所在的 Worker 走同一个 releasing sweep | 一律清理（现有的 releasing sweep），完成后归还容量 |
| Worker 管理（暂停、容量、升级、解绑） | 管理人本人 | 平台管理员 |

部署所在主机的本地 Worker（`homeWorkerId`）仍然是个人管理，并保留“只有平台管理员能使用”的现有限制。

## 4. 数据模型

迁移 `0027_unified_workers.sql`（Service 库）：

```sql
CREATE TABLE workers (
  worker_id TEXT PRIMARY KEY,
  manager_kind TEXT NOT NULL CHECK(manager_kind IN ('account','platform')),
  manager_account_id TEXT REFERENCES accounts(id),
  paused INTEGER NOT NULL DEFAULT 0,          -- 统一了原来的 paused 和 !accepting
  cpus REAL, memory_mib INTEGER, disk_gib INTEGER,  -- 登记的可分配量；三者同时为空或同时有值
  updated_by_account_id TEXT NOT NULL REFERENCES accounts(id),
  updated_at INTEGER NOT NULL,
  CHECK((manager_kind='account') = (manager_account_id IS NOT NULL)),
  CHECK((cpus IS NULL) = (memory_mib IS NULL) AND (cpus IS NULL) = (disk_gib IS NULL))
);
CREATE INDEX workers_manager ON workers(manager_kind, manager_account_id);

CREATE TABLE worker_specs (            -- 原 hosted_specs，字段不变；平台目录，所有人可读
  id, name UNIQUE, cpus, memory_mib, disk_gib, system_disk_gib, max_instances, status, created_by_account_id, created_at, updated_at
);

CREATE TABLE shadow_placements (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL, shadow_id TEXT NOT NULL,
  manager_kind TEXT NOT NULL CHECK(manager_kind IN ('account','platform')),
  worker_id TEXT REFERENCES workers(worker_id),   -- 固定或预留的 Worker；为空表示自动调度
  spec_id TEXT REFERENCES worker_specs(id),        -- 仅用于展示来源
  cpus REAL, memory_mib INTEGER, data_disk_gib INTEGER, system_disk_gib INTEGER,  -- 限额快照；同时为空 = 默认值
  reserved INTEGER NOT NULL DEFAULT 0,             -- 是否占用 worker_id 的登记容量
  root_allowed INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK(status IN ('pending','active','releasing','released','rejected')),
  requested_by_account_id TEXT NOT NULL, decided_by_account_id TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  FOREIGN KEY (agent_id, shadow_id) REFERENCES agent_shadows(agent_id, id),
  CHECK(reserved = 0 OR (worker_id IS NOT NULL AND cpus IS NOT NULL))
);
CREATE UNIQUE INDEX shadow_placements_open ON shadow_placements(shadow_id) WHERE status IN ('pending','active','releasing');
CREATE INDEX shadow_placements_worker ON shadow_placements(worker_id, status);
```

要点：

- **Shadow 没有未结束的放置**，等价于“个人管理、自动调度、默认限额”，与现在的 `automatic` 行为相同。
- **限额快照**：批准或改规格时，把规格数值（或个人自定义值）写进放置记录。这样规格目录可以随时改，
  不影响已有放置，原来“有实例在用就不能改规格数值”的规则可以删掉。
- 容量核算：某台 Worker 上 `reserved=1` 且状态是 `active` / `releasing` 的快照之和，不超过它登记的可分配量。
  在批准、改规格、改登记量时，于同一事务中检查。

一次性数据迁移（写在同一个迁移里，迁移完删除旧表）：

| 旧数据 | 新数据 |
| --- | --- |
| `account_workers(acc, w, paused)` | `workers(w, account, acc, paused)` |
| `hosted_workers(w, cpus, mem, disk, accepting)` | `workers(w, platform, NULL, !accepting, cpus, mem, disk)`；若同一 Worker 也在 `account_workers` 里，以平台为准 |
| `hosted_specs` | `worker_specs` 原样复制 |
| `shadow_worker_routing(mode='bound', w)` | `shadow_placements(account, worker_id=w, active, 无限额)`；`automatic` 不生成记录 |
| `hosted_instances` 全部历史 | `shadow_placements(platform, worker_id, spec_id, 从规格复制限额快照, reserved = 状态 IN (active, releasing), root_allowed, 原状态)` |

Runtime 库 `worker_owners.owner_user_id` 里的 `platform:hosted` 改成 `platform`，
`worker_bind_accounts.mode` 的取值改成 `account | platform`。由 Runtime 启动时的一次性 `UPDATE` 完成。

## 5. 服务端模块

新目录 `src/workers/`，删除 `src/hosted/`、`src/agents/account-worker-store.ts`、`src/agents/shadow-worker-routing-store.ts`。

| 模块 | 职责 |
| --- | --- |
| `manager-policy.ts` | 第 3 节的规则，纯函数 |
| `worker-store.ts` | Worker 的列表、绑定入库、暂停、登记容量、解绑、升级授权。权限按管理人检查 |
| `worker-selector.ts` | 给定管理人、限额、隔离要求、是否预留，返回候选 Worker：过滤掉暂停、不在线、未就绪、隔离不达标、容量放不下的，按剩余容量从多到少排序 |
| `placement-store.ts` | 放置的状态机：`request` / `approve` / `reject` / `resize` / `setRoot` / `release` / `finishRelease`。容量检查与写入在同一事务中完成 |
| `placement-resolver.ts` | 供 Runtime 调用，见下 |

在线和就绪状态来自 Runtime 的 `WorkerRegistry`（心跳），由 kernel 注入给 `WorkerSelector`，`src/workers` 不直接依赖 Runtime 内部。

`PlacementResolver` 取代 `Runtime.start` 的 4 个回调参数：

```ts
export interface PlacementResolver {
  allowedWorkers(scope: ResourceScope, options?: { includePaused?: boolean }): string[];
  boundWorker(scope: ResourceScope): string | undefined;
  resources(scope: ResourceScope): ResourceLimits | undefined; // undefined = Runtime 默认值
  onBound(target: { accountId: string; manager: "account" | "platform" }, workerId: string): void;
}
```

- 有 `active` 放置且指定了 `worker_id`：`allowedWorkers = [worker_id]`，`boundWorker = worker_id`。
- 没有放置，或放置没有指定 Worker：`allowedWorkers` = Agent 所有者名下、未暂停的个人 Worker。
- `resources` 取放置的限额快照。
- `Runtime.start(file, resolver, resourceSource, preparationSettled)`；`RuntimeScheduler` 和 `ShadowPlacements` 只依赖这个接口。

需要同步修改的使用方：`kernel.ts`、`lineage-onboarding-routine.ts`、`shadow-root-access-store.ts`、
`routes/agent-containers.ts`、`routes/platform-agents.ts`，以及 releasing sweep（`kernel.ts:689`）。
删除 Shadow 或 Agent 时释放它的放置；删除账号时，解绑该账号管理的 Worker（与现有行为一致）。

## 6. Worker 侧

- 删除 `--hosted`、`worker.json.hosted`、`install.sh --hosted`。Worker 归谁管理，由绑定码决定：
  平台绑定码只能由平台管理员生成。
- 所有 Worker 启动时都探测隔离能力（XFS `prjquota`、Docker `overlay2` on XFS、seccomp），并在心跳里上报
  `health.isolation: { dataDiskQuota, systemDiskLimit, networkIsolation, reasons }`。
- 统一的容器加固，所有 Worker 一样：
  - Docker 网络一律关闭容器互访（`enable_icc=false`）。Worker 启动时如果发现现有网络开着互访且没有容器连接，就重建；有容器连接时在 `reasons` 里报告。
  - 一律使用当前托管用的 seccomp profile（Docker 默认 profile 只多禁止 `FS_IOC_FSSETXATTR`）。
- 按限额生效：
  - `dataDiskGib` 有值且能力就绪 → 设置 XFS 项目配额；
  - `systemDiskGib` 有值且能力就绪 → 加 `--storage-opt size`；
  - 没有值 → 不限制。
- 文件改名：`hosted-disk.ts` → `disk-quota.ts`，`hosted-seccomp.ts` → `seccomp.ts`，`driver.hosted` → `driver.isolation`。
- 容器规格感知：启动 Executor 时注入 `LUNA_CPUS`、`LUNA_MEMORY_BYTES`，以及按实际生效值计算的
  `OMP_NUM_THREADS`、`MAKEFLAGS=-j<n>`、`UV_THREADPOOL_SIZE`、`GOMAXPROCS`。
  Runner 提示上下文增加一行可用 CPU 和内存的说明。
- 远程 Worker 必须升级到同一版本。旧 Worker 不上报 `health.isolation`，会被当作“隔离能力为空”：
  个人 Worker 照常运行，平台 Worker 在升级前不会成为新放置的候选。

### 6.1 Worker 升级路径

沿用现有的远程升级机制（`apps/worker/src/upgrade.ts`，能力 `worker-upgrade-v1`）：

1. 先发布新 Service。新 Service 通过 `/api/worker/release/manifest.json` 和 `/api/worker/release/luna-worker.js`
   提供新版 Worker 程序。
2. 在 Dashboard 的 Worker 卡片上点「升级」（新接口 `POST /api/workers/:id/upgrade`）。Service 通过反向 WebSocket
   向 Worker 发 `POST /v1/upgrade`。
3. Worker 从 Service 下载新程序，校验 SHA-256，原子切换 `bin/current`（保留 `bin/previous`），然后退出，
   由宿主机的守护进程重启到新版本。
4. 非托管安装（源码运行、手工部署）没有 `bin/current`，只能手工更新：重新执行 `install.sh` 或替换 `luna-worker.js` 后重启。

为保证新 Service 能升级旧 Worker，下面这些是**升级通道，不属于过渡设计，必须保持不变**：

- Worker 侧的 `/v1/upgrade` 协议，以及 Service 侧的 `/api/worker/release/*`。
- Service 解析心跳时忽略未知字段：旧 Worker 还会发 `health.hosted`，不能因此拒绝连接。

旧 Worker 的配置需要一次性迁移：`worker.json` 是严格校验的，旧托管 Worker 里有 `"hosted": true`，
新版本删除这个字段后会解析失败、无法启动。所以新 Worker 启动时先做一次配置迁移：删除 `hosted` 键并写回文件，
再做校验。这与数据库迁移性质相同，只执行一次。

升级窗口内（Service 已是新版、Worker 还是旧版）：

| Worker | 表现 |
| --- | --- |
| 个人 Worker | 照常接任务 |
| 平台 Worker 上已开通的放置 | 照常运行（放置已经固定在这台；旧版仍按 `hosted: true` 执行配额） |
| 平台 Worker 接新放置 | 不接，等升级后上报 `health.isolation` 再接 |

### 6.2 磁盘格式

只有**磁盘限额**依赖文件系统，CPU、内存、网络隔离、seccomp 与磁盘格式无关。

| 限额 | 要求 | 不满足时 |
| --- | --- | --- |
| 数据盘（Shadow HOME） | Worker 数据目录在 XFS 上，并以 `prjquota` 挂载；宿主机装有 `xfsprogs` | 上报 `dataDiskQuota=false` 和原因 |
| 系统盘（容器可写层） | Docker 数据目录在 XFS 上并以 `prjquota` 挂载，存储驱动为 `overlay2` | 上报 `systemDiskLimit=false` 和原因 |
| 放置允许 root 时 | 数据目录额外以 `nosuid` 挂载（与格式无关，现有要求） | root 不生效 |

按管理人：

- **平台 Worker**：必须满足，否则不能成为候选（第 3 节）。部署步骤沿用 `docs/runbooks/deploy-luna.md` 的托管章节，去掉 `--hosted`，改为用平台绑定码绑定。
- **个人 Worker**：不要求，ext4、APFS（macOS）都能正常运行。个人放置设了磁盘限额，但所在 Worker 不支持时，
  **不阻止**：CPU 和内存限额照常生效，磁盘限额不生效；Shadow 卡片上显示「磁盘限额未生效」及原因，做法与「root 未生效」相同。
  调度时不因磁盘能力过滤个人 Worker。

不支持其他格式：ext4 虽然也有 project quota，但现有实现只调用 `xfs_quota`。等有需求再加，届时只需在
`disk-quota.ts` 里增加一个实现，并在能力探测里识别。

## 7. API

旧路径全部删除，不做重定向。

| 方法与路径 | 说明 | 权限 |
| --- | --- | --- |
| `GET /api/workers?manager=account\|platform` | 默认列出我管理的 Worker；`platform` 列出平台 Worker，附带已分配容量和隔离能力 | 平台列表需要管理员 |
| `POST /api/workers/binding-code` `{manager}` | 生成绑定码 | `platform` 需要管理员 |
| `PATCH /api/workers/:id` `{paused?, capacity?}` | 暂停或恢复、登记可分配量（不能低于已预留量） | 管理人 |
| `POST /api/workers/:id/upgrade` | 远程升级 | 管理人 |
| `DELETE /api/workers/:id` | 解绑；有 `reserved` 放置时拒绝 | 管理人 |
| `GET /api/worker-specs`、`POST`、`PATCH /:id` | 规格目录 | 读：登录用户；写：管理员 |
| `GET /api/agents/:agentId/shadows/:shadowId/placement` | 当前放置和可选项 | Agent 所有者 |
| `PUT …/placement` `{manager, workerId?, specId? \| limits?}` | 申请或修改。个人管理直接生效；平台管理生成 `pending` | Agent 所有者 |
| `DELETE …/placement?purge=true\|false` | 撤回 `pending`，或释放 `active`。个人放置的 `purge` 默认为 `false`；平台放置总是清理 | Agent 所有者 |
| `GET /api/placements?manager=platform&status=` | 审批队列和实例列表 | 管理员 |
| `POST /api/placements/:id/approve` `{workerId?, rootAllowed?}` | 批准，由 `WorkerSelector` 选机器或检查指定的机器 | 管理员 |
| `POST /api/placements/:id/reject`、`/resize`、`/root`、`/release` | 拒绝、改规格、root 开关、释放 | 管理员（释放也允许 Agent 所有者） |

## 8. Dashboard

- **Shadow 编辑器「运行位置」**（取代 `worker-routing-fields.tsx` 和 `hosted-container-section.tsx`）：
  - `我的 Worker`：自动调度 / 指定某台；可选设置规格（从目录选，或自定义 CPU、内存、磁盘）。
    释放时弹出确认框，带「同时清理该 Worker 上此 Shadow 的数据」选项，默认不勾选；有任务在跑时清理会排队等待。
  - `平台托管`：选规格，提交申请；显示待审批 / 已开通 / 释放中，以及用量和释放按钮。
- **Worker 卡片组件统一**：「我的 Worker」和「平台管理 → 托管容器 → 托管节点」共用同一个卡片组件
  （在线状态、容量条、隔离能力徽标、暂停、升级、登记容量）。
- **绑定弹窗统一**：`bind-worker-dialog.tsx` 接收 `manager` 参数，平台页传 `platform`。
- **平台管理 → 托管容器**：保留审批列表、托管实例、托管节点、容器规格四个页签，改用新 API；
  `platform-hosted.tsx` 拆分出可复用组件。

## 9. 实施步骤

一个分支完成，一次合入：

1. 迁移 SQL 和一次性数据转换；`manager-policy`、`worker-store`、`worker-selector`、`placement-store` 及单元测试（覆盖迁移转换、容量核算、两种管理人的状态机）。
2. `PlacementResolver`；修改 `Runtime.start`、`RuntimeScheduler`、`ShadowPlacements`；改 kernel 和第 5 节列出的使用方；删除旧 Store。
3. Worker 侧：删除 `--hosted`、上报 `health.isolation`、统一加固、按限额设置配额、注入规格环境变量。
4. 新路由，删除旧路由；改 CLI（`luna worker` 帮助、`install.sh`）。
5. Dashboard：运行位置组件、Worker 卡片、绑定弹窗、托管容器页。
6. 文档：用 `docs/designs/workers-and-placements.md` 取代 `hosted-containers.md`；更新 `execution-runtime-foundation.md`、
   `runner-sandbox.md`、`auth-and-permissions.md`、`dashboard.md`、`database-schema.md`、`runner-image-variants.md`、`docs/runbooks` 中的部署说明。
7. 验证：`bun test`、类型检查、构建；在一份现有数据库的副本上跑迁移，核对转换结果；停掉 8090 端口的旧 Service，用当前构建重启，
   确认端口在监听；在真实 Dashboard 上验证：个人 Worker 绑定和自动调度、指定 Worker、个人规格、平台绑定码、
   平台申请 → 审批 → 运行 → 改规格 → 释放、容器内 `LUNA_CPUS`。

## 10. 以后扩展

- **个人共享**：在 `manager-policy` 里给个人管理加一个“对授权用户开放”的开关，审批人是管理人；
  再加一个 `worker.use` 授权点和告知页面。表结构不变。
- **同一管理人内部再分组**（GPU、地域等）：给 `workers` 加标签，规格或放置声明需要的标签，由 `WorkerSelector` 过滤。

## 11. 已确认（2026-12-02）

1. 所有 Worker 一律关闭容器互访，并统一使用托管用的 seccomp profile。
2. 释放个人放置时默认不清理数据，与现在改路由的行为一致；提供「同时清理」选项。
3. 旧版本远程 Worker 必须升级：升级前个人 Worker 照常可用，平台 Worker 暂时不接新放置。
