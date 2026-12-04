# GitHub 发布检查

## 从干净检出验证

使用 Bun 1.3.11（与 CI 一致）及 Git：

```sh
bun install --frozen-lockfile
bun run typecheck
LUNA_HOME="$(mktemp -d)" bun test
bun run build
bun dist/luna-client.js version
bun dist/luna-service.js version
bun dist/luna-worker.js --help
```

测试使用临时 `LUNA_HOME`，避免单独执行 Runtime 测试时加载本机已有数据库或配置。
测试完成后可清理该临时目录。

CI 对 push 和 pull request 执行上述检查，不会自动发布 npm 包或部署服务。
设置 GitHub 分支保护，将 CI / verify 设为必须通过的检查。

涉及运行时的变更还需按 AGENTS.md 重启当前构建，确认 8090 监听并验证实际 API。
Dashboard 变更需登录浏览器检查受影响页面。Docker 和供应商集成测试有独立开关，
普通 `bun test` 中的 skip 不表示这些链路已通过。按目标部署准备 Docker、Runner
镜像和外部凭据后，再执行对应集成测试；避免在公共 PR CI 中注入生产凭据。

## 仓库内容与访问权限

发布前检查待提交 diff 和完整 Git 历史，确认没有私钥、token、内部业务数据或不应
公开的链接。`.gitignore` 只防止新文件误加入，不会清除已经跟踪的内容或历史。
若发现曾提交的真实凭据，先撤销/轮换，再清理历史。

仓库当前没有声明开源许可证；上传到 GitHub 不等于授权他人使用。公开发布前由
维护者确认代码和依赖的分发权、选择许可证并添加 LICENSE。不要在未确认授权时
自动套用开源许可证。内部使用的文档、插件示例和供应商配置也需要维护者确认
是否适合公开。

## 部署配置

生产实例使用独立随机 Dashboard token，并保护 Service home 中的 `.env`、数据库
和 Worker 配置。非回环监听拒绝默认开发 token；通过反向代理暴露回环监听时也
必须显式配置 token。对外入口使用 HTTPS。首次管理员授权见
[认证与权限](designs/auth-and-permissions.md)。

## 发布边界

GitHub 源码发布与 npm 包发布是独立操作。根 workspace 为 private；
`scripts/release/` 为 npm 打包辅助脚本，不代表包已发布或 Worker 完整分发流程已验证。
发布源码前确认 README 安装路径可用；发布安装包前另行验证包内资源和全新机器安装。
