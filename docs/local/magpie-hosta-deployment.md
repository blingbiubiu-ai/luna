# HostA Magpie 部署记录

部署日期：2026-11-16（Asia/Singapore）。
最近网络入口更新：2026-11-18（Asia/Singapore）。

- HostA：`10.37.108.127`，SSH：`wanghuajie.0@10.37.108.127`，使用现有 GSSAPI 登录和 sudo。
- Magpie：`0.1.4280`，官方安装脚本 `https://usemagpie.ai/install.sh --tui`，下载由脚本校验 SHA-256。
- Caddy：`2.6.2`，通过 HostA 的 apt 软件源安装。
- 管理后台：`http://magpie.llmbox.blingbiubiu.asia/`。
- OpenAI 兼容 API Base URL：`http://api.llmbox.blingbiubiu.asia/v1`。
- Anthropic / Gemini Base URL：`http://api.llmbox.blingbiubiu.asia`。
- IP + 端口 API Base URL：`http://10.37.108.127:3425`，OpenAI 兼容客户端使用
  `http://10.37.108.127:3425/v1`。
- 按内网 HTTP 部署，未配置 HTTPS。

## 服务和分流

```text
magpie.llmbox.blingbiubiu.asia:80 -> Caddy -> 127.0.0.1:3426（Web 原生认证）
api.llmbox.blingbiubiu.asia:80    -> Caddy -> 127.0.0.1:3426（模型路由、网关 Key）
10.37.108.127:3425              -> Magpie Gateway（直接访问、网关 Key）
```

Caddy 仅监听 `10.37.108.127:80`；管理接口监听 `127.0.0.1:2019`。
Magpie 的 `3425` 监听 `0.0.0.0`，保留本机回环访问并开放内网 IPv4 访问；
`3426` 仍仅监听 `127.0.0.1`。通过 `MAGPIE_ADDR=0.0.0.0:3425` 固定网关
监听位置并开放远程 Key 认证访问。此版本在显式非回环监听时也允许远程请求，
不依赖 `settings.json` 中单独保存 `lan=true`。直接 IP + 端口访问不经过 Caddy，
也没有新增 Caddy IP 站点；原有域名规则保持不变。

后台域名转发 Web UI，API 域名仅转发允许的模型接口，其他路径返回 404。
API 首页返回连接信息 JSON。后台登录 Cookie 不赋予模型 API 权限。

`magpie.service` 使用独立 `magpie` 用户，以 Web gateway 模式运行，和
`caddy.service` 均已设置开机自启。Luna 的服务和 Worker 未更改配置或重启。

## 配置和凭据

### 2026-11-18：直接 IP + 端口入口

按用户要求开放 `http://10.37.108.127:3425`，不新增 Caddy 站点。先前临时添加
的 Caddy IP 匹配已撤回，最终 `/etc/caddy/Caddyfile` 与修改前备份逐字节一致。

- 按用户确认开启网络访问：将 `/etc/magpie/runtime.env` 的 `MAGPIE_ADDR`
  改为 `0.0.0.0:3425`，
  重启 `magpie.service` 使监听地址生效；Magpie 版本仍为 `0.1.4280`。
- 网关 Key 没有创建、替换或轮换；后台仍使用原登录权限。
- `/var/backups/magpie-setup/direct-ip-20261118T145608Z/` 保存修改前的
  Caddy 配置、部署记录、共享设置和运行环境。
- 从 Mac 使用后台当前 `llmbox-client` Key，直接 IP 的 `GET /v1/models`
  成功读取 19 个模型；直接 IP 和 API 域名无 Key 均返回 401，后台无登录返回 401。
- 已确认 `0.0.0.0:3425` 和 `127.0.0.1:3426` 监听；未发送模型推理请求。

### 文件和操作

HostA 文件：

- `/opt/magpie/bin/magpie`：可执行程序。
- `/var/lib/magpie/.config/magpie/`：Magpie 配置、网关密钥及后续上游凭据。
- `/etc/magpie/runtime.env`：运行环境和固定后台登录 Key。
- `/etc/magpie/admin-login-url.txt`：首次登录链接。
- `/etc/magpie/gateway-api-key.txt`：初始客户端 Key，名称 `llmbox-client`。
- `/etc/systemd/system/magpie.service`：Magpie systemd unit。
- `/etc/caddy/Caddyfile`：Caddy 分流。
- `/var/backups/magpie-setup/20261116T003246Z/`：修改前的 Caddy 配置备份。

凭据文件仅 root 可读，本文不保存凭据值。登录 HostA 后获取：

```bash
sudo cat /etc/magpie/admin-login-url.txt
sudo cat /etc/magpie/gateway-api-key.txt
```

服务管理：

```bash
sudo systemctl status magpie caddy --no-pager
sudo systemctl restart magpie
sudo caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
sudo systemctl reload caddy
sudo -u magpie env HOME=/var/lib/magpie /opt/magpie/bin/magpie status --json
```

操作 Magpie CLI 时使用上述独立 HOME 和用户，以读取该服务的配置。

## 验证结果

已从 Mac 使用真实域名请求，并在 Magpie 重启后再次确认：

| 检查 | 结果 |
| --- | --- |
| 后台无凭据 | 401 |
| 固定登录链接、后续 Cookie 会话 | 200 |
| 后台 `/api/providers`、`/api/settings` | 200 JSON |
| API 无 Key、错误 Key | 401 |
| API 有效客户端 Key | 200，模型列表为空 |
| API 域名 `/v1/magpie/admin/providers` | 404 |
| 后台 Cookie 单独调用模型列表 | 401 |
| Magpie、Caddy 开机自启 | enabled，active |
| Luna `/api/health` | 正常，原进程继续运行 |

初始部署时尚未添加上游服务商或模型凭据，未验证实际模型推理。浏览器自动化在
内置浏览器及 Chrome 都收到 `ERR_BLOCKED_BY_CLIENT`，未完成浏览器视觉验收；
域名访问、后台登录和后台 JSON API 已通过 HTTP 验证。没有配置
`claude-magpie` 或 Mac 桌面启动器。

## 内部供应商插件

2026-11-16 已按飞书文档
`https://bytedance.larkoffice.com/wiki/INJCwVRJji1HgqkDAjjcydLNn0b`
安装 `@byted-qzb/magpie-plugins`。bnpm 最新发布版与实际安装版均为 `0.3.7`。

- 服务用户的 `/var/lib/magpie/.npmrc` 固定
  `@byted-qzb:registry=https://bnpm.byted.org/`。
- `/etc/magpie/runtime.env` 增加 `MAGPIE_BUN=/usr/local/bin/bun`，使用 HostA
  已有的 Bun `1.3.13`。
- 发布包位于
  `/var/lib/magpie/.config/magpie/plugins/node_modules/@byted-qzb/magpie-plugins/`。
- 配置备份：`/var/backups/magpie-setup/plugins-20261116T003906Z/`。
- 已重启 `magpie.service`，加载固定的 Bun 环境。

插件注册 Super Relay（`relay`）、traex-cn（`traex`）、traex-sg、TRAE CN-字节
（`trae-code-cn`）、豆包工作（`doubaowork`）、LLMBox（`llmbox`）、Aiden 和
ByteDance Agent Plan（`agentplan`），以及「字节内部 provider」设置面板。
插件安装时均未登录。后续供应商授权结果见文末。Agent Plan 仅展示企业席位额度，不提供模型。

重启后的真实后台 `/api/plugins` 返回版本 `0.3.7`、Bun `1.3.13`，没有加载
错误；`/api/providers` 能识别八个供应商。客户端网关 Key 继续返回 200，
错误 Key 返回 401，API 域名下的管理接口返回 404。Magpie 健康检查通过，
监听地址及 Caddy 分流保持正常。

服务对应的插件操作：

```bash
sudo -u magpie env HOME=/var/lib/magpie MAGPIE_BUN=/usr/local/bin/bun \
  /opt/magpie/bin/magpie plugin list
sudo -u magpie env HOME=/var/lib/magpie MAGPIE_BUN=/usr/local/bin/bun \
  /opt/magpie/bin/magpie plugin update
```

文档区分安装与供应商登录：远程 HostA 上的部分 SSO 登录依赖本地回调，
需按具体供应商选择设备码或远程适用的授权方式。安装插件没有导入其他
主机或用户的 CLI 登录凭据，也没有配置 Agent 客户端。

## HostA 浏览器桌面

为按 TRAE CN-字节文档的同机浏览器要求完成 SSO，HostA 增加了一个按需
启动的轻量浏览器桌面：Chromium、Xvfb、Openbox、x11vnc 和 noVNC。

- 服务：`magpie-browser.service`，独立 `magpie-browser` 用户，不设开机启动。
- 浏览器 profile：`/var/lib/magpie-browser/chromium-profile/`。
- 启动脚本：`/usr/local/libexec/magpie-browser-start`。
- X display：`:91`，VNC：`127.0.0.1:5901`，noVNC：`127.0.0.1:6081`。
- 桌面密码：HostA `/etc/magpie-browser/desktop-password.txt`，仅 root 可读。
- 当前 Mac SSH 转发：`127.0.0.1:16081 -> HostA 127.0.0.1:6081`。
- Mac 访问入口：`http://127.0.0.1:16081/vnc.html?autoconnect=true&resize=scale`。
- Chromium 的沙箱保持启用。服务写入限制在自己的 home、运行目录和私有
  临时目录；内存上限 3 GB，CPU 上限两核。

浏览器实际运行在 HostA，和 Magpie 共用 HostA 的网络命名空间。远程浏览器
访问 `http://127.0.0.1:3426/`，已完成 Magpie 后台登录。SSO 必须在这个
远程 Chromium 窗口内发起和确认，原来 Mac 上的过期授权页不复用。

已通过 Chrome 中的 noVNC 实际连接桌面、完成 Magpie 登录并看到八个
供应商入口。TRAE CN-字节已在远程 Chromium 打开 ByteCloud 授权页；
当时浏览器请求本地网络访问权限，后续权限确认及公司 SSO 由用户操作。
用户随后完成了 TRAE CN-字节授权，验证结果见文末。

下次需要登录时：

```bash
ssh wanghuajie.0@10.37.108.127 'sudo systemctl start magpie-browser'
ssh -N -L 127.0.0.1:16081:127.0.0.1:6081 wanghuajie.0@10.37.108.127
```

保持第二个终端打开，再访问上述 Mac 入口；提示桌面密码时，使用 HostA
保存的桌面密码。若 Mac 的 16081 已由这次建立的 SSH 隧道监听，直接打开
入口即可，不再启动重复隧道。

在远程 Magpie 的「供应商 → 来自插件 → TRAE CN-字节」选择「字节内部
账号（SSO 登录）」，在远程浏览器的新标签完成 ByteCloud / 公司 SSO
和 TRAE 确认。后台显示账号及模型列表后，登录完成。

登录完成后可停掉桌面，Magpie 保留已写入的供应商凭据：

```bash
ssh wanghuajie.0@10.37.108.127 'sudo systemctl stop magpie-browser'
```

不关闭或重启 Magpie 服务。没有修改现有 Caddy 域名分流。

## TRAE CN-字节授权完成

2026-11-16，用户在 HostA 的远程浏览器中完成授权。随后验证：

- 插件的 `trae-code-cn` 账号已登录，模型列表包含 21 个模型。
- 使用初始 `llmbox-client` 网关 Key，通过 API 域名读取 `/v1/models`
  返回 200，能获取全部 21 个 `trae-code-cn/` 模型。
- 通过 `/v1/chat/completions` 实际调用
  `trae-code-cn/doubao-seed-2.1-turbo`，返回 200 和 `OK`。
- 此次短请求上报 51 个输入 token、4 个输出 token，共 55 个 token。

已确认该供应商的登录、模型发现及代表性模型请求走通。其他供应商或
其他模型未因此视为已验证。API 客户端仍使用原有 Base URL 和网关 Key。
