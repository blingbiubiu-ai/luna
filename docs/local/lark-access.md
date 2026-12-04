# Luna Sandbox 飞书(lark-cli)访问配置

本文档说明如何为 luna sandbox 启用飞书云文档读写能力。架构与设计见
`docs/superpowers/specs/2026-07-01-luna-sandbox-lark-access-design.md`。

## 架构一句话

sandbox 容器里的 agent 调用 `lark-cli`(容器内是 shim)→ shim 转发到宿主
`POST /api/lark/exec` → 宿主经 capabilities 授权后 spawn 真 `lark-cli`(argv
原样透传)→ 结果流式透传回容器。

**luna 不持有飞书凭证。** 凭证由 lark-cli 自己管理(本机 keychain/配置)。
luna 的掌控力来自 capability 鉴权:谁能调、能调哪个域,全在 luna 手里。
`--as user/bot` 等 lark-cli 原生参数原样透传,luna 不解释。容器里 agent 用
`lark-cli` 的体验与本地完全一致,shim 代理透明。

## 前置:宿主配置 lark-cli

宿主机器安装飞书官方 `lark-cli`(`github.com/larksuite/cli`)并完成认证:

```
# 安装
npx @larksuite/cli@latest install

# 配置应用 + 登录 user 身份(lark-cli 自己管 keychain)
lark-cli config init
lark-cli auth login
```

luna 通过 `LARK_CLI_BIN` 找到 lark-cli(默认 PATH):

```
LARK_CLI_BIN=/usr/local/bin/lark-cli
```

容器内不需要装真 lark-cli(镜像是 shim,见 `container/Dockerfile`)。

## 前置:把 lark skills 暴露给容器

容器里 agent 看到的 skills 来自 `~/.luna/.runner-skills/`(由 luna 启动时
`materializeRunnerSkills` 物化生成)。物化来源之一是 filesystem skills 目录
`~/.luna/.claude/skills/`。把 lark-* skills 复制进去,容器就能看到:

```
# 必须用 cp -R(真实目录),不要用软链。
# materializeRunnerSkills 用 lstatSync 判断目录,不跟随符号链接,软链会被跳过。
mkdir -p ~/.luna/.claude/skills
cp -R ~/.agents/skills/lark-* ~/.luna/.claude/skills/

# 重启 luna,触发重新物化
sudo systemctl restart luna   # 或对应的服务管理方式
```

验证:

```
ls ~/.luna/.runner-skills/ | grep -c lark   # 应为 25
```

容器将分身选定的资源快照只读挂载到 `$HOME/.luna-resources/`。
Claude 和 Codex 通过 Luna Skills 插件加载快照中的 Skills。
启用对应插件时，`lark-cli` 从 PATH 中的 `$HOME/.luna-resources/commands/` 解析。

Runner 默认位于 `$LUNA_HOME/runners/<session-id-or-task-id>`，也可通过
`paths.runnersDir`、`LUNA_RUNNERS_DIR` 或 `--runners-dir` 把 runner base
部署到 `LUNA_HOME` 之外。宿主和容器中的 root、cwd、`HOME` 完全一致，
所以 `lark-cli docs +create --content @workspace/report.md` 在宿主插件进程
中会从同一个 runner root 解析文件。

> 注:lark skills 的来源(`~/.agents/skills/`)是 lark-cli 安装时附带的,
> 或手动获取的 skill 包。确保该目录有 lark-* skill 后再复制。

## 飞书开发者后台

1. 创建飞书自建应用,开通所需 scope:`docx:document`、`wiki:wiki`、
   `sheets:spreadsheet`、`drive:drive` 等(按需)。
2. `lark-cli auth login` 走 lark-cli 自己的 OAuth 流程完成 user 授权。

> luna 不参与 onboarding,不存 token。凭证生命周期完全由 lark-cli 管理。

## 授予 capability(default deny,必须显式 grant)

所有 `lark.*` capability 默认 deny。任何 task 默认调不了飞书,必须先给
目标用户/组授予对应 capability:

```
# 例:允许某用户读 docs
curl -X POST http://localhost:8090/api/capability-grants \
  -H 'content-type: application/json' \
  -d '{"subjectType":"user","subjectId":"<userId>","capabilityId":"lark.docs.read","effect":"allow"}'
```

可用 capability:`lark.<域>.{read,write}`,域 = docs/sheets/wiki/bitable/
drive/im/calendar/contact/task/approval/mail/vc/okr。

## 验证

容器内 agent 调用 lark-doc skill → shim 转发 → 宿主授权 → 真 lark-cli 执行。

- 无 grant 时调用被 403 拒绝(`capability grant missing`)。
- 未识别子命令被 403 拒绝(`unrecognized lark-cli command`)。
- 非 runner token / 无 token 被拒。

容器内 smoke test(部署后手动):

```
lark-cli --version
```

应输出真 lark-cli 的版本号(经 shim 透传到宿主)。若提示
`LUNA_SERVICE_URL or LUNA_ACCESS_TOKEN not set`,说明容器未注入 runner env。

## 审计

每次调用记录于 luna 日志(event=`lark.proxy.audit`),含 argv、capability、
决策、exit code、stdout 字节数、耗时。**不记录文档正文,不记录 token。**
身份信息(`--as user/bot`)在 argv 里,审计已记录。

## 已知限制

- **资源级文档管控未实现**:本期只做域级 read/write + default deny。无法
  按文档 token / wiki 路径做 allowlist/denylist(spec §5.6 扩展点)。L4
  敏感文档的防护依赖:① user 身份默认 deny 需显式 grant;② 事后审计。
  未来可在 capability grant 的 constraints 字段承载资源清单。
- **bot 身份读文档受限**:bot(tenant_access_token)不继承群成员文档权限,
  文档分享给群、bot 在群里也读不到。必须把应用单独加为文档协作者。读用户
  个人文档/群文档需 user 身份。
- **凭证归 lark-cli**:luna 不持有凭证,因此无法按 task 切换身份、无法从
  luna 侧吊销 token。吊销走 lark-cli(`lark-cli auth logout`)或飞书后台。
  luna 侧吊销 = 删除 capability grant。单用户内部工具可接受。
- **飞书密级标签不可查**:开放 API 不暴露文档 L1-L4 密级,资源级管控需
  luna 侧自维护清单。
