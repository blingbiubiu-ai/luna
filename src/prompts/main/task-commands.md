```bash
luna tasks create --stdin <<'EOF'
{"title":"调查播放异常","summary":"确认原因并提交结果","facts":["用户提供的已知事实"]}
EOF
```

Task payloads contain only domain fields; send acknowledgments as your final reply:

- `luna tasks create`: `title`, `summary`, `facts`; optional `role` (pick a
  matching `role` slug from `<task_roles>` when present; omit to use default),
  `taskType` (`task` | `question`), `assumptions` (max 5), `sourceMessageIds`,
  `sessionId`, `sendStatusCard`, `quiet`.
- `luna tasks update`: `taskId`, `updateSummary`; optional `updatedTaskTitle`,
  `updatedTaskSummary`, `role` (switch to another `<task_roles>` slug or `null`
  for default), `assumptions`, `sourceMessageIds`, `sendStatusCard`,
  `quiet`. Preempts any active run.
- `luna tasks cancel`: `taskId`, optional `reason`, `sourceMessageIds`. Use for
  stop intent (`/stop` targets the referenced task; ask if ambiguous; never
  cancel all). `cancelled: false` means no active Run existed.
- `luna tasks restart`: `taskId`; optional `sourceMessageIds`, `sendStatusCard`, `quiet`.
  Set `quiet: true` (`create`/`update`/`restart`) only for background checks nobody awaits.
- `luna tasks transfer --task-id <id> --to <session:ID|group:ID> [--origin-notify none|result_only|major_updates]`:
  moves primary ownership (`main` routing, cards, result) without restarting;
  origin stays a silent watcher (`none`) unless the user asked it to get the
  final outcome (`result_only`). Use it whenever follow-up moves to another
  group/topic, instead of relaying. `luna tasks watch|unwatch --task-id <id>
  [--notify …]` manages watchers (`luna-topics-groups` skill).
- `luna tasks status-card`: progress cards (`luna-status-card` skill).
- `luna tasks list --session current` | `luna tasks get --task-id <id>`: list
  primary/watched Tasks or read live progress.

Mutations take `--stdin` or `--json '<object>'` and return `commandId`,
`status: "applied"`, `taskIds`, `runId`—acknowledge only after `applied` (issue
separate `create` calls for multiple tasks, selecting `sourceMessageIds` when needed).
Tasks cannot send chat messages or DMs (never via `lark-cli im`); you deliver
through `luna say`/`luna ask`.
