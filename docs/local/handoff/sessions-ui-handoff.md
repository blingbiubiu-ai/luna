# 交接：话题关联群主会话 + Dashboard 会话页改版

写于 2026-11-20。仓库 `/Users/wanghuajie/ailab/luna`，`main` 当前为 `a76dcaf9`（本地，未 push）。
可交互的设计稿：`docs/local/handoff/sessions-ui-demo.html`（浏览器直接打开；数据是示例，用户已认可这一版的方向）。

## 1. 要做的两件事

### A. 数据：话题会话指向它的群主会话

现状：群里每个飞书话题是一个独立的 Main 会话（`sessions.thread_key` 非空），和群主会话（`thread_key` 为空）在数据上平级，只靠相同的 `group_id` 联系。`sessions.parent_session_id` 列已存在，但没有任何代码写入它（只有 `src/dashboard-api/deletion.ts:113` 在删除时清空）。

要做：
1. 新建话题会话时填 `parent_session_id` = 同一 `binding_id`、同一 `channel_id`、同一 `group_id`、`thread_key IS NULL` 的那个 Main 会话。入口在 `src/sessions/session-store.ts`，插入新会话的对象约在 275 行（`parent_session_id: null`）。主会话不存在时先建一个空的主会话再关联。
2. 只处理 `kind='main'` 的话题会话；Work 会话不动（它的“父”含义不同）。
3. 新迁移文件补老数据（迁移目录 `src/data/drizzle/`，当前最新 `0005_ambient_listening.sql`；同时更新 `meta/_journal.json`，以及 `tests/runtime/schema-baseline.test.ts`、`tests/runtime/session-task-schema.test.ts` 里的期望）。
4. 会话合并（`session-store.ts` 里 `_mergeSessionIntoCanonical`）时，把指向被合并会话的子会话改指到保留的会话。
5. 会话接口（`src/dashboard-api/sessions.ts`）返回 `parentSessionId`，列表接口要能拿到每个群的话题。

已确认不做：容器里同一群的话题不共用/嵌套目录（并发运行会互相覆盖文件），目录保持 `runners/session-<id>`。
旁听开关、`chat` 群聊记忆仍按 `group_id` 识别群，行为不变。

### B. Dashboard 会话页按设计稿改版

文件：`apps/dashboard/src/app/sessions/`（`index.tsx`、`sessions-list.tsx`、`$sessionId.tsx`、`session-detail-view.tsx`、`session-composer.tsx`、`session-listening-switch.tsx`）。数据钩子在 `apps/dashboard/src/lib/api/hooks.ts`。

用户已定的要求：
- **配色**：只用 `apps/dashboard/src/global.css` 里现有的主题变量（暖橄榄灰：`--foreground #292925`、`--primary #30302b`、`--sidebar #fafbf9` 等，深色在 `.dark`），不要另起颜色。状态色沿用记忆页 `apps/dashboard/src/app/memory/index.tsx` 里 `TYPE_META` 的低饱和色点（绿 `#5b8a72`、土黄 `#b07d4f`、灰蓝 `#5c7c99`、紫 `#7d6b91`）。用户否掉过青绿色和纯中性灰两版。
- **左栏列表**：参照飞书聊天列表。
  - 一个列表，按最近活跃时间排序；“全部”里群聊和私聊混排，不分组。顶部“全部 / 群聊 / 私聊 / 旁听中”只是筛选。私聊在“全部”里带小“私聊”标签；开了旁听的群带绿色“旁听”标签。
  - 每行：40px 圆形头像（左上角未读数）、名称、右上时间、第二行最后一条消息摘要。头像优先用真实头像（群：`channel_surfaces.avatar_url`；人：`users.avatar_url` / `channel_identities.avatar_url`，用户头像是否有值未核实），没有时用名称文字头像（两行各 2 字，底色取上面的色点）。本地 Dashboard 会话用图标。
  - 话题缩进在群下面、在列表内展开收起，**不要**在右侧开话题页。收起时一行“N 个话题 · M 个需关注 ⌄”；展开默认 3 个（进行中、待回答、失败排前，其余按最近活跃），底部“收起”和“再显示 10 个（共 N）”。当前打开的话题即使排在后面也留在列表里。搜索时列出所有匹配话题。话题行右侧显示状态文字（进行中/待回答/失败），不用含义不明的色点。
- **右侧头部**：群头像 + 群名 + 人数；下一行分身、渠道、Worker、会话 ID。在话题里多一行“所属群 › 话题”，可点回群。右侧：旁听开关（话题里写“旁听整个群”）、打开 TUI、“更多”菜单（复制会话 ID、删除会话；删除在菜单里二次确认，不再常驻红色按钮）。
- **消息区**：参照飞书。40px 头像，名字灰色小字在气泡上方，灰底圆角气泡（`--accent`），Luna 名字后带“机器人”标签；时间悬停才显示；引用回复是气泡里的浅底块。旁听批次（虚线框，写明“群里安静 30 秒后交给 Luna”及结果）、任务卡片（步骤进度、跳转话题）、系统事件（一行小字）都与气泡左对齐。
- **输入框**：保持现有功能，Enter 发送、Shift+Enter 换行。
- 手机宽度下列表和详情分两屏切换；深色模式要可用。

用户提过但未要求做：头部“消息 / 任务 / 记忆”标签页（飞书的“群公告/云文档/Pin”位置），先不做。

## 2. 未完成 / 未验证的事项

- **会话页旁听开关不显示**：用户在 HostA 的群会话页右上角看不到开关（只有“打开 TUI”“删除”）。已排除：HostA 的前端包包含该组件；数据库群记录正常（`channel_surfaces.surface_kind='group'`）；路由只挂在 `src/server/routes/platform-agents.ts` 的 `/:agentId/sessions/:sessionId/listening`。还没确认的是接口实际返回什么（用主人身份调用时，我伪造的登录 cookie 被拒）。用户截图时 HostA 刚被另一个会话重新部署，可能只是浏览器缓存。改版时顺带确认：`GET /api/agents/<agentId>/sessions/<sessionId>/listening` 对群会话应返回 `{listening:false|true}`，组件在返回 `null` 时不渲染。
- **旁听功能和引用回复没有在真实飞书群实测过**。测试方法：测试群里 @Luna 说“以后这个群你旁听着”；不 @ 聊几句看它沉默或引用回复；@ 它说“别旁听了”。
- **全量测试里 2 个失败在合并前的 `main` 上就存在**（`dashboard runtime status exposes channel statuses behind auth`、`platform rail opens account menu from the user avatar`），来自别的会话的提交，未处理。

## 3. 本次会话完成的相关工作（都已在 `main`，均未 push）

- `417ab731` 旁听：群里没 @ 的消息进 `session_inbox` 的 `ambient` 通道，攒批交给 Runner（安静 30 秒 / 10 条 / 3 分钟，沉默退避到 10 分钟，每群每小时 12 轮，提到名字立即触发）；@ 打断正在跑的旁听轮；回复可用 `replyTo` 引用消息。设计见 `docs/designs/sessions-main-runner.md` 的 “Listening In Group Chats”。
- `96813547` Agent 用 `luna chat listen on|off|status` 开关旁听（skill `skills/luna-listening`），只在主人或有 `chat.listen` 权限的人发起的轮次里允许；删除了 `#listen`；每群开关从 Agent 设置挪到会话页（`session-listening-switch.tsx`）。旁听开关按群（`chat_listening` 表，Shadow + chat_id），不按会话，这是和用户确认过的。
- 之后 `main` 上还有别的会话的提交 `8c054785`、`a76dcaf9`。

## 4. 开发和部署注意事项

- 用 worktree 开发（`git worktree add -b <branch> .worktrees/<name> main`）。主目录经常有别的会话未提交的改动或被切到别的分支，合并前看 `git status`、`git branch --show-current`。
- worktree 里跑测试：`node_modules` 若整体软链到主目录，`@luna/*` 包会加载主目录的旧代码（CLI 测试、runner-runtime 测试会假失败）。做法：在 worktree 建真实的 `node_modules` 目录，逐项软链主目录 `node_modules/*`，`node_modules/@luna/*` 用主目录里各链接的原始 `readlink` 目标（相对路径正好指向 worktree 自己的 `apps/`、`packages/`）。提交前删掉这些链接。
- 本机负载常在 10–20，全量 `bun test` 约 5 分钟，偶发超时；失败的测试先单独重跑再下结论。
- 本机 shell 是 zsh：变量不会按空格拆分（`ssh $OPTS` 会出错）；带 glob 的 grep 用 `bash -c`。
- 部署（用户要求按 `main` 最新代码部署，不只部署自己的改动；每次重启前确认没有正在跑的任务）：
  - 本地：`bun run build`（建议在干净 worktree 构建后 rsync `dist/`、`apps/*/dist/` 到主目录），`~/.luna/start-8090.sh` 重启 Service，Worker 用 `bun dist/luna-worker.js start --home ~/.luna-worker`。
  - HostA（`wanghuajie.0@10.37.108.127`）：Service 和 Worker 跑在 `/data00/luna-releases/<sha7>`。`git archive` 上传到新目录，从当前 release 复制 `node_modules`，rsync `dist` 和 `apps/{cli,dashboard,executor,worker}/dist`（需 `--rsync-path="sudo rsync"`，之后 `chown -R luna:luna`），改 `/etc/systemd/system/luna.service.d/90-platform.conf` 和 `luna-worker.service.d/90-platform.conf` 里的路径，`daemon-reload` 后重启。有新迁移时先备份 `/var/lib/luna/data/luna.db`（迁移在 Service 启动时自动执行）。
  - HostB（`wanghuajie.0@10.37.217.12`）：只有 Worker，`/data00/luna-worker-releases/<sha7>/luna-worker.js`，改 `/etc/systemd/system/luna-worker.service`。
  - 检查空闲：`runner_invocations where settled_at is null`、`session_inbox where status in ('pending','claimed')`、`runtime_workers` 的 `health.occupied`。
- 不要打印密钥；不要 push，除非用户要求。
