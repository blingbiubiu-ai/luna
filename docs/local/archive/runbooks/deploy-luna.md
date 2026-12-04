# Luna 通用部署指南

本文以当前源码为准，适用于 Linux + systemd 的新部署。默认目录为 `/opt/luna`、Service home `/var/lib/luna`、Worker home `/var/lib/luna-worker`。更换目录时，命令、systemd 单元和环境变量必须一起调整。

本文不绑定某台服务器、某个模型供应商或飞书应用。现有 HostA、HostB 的地址及连接方式见 [远程部署记录](../designs/remote-deployment.md)。

本文是标准操作的统一入口。具体主机参数和特殊网络配置维护在远程环境文档；一次性迁移记录单独归档。更新命令或 init / bind / start 职责时只修改本文，避免两份当前文档出现不同流程。

## 1. 组件与部署方式

| 组件 | 职责 | 运行条件 |
| --- | --- | --- |
| Service | Dashboard、身份授权、业务数据、任务调度和内嵌 Runtime | Bun、Service bundle、Dashboard 静态文件 |
| Worker | 保存本地执行环境、连接 Service、管理 Docker 容器 | Bun、Docker、所选 Runner 镜像 |
| Executor / Runner | 在 Worker 容器中执行任务 | 已包含在 Runner 镜像中 |

支持三种部署方式：

- **同机部署**：一台机器运行 Service 和 Worker，Worker 使用 `bind --local` 注册，然后用 Agent 绑定码分配给 Agent。
- **独立 Service**：Service 主机不安装 Docker，Worker 在其他机器通过 HTTPS 连接。
- **多个 Worker**：各 Worker 分别初始化和绑定，可以选择不同的镜像和配置。Service 不要求镜像 digest 相同。

Service 初始化不指定镜像。Worker 的命令职责如下：

```text
worker init  → worker.json：镜像 digest、目录、端口等本地配置
worker bind  → binding.json：Service 地址、Worker / Runtime 身份、凭据
worker start → 校验并读取两份配置，连接 Service，管理容器
```

`init` 只执行一次，不要求 Service 在线。`bind` 要求先完成 init，不调用 Docker、不改镜像配置。未初始化或未绑定时不能启动。旧合并配置和旧 Runtime 镜像字段不提供兼容或自动迁移。

## 2. 部署前准备

各机器安装 Git 和 Bun 1.3.11 或更高版本。下文 systemd 单元使用 `/usr/local/bin/bun`，确认这个路径存在，并且运行账户可执行。Worker 主机另需安装并启动 Docker；构建 Runner 镜像的机器也需要 Docker。

```bash
/usr/local/bin/bun --version
git --version
# 仅 Worker / 镜像构建机器执行
docker info
```

部署操作账户需要 sudo；构建镜像时，该账户需要 Docker 访问权限。Service / Worker 使用独立的 `luna` 运行账户，示例创建方式如下，已有账户无需重复创建：

```bash
sudo useradd --system --home-dir /nonexistent --shell /usr/sbin/nologin luna
sudo install -d -o luna -g luna -m 0700 /var/lib/luna
# 仅 Worker 主机执行；docker 组应由 Docker 安装过程创建
sudo usermod -aG docker luna
sudo install -d -o luna -g luna -m 0700 /var/lib/luna-worker
```

Worker 进程通过 docker supplementary group 操作 Docker。容器 Runner 使用 Worker 配置中的 UID/GID，默认取宿主运行账户的数字身份；可写目录应由该账户拥有。

### 网络要求

| 端口 / 路径 | 用途 | 暴露范围 |
| --- | --- | --- |
| HTTPS 443 | Dashboard、API、Worker 长连接 | Service 对外入口 |
| Service 8090 | HTTP 服务 | 推荐仅 `127.0.0.1`，由 HTTPS 代理转发 |
| Runtime 8091 | 内嵌 Runtime 的运维 / 回调接口 | 示例仅回环，不公开 |
| Worker 8092 | Worker 控制接口 | 仅回环 |
| Worker 8192 | Linux 上默认的 Executor 回调端口 | 仅本机 Docker 网络可达 |
| Executor 41000–41100 | 默认本机容器控制端口范围 | 仅回环 |

远程 Worker 主动连接 Service，Service 不需要访问远程 Worker 的控制端口。HTTPS 代理必须支持 `/api/worker/connect` 的 WebSocket Upgrade，并允许长连接。Worker 主机和容器还需能访问所选模型、工具和资源服务。

Docker Desktop 使用 `host.docker.internal`。Linux Worker 为容器配置宿主网关，Executor 回调使用 Worker 的专用监听端口。Worker 端口改为 P 时，Linux 默认回调端口为 P + 100，或在 `worker.json` 显式配置 `callbackPort`；避免与其他进程冲突。

## 3. 获取源码与构建

在部署操作账户可写的干净 checkout 中构建。示例先将目标发行版源码放到 `/opt/luna`，并检出明确的发行版 tag / commit；仓库地址和版本由部署方提供。

```bash
cd /opt/luna
git status --short
git rev-parse HEAD
bun install --frozen-lockfile
bun run typecheck
bun test
bun run build
```

`bun run build` 产出：

| 文件 | 用途 |
| --- | --- |
| `dist/luna-client.js` | 统一 CLI；可转发本机 Service / Worker 命令 |
| `dist/luna-service.js` | 独立 Service |
| `dist/luna-worker.js` | 独立 Worker |
| `apps/dashboard/dist/` | Dashboard 静态文件 |

下文直接运行 bundle，无需 `bun link` 或安装全局 `luna` 命令。如果已安装同一版本的完整组件，可使用对应的 `luna service …` 和 `luna worker …` 命令。

Worker 主机可以只接收 `dist/luna-worker.js`，放在本机 `/opt/luna/dist/`；最终 Runner 镜像可以从构建机器分发。它不需要运行 Service 或部署 Dashboard。Service 部署则应保留完整发行版目录及 Service 使用的静态资源。

## 4. 在 Worker 主机准备镜像

镜像类型在构建和 Worker init 时选择。普通版默认是 `luna-runner:latest`；Android 版是 `luna-runner-android:latest`。

```bash
cd /opt/luna
# 普通开发环境
./container/build.sh --variant general
# 或 Android / KMP 开发环境
./container/build.sh --variant android
```

普通版和 Android 版都继承 `Dockerfile.base`。Android SDK / NDK / Gradle 资源来自独立缓存的 `Dockerfile.android-base`。Android 版要求 `linux/amd64`；当前构建脚本默认两种版本都使用该平台。

生产环境建议使用明确版本 tag，例如：

```bash
./container/build.sh release-001 --variant android
docker image inspect luna-runner-android:release-001 --format '{{.Id}}'
bash container/test-container.sh luna-runner-android:release-001 android
```

若构建和运行不在同一台机器，可分发最终镜像：

```bash
# 构建机器
# 将生成的 tar 文件传到目标 Worker 主机
docker save -o luna-runner-android-release-001.tar luna-runner-android:release-001
# Worker 主机
docker load -i luna-runner-android-release-001.tar
```

运行机器只需要最终 Runner 镜像，不需要另行加载公共 base 或 Android 资源源镜像。也可通过自己的镜像仓库 push / pull；`LUNA_RUNNER_IMAGE_NAME` 可覆盖构建脚本的镜像仓库名。

## 5. 初始化并启动 Service

本节仅在 Service 主机执行。

### 5.1 配置 Service 环境

Service 读取 `/var/lib/luna/.env`。新部署可以生成以下密钥；已有部署应保留原文件和原密钥：

```bash
sudo -u luna /bin/bash <<'SETUP'
set -euo pipefail
umask 077
test ! -e /var/lib/luna/.env
{
  printf 'LUNA_SERVICE_HOST=127.0.0.1\n'
  printf 'LUNA_SERVICE_PORT=8090\n'
  printf 'LUNA_DASHBOARD_TOKEN=%s\n' "$(openssl rand -hex 32)"
  printf 'LUNA_DASHBOARD_SESSION_SECRET=%s\n' "$(openssl rand -hex 32)"
  printf 'LUNA_ACCESS_TOKEN_SECRET=%s\n' "$(openssl rand -hex 32)"
  printf 'LUNA_AGENT_CONFIG_MASTER_KEY=%s\n' "$(openssl rand -base64 32)"
} > /var/lib/luna/.env
SETUP
```

Dashboard token 用于初始登录；Agent 配置主密钥用于加密模型等连接凭据。主密钥是 32 字节的 Base64 编码，必须与数据库一起备份，更新时不能重新生成。也支持使用 `LUNA_AGENT_CONFIG_MASTER_KEY_FILE` 指向仅属主可读的密钥文件。

如需声明公开 URL，可在 `/var/lib/luna/config.yaml` 的 `service.publicUrl` 中配置自己的 HTTPS 地址。通道、模型、Agent、插件等业务配置按实例需求设置；不要把其他部署的凭据复制到新实例。

### 5.2 初始化 Runtime

```bash
sudo -u luna env HOME=/var/lib/luna LUNA_HOME=/var/lib/luna \
  /usr/local/bin/bun /opt/luna/dist/luna-service.js runtime init \
  --home /var/lib/luna --host 127.0.0.1 --port 8091
```

这一步生成 `/var/lib/luna/runtime/runtime.json`，只保存 Runtime 身份、认证和调度参数，不访问 Docker、不指定镜像。已有配置会返回 `configuration_exists`，日常启动和升级不要重复执行 init。

按实际 Worker 资源调整 Runtime 配置中的 `resources` 和 `maxConcurrentJobs`；当前默认每个执行环境限制为 32 GiB 内存、8 CPU，最大并发 Job 为 8。小规格机器应在首次任务前降低这些值。Worker 的本地 `capacity` 也应与实际负载匹配。

### 5.3 安装 systemd 单元

仓库单元默认采用上述目录，并加载 `/var/lib/luna/.env`：

```bash
sudo install -m 0644 /opt/luna/deploy/systemd/luna.service /etc/systemd/system/luna.service
sudo systemctl daemon-reload
sudo systemctl enable --now luna.service
sudo systemctl status luna.service --no-pager
curl --fail http://127.0.0.1:8090/api/health
```

配置 HTTPS 反向代理，将公开入口转发至 `127.0.0.1:8090`，同时转发 WebSocket Upgrade。远程 Worker 的 `--service` 使用 HTTPS origin，例如 `https://luna.example.com`，不带子路径、query 或 fragment。即使内部监听回环，公开入口也应使用独立 Dashboard token 和 HTTPS。

前台诊断可使用下列命令；先停止 systemd 服务，避免重复监听：

```bash
sudo systemctl stop luna.service
sudo -u luna env HOME=/var/lib/luna LUNA_HOME=/var/lib/luna \
  LUNA_WEB_DIST_PATH=/opt/luna/apps/dashboard/dist \
  /usr/local/bin/bun /opt/luna/dist/luna-service.js start \
  --foreground --host 127.0.0.1 --port 8090
```

诊断结束后退出前台进程，再执行 `sudo systemctl start luna.service`。

### 5.4 配置 Agent 与平台管理权限

登录 Dashboard，创建或选择目标 Agent，配置其模型连接、分身、插件和所需通道。模型连接密钥由 Service 的主密钥保护；Worker 不需要在 bind 时填写模型或飞书凭据。

普通登录不会自动授予平台管理员权限。需要管理员时，先让该人登录，从已认证的 `/api/auth/session` 取得 canonical 用户 ID，再由 Service 主机运维执行：

```bash
sudo -u luna env HOME=/var/lib/luna LUNA_HOME=/var/lib/luna \
  /usr/local/bin/bun /opt/luna/dist/luna-service.js admin grant \
  --home /var/lib/luna --user-id YOUR_CANONICAL_USER_ID
```

仅在需要平台管理能力时执行授权。Worker 分配使用目标 Agent 所有者生成的绑定码。

## 6. 初始化 Worker 本地环境

本节在每台 Worker 主机执行，同机 Worker 也必须执行。示例选择 Android；普通版改成 `luna-runner:latest`。

```bash
sudo -u luna env HOME=/var/lib/luna LUNA_WORKER_HOME=/var/lib/luna-worker \
  /usr/local/bin/bun /opt/luna/dist/luna-worker.js init \
  --home /var/lib/luna-worker --image luna-runner-android:latest
```

init 查询本机镜像并把 digest 固定到 `/var/lib/luna-worker/worker.json`，同时保存本地端口、目录、UID/GID 等设置，不连接 Service。若选择版本 tag，上面的 `--image` 使用对应版本。

默认控制端口是 8092。需要不同端口时，在 init 中增加 `--port PORT`。Worker 专用环境变量放在 `/var/lib/luna-worker/.env`；例如 `LUNA_WORKER_PROJECTS_DIR` 应在 init 前设置，才会用于首次写入项目目录配置。

每个 Worker 使用独立 home。不要让两个 Worker 共用 `worker.json`、`binding.json` 或数据目录。已有配置不会被 init 覆盖。

## 7. 绑定 Worker

### 7.1 Service 与 Worker 同机

先完成 Service 启动和 Worker init，然后读取本机 Runtime 的管理配置注册同机 Worker：

```bash
sudo -u luna env HOME=/var/lib/luna LUNA_WORKER_HOME=/var/lib/luna-worker \
  /usr/local/bin/bun /opt/luna/dist/luna-worker.js bind \
  --home /var/lib/luna-worker --local --service http://127.0.0.1:8090 \
  --runtime-config /var/lib/luna/runtime/runtime.json
```

该操作生成 `/var/lib/luna-worker/binding.json`，绑定的 Worker ID 对应 Runtime 的 `homeWorkerId`，默认 `local`。只有显式 `--local` 绑定读取 Service 的私有 Runtime 配置。

随后，在目标 Agent 的 Workers 页面生成一次性绑定码，再执行下列命令，按提示输入绑定码，将已注册的同机 Worker 分配给该 Agent：

```bash
sudo -u luna env HOME=/var/lib/luna LUNA_WORKER_HOME=/var/lib/luna-worker \
  /usr/local/bin/bun /opt/luna/dist/luna-worker.js bind \
  --home /var/lib/luna-worker --service http://127.0.0.1:8090
```

再次分配时不加 `--local`，也不重复 init。仅同机注册并不自动授予某个 Agent 的执行权限。

### 7.2 远程 Worker

在目标 Agent 的 Workers 页面生成一次性绑定码，远程 Worker 执行：

```bash
sudo -u luna env HOME=/var/lib/luna LUNA_WORKER_HOME=/var/lib/luna-worker \
  /usr/local/bin/bun /opt/luna/dist/luna-worker.js bind \
  --home /var/lib/luna-worker --service https://luna.example.com
```

按提示输入绑定码。bind 保存 Service 地址和身份凭据，不检查 Docker、不修改 `worker.json`。远程 Worker 不需要 Service 数据库、Runtime 私有文件或 Service 管理 token，也不运行 `service runtime init`。

将同一个 Worker 分配给同一 Service 上另一个 Agent 时，使用该 Agent 所有者的绑定码再次执行 bind。已有绑定必须使用原 Service origin，不能直接换到另一个 Service。

## 8. 启动 Worker 与验收

仓库 Worker 单元使用 `/var/lib/luna-worker`，并加载其中可选的 `.env`：

```bash
sudo install -m 0644 /opt/luna/deploy/systemd/luna-worker.service /etc/systemd/system/luna-worker.service
sudo systemctl daemon-reload
sudo systemctl enable --now luna-worker.service
sudo systemctl status luna-worker.service --no-pager
sudo -u luna env HOME=/var/lib/luna LUNA_WORKER_HOME=/var/lib/luna-worker \
  /usr/local/bin/bun /opt/luna/dist/luna-worker.js status --home /var/lib/luna-worker
```

start 会校验 `worker.json` 和 `binding.json`，组合运行配置，然后检查本地 Docker、镜像和目录，并与 Service 建立连接。它不重新初始化、绑定或选择镜像。

在 Dashboard 目标 Agent 的 Workers 页面确认在线、就绪且允许接单。首次真实任务前后检查：

1. Service `/api/health` 正常，目标 Worker 在线且 `ready=true`。
2. 目标 Agent 已授权该 Worker，模型连接测试通过。
3. 发起一个简短任务，确认 Runner 容器创建、任务完成、结果可见。
4. 验证本次任务的文件或 artifact 可读取。
5. 若启用飞书，验证实际接收、处理和发送链路；Dashboard 正常不等于飞书已验证。

普通版与 Android 版 Worker 可以共存，但调度不自动识别任务所需工具链。通过 Agent 的 Worker 授权与分身绑定把 Android 工作放到合适的 Worker；既有 context 保留原 Worker 归属。

## 9. 更新、镜像切换与回退

### 9.1 更新原则

从干净的发行版 checkout 构建并测试，保留上一版代码、镜像和 systemd 单元。运行数据不与源码同步覆盖。

升级前暂停接单并等待已有任务完成 / 取消结算。可在目标 Agent 的 Workers 页面暂停 Worker；Service Runtime 的全局 drain 命令为：

```bash
sudo -u luna env HOME=/var/lib/luna LUNA_HOME=/var/lib/luna \
  /usr/local/bin/bun /opt/luna/dist/luna-service.js runtime mode drain --home /var/lib/luna
```

drain 只阻止新接单，不能代替等待已有任务终结。更新 Worker 镜像、挂载或运行参数前，应确认所有相关工作已释放。

### 9.2 备份与更新

在备份 SQLite 文件前停止对应进程，或使用可靠的 SQLite 在线备份工具。保留数据库、WAL/SHM、artifact、资源和 Worker 工作目录的一致快照。

| 需保留的内容 | 示例位置 |
| --- | --- |
| Service 环境、配置、加密主密钥 | `/var/lib/luna/.env`、`config.yaml` |
| Service 数据及文件 | `/var/lib/luna/data/` 及实例的 artifact / 工作区目录 |
| Runtime 身份与状态 | `/var/lib/luna/runtime/` |
| Worker 本地配置与连接身份 | `/var/lib/luna-worker/worker.json`、`binding.json`、`.env` |
| Worker 执行状态与持久工作目录 | `/var/lib/luna-worker/worker.sqlite*`、`agents/`、项目及其他本地目录 |

部署新 bundle / 静态资源后重启：

```bash
# 在对应机器执行；独立 Service 主机没有 Worker 单元
sudo systemctl restart luna.service
sudo systemctl restart luna-worker.service
```

重新检查真实端口、健康 API、Worker 就绪及受影响的 Dashboard / 任务路径。完成后恢复 Runtime 接单：

```bash
sudo -u luna env HOME=/var/lib/luna LUNA_HOME=/var/lib/luna \
  /usr/local/bin/bun /opt/luna/dist/luna-service.js runtime mode resume --home /var/lib/luna
```

同时恢复此前暂停的 Agent Worker 接单状态。

### 9.3 切换 Worker 镜像

重新构建或加载镜像不会改变 Worker 已固定的 digest。切换步骤：

1. 暂停该 Worker 接单，等候工作完成并释放。
2. 停止 `luna-worker.service`，备份 `worker.json` 和工作数据。
3. 用 `docker image inspect IMAGE --format '{{.Id}}'` 取得目标镜像 digest。
4. 编辑该 Worker 的 `worker.json.imageDigest`，保持文件归 `luna` 所有且权限为 0600。
5. 重启 Worker，验证就绪、容器和任务行为，再恢复接单。

bind 不切换镜像，init 不覆盖既有文件；镜像变更不需要重新绑定 Service。容器重建由 Worker 的配置一致性检查管理，持久 HOME 和数据卷继续保留。

### 9.4 回退与配置格式变化

若数据库 baseline / schema 不支持新构建，停止部署，使用该发行版明确提供的数据处理方案。不要把 `db reset --yes` 当成升级修复命令，它会清空数据库。

本次接口拆分不兼容旧 Worker 合并配置和旧 Runtime 镜像字段。旧安装应在离线备份后按新格式重新部署，或由运维明确整理为新格式；程序不自动迁移。

回退要匹配代码、数据库和密钥版本，不能仅回退二进制后继续使用不兼容的新数据库。单独回退 Worker 镜像也应先停止并排空工作，再恢复原 digest。

## 10. 常见问题

| 现象 | 处理 |
| --- | --- |
| `worker_not_initialized` | 在相同 Worker home 执行 init |
| `worker_not_bound` | init 后执行 bind，检查同目录下的 binding.json |
| `configuration_exists` | init 已完成，检查现有配置；不要删文件来重复初始化生产实例 |
| `worker_service_mismatch` | 已绑定 Worker 必须使用原 Service origin；本机二次分配不加 --local |
| `worker_local_option` | 镜像在 init 中选择，bind 不接收 --image |
| Worker 不在线 | 检查 Service URL、HTTPS 证书、WebSocket 代理及出站网络 |
| Worker 不就绪 | 检查 Docker 访问权限、本机固定 digest 是否存在及项目目录 |
| 在线却不接单 | 检查 Agent 授权、暂停 / drain 状态、容量和既有 context 归属 |
| Service 启动失败 | 查看 systemd 日志，检查密钥、Runtime 配置、端口和数据库 baseline |
| 非回环监听被拒绝 | 设置独立 Dashboard token，或使用回环监听加 HTTPS 代理 |
| 修改 .env 后不生效 | 重启对应组件，确认写入的是该组件 home 下的 .env |

```bash
sudo journalctl -u luna.service -n 100 --no-pager
sudo journalctl -u luna-worker.service -n 100 --no-pager
sudo ss -ltnp
```

## 11. 部署顺序速查

```text
Service 主机：源码构建 → 环境与密钥 → runtime init → 启动 Service → HTTPS / Agent 配置
Worker 主机：准备镜像 → worker init → worker bind → 启动 Worker → 验证任务
```

同机 Worker 首次 bind 加 `--local`，随后使用 Agent 绑定码完成授权；远程 Worker 直接使用 Agent 绑定码。特定主机的环境参数见 [远程部署环境说明](../designs/remote-deployment.md)。
