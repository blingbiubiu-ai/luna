# 托管容器实施计划

日期：2026-11-28（Asia/Singapore）。基于 `main` 的 `0ec2c521`。

状态：阶段 1 到 5 的代码与文档已完成（分支 `worktree-account-resources`）。阶段 4 的磁盘配额、系统盘上限与网络隔离
尚未在 Linux 机器上实测，等待测试机器。验证记录见第 11 节。

## 1. 目标

没有自己机器的用户，可以申请平台提供的容器来运行 Shadow。每个容器有固定的 CPU、内存、
磁盘配额。

## 2. 已确认的决定

| 决定 | 来源 |
| --- | --- |
| 复用 Worker 池：管理员部署托管 Worker，多个用户的 Shadow 容器共享这些机器 | 用户确认 |
| 配额按容器限制，一个 Shadow 一个容器，每个容器单独开通 | 用户确认 |
| 规格是平台预设的几档，用户申请、管理员审批 | 用户确认 |
| 普通 Docker 隔离，面向公司内部用户；是否允许 root 由管理员按实例配置 | 用户确认 |
| 磁盘硬限制；托管 Worker 的数据盘用 XFS 并以 `prjquota` 挂载；有 Linux 机器可实测 | 用户确认 |
| 数据盘维持宿主机目录挂载加目录配额，不改用 Docker 数据卷 | 用户确认 |
| 不做计费 | 用户确认 |

普通 Docker 下，同一台机器上的容器共用宿主机内核。开了 root 的容器遇到内核漏洞时有可能拿到
宿主机权限，进而读到同机其他用户的数据。这一点在内部使用的前提下接受。

## 3. 概念

| 对象 | 内容 |
| --- | --- |
| 规格 | 平台级目录，管理员维护几档：名称、CPU、内存、数据盘大小。有实例在用的规格不能改数值，只能停用后新建 |
| 托管 Worker | 管理员名下、以托管模式初始化的 Worker，另填可分配的 CPU、内存、磁盘总量 |
| 实例 | 属于一个 Shadow（一对一）。记录规格、所在托管 Worker、是否允许 root、状态 |

托管容器不是 Worker。它是跑在托管 Worker 上的一个普通 Shadow 容器，加上规格限制。终端、
桌面、任务执行都走现有通路。

```text
平台的机器
└─ 托管 Worker（管理员部署）
   ├─ 实例：张三的 Shadow A（2C4G / 20G）
   ├─ 实例：张三的 Shadow B（4C8G / 50G）
   └─ 实例：李四的 Shadow C（2C4G / 20G）
```

实例状态：待审批 → 已开通 → 已释放；待审批 → 已拒绝。

## 4. 流程

1. **申请**：用户在 Shadow 的 Worker 路由设置里选「托管容器」，挑一档规格提交。审批前 Shadow
   按原路由运行。一个 Shadow 同时只能有一个未结束的申请或实例。
2. **审批**：管理员在平台管理页处理。批准时系统挑一台容量够的托管 Worker 并占住容量，没有
   就不能批准；可同时勾选「允许 root」。
3. **运行**：已开通的 Shadow 只跑在实例所在的托管 Worker 上，不会溢出到别的机器。
4. **变更规格**：管理员操作，目标机器容量不够时拒绝。CPU 和内存在容器空闲时生效；磁盘上限
   即时生效，不能缩到已用量以下。
5. **释放**：用户或管理员主动释放，或者删除 Shadow、Agent 时自动释放。清空该 Shadow 在托管
   Worker 上的数据，归还容量，Shadow 回到自动路由。

开通和释放都会换机器。文件不迁移，原机器上的文件留在原处（释放时托管机上的会被清空），
模型会话重新开始。这与现在给 Shadow 改「指定 Worker」的表现一致。

## 5. 已核对的现状

| 事项 | 现状 | 位置 |
| --- | --- | --- |
| 资源限额 | Service 全局一份（默认 32G 内存、8 核、2048 进程），所有容器相同 | `src/runtime/config.ts:11`、`src/runtime/scheduler.ts:366`、`src/runtime/files.ts:35` |
| 限额变更 | Worker 已支持在容器空闲时原地调整 CPU 和内存 | `apps/worker/src/docker-driver.ts:201-211` |
| 磁盘 | 没有任何限制。数据盘是宿主机目录挂载，系统盘是容器可写层 | `apps/worker/src/docker-driver.ts:143-151` |
| 调度准入 | Service 通过两个回调决定某个 Shadow 允许哪些 Worker、绑定哪台 | `src/kernel/kernel.ts:522-540` |
| root | Shadow 开关加宿主机 `nosuid` 检查；开了 root 的容器不带 `no-new-privileges` | `apps/worker/src/docker-driver.ts:146`、`:290-298` |
| 网络 | 所有容器接在同一个 Docker 网络，互相可达；网络由 Worker 自己创建 | `apps/worker/src/docker-driver.ts:79-80` |
| 删除 Shadow | Worker 已有清空某个 Shadow 全部数据的流程 | `apps/worker/src/environment-manager.ts:501` |

## 6. 设计

### 6.1 数据（Service 库）

| 表 | 字段 |
| --- | --- |
| `hosted_specs` | id、名称、CPU、内存、数据盘大小、状态（启用 / 停用）、创建人、时间 |
| `hosted_workers` | Worker ID、可分配 CPU、内存、磁盘、是否接受新实例、更新人、时间 |
| `hosted_instances` | id、Agent、Shadow、规格、托管 Worker（批准时填）、是否允许 root、状态、申请人、审批人、时间 |

容量核算：一台托管 Worker 上已开通实例的规格之和不超过其可分配量。磁盘按每个实例的
「数据盘 + 系统盘上限」计。批准和变更规格时在同一个事务里检查并写入。不做超卖。

### 6.2 调度

- 托管 Worker 不进入其所有者（管理员）的普通 Worker 列表，没有实例的 Shadow 不会被调度上去。
- `kernel.ts` 的两个回调增加一条规则：Shadow 有已开通的实例时，允许的 Worker 和绑定的 Worker
  都是实例所在的那台；否则走账号级的普通逻辑。
- 有实例的 Shadow 不能再手动改 Worker 路由，需先释放。

### 6.3 限额下发

- CPU、内存：容器规格从全局改为按 Shadow 解析。有实例用规格，没有沿用全局值。进程数沿用全局
  值。涉及第 5 节列出的两处取值。
- 磁盘：执行协议的容器规格里新增可选的数据盘上限，只有托管实例会带。
- root：最终生效需要三个条件同时满足——管理员允许、所有者打开 Shadow 的 root 开关、宿主机
  `nosuid` 检查通过。Dashboard 的 root 终端走同一个判断。

### 6.4 托管 Worker（Worker 侧）

`luna worker init --hosted` 写入托管模式。托管模式下：

| 能力 | 做法 | 未就绪时 |
| --- | --- | --- |
| 数据盘硬配额 | 每个 Shadow 的 HOME 目录配一个 XFS project quota，写满时容器内报磁盘已满 | 上报未就绪，管理页显示「磁盘配额未强制」 |
| 系统盘上限 | 容器启动时加 `--storage-opt size`，大小是托管 Worker 的配置项，默认 20G | 同上 |
| 网络隔离 | 创建 Docker 网络时关闭容器间互访；容器仍可访问宿主机回调、Service 和外网 | 上报未就绪，管理页显示「网络未隔离」 |
| 用量上报 | 随容器列表上报每个实例的数据盘已用量 | 显示为未知 |

部署要求（写进部署手册）：

- Worker 数据目录和 Docker 数据目录都在以 `prjquota` 挂载的 XFS 盘上。
- 设置目录配额需要宿主机 root 权限，而 Worker 以普通账户运行。计划由 Worker 起一个临时的
  特权容器来执行，做法与现有清理 root 文件的辅助容器相同（`apps/worker/src/docker-driver.ts:282`），
  不需要 sudo 规则。它在真实机器上是否可行由阶段 4 实测；不可行时退回到一条只允许执行
  `xfs_quota` 的 sudo 规则。
- 已存在的 Docker 网络不会被改动。托管模式启动时检查网络是否已隔离，没有就上报未就绪，由
  管理员重建网络。

macOS 上两项能力都不就绪，仍可用托管模式做本地联调。

容器里能写文件的四个位置：

| 位置 | 内容 | 限制 |
| --- | --- | --- |
| 数据盘 `/home/luna` | Shadow 的 HOME，宿主机目录挂载，永久保留 | 规格里的磁盘大小，目录配额 |
| 系统盘 | 容器可写层，root 安装的软件和 HOME 以外的文件 | 每台托管 Worker 一个固定上限 |
| `/tmp` | 内存盘 | 计入内存上限 |
| `/data` | Executor 的任务账本，只有容器 root 可写 | 不限 |

数据盘的生命周期：审批通过后 Worker 在创建目录时设好上限；改规格时改上限，立即生效，不用停
容器；释放时清空目录并撤销配额。写满后任务里的写操作报磁盘已满，由用户清理或管理员升规格。

没有采用带 `size` 的 Docker 数据卷，原因：

- 它底层是同一套目录配额，对文件系统的要求不变，能否被绕过的结论也相同。
- Docker 没有修改已建数据卷大小的命令，改规格仍要 Worker 自己改配额，或新建卷再拷数据。
- 数据在 Docker 的私有目录里，Worker 账户读不到（macOS 上在虚拟机里）。Worker 现在直接读写
  HOME 的地方（`shadow-layout.ts`、`shadow-mounts.ts`、`shadow-preparation.ts`、
  `docker-driver.ts`）都要改成经容器读写，且只有托管 Worker 这样改会形成两套写法。
- 它唯一的好处是 Worker 不需要 root 权限去设配额，这一点用上面的临时特权容器同样能做到。

### 6.5 接口与 Dashboard

管理员（平台管理页新增「托管容器」）：

- 规格：增、改名、停用。
- 托管 Worker：登记、修改可分配量、停止接受新实例；显示各项能力是否就绪、已分配和剩余容量。
- 实例：待审批列表，批准（可勾选允许 root）、拒绝；已开通列表，改规格、改 root、释放；显示
  所属账号、Agent、Shadow 和数据盘用量。

用户：

- Shadow 的 Worker 路由设置多一个「托管容器」选项：选规格并申请，查看状态，撤回申请，释放。
- 容器页照常列出托管实例的容器，可开终端和桌面；显示规格和数据盘用量。root 终端受管理员
  开关控制。

权限：规格和托管 Worker 只有平台管理员能管理；申请和释放只有 Agent 所有者能操作；用户看不到
托管 Worker 本身及其上的其他容器。

## 7. 阶段与完成条件

每个阶段都先跑相关测试、`bun run typecheck`、`bun run build`，再重启 8090 上的真实 Service
并用 `lsof -nP -iTCP:8090 -sTCP:LISTEN` 确认监听。

| 阶段 | 内容 | 验证 |
| --- | --- | --- |
| 1 | 三张表、管理员接口和管理页；容量核算 | 浏览器登录真实 Dashboard，建规格、登记托管 Worker；超出容量的批准被拒绝 |
| 2 | 申请、审批、释放；调度准入 | 本地起第二个 Worker 作为托管池。已开通的 Shadow 跑通一个真实任务且落在托管 Worker；未开通的 Shadow 上不去；释放后托管机上的数据被清空 |
| 3 | 按实例下发 CPU、内存、root | `docker inspect` 核对限额；改规格后空闲时生效；管理员关闭 root 时 root 终端被拒绝 |
| 4 | 磁盘配额、系统盘上限、网络隔离、用量上报 | 在 Linux 机器上实测：写满数据盘报错、写满系统盘报错、改规格后新上限立即生效、两个实例的容器互相不通、Dashboard 显示的用量与实际一致；并完成第 10 节里标为阶段 4 实测的各项 |
| 5 | 文档 | 见第 8 节 |

阶段 1 到 3 可以在 macOS 上完成。阶段 4 必须在 Linux 上验证，不能以单元测试代替。

## 8. 文档

- 新增 `docs/designs/hosted-containers.md`（现状文档）。
- 更新 `execution-runtime-foundation.md`（按 Shadow 的限额、托管准入）、
  `worker-storage-layout.md`（配额与目录）、`runner-sandbox.md`（root 的第三个条件、网络）、
  `database-schema.md`、`dashboard.md`、`auth-and-permissions.md`。
- 更新 `docs/runbooks/deploy-luna.md`：托管 Worker 的磁盘、挂载选项、sudo 规则和网络要求。

## 9. 不做

- 计费、自助购买、到期回收、账号额度。
- 超卖。
- gVisor / Kata 等更强的隔离。
- 开通、释放、换机器时迁移文件。托管 Worker 宕机后，由管理员释放实例并重新审批到别的机器，
  数据不保留。
- 虚拟机底座。以后要做时，一个实例对应一台按规格开出的虚拟机，规格、实例、申请审批不变。

## 10. 待办与风险

| 项 | 状态 |
| --- | --- |
| 阶段 4 的 Linux 验证机：登录方式，以及是否有可以格式化成 XFS 的数据盘 | 待用户提供。阶段 1 到 3 不依赖 |
| 用临时特权容器设置目录配额是否可行 | 未验证，阶段 4 实测；不可行时退回 sudo 规则 |
| Docker 数据目录在 XFS `prjquota` 上时 `--storage-opt size` 的实际表现 | 阶段 4 实测 |
| 目录配额能否被容器内的文件所有者绕过（改掉文件的 project 标记） | 未验证，阶段 4 实测。若能绕过，配额只防误用不防故意，或改用每个 Shadow 一个固定大小的镜像文件 |
| 容器内 `df` 是否显示配额大小而不是整块盘 | 未验证，阶段 4 实测 |
| 同机多租户的容器逃逸风险 | 已告知，内部使用前提下接受 |
| 托管 Worker 上所有容器共用一个 Runner 镜像 | 现有行为，管理员按需选择镜像变体 |

## 11. 实施记录（2026-11-29）

与计划的差异：

- 迁移编号为 `0018_hosted_containers`。
- 设置目录配额的提权方式：特权辅助容器进入宿主机 PID 命名空间，用 `nsenter` 在宿主机挂载命名空间里运行宿主机的
  `xfs_quota`（需要宿主机装 `xfsprogs`、镜像有 `nsenter`），未用 sudo 规则。
- 释放时数据清理沿用 Shadow 删除的规则：该 Shadow 在托管 Worker 上仍有任务或准备记录时等待，每分钟重试。
- 管理页把「托管容器」放在平台管理后台菜单中；用户入口在分身「编辑设置」里。

已验证：

- 类型检查、构建；新增测试：Service 侧 6 项（容量核算、规格不可改、准入与绑定、root 三条件、释放与删除、接口权限），
  Worker 侧配额模块 5 项（只做挂载解析与命令构造，不在 Mac 上执行任何配额操作）；相关现有测试无新增失败。
- 在 8090 上用本机数据副本：迁移 15 → 18；登记托管 Worker 后它从账号 Workers 列表消失；申请、审批、
  规格与 root 展示、路由锁定（`hosted_instance_routes_shadow`）、容量核算（2C/4G/40G）、释放后保持释放中并重试，
  管理页与分身设置在浏览器中正常。

2026-11-29 在 HostB 上实测（不动生产 Worker，用 `/data00` 上 loop 挂载的 XFS `prjquota` 镜像，结束后已清理）：

- 通过：经特权 nsenter 辅助容器设置配额；写到 1G 报 `No space left on device`；上调到 2G 立即生效；容器内
  `df` 显示 1.0G；用量上报 1073741824 字节；撤销后配额消失；关闭 ICC 的网络中容器间不通、宿主机网关可达，
  对照网络容器间互通；HostB（ext4）上就绪自检正确报告系统盘不支持。
- **发现问题**：Runner（文件属主）能用 `FS_IOC_FSSETXATTR` 把文件和 HOME 目录的 project ID 改成 0，绕过配额；
  带 Worker 能力集的容器 root（无 `CAP_FOWNER`）改不了别人的文件。
- 未测：`--storage-opt size`（HostB 的 Docker 数据目录在 ext4 上）；托管 Worker 上的端到端真实任务。

2026-11-29 HostB 的 `/dev/vdb` 重新格式化为 XFS，挂载 `/data00` 时开启 `prjquota`（fstab 已改，`/var/lib/luna-worker`
的 bind,nosuid 挂载保留），原文件和镜像已恢复，重启后挂载、配额、Docker 和运维 agent 均正常：

- 通过：`docker run --storage-opt size=2G` 后容器内 `df /` 显示 2.0G，写 3G 停在 2.0 GiB。

2026-11-29 配额绕过修复（seccomp）在 HostB 上实测：托管容器使用 Docker 默认 profile，`ioctl` 放行除
`FS_IOC_FSSETXATTR` 以外的所有命令。64 位、int 0x80、x32 三种调用都返回 EPERM，project ID 不变；git、npm、
bun、Python venv/pip、`cp -a`、tar、`chattr`/`lsattr`、伪终端正常。

2026-11-29 端到端（分支 Service 在本机，用 `~/.luna` 副本；HostB 以 `--hosted` 初始化，经 SSH 反向隧道绑定）：

- 通过：Worker 心跳报告三项保障均已强制；登记容量、建规格、申请、审批；真实任务在托管容器中完成；容器为
  2 核 / 4G / 系统盘 10G、带 seccomp profile；HOME 的 project ID 为 100000，写 3G 停在 2G，容器内改 project ID
  返回 EPERM；容器间不通，宿主机回调和外网可达；Service 重启后 Worker 自动重连、容量核算不变；改规格为
  3 核 / 6G / 3G 后容器原地更新（未重建），任务正常回复；释放后容器、HOME、配额和容量全部回收。
- **发现并修复**：以 `--hosted` 启动、尚未登记的 Worker 会被账号下的普通分身调度（实测「本体」被派到 HostB）。
  现在心跳报告托管模式的 Worker 不参与普通准入，实测普通分身返回 `no_scoped_worker_available`。
- 与本功能无关：两个会话的模型请求在网关上游挂起约 25 分钟（同一容器中新的 `codex exec` 13 秒返回），结束
  进程后恢复；Service 停机期间在跑的 Job 会停在 `reconnecting`，Service 恢复后自动结束。
- 遗留：HostB 上保留修复前「本体」的一个普通容器；HostB 的 Worker 已停止并禁用，等接入正式 Service。

原列的未验证项：

- 数据盘写满报错、改规格即时生效、容器内 `df` 显示、文件所有者能否绕过项目配额。
- `--storage-opt size` 限制系统盘。
- 关闭 ICC 后容器间不通、仍能访问宿主机回调与 Service。
- 托管 Worker 上真实任务的端到端执行（本机 Docker 未运行）。

以上各项已于 2026-11-29 在 HostB 上全部验证，见上文记录。
