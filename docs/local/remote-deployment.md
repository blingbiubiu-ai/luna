# HostA / HostB 远程部署环境

本文记录现有两台主机的部署参数、网络拓扑和环境差异。标准初始化、绑定、启动、备份和更新流程统一维护在 [Luna 通用部署指南](../runbooks/deploy-luna.md)，本文不再重复维护另一套流程。

以下是已有部署记录，本次文档整理没有连接远程主机或执行部署。每次操作前先检查真实 systemd 单元和本机配置，以现场状态为准。一次性迁移记录见 [历史部署记录](remote-deployment-history.md)，不作为当前操作步骤。

## 1. 主机职责与参数

| 项目 | HostA | HostB |
| --- | --- | --- |
| SSH 目标 | `wanghuajie.0@10.37.108.127` | `wanghuajie.0@10.37.217.12` |
| 当前职责 | Service + 内嵌 Runtime + 本地 Worker + 模型网关 | 平台共享托管 Worker（`--hosted`），经 relay 绑定 HostA |
| 记录中的代码位置 | 发行目录 `/data00/luna-releases/<commit>`，由 drop-in 指定 | Worker bundle 位于 `/data00/luna-worker-releases/<commit>/luna-worker.js` |
| Service home | `/var/lib/luna` | 不部署独立 Service |
| Worker home | `/var/lib/luna-worker` | `/var/lib/luna-worker`（XFS `prjquota`，bind `nosuid`） |
| Runner 类型 | Android | developer（`luna-runner-developer:latest`） |
| 镜像名 | `luna-runner-android:latest` 或明确发行版 tag | `luna-runner-developer:latest` |
| 运行账户 | `luna` | `luna` |
| 主要单元 | `luna.service`、`luna-worker.service`、`luna-model-gateway.service`、`luna-worker-link.service` | `luna-worker.service`、`luna-worker-link.service` |

两台 Worker 独立保存自己的镜像 digest，不要求相同。HostB 不运行 Service，不执行 Service Runtime 初始化。HostB 只服务平台管理 → 托管容器中审批的实例，不服务普通分身。飞书应用 **桑果**（通道 `feishu-host-b`，原名影小黑）是 HostA Agent「Luna」的分身「桑果」，以托管实例（规格 L）运行在 HostB。

HostB 旧 Service checkout / 单元归档在 `/data00/luna-retired-hostb`，旧 Service 状态位于 `/var/lib/luna-retired-hostb`。这些目录不是当前更新目标。

选择操作主机：

```bash
export SSH_TARGET='wanghuajie.0@10.37.108.127' # HostA
# 操作 HostB 时改为：
# export SSH_TARGET='wanghuajie.0@10.37.217.12'
```

先检查实际单元、工作目录和端口：

```bash
ssh "$SSH_TARGET" 'sudo -n systemctl show luna-worker.service -p User -p WorkingDirectory -p ExecStart -p EnvironmentFiles --no-pager'
ssh "$SSH_TARGET" 'sudo -n systemctl cat luna-worker-link.service'
ssh "$SSH_TARGET" 'sudo -n ss -ltnp'
# 仅 HostA 执行
ssh "$SSH_TARGET" 'sudo -n systemctl show luna.service -p User -p WorkingDirectory -p ExecStart -p EnvironmentFiles --no-pager'
```

不要把通用指南中的 `/opt/luna` 直接套用到 HostB；使用现场 unit 中的 Worker bundle 路径。只传输和更新对应组件，不向 HostB 覆盖 Service checkout 或恢复旧 Service 单元。

## 2. 操作入口

| 操作 | 标准步骤 | HostA / HostB 差异 |
| --- | --- | --- |
| 新部署或重新部署 | [组件与部署方式](../runbooks/deploy-luna.md#1-组件与部署方式)、[源码与构建](../runbooks/deploy-luna.md#3-获取源码与构建) | HostA 同机部署；HostB 仅部署 Worker |
| 准备镜像 | [Worker 镜像](../runbooks/deploy-luna.md#4-在-worker-主机准备镜像) | 两台均选择 Android；内部源见第 4 节 |
| 初始化 Service | [初始化并启动 Service](../runbooks/deploy-luna.md#5-初始化并启动-service) | 只在 HostA 首次执行，已有 Runtime 不重复 init |
| 初始化 Worker | [Worker 本地环境](../runbooks/deploy-luna.md#6-初始化-worker-本地环境) | 两台均选择 Android；已有 worker.json 不重复 init |
| 绑定 Worker | [绑定 Worker](../runbooks/deploy-luna.md#7-绑定-worker) | HostA 首次同机注册用 --local；HostB 通过 relay 使用 Agent 绑定码 |
| 启动与验收 | [启动 Worker 与验收](../runbooks/deploy-luna.md#8-启动-worker-与验收) | HostA 验证 Service；两台分别验证 Worker；额外验证 relay 和模型网关 |
| 版本更新、镜像切换、回退 | [更新与回退](../runbooks/deploy-luna.md#9-更新镜像切换与回退) | 两台分别处理 Worker；Service / 数据库更新只在 HostA |
| 故障排查 | [常见问题](../runbooks/deploy-luna.md#10-常见问题) | 网络问题同时检查第 3 节 relay / proxy |

`worker.json` 保存本地执行配置，`binding.json` 保存连接身份。Runtime 没有镜像字段。init / bind / start 的职责、旧格式处理和完整命令只在通用指南维护。

升级前记录各 unit 的 ExecStart、发行版 commit、各 Worker 固定 digest 和绑定 origin。已有绑定使用原 Service origin，不能为图方便换成另一个域名或 relay 地址。保留各组件的配置、数据库和密钥，按通用指南排空与备份；不要重复 init 来更新镜像。

## 3. 现有网络拓扑

### 3.1 HostB → HostA 的双向 TLS relay

```text
HostB Worker
  → HostB 本机 relay :18090
  → 双向 TLS → HostA :8443
  → HostA Service 127.0.0.1:8090
```

两台主机的 `luna-worker-link.service` 管理这条链路。HostB 的 18090 入口监听回环及 Docker bridge gateway，供本机 Worker 和容器请求使用。HostB 的 Executor 回调监听 Docker bridge gateway 的 8192 端口。

普通远程部署采用 HTTPS origin；这组主机使用已配置的 relay。HostB 的绑定 origin 应从受保护的 `binding.json.serviceUrl` 和 relay unit 核对，本机回环 HTTP 入口由跨机双向 TLS 链路保护。HostB 通过 relay 绑定仍是远程 Worker，不使用 `--local`，也不读取 HostA 私有 Runtime 文件。

验收这条链路时分别检查：

- 两端 relay unit 正常、证书与监听配置有效。
- HostB 本机 relay 能访问 HostA 的 Service 健康接口。
- Worker 长连接能够建立，Dashboard 显示在线和就绪。
- 容器访问 Service 和 Executor 回调均可达，真实任务能完成结算。

更新代码时保留 relay 的证书、私钥和 systemd 配置。不要用标准 Worker 单元覆盖 relay 单元，也不要将 Worker / Executor 控制端口公开。

证书（2026-11-29 重签，有效期 10 年）：两端都在 `/etc/luna-worker-link`，HostA 有 `ca.crt`、`server.crt`（SAN `IP:10.37.108.127`）、`server.key`，HostB 有 `ca.crt`、`client.crt`、`client.key`；私钥为 `root:luna 0640`。签发用的 CA 私钥在 HostA `/root/luna-worker-link-ca/ca.key`（root 0600），需要新客户端证书时用它签发。HostA 服务端只接受来自 `10.37.217.12` 的连接。

### 3.2 内部代理与旁路

已有环境使用开发代理 `http://sys-proxy-rd-relay.byted.org:8118`。按组件配置，保持公共仓库与源码环境中立：

| 位置 | 用途 |
| --- | --- |
| `/etc/systemd/system/docker.service.d/proxy.conf` | Docker daemon 拉取镜像 |
| `/etc/systemd/system/luna.service.d/proxy.conf`（HostA） | Service 侧网络请求 |
| 运行账户的 Docker client config | 以该账户构建镜像和启动容器时的代理设置；以 HOME 和现场文件为准 |
| Worker 专用 `.env` / 现场 drop-in | 如 Worker 自身需要代理，检查其实际配置，不依赖 Service 环境继承 |

代理变量保留大写和小写形式。旁路必须明确包含 `localhost`、`127.0.0.1`、`::1`、`host.docker.internal`，并保留 ByteDance、飞书、relay、网关及私有网络目的地。单独的 `127.0.0.0/8` 不足以替代 Bun 客户端的精确回环匹配。

原部署记录中的旁路集合如下；配置时结合现场追加精确回环 / Docker host 名，不删除已有业务目的地：

```text
localhost,127.0.0.1,::1,host.docker.internal,.byted.org,byted.org,.bytedance.net,bytedance.net,.feishu.cn,feishu.cn,127.0.0.0/8,169.254.0.0/16,100.64.0.0/10,172.16.0.0/12,192.168.0.0/16,10.0.0.0/8,fe80::/10,fd00::/8,33.0.0.0/8,2605:340:CD00::/40,64:ff9b::/96,64:ff9b:1::/48
```

飞书请求应直接访问目的地，旧记录曾观察到代理使 multipart 上传断连。systemd drop-in 为 root 所有、0644；含敏感配置的 Docker client config 为 `luna:luna`、0600。变更时仅重启受影响组件，Docker 重启前先排空 Worker 工作。检查代理变量是否存在时不要输出其值。

## 4. OS 与内部构建源

### 4.1 veLinux 环境

已有主机记录为 veLinux GNU/Linux 2、x86-64。包管理需要注意该镜像的 `security-global-root-ca` 兼容处理；已有处理步骤保存在 [历史新主机 provisioning 文档](../runbooks/provision-new-luna-host.md)。该旧文档整体不是当前 init / bind 操作入口，只参考与现场 OS 相符的包管理部分。

NodeSource nodejs 包已包含 npm，不应再混装 Debian 的独立 npm 包。Worker 使用 Docker 组权限；构建所需 Bun 和辅助命令应能由实际构建账户执行。

### 4.2 内部镜像与包源

这组主机访问 Docker Hub、Debian 和公共 npm 源可能受限。可使用下列环境覆盖，标准镜像构建及分发步骤仍按 [通用指南第 4 节](../runbooks/deploy-luna.md#4-在-worker-主机准备镜像)：

| 依赖 | 环境内来源 |
| --- | --- |
| Node 22 slim | `hub.byted.org/node:22-slim` |
| Debian 包 | `mirrors.byted.org` |
| npm 包 | `https://bnpm.byted.org` |

公共运行层的 Node 镜像可通过构建脚本的 `LUNA_NODE_IMAGE` 覆盖。首次构建 Android 工具链资源镜像时，当前脚本不将该变量传入 `Dockerfile.android-base`；应显式构建资源镜像并传 `NODE_IMAGE`，或在构建机器使用可达的默认源，再分发最终镜像。

Debian / npm 源只调整干净发行版的部署或构建副本，不修改公共仓库的 Dockerfile。受影响的文件是 `Dockerfile.base`、`Dockerfile.android` 和 `Dockerfile.android-base`。不要对已经调整过的副本重复叠加替换；保留原始发行版和补丁记录，以便回退。

`RUNNER_BASE_IMAGE` 和 Android 资源源镜像属于构建链路。Worker 运行时只需要最终 Android 镜像。两台 Worker 选择 Android，但可独立固定不同发行版的 digest。

## 5. HostA 的业务资源与模型网关

### 5.1 插件 marketplace

可信 marketplace 记录为 `https://code.byted.org/wanghuajie.0/luna-plugins`，分支 `main`，缓存位于 `/var/lib/luna/plugins/marketplace/trusted`。维护 Service 的 marketplace 配置和版本选择；HostB 的 Worker 通过资源协议获取已授权的执行资源，不维护独立 Service marketplace。

构建部署前，确认相应插件发行版已经发布到 `main`。HostA 的 Service 账户使用仓库专用 SSH URL rewrite 和固定 Codebase host key，访问检查可在 HostA 执行：

```bash
sudo -u luna env HOME=/var/lib/luna GIT_TERMINAL_PROMPT=0   git ls-remote https://code.byted.org/wanghuajie.0/luna-plugins refs/heads/main
```

通过 Dashboard 显式选择和暂存本次需要的插件版本，不自动升级全部已启用插件。支持插件命令运行目录的新版本应先部署对应 Service 代码，再激活插件；按通用升级流程重启和验证实际调用。

### 5.2 模型网关

已有 Profile 记录名为 `HostA LLM Gateway`：

| 项目 | 记录值 |
| --- | --- |
| Runner 类型 | `codex` |
| 模型 | `trae-deepseek-v4.1-flash` |
| Provider 模式 | Custom gateway，`CODEX_PROVIDER_MODE=gateway` |
| Base URL | `http://10.37.108.127:8317/v1` |
| 协议 | Responses API over HTTP，禁用 WebSocket |

模型连接和 `OPENAI_API_KEY` 由 HostA Service 的数据库 Profile 管理并加密保存。HostB Runner 通过 HostA Agent / Profile 执行，模型凭据不作为 Worker bind 参数。实际 Profile 名称、状态与激活版本应在 Dashboard 核对，不据此重建或覆盖密钥。

两台主机的执行都依赖 HostA 的模型网关。Service 健康 API 正常不代表网关可用；更新后应单独做模型连接测试和真实任务验证。

插件模型（TRAE）由 Luna 自己的模型网关 `luna-model-gateway.service` 提供，与上表的 8317 网关不是同一个进程：模型端口 `0.0.0.0:8095`，管理端口 `127.0.0.1:8096`，home `/var/lib/luna/model-gateway`（`admin.token` 为 luna 0600），drop-in `90-platform.conf` 指定发行目录，`proxy.conf` 复制自 `luna.service`。重启 Service 不影响它；只有更新网关 bundle 或插件版本时才重启。HostB `worker.json` 的 `modelGatewayUrl` 为 `http://10.37.108.127:8095`（HostB 可直连）。

### 5.3 Knowledge、通道与密钥

HostA 的知识库按 Agent 隔离，仓库位于 `/var/lib/luna/agents/<agentId>/knowledge`，Git 来源与初始化状态保存在同级的 `knowledge-source.json`。Agent 设置支持填写 Git 地址及可选分支，保存后自动初始化；仓库根目录直接包含 `wiki/`、`notes/`、`archive/` 或 `policies/`。已初始化的来源锁定，手动同步只执行快进更新，详见 [Agent 知识库 Git 来源](../designs/agent-knowledge-sources.md)。旧 `/var/lib/luna/nimbus-data` 已不在现场；不要用旧全局 Knowledge 路径或 HostB 的旧 Service 数据更新 Worker。

Service 使用专用 Git deploy key 和固定 host key；凭据路径、授权及旧密钥轮换状态需在现场确认。[历史记录](remote-deployment-history.md) 保留原 Knowledge 迁移和密钥待办，但旧 Runner HOME / SSH / Git 挂载命令不能直接沿用。

通道在 Dashboard 管理。桑果（通道 `feishu-host-b`）对应 HostA Agent 的分身，执行放置在 HostB；HostB 不另起一个 Service 处理同一应用事件。Profile / 通道的加密密钥与 HostA 数据库一起备份，具体保留范围见通用指南。

当前 Worker 的 Runner HOME 按 Agent / Shadow 分隔，见 [Worker 存储布局](worker-storage-layout.md)。旧 `/var/lib/luna-worker/runner-home/runners` 只出现在历史操作中，不作为新格式的目录假设或验收路径。

## 6. 这组主机的发布验收

先执行 [通用验收](../runbooks/deploy-luna.md#8-启动-worker-与验收)，再完成环境专属检查：

| 范围 | 额外检查 |
| --- | --- |
| HostA Service | 真实 unit 路径、Service / Runtime 状态、Dashboard、已激活 Profile 和本次插件版本 |
| HostA Worker | 独立 worker.json / binding.json、Android digest、本地 Worker 授权和真实任务 |
| HostB Worker | Worker bundle 路径、原绑定 origin、Android digest、在线和就绪、分身放置 |
| relay | 两端 unit、HostB 18090 → HostA 8090、WebSocket 和容器回调可达 |
| 模型网关 | HostA 8317 网关、连接测试、HostA / HostB Runner 的实际模型请求 |
| 飞书 | 桑果实际接收、执行和发送链路 |

HostB 仅更新 Worker 或镜像时，不重启已归档的旧 Service。Worker 镜像更新遵循自己的 drain / 停止 / 修改 digest / 重启流程；只重启 HostA Service 不会切换某个 Worker 的镜像。

## 7. 文档维护边界

- 标准命令、配置职责、安装与更新顺序只修改 [通用部署指南](../runbooks/deploy-luna.md)。
- 主机角色、路径、网络、代理、内部源、业务资源与网关变化只修改本文。
- 一次性迁移和过去的故障处理记入 [历史记录](remote-deployment-history.md)，标明时间、适用版本和是否完成，不混入当前步骤。
- 主机路径或配置变化应以现场检查结果更新记录，不从旧部署命令推断当前状态。

## 8. 最近一次知识库功能部署（2026-11-20）

- HostA Service / Dashboard 发行目录：`/data00/luna-releases/2d08486`；Service 主进程已切换并监听 8090，健康接口正常。
- HostA Worker 保持 `c7527fa`；HostA 与 HostB 两台 Worker 均在线、空闲。
- 备份：`/var/lib/luna/deploy-backups/knowledge-git-source-2d08486`，包含一致的 SQLite 数据库备份、Service / Worker drop-in、Service env、配置及原 Git 配置。
- Service 账户的登录 home 是 `/nonexistent`。知识库 Git 操作显式使用 `/var/lib/luna/.gitconfig`，保留已有 `core.sshCommand` 和固定 host key。为 nimbus-data 的标准 SSH / HTTPS 地址添加了仓库专用 URL rewrite，复用原有 SSH 别名及凭据；没有新增或轮换密钥。
- 已验证标准 Git 地址可读取 `nimbus-data` 的 main（`784fdcf`）。真实 Agent 设置页面显示此仓库已就绪，分支 main，提交 `784fdcfe81f2`。
- 页面检查通过 SSH 转发连接真实 HostA API；由于私网直连前端资源下载缓慢，验证代理使用了与远端发行文件 SHA256 相同的本地 JS/CSS。没有使用模拟 API 或组件测试代替浏览器验证。临时转发和验证代理在检查完成后停止。
- 需要回退时，恢复备份中的 `90-platform.conf` 与原 Git 配置，daemon-reload 后重启 Service。此版本没有数据库迁移，不应直接覆盖仍在接收消息的数据库。

## 9. 目录逐层加载部署（2026-11-21，已完成）

- 目录加载功能 `79ba5811` 与长路径布局修复 `b537a47a` 已部署至 `/data00/luna-releases/b537a47`。Service bundle、Dashboard JS/CSS 的 SHA256 与本地一致。
- 切换前确认未结算调用、待处理 inbox、运行中任务均为 0，HostA / HostB 两台 Worker 在线且占用均为 0。
- 备份位于 `/var/lib/luna/deploy-backups/knowledge-directory-79ba581`，包含一致 SQLite 备份、原 Service drop-in 和 Service env；数据库及 env 权限为 0600，目录权限为 0700。
- Service drop-in 最终从 `2d08486` 经 `79ba581` 切换至 `b537a47`；daemon-reload / restart 后新进程 PID 2212469，8090 正常监听，健康接口正常。Worker 保持原版本，两台重连后在线空闲。
- 真实授权接口验证：根目录仅 4 个目录，`wiki` 直接子项 13 个，`wiki/domains` 16 个文件；`playback` 搜索返回 14 个文件名匹配、500 条正文匹配，`wiki/index.md` 正常读取。
- 在用户现有 Chrome 的 HostA 页面直接刷新并验收：初始显示 4 个折叠根目录、逐层展开 wiki/domains、搜索未展开 concepts 目录中的文件并直接打开正文。最终再次验证长路径搜索：左栏右边界 668px、正文左边界 684px，页面没有左右栏重叠。此次没有使用验证代理或模拟 API。
- 布局修复切换前的额外备份：`/var/lib/luna/deploy-backups/knowledge-layout-b537a47`，含一致数据库备份与 `79ba581` 的 Service drop-in。
- 回退完整功能时恢复 `knowledge-directory-79ba581` 备份中的 `90-platform.conf`，daemon-reload 后重启 Service。此版本没有数据库迁移，不应直接覆盖仍在接收消息的数据库。

## 10. 技能 YAML 元数据修复部署（2026-11-21）

- 修复提交 `c953a1cd`，Service 最终发行目录 `/data00/luna-releases/c953a1c`；原目录为 `b537a47`。
- `luna-listening`、`luna-memory`、`luna-schedules`、`luna-users` 的 description 使用合法 YAML `>-` 字符串，保留描述与正文语义；原来的未引用冒号使 Dashboard 元数据解析失败。
- 回归测试验证源码中的每个内置 skill 在 materialize 后都能通过列表与详情接口发现。相关测试 6 项通过，typecheck、完整构建通过；本地真实服务 8090 重启后 API 和页面均列出 10 项。
- 部署前任务、未结算调用、待处理 inbox 和两台 Worker 占用均为 0。备份 `/var/lib/luna/deploy-backups/skills-frontmatter-c953a1c` 包含一致数据库备份与原 Service drop-in。
- HostA 新 Service PID 2215295，8090 监听正常，health 正常。线上 API 返回 10 项，修复的 4 个详情逐一与发行文件一致；现有 Chrome 页面显示 10 已安装，luna-listening 正文可打开。两台 Worker 在线、ready、occupied 0。
- 本次未改 Worker 程序。回退时恢复备份的 Service drop-in 并 daemon-reload/restart；无需数据库回退。

## 11. Runner /tmp 支持执行部署（2026-11-21）

- Worker 提交 `849a0e09`：显式 `/tmp:rw,exec,nosuid,nodev,mode=1777`。HostA Worker 使用 `/data00/luna-releases/849a0e0/dist/luna-worker.js`，HostB Worker 使用 `/data00/luna-worker-releases/849a0e0/luna-worker.js`；bundle SHA256 均为 `6603ee2b2f6f7666b01756cb2c46412d0d02ca596a319a21fc7157650c54aee9`。Service 保持 `c953a1c`。
- 用户已确认允许重建容器。升级前 Agent 的两台 Worker 分配暂停，调用/inbox/任务、Executor activeJobs/activeStreams 与 Worker occupied 均为 0；完成后分配恢复 paused=false。
- 两台机器的备份均在 `/var/lib/luna-worker/deploy-backups/tmp-exec-849a0e0`，含一致 Worker SQLite 备份、配置、binding、env、原 unit/drop-in 和 `container-backup.json`。原三个系统盘通过 docker commit 保存成 `luna-system-backup:tmp-exec-849a0e0-<旧容器ID>` 的本机镜像，原容器 ID 为 HostA `0a80342953d9`、HostB `2b14c675fe30` / `e2e42b6614c5`。
- 正常 Service provisioning 流程重建景小白（HostA）及本体/桑果（HostB）。新容器 ID 分别为 `7286c22c9ba1`、`d76ff307ea3a`、`9fcffed366da`；逐台核对 HOME source 和 `/data` volume name 与备份一致。
- 三台容器实际 `/proc/mounts` 为 `/tmp tmpfs rw,nosuid,nodev,relatime`，无 noexec。以 Worker 的非 root Runner UID 999 创建 mktemp 目录、写入 chmod 700 的脚本并直接执行，均返回 tmp-exec-ok，检查目录由 trap 删除。
- 相关测试 9 pass / 1 Docker opt-in skip，typecheck/build 通过；先前独立 Docker 非 root 验证也复现了旧挂载写成功但执行失败、新挂载两者成功。本地真实 Service 重启并通过 8090 监听与 health 检查。
- HostA / HostB Worker PID 分别为 2285469 / 2231285。最终 Service health 正常、两台 Worker connected/ready、occupied 0。旧系统盘快照保留用于按需恢复；回退 Worker unit 不会自动恢复其内容。

## 12. Task / Work 进度聚合部署（2026-11-21）

- 提交 `b6f100a6` 已部署至 HostA `/data00/luna-releases/b6f100a6`，仅切换 Service；两台 Worker 保持 `849a0e0`，容器未重建。Service bundle SHA256 为 `1a3fb67e7aed3bc9ceae7a0e5388cbe484cc5756388774dc271adff00524aba4`，与本地一致。
- 备份 `/var/lib/luna/deploy-backups/progress-b6f100a6` 包含一致 SQLite 备份、原 Service drop-in、env 和切换前 active invocation 身份。没有新增表或列，无需数据库迁移。普通状态卡 `maxVisibleSteps` 仍为 32。
- 部署时景小白的「跟进 Bits MR 8625303：Review 与钟馗检测修复」仍在运行。用户明确要求部署并验收自动接续。已核对旧发行版的停机流程先 detach 再 abort 本地句柄，保留 Worker Job；额外进程恢复测试 1 pass / 23 assertions。
- Service 停机切换期间 8090 暂时不可用；新进程 PID `2401748`，监听 8090、health 正常，两台 Worker connected/ready，景小白 activeJobs=1。
- 任务 Run `task_run_531884f9-da04-4bab-913f-737245cb7aaf` 与 Job `7f335401-23b9-4c14-85e8-716c24dac6d3` 保持原身份。状态仍 running / active，无 error；Job cursor 从备份的 2552 增至 2554，credentials_revision 从 1 增至 2，确认重启后自动接续原 Job。新 Service 收到 Build #8 通过、准备推送最终提交的进度，Native 进度通知 attempt 已 sent；未额外发送人工测试消息，未宣称任务已完成。
- 回退可恢复备份的 `90-platform.conf` 并 daemon-reload/restart Service；无需回退数据库。完整测试、typecheck/build 和本地真实 API / Dashboard 聚合验收已在提交前完成。


## 13. Native 进度上限调整与重放去重部署（2026-11-21）

- HostA Service 切换到 `/data00/luna-releases/a140210a`，包含上限提交 `a140210a` 和重放去重 `555776b9`。普通条目最多 300（含标题），普通事件预算 252 KiB，另留 4 KiB / 6 个展示节点给提示和终态，总预算 256 KiB；每次 PUT 仍最多 8 KiB。
- Service bundle SHA256 `24e37f6c7c9440e8331eda31db70b9f60d648a5f6df6b620b90ac4570d69c789`，本地和远端一致。新 Service PID `2407637`，8090 监听及 health 正常；两台 Worker connected/ready，未更新 Worker 或重建容器。
- 一致 SQLite、原 drop-in/env 备份在 `/var/lib/luna/deploy-backups/progress-budget-300`，权限目录 0700、数据和 env 0600。无需数据库迁移。
- 当前任务 Run / Job 保持原身份，Job `7f335401-23b9-4c14-85e8-716c24dac6d3` 仍 active，凭据版本升至 3。恢复前后历史正文记录数均为 2，未因此次重连再次重复写入。旧 Native 卡保持 exhausted=true，没有自动恢复或人工重发。
- 相关 Native / 通知测试 16 pass / 100 assertions，typecheck 和完整构建通过；当前 bundle 在本地真实 8090 上执行进程重启恢复验收，1 pass / 24 assertions。最后本地真实服务恢复至 PID 12135，监听和 health 正常。未发送额外飞书压力测试消息，300 条 / 256 KiB 是 Luna 预算，不是已确认的飞书客户端容量保证。
- 回退可恢复备份的 Service drop-in 并 daemon-reload/restart；不需要数据库回退。


## 14. Native 逐条工具展示、批量发送（2026-11-21）

- 提交 `971f9069` 部署至 HostA `/data00/luna-releases/971f9069`，仅更新 Service；Worker/容器保持原状。Service bundle SHA256 `d6d5280a87be7a56dcff1948cb6d7a893597893123317f5a9570e6e4aaea1a46` 与本地一致，新 PID 2429391，health 正常，两台 Worker connected/ready。
- 工具事件仍每 5 秒批量发送，Native 展示独立工具节点、类别图标和原操作标题；公开正文触发立即 flush，并排在之前积攒的工具事件之后。结果更新已有节点不再多占展示条数；维持 300 节点 / 256 KiB 预算。已有工具结果可在条数触顶后、普通字节预算内继续更新。
- Task 时间线每批仍只写摘要，JSON 新增可选 nativeText，仅保存该批公开正文，恢复时不把工具统计摘要发成 Native 正文。工具事件独立通过有界内存传递，投递可靠性仍沿用已有 delivery payload/checkpoint。终态前排空最后工具批次。没有新表或迁移。
- 测试第一组 40 pass / 263 assertions，补充 Native + Task 热路径 + 进程恢复测试 23 pass / 159 assertions；typecheck/build 通过。本地当前 bundle 的真实 8090 进程恢复、两次工具观察形成一条摘要、报告 API 验收 1 pass / 28 assertions，常驻 Service 最后 PID 58955。
- 备份 `/var/lib/luna/deploy-backups/native-individual-nodes` 含一致 SQLite、原 drop-in/env 和 active invocation 身份。当前 Run `task_run_b140f271-2a30-4825-b253-414d85979da4`、Job `0611c9c2-5e2f-4dd2-a876-302e9a6882a3` 接续，仍 running/active；credentials_revision=2。
- 线上观察到新的批次摘要 nativeText 为空，投递 payload 包含工具 start/result、名称和标题，没有“工具进度”统计正文。但当前 Native 卡 `om_x100b7f2d4134f8a0c1e186538b1d4e0` 有 pending=append、确认条目数 130，后续 delivery 报 outcome unknown，保护逻辑暂停追加。此次没有取得新节点的飞书发送成功回执，不能宣称客户端展示已验证；已请求用户确认是否重发新卡，尚未批准/执行。不得直接清除 pending 冒险重复追加。
- 回退恢复备份的 Service drop-in 并 daemon-reload/restart；无需数据库回退。


## 15. 实时逐事件进度、移除工具业务摘要（2026-11-21）

- 提交 `6e5f82a3` 部署至 HostA `/data00/luna-releases/6e5f82a3`。仅重启 Service，PID 2442050，8090 监听和 health 正常，两台 Worker connected/ready。Worker 和容器未更新。Service bundle SHA256 `cea7622fed60ab1aeeb396d4502f903e1bd07860a59a67b59abc6b50aee535ad` 与本地一致。
- 共享模块改为 `LiveProgress`，删除 5 秒定时器、计数聚合和工具摘要入库。工具开始、结果、正文立即进入串行队列，每次一个事件；待发送最多 600，内存卡片投影最多 200。结果替换内存中的原工具步骤。Native 保留 300 节点 / 256 KiB / 8 KiB 请求预算，普通卡 maxVisibleSteps=32。
- Task 工具不写 timeline_events；公开正文和生命周期/结果照常持久化。现有 delivery payload/receipts 和 Native checkpoint 保留。Work Native update key 加入事件 payload fingerprint，防止同标题 start/result 被错误判作重复请求。无需数据库迁移，没有提示词变更。
- 测试 42 pass / 290 assertions；附加 Work 请求键回归 1 pass / 2 assertions；typecheck/build 通过。最终当前 bundle 在真实本地 8090 上完成进程恢复、工具零时间线写入、正文/报告 API 验收 1 pass / 28 assertions。本地最后常驻 PID 67624，监听和 health 正常。
- 备份 `/var/lib/luna/deploy-backups/live-progress` 含一致 SQLite、原 Service drop-in/env、切换前 active invocation。当前 Job `0611c9c2-5e2f-4dd2-a876-302e9a6882a3` 保持原身份，active、cursor=973、credentials_revision=3。
- 线上新进程后已有工具 start/result 投递，payload 每次 nativeCount=1，时间线只有 runner.started，没有继续写工具统计摘要。当前卡原有 pending append 未解除，delivery 仍报 outcome unknown；因此未宣称飞书实时展示已成功，也没有人工重发卡片（先前的重发确认仍未获批准）。任务继续运行，只有此卡追加被隔离。
- 回退可恢复备份 Service drop-in 并 daemon-reload/restart；无需恢复数据库。


## 16. 任务工作台全宽改版与回复引用/@ 自主决策部署（2026-11-22）

- 合并线上已运行的 `codex/unified-task-progress`（`a29f248d`）与 `main` 上的任务列表/详情改版（`bd4ba624`、`98a3d2ff`）、单聊 `surface_kind` 保护与修复（`1ddf72f3`）、回复引用/`@` 交由 Agent 自主决策（`a405d467`），形成统一发行提交 `0a2363f8`（`0a2363f8358ec0be3a53bb82fac563b51504118b`）并部署至 HostA `/data00/luna-releases/0a2363f8`。
- 仅更新 HostA Service 与 Dashboard 静态资源；HostA / HostB 两台 Worker 与容器保持 `849a0e0` 不变。`dist/luna-service.js` SHA256 `98b057fb0f5eeb8fb46a5be9b73a79f87e4f1573f20b6c707d7357b602363e62`、`main.js` SHA256 `1711b4f826d1cde2e83803aa6813413a836873c5602a0a9e82a1df9496889669`、`main.css` SHA256 `99c222b1eb7b1565fc3eadf8b520d96bd6390852ca62eff756d516fd73976b19` 本地与远端及线上 HTTP 响应逐字节一致。
- 备份位于 `/var/lib/luna/deploy-backups/tasks-ui-reply-0a2363f8`（目录 0700，一致 SQLite 备份、原 `90-platform.conf`、Service `.env` 与切换前状态记录均为 0600）。
- HostA `luna.service` 切换重启后新进程 PID `2708226`，8090 监听及 `/api/health` 正常，`feishu-default` 与 `feishu-host-b` 两条飞书长连接均已就绪；切换前无运行中 `task_runs`。本地 Mac 开发服务亦同步运行于 `0a2363f8`（PID `57646`）。
- 回退可恢复 `/var/lib/luna/deploy-backups/tasks-ui-reply-0a2363f8/90-platform.conf`（切回 `a29f248d`）并 `systemctl daemon-reload && systemctl restart luna.service`；无需回退数据库。

## 17. 统一跨会话 `say`/`ask` 协议与多阶段可挂起 Task 部署（2026-11-24）

- 提交 `a4bcb9f3`（`a4bcb9f3ab52cce32f20840f45d56ba2db151e9d`）已同时部署至：
  - **HostA**：`/data00/luna-releases/a4bcb9f3`（同时切换 `luna.service` 自 `16d3a8d5` 与 `luna-worker.service` 自 `07a067dc`）。
  - **HostB**：`/data00/luna-worker-releases/a4bcb9f3/luna-worker.js`（切换 `luna-worker.service` 自 `07a067dc`）。
- 产物 SHA256（本地、HostA、HostB 及 HostA HTTP 响应逐字节一致）：
  - `dist/luna-service.js`：`90a3a8e0a2651535a8108ac1ddadb1917b9f9155371ea55416dfa9a6a414f1c4`
  - `dist/luna-worker.js`：`478f1af822645df74f4cc1cbabfb8ae1f7cbf12618d0fe80c733a6c88304cf11`（双机安装 `runner-runtime/current -> 8aea032a9a0821de`）
  - `dist/luna-client.js`：`db48419bc70f57c64fabb77a3c29df73ab04a7f5af645dd8f8e731954c1eb6b6`
  - `apps/dashboard/dist/main.js`（`/agent/main.js`）：`1cca5cc57bbb3f9ca0a2f9fc2a7a495923935183203f8babfc210884d879d736`
  - `apps/dashboard/dist/main.css`（`/agent/main.css`）：`503a90852a250c83ead4b8f7fd907db4f74b56b640062f7ff5f522da886a49b6`
- 切换前确认 `running_task_runs = 0`、`active_invocations = 0`、双机 Worker `occupied = 0`。一致性备份目录（目录 `0700`、文件 `0600`）：
  - HostA Service：`/var/lib/luna/deploy-backups/protocol-ask-a4bcb9f3`（含停机瞬间刷新的迁移前 `luna.db`、`runtime.sqlite`、`luna-90-platform.conf`、`luna-worker-90-platform.conf`、`.env`、`config.yaml`）
  - HostA Worker：`/var/lib/luna-worker/deploy-backups/protocol-ask-a4bcb9f3`（含 `worker.sqlite`、`worker.json`、`binding.json`）
  - HostB Worker：`/var/lib/luna-worker/deploy-backups/protocol-ask-a4bcb9f3`（含 `worker.sqlite`、`worker.json`、`binding.json`、`luna-worker.service.bak`）
- 切换重启与验收结果：
  - HostA `luna.service` 新进程 PID `3787696`，数据库迁移 `0012_unified_requests_and_task_waiting.sql` 自动执行完成（`__drizzle_migrations` 共 12 条，`correlated_request_events` 与 `task_inbox_events` 已就绪），`:8090` / `:8091` 监听与 `/api/health` 正常，`feishu-default` 与 `feishu-host-b`（影小黑）两条飞书长连接均 `ws client ready`。
  - HostA `luna-worker.service` 新进程 PID `3787786`，HostB `luna-worker.service` 新进程 PID `1321709`；HostB relay `:18090 -> HostA :8443` 健康检查正常；`runtime_workers` 显示两台 Worker（`5e388e01-8179-40d4-87b8-f63c13641034` 与 `2dd93e84-fcbb-46fd-8246-d15f31224969`）均 `ready: true`、`draining: false`、`occupied: 0`。现有容器保留系统盘，空闲容器将在下次分配任务时自动切至新 `runner-runtime` 版本 `8aea032a9a0821de`。
- 回退说明：本版本包含 `0012` 数据库结构迁移（新增列与表）。如需回退至 `16d3a8d5` / `07a067dc`，须先排空并停止 `luna.service` 与双机 `luna-worker.service`，按需评估切换期间新增会话数据后恢复备份中的 `luna-90-platform.conf`、`luna-worker-90-platform.conf`、HostB `luna-worker.service.bak` 及对应 SQLite 快照，再 `daemon-reload` 并重启单元。

## 18. 账号级资源、独立模型网关与托管容器部署（2026-11-29）

- 提交 `9eae3c2a`（合并 main 后的 `worktree-account-resources`，含迁移 `0018_account_resources`、`0019_model_gateway`、`0020_hosted_containers`）。本地 main 已快进到该提交，未推送 origin。
- 产物 SHA256：`dist/luna-service.js` `4138ec341db53f5d…`（主工作区构建与此仅差嵌入路径）、`dist/luna-worker.js` `1d1393c8a3f24ff0…`、`dist/luna-model-gateway.js` `d8566f7c97a176a4…`、`apps/dashboard/dist/main.js` `f1e1d5dc4731effd…`，本地与 HostA / HostB 一致。
- **HostA**：Service 与 Worker 从 `0ec2c521-nowork` 切到 `/data00/luna-releases/9eae3c2a`（node_modules 硬链接自旧发行目录，另加 `@luna/model-gateway` 链接）；新增 `luna-model-gateway.service` 并 enable。迁移共 20 条，插件配置、模型 Profile、Worker 授权迁到账号级；插件密钥被清空，需在插件页重新登录 TRAE。三条飞书长连接就绪，无 error 日志。
- 备份：`/var/lib/luna/deploy-backups/account-resources-9eae3c2a`（luna.db、runtime.sqlite、`.env`、config.yaml、两个原 drop-in、原 relay 证书目录 `luna-worker-link/`）；`/var/lib/luna-worker/deploy-backups/account-resources-9eae3c2a`（worker.sqlite、worker.json、binding.json）。原 drop-in 另存 `90-platform.conf.bak-before-9eae3c2a`。
- **relay**：CA 私钥原先找不到，已重签整套证书（见 3.1），HostA 重启 `luna-worker-link`，HostB 新装客户端单元。
- **HostB**：`/dev/vdb` 已重新格式化为 XFS（`/data00` 挂载 `prjquota`，fstab 已改，`/var/lib/luna-worker` bind `nosuid` 保留），原文件备份在 `/root/data00-backup-20261129/`。旧 Worker（`2dd93e84`）、旧发行目录与 botmux 已删除。新 Worker `c43187be-f25f-4536-9ffa-a5edde881475` 以 `--hosted` 初始化、经 relay 绑定 HostA，单元 `luna-worker.service` 依赖 `luna-worker-link.service`。三项保障（数据盘配额、系统盘上限、网络隔离）均已生效。
- 平台管理登记：HostB 可分配 56 核 / 224G / 450G，每实例系统盘 30G；规格 S 2核/4G/20G、M 4核/8G/50G、L 8核/32G/100G。
- 桑果：从备份恢复原 HOME（133M）到 HostB，托管实例规格 L，未允许 root。Dashboard 会话中的真实任务完成，容器 8 核 / 32G、系统盘 30G、带 seccomp profile，数据盘配额 100G。
- 旧 HostB Worker `2dd93e84` 的记录已清除（备份 `/var/lib/luna/deploy-backups/forget-worker-2dd93e84`）：Service 中桑果绑定它的分流设置已删除（释放托管实例后回到自动分流）；Runtime 中它的注册、绑定、归属、19 条上下文路由、71 条已释放的准备记录已删除；已不存在的 Agent `26cb1d89` 在它上面的 4 个放置已删除；桑果、Luna 两个分身的放置改到已承载其上下文的 Worker（`c43187be`、`5e388e01`），代次不变。已结束的历史任务记录保留。清除后桑果真实任务正常。
- 未处理：Agent「hh」的任务 `task_run_48707914…` 自 2026-11-27 起停在离线 Worker `47053602`（另一用户所有，有一键升级能力，需其上线）；已不存在的 Agent `26cb1d89` 在 HostA 本地 Worker 上还有 1 个放置。
- 回退：本版本含 0018–0020 数据库迁移，不能只换 bundle。需排空并停止 Service、Worker、模型网关，恢复上述备份中的数据库与 drop-in，再 daemon-reload 并重启。

### 18.1 升级兼容性修复（2026-11-29 20:50，`b82111d3`）

- 用 `47053602` 的同一个旧 Worker bundle（`813f2bc11812`，HostA 发行目录 `ca446239`）在 HostB 隔离目录里实测：旧 Service 上绑定 → 停机升级 Service（迁移执行）→ 旧 Worker 能重连 → 一键升级后新 Worker 启动失败、循环重启。原因是旧 `worker.json` 总带 `modelHost`，新配置是严格模式。修复 `2614acf3`：Worker 读取 `worker.json` 时去掉 `modelHost`、`modelPort` 并回写一次。复测一键升级成功，只重启 1 次。
- 部署 `9eae3c2a` 后，HostA Runtime 每次调度循环都失败（约 300 次/分钟）：旧版本存下的准备记录带 `modelProvider`，`releaseSettled` 解析它时抛错，后面的准备都不再释放，Worker 对同一会话的下一轮返回 `context_busy`。桑果 20:13 起的 3 条消息因此卡住。修复 `b82111d3`：Runtime 数据库启动时一次性去掉存量准备记录里的 `modelProvider`，单条坏记录只标记错误不再阻塞。
- HostA Service 与 Worker 切到 `/data00/luna-releases/b82111d3`（`9eae3c2a` 的硬链接副本，只替换改动文件）。Service bundle `95b2ea87ba91`，Worker bundle `9bd5fc9babe3`（manifest 已对外提供）。模型网关未重启，仍用 `9eae3c2a` 目录。备份 `/var/lib/luna/deploy-backups/runtime-fix-b82111d3`，原 drop-in 另存 `90-platform.conf.bak-before-b82111d3`。
- 验证：调度循环失败数 0；桑果的 3 条准备已释放，卡住的消息 20:51 完成，之后 4 个 Job 都成功。HostB 托管 Worker 仍是 `1d1393c8`（它的 `worker.json` 是新格式，不受影响）。
- 2026-11-29 补充 `12b85e8d`：`releaseSettled` 挂在 Runtime 每 200ms 一轮的调度循环上，对离线 Worker 的准备记录每轮都重试并重写错误。现在跳过连不上的 Worker（重连后再释放），错误未变时不再写。HostA 只切换 Service 到 `/data00/luna-releases/12b85e8d`（bundle `1058543514b2`），Worker 与模型网关未动；原 drop-in 另存 `90-platform.conf.bak-before-12b85e8d`。验证：`47053602` 的 12 条记录 30 秒内未被改写，runtime.sqlite 的 WAL 无增长，调度失败 0。
- 2026-11-29 清理：删除 HostB `/root/data00-backup-20261129/`（30G，格式化前备份，不再可用于恢复）；删除已不存在的 Agent `26cb1d89` 在 HostA 本地 Worker 上的最后 1 个放置及其 2 条上下文路由（备份 `/var/lib/luna/deploy-backups/forget-placement-26cb1d89`）；本机 8090 与模型网关改从主工作区 `12b85e8d` 启动，`account-resources` 工作区与分支已删除。
- 2026-11-29 23:33 分身运行环境选择与卡片 UI 优化（`325eddc6`）：HostA Service 切换至 `/data00/luna-releases/325eddc6`（`dist/luna-service.js` `eb5074a7975a…`、`main.js` `87014badc4af…`、`main.css` `449104231cf0…`，HTTP 响应与本地 SHA256 逐字节一致），新 PID `2605450`，`:8090` 与 `/api/health` 正常，三条飞书长连接就绪。Worker 与模型网关未动；原 drop-in 备份于 `/etc/systemd/system/luna.service.d/90-platform.conf.bak-before-325eddc6`，无数据库迁移。
- 2026-11-30 09:13 清理传承启动引导模板过时开关与文案（`3d36735a`）：HostA Service 切换至 `/data00/luna-releases/3d36735a`（`325eddc6` 硬链接副本 + 更新 `apps/dashboard/dist`，`/agent/main.js` `9cfbd78072c9…`、`/agent/main.css` `b2cfd9720613…`，HTTP 响应与本地 SHA256 逐字节一致），新 PID `2762740`，`:8090` 与 `/api/health` 正常。Worker 与模型网关未动；原 drop-in 备份于 `/etc/systemd/system/luna.service.d/90-platform.conf.bak-before-3d36735a`，无数据库迁移。
- 2026-11-30 14:04 按分身事件驱动初始化上线（`b0144956`）：HostA Service 切换至 `/data00/luna-releases/b0144956`（同步 `dist/luna-service.js` `e4a8a5bdfecc…`、`/agent/main.js` `0a8f6f97ad8b…`、`/agent/main.css` `d1648a022c95…` 与 `src/data/drizzle`，HTTP 响应与本地 SHA256 逐字节一致），新 PID `2934650`，`:8090` 与 `/api/health` 正常。切换前已备份 `luna.db` 至 `/var/lib/luna/deploy-backups/pre-b0144956/luna.db`，线下执行一次性 SQL 清理 `template_json.onboarding` 并回填 5 个有历史消息的分身到 `shadow_onboardings`（`default|5`）；原 drop-in 备份于 `/etc/systemd/system/luna.service.d/90-platform.conf.bak-before-b0144956`，Worker 与模型网关未动。

## 19. hh 托管后清理与插件密钥失败修复（2026-11-30）

- hh（Agent `56a55758`）分身 `faa477ae` 于 10:59 开托管实例（L，允许 root，HostB `c43187be`）。主人 11:53 自己改用 GPT-6.1-Sol Profile（`e32317db`）。我代建的 `d9ed55e7`（DeepSeek，指向新登录）后来测试为 invalid，未在用。
- 移除离线 Worker `47053602`（hh 主人账号下唯一 Worker）：删除账号绑定、注册、归属、上下文路由、15 条准备记录；`faa477ae` 放置改到 `c43187be`（代次不变），`0377d770` 放置删除（它现在没有可用 Worker，需申请托管或绑定新 Worker）；任务 `task_run_48707914…` 的 Job 以 `worker_removed` 结束，任务已为 cancelled。备份 `/var/lib/luna/deploy-backups/remove-worker-47053602`、`hh-revoke-stuck`。
- 修复（main `7f17d2bc`、`f5470712`）：插件模型 Job 密钥发放失败时撤销调用，由恢复流程取消 Job 并结算该轮/任务，不再一直排队占住会话。HostA Service 部署为 `/data00/luna-releases/cc683794-grantfix2`（= 线上 `cc683794` + 这两个修复，未含 main 上 `c27e6448` 的 0021 迁移），bundle `1413c63882b0`；原 drop-in 另存 `.bak-before-grantfix`、`.bak-before-cc683794-grantfix`、`.bak-before-grantfix2`。
- 停机：12:05–12:07（停机超时 90s，期间 drop-in 未切换，以原版本恢复）、约 12:10、约 12:15 各一次短重启。
- 结果：hh 11:33 消息结束为 failed（旧登录），11:44 消息完成，之后的 Job 在托管容器中成功。
