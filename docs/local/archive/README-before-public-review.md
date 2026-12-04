# Luna TypeScript Workspace

本仓库是 Bun-first TypeScript workspace，承载 `luna` 统一 CLI、独立 Service / Worker 组件、Luna Service、MCP 工具和 Luna Dashboard。

## 环境要求与发布检查

需要 Bun 1.3.11 或更高版本、Git；运行 Worker 另需 Docker 和 Runner 镜像。
GitHub CI 使用 Bun 1.3.11 执行锁文件安装、类型检查、测试、构建和 CLI 冒烟检查。
普通测试不等同于真实 Docker / 模型供应商 / 飞书验证，发布前还需按
[发布检查说明](docs/releasing.md) 完成目标环境验证。

## 安装本机命令

```bash
cd luna
bun install --frozen-lockfile
bun run build
bun link
```

`bun link` 会把 `package.json` 中的 `bin` 注册到 Bun 全局 bin 目录：

- `luna`：统一入口；`luna service` 管理本机 Service，`luna worker` 管理本机 Worker，其余业务命令调用已有 Service。
- `luna-service`、`luna-worker`：保留兼容的独立入口，原有脚本无需修改。

统一入口优先执行同目录的组件 bundle，也支持通过 `PATH` 找到独立安装的旧入口。
只安装客户端时，业务命令照常可用；使用 `luna service` 或 `luna worker` 需要另外安装对应组件。
异地 Worker 只需 CLI 和 Worker bundle，无需安装 Service。

若 shell 找不到命令，确认 `~/.bun/bin` 在 `PATH`：

```bash
echo 'export PATH="$HOME/.bun/bin:$PATH"' >> ~/.zshrc
source ~/.zshrc
```

验证：

```bash
which luna
luna version
luna service version
luna worker --help
```

## 启动 Luna Service

对外部署前，在 `$LUNA_HOME/.env` 中配置随机生成的 `LUNA_DASHBOARD_TOKEN`
（可用 `openssl rand -hex 32` 生成）。不要将密钥提交到 Git。
缺失、空白或公开的开发 token 仅允许监听 `127.0.0.1` / `::1`；其他地址启动会失败。
即使通过反向代理暴露回环监听，也必须配置独立 token，并在入口启用 HTTPS。

完整的 Linux / systemd 部署、HTTPS、备份、升级和验证流程见 [通用部署指南](docs/runbooks/deploy-luna.md)。

Service 初始化不需要 Docker，也不指定镜像：

```bash
luna service runtime init
luna service start --port 8090
```

Worker 独立配置本地环境，再绑定 Service。以下使用公共普通版镜像：

```bash
./container/build.sh --variant general
luna worker init --image luna-runner:latest
# 同机 Worker 首次注册
luna worker bind --local --service http://127.0.0.1:8090
```

Android 等本地专用镜像的目录和构建方式见 [Runner 镜像说明](container/README.md)。

然后在目标 Agent 的 Workers 页面生成绑定码，运行 `luna worker bind --service http://127.0.0.1:8090` 分配同机 Worker，再运行 `luna worker start`。远程 Worker 在 init 后直接运行 `luna worker bind --service https://你的服务地址`，输入目标 Agent 的绑定码，再启动。

Service 默认使用 `~/.luna/`；Worker 默认使用 `~/.luna-worker/`。Worker 的 `worker.json` 只保存本地镜像、端口与目录，`binding.json` 保存 Service 地址和身份凭据。`--home` / `LUNA_WORKER_HOME` 可更改 Worker 根目录。不同 Worker 可以使用不同镜像。旧合并配置不提供自动迁移或兼容。

Docker Desktop 提供 `host.docker.internal`。Linux 使用从容器可达的宿主机地址。Service 默认读取 `$LUNA_HOME/runtime/runtime.json`（可用 `sandbox.runtimeConfigFile` 指定），并在进程内调用调度接口。8091 由 Service 持有，仅用于 Executor 回调和运维命令。平台化切换通过离线迁移或新建部署完成。Worker 的执行目录按 Agent 和分身隔离。

源码模式，默认后台启动：

```bash
bun src/cli/server-main.ts start \
  --port 8090 \
  --home ~/.luna
```

安装为 bin 后，默认后台启动：

```bash
luna service start \
  --port 8090 \
  --home ~/.luna
```

前台调试：

```bash
luna service start --foreground \
  --port 8090 \
  --home ~/.luna
```

管理后台进程：

```bash
luna service status
luna service restart --port 8090 --home ~/.luna
luna service stop
```

仓库内也保留了薄包装脚本，供本地调试或自动化直接调用 canonical service CLI：

```bash
scripts/agent/up.sh
scripts/agent/down.sh
```

可选参数：

- `--port`：HTTP 监听端口，默认 `8090`。
- `--home`：Luna runtime home，默认 `~/.luna` 或 `LUNA_HOME`。
- `--runtime-dir`：后台 pid/log 目录，默认 `/tmp/luna`。
- `LUNA_LOG_LEVEL`：日志级别，默认 `info`。
- `LUNA_LOG_PRETTY`：是否启用本地 pretty log，默认 `false`；后台服务建议保持结构化 JSON 日志。
- `LUNA_ARTIFACTS_DIR`：Service 侧运行产物根目录，默认 `$LUNA_HOME/artifacts`。诊断平台原始证据、Search Replay、VQoS 和后续 service-managed artifacts 都应写到这里，不再写入仓库目录或 `luna-output/`。

长期约定是把本机非敏感配置放在 `$LUNA_HOME/config.yaml`，默认即
`~/.luna/config.yaml`；secret 和 bootstrap 变量放在 `$LUNA_HOME/.env`。CLI 入口、
Runtime option resolver 和脚本启动链路会按以下优先级加载配置：

```text
内置默认值 < config.yaml < .env < 当前进程环境变量 < CLI 参数
```

`.env` 加载器接受通用 `KEY=value` / `export KEY=value`。`LUNA_HOME` 仍然放在
`.env` 或调用进程环境里，因为它决定去哪里找 `config.yaml`。

推荐的 `config.yaml` 形态：

```yaml
service:
  host: 0.0.0.0
  port: 8090
  publicUrl: http://127.0.0.1:8090

paths:
  repoRoot: /path/to/knowledge-workspace
  runtimeDir: /tmp/luna
  artifactsDir: /Users/<name>/.luna/artifacts

logging:
  level: info
  pretty: false

plugins:
  marketplace:
    gitUrl: /Users/<name>/ailab/luna-plugins
    branch: main
  config:
    diagnosis:
      tea:
        projectId: "304286"
        behaviorAppId: "6589"
```

推荐的 `.env` 形态：

```bash
LUNA_HOME=/Users/<name>/.luna
LUNA_DASHBOARD_TOKEN=<local-dashboard-token>
LUNA_FEISHU_APP_SECRET=<feishu-app-secret>
TEA_APP_ID=<tea-dataopen-app-id>
TEA_APP_SECRET=<tea-app-secret>
```

### Artifacts

Durable file references use `artifact:<id>`. Dashboard previews use short signed
artifact content URLs. Runners receive artifact refs in prompts and use
`luna artifacts materialize artifact:<id>` when a tool needs a local file.
Legacy `/api/files/<path>` URLs are not supported.

启动成功会输出：

```json
{"service":"agent","status":"started","pid":12345}
```

## Runner Skills

Luna 会把仓库内置、文件系统配置和已启用插件贡献的 skills 合并到
`$LUNA_HOME/.runner-skills`。Runner root base 可配置，默认是
`$LUNA_WORKER_HOME/runner-home/runners`；session 与 task runner 共用扁平的 runner-id 命名空间：

```text
<runnerRootBase>/                  # default: $LUNA_WORKER_HOME/runner-home/runners
  <runner-id>/                     # <session-id> or <task-id>
    AGENTS.md
    CLAUDE.md
    .agents/skills/                # Codex skills mount point (read-only in container)
    .claude/skills/                # Claude skills mount point (read-only in container)
    workspace/                     # runner-private outputs and intermediate files
    ipc/input/
    projects/                      # shared development workspace mount point
    memory/                        # shared memory mount point (read-only in container)
```

Runner 进程的 cwd 是 `<runnerRootBase>/<runner-id>`。`projects/` 是共享开发工作区，
用于存放项目和代码仓；`workspace/` 是当前 runner 私有的执行目录，用于 artifact、
final report、日志和中间文件。
容器把合并后的 skills 目录分别 bind mount 到 `.agents/skills` 和 `.claude/skills`，不创建
裸 `skills` 软链接。

Task Runner 启动前会在 task runner root 写入 `CLAUDE.md` 和 `AGENTS.md`。其中
`AGENTS.md` 是解析后的 Codex 原生 instruction 文件；诊断能力由启用的插件贡献
skills、CLI 子命令和 capability，Runner 按插件 skill/tool 指引使用，不再依赖核心静态诊断
task 类型。

## 查询验证

HTTP workspace route：

```bash
luna auth login
export LUNA_ACCESS_TOKEN="$(jq -r .accessToken ~/.luna/credentials.json)"
curl -fsS \
  -H "authorization: Bearer $LUNA_ACCESS_TOKEN" \
'http://127.0.0.1:8090/api/workspaces/knowledge/grep?query=全网资源&glob=wiki/**/*.md' | jq
```

CLI 走 Luna Service：

```bash
luna auth login
LUNA_SERVICE_URL=http://127.0.0.1:8090 \
luna workspace knowledge grep "全网资源" --glob "wiki/**/*.md"
```

`luna auth login` 使用 device-code 登录流：CLI 创建登录会话、打开
`/auth/cli?user_code=...`，然后轮询服务端直到授权完成。若浏览器没有 Dashboard
登录态，页面会提示用户在飞书私聊机器人发送 `#auth`，机器人返回一个 10 分钟有效、
一次性使用的登录确认 token；用户把该 token 粘贴回页面后，服务端把当前 CLI 登录会话
绑定到对应 Luna user，并由 CLI 轮询拿到真正的 `LUNA_ACCESS_TOKEN`。
飞书 `#auth` 只允许私聊使用；群聊里只有明确 @ 机器人并发送 `#auth` 时才提示去私聊，
未 @ 的 `#auth` 会静默忽略，并且不会进入 Luna session 队列或 Main Runner。

当前 `luna workspace knowledge ...` 是受控知识文件工作区命令。Agent 查询知识时按
`read index -> grep -> read candidates` 的方式工作，不再使用 `route/search/index/source-trace`
这类黑盒语义查询入口，也不再直接读取本地 knowledge repo。`LUNA_REPO_ROOT` 是服务端内部配置，CLI/runner/sandbox 通过
`LUNA_SERVICE_URL` 和用户绑定的 `LUNA_ACCESS_TOKEN` 访问服务。CLI、Runner 和
MCP 不传 `LUNA_USER_ID` 或任何 requester identity override；服务端从 access token
解析 Luna user，并基于该用户的 capability grant 做知识读写授权。
需要非本机访问时，服务端监听所有网卡，客户端使用真实可访问地址：

```bash
export LUNA_SERVICE_HOST=0.0.0.0
export LUNA_SERVICE_PORT=8090
export LUNA_SERVICE_URL=http://<host-or-domain>:8090
luna auth login --service-url "$LUNA_SERVICE_URL"
```

Knowledge workspace 写入是显式两步：`write` 只更新受控 workspace 文件，`git-commit`
才提交 git commit。

```bash
luna workspace knowledge read wiki/index.md
luna workspace knowledge glob "wiki/**/*.md"
luna workspace knowledge grep "播放指标" --glob "wiki/**/*.md"
luna workspace knowledge read wiki/domains/example.md
luna workspace knowledge write wiki/domains/example.md --body-file /path/to/example.md
luna workspace knowledge git-diff
luna workspace knowledge git-commit --message "docs: update example"
```

## MCP

MCP server 暴露 workspace 同构工具：
`luna_workspace_glob`、`luna_workspace_grep`、`luna_workspace_read`、
`luna_workspace_write`、`luna_workspace_git_status`、`luna_workspace_git_diff`、
`luna_workspace_git_commit`。Knowledge alias 包括 `luna_knowledge_glob`、
`luna_knowledge_grep`、`luna_knowledge_read`、`luna_knowledge_write`、
`luna_knowledge_git_status`、`luna_knowledge_git_diff`、
`luna_knowledge_git_commit`。

`*_grep` 默认使用大小写不敏感的字面量子串匹配，`|` 不会被当成 OR。多关键词优先使用
结构化参数，正则必须显式开启：

```json
{ "queries": ["播放性能", "首帧", "起播"], "match": "any", "glob": "wiki/**/*.md" }
{ "query": "播放性能|首帧|起播", "mode": "regex", "glob": "wiki/**/*.md" }
```

HTTP MCP 由 Luna Service 内置提供，不再单独启动 MCP daemon：

```bash
luna service start --port 8090 --home ~/.luna
```

Streamable HTTP MCP endpoint 跟主服务共用地址：

```text
$LUNA_SERVICE_URL/mcp
```

HTTP MCP 每个请求使用请求自己的 Dashboard cookie 或 `Authorization: Bearer <LUNA_ACCESS_TOKEN>`
鉴权，并按解析出的 Luna user 检查 capability grant；tool schema 不接受 `userId`
覆盖。写知识可以使用 CLI、MCP 或 service workspace HTTP route，三者都会
收敛到 `/api/workspaces/knowledge/*`：

```bash
luna workspace knowledge write wiki/domains/example.md \
  --body-file /path/to/example.md
luna workspace knowledge git-commit --message "docs: update example"
```

Codex / Claude 这类只支持 stdio transport 的本地 MCP client 可以启动本地 bridge：

```bash
luna mcp bridge --stdio \
  --service-url "$LUNA_SERVICE_URL" \
  --access-token "$LUNA_ACCESS_TOKEN"
```

stdio bridge 不监听端口，也不是服务端 daemon；它只把本地 MCP stdio 请求转发到
Luna Service。

## 开发验证

```bash
bun test
bun run typecheck
bun run build
```

构建产物位于 `dist/` 和 `apps/dashboard/dist/`，不提交到 Git。

### Source layout

- `src/`: Luna Service, embedded Runtime and Service CLI.
- `apps/dashboard/`: Dashboard (`@luna/dashboard`).
- `apps/cli/`: user-facing `luna` client.
- `apps/worker/`: independent Docker Worker.
- `apps/executor/`: Executor and container-side Runner.
- `packages/`: shared libraries and protocol contracts.
- `container/`: image definitions and environment scripts.

Each app supports `bun run --cwd apps/<name> build` and `typecheck`.
