# Runner 命令通信设计索引

状态：原提案已由当前运行时设计取代。更新日期：2026-11-10。

本文保留原链接作为入口，具体接口、授权、持久化和恢复规则以以下文档为准：

- [会话命令运行时](session-command-runtime.md)：消息投递、会话触发、命令账本及恢复。
- [Sessions 与 Main Runner](sessions-main-runner.md)：Main 命令协议、会话状态和任务派发。
- [Tasks 与 Task Runner](tasks-task-runner.md)：任务运行、补充信息、重启及内部结果回传。

## 当前 Runner 入口

| 用途 | 命令 |
| --- | --- |
| Main/Work 发送过程或主动消息 | `luna messages send` |
| 查询消息投递回执 | `luna messages status COMMAND_ID` |
| Main 创建、补充或重启任务 | `luna task create\|attach\|restart` |
| 查询任务操作回执 | `luna task status COMMAND_ID` |
| Main 保存澄清信息或释放跟进状态 | `luna session clarify\|release` |
| 查询会话状态操作回执 | `luna session status COMMAND_ID` |

Main/Work 在运行期间执行业务命令，普通最终答复直接输出文本或 `luna.reply` JSON，由 Service 入队投递。已通过 CLI 提交 answer 或允许静默时输出 `LUNA_NOTHING_TO_SEND`。CLI `messages send --json --stdin` 支持同样的图文和卡片协议，所有 purpose 均可使用。最终输出不承担业务执行。

Task 的最终输出仍是内部报告，由运行时封装成任务结果事件交给 Main。
Task 不直接给用户发送消息，也没有中途向 Main 提问并原地等待答复的命令。
Main 收到用户补充后，使用任务补充或重启命令启动下一轮执行。
