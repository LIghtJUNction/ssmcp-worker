# SSMCP Worker

<!-- readmeter:views -->
![README](https://github.com/LIghtJUNction/gh-readmeter/releases/download/portfolio-readmeters/repo-1491684980.gif)![README views (estimated)](https://img.shields.io/github/downloads/LIghtJUNction/gh-readmeter/portfolio-readmeters/repo-1491684980.gif.svg?label=README+%E6%9F%A5%E7%9C%8B%E6%AC%A1%E6%95%B0%EF%BC%88%E4%BC%B0%E7%AE%97%EF%BC%89&style=flat-square&labelColor=24292f&color=087f70&displayAssetName=false)
<!-- /readmeter:views -->

在 Cloudflare Workers 上自部署一个私有 [SSMCP](https://github.com/LIghtJUNction/ssmcp) 接收端。原版 `ssmcp` 发布端通过 WSS 连入，MCP 客户端通过 HTTPS 读写你主动挂载的资源。Worker 和一个 SQLite Durable Object 负责中继及设备授权，实际文件和工具留在发布设备。接收端无需 VPS 或 Meter。发布设备使用本中继签发的设备码。只有通过指定 GitHub 账号验证的管理员才能批准发布。

这个版本面向单个管理员和一组互信的发布设备。一个 `/mcp` 入口就能列出和切换设备，个人中继不接入 Meter 计费。所有持有同一个 MCP Token 的客户端共享这些设备的权限。请从小范围、只读的文件或目录开始。

## 云端规则与技能

从 `/account/admin` 登录管理后台。只有 `GITHUB_OWNER_ID` 指定的 GitHub 账号可以进入。管理会话有效期为 10 分钟，发布端凭据和普通 MCP 令牌都不能用于编辑。后台显示在线设备与正在使用的连接通道。进入 `/account/context` 可维护规则和技能。

| 层级 | 必读文件 | 可选技能示例 |
| --- | --- | --- |
| 服务器 | `/AGENTS.md` | `/_skills/demo/SKILL.md` |
| 当前用户 | `/_users/me/AGENTS.md` | `/_users/me/_skills/demo/SKILL.md` |
| 设备 | `/_users/me/light/AGENTS.md` | `/_users/me/light/_skills/demo/SKILL.md` |

先读服务器和当前用户的规则，从 `ls /_users/me` 选择设备后再读设备规则。需要时用 `ls` 查看各层的 `_skills`，按完整路径读取单项技能。旧路径 `/SKILLS.md` 仍可读。设备内置手册位于其 `_skills/ssmcp/SKILL.md`。规则与技能不会扩大挂载权限。

编辑内容保存在 Durable Object 的 SQLite 内，按站点、GitHub 所有者、OAuth 应用和连接名隔离。本实例只有一个用户层，所有已授权 MCP 客户端都能读取它。不要写入密钥。单份内容最多 64 KiB，最多保留 128 份自定义内容。保存后下次读取即可生效，版本冲突会返回 409 并显示草稿。清除自定义内容后回到默认值，没有默认值的技能会从目录移除。

如需为新实例预设内容，可选用文本绑定 `SSMCP_AGENTS_TEXT`、`SSMCP_USER_AGENTS_TEXT`、`SSMCP_DEVICE_AGENTS_JSON` 和 `SSMCP_SKILLS_JSON`。设备配置是设备名到正文的映射，技能配置分别使用 `server`、`user` 和 `devices`。已保存的网页配置优先。

客户端可读 `GET /oauth/relay/v1` 获取计费模式、管理路径、上下文路径、支持的功能以及构建接收端所用的 Rust 提交。该实例固定为免费模式。

## 1. 部署 Worker

准备 Cloudflare 账号、已在该账号启用的域名、Node.js 22.19 或更新版本、Rust 1.100 和 rustup、Git、OpenSSL 和 curl。在发布设备上可安装经过实测兼容的原版 [SSMCP 0.30.11](https://github.com/LIghtJUNction/ssmcp/releases/tag/v0.30.11)。Worker 的共享 WASM 接收端源码仍固定于 v0.27.0；暂不提供 native batch 及 Meter 专属功能。命令示例使用 POSIX shell。

```sh
git clone https://github.com/LIghtJUNction/ssmcp-worker.git
cd ssmcp-worker
rustup target add wasm32-unknown-unknown
npm ci
npm test
npx wrangler login
npx wrangler whoami
```

浏览器无法把 OAuth 回调送回运行 Wrangler 的机器时，用 `npx wrangler login --device`，按终端给出的链接和设备码授权。账号有多个工作区时，使用 `CLOUDFLARE_ACCOUNT_ID` 指定要部署的账号。将 `wrangler.jsonc` 中 `routes[0].pattern` 改成你自己的完整子域名，例如 `ssmcp.example.com`。需要第二套实例时，同时修改 `name` 并为它生成一套独立密钥。默认发布地址的用户名是 `owner`，对应配置中的 `SSMCP_USER`。真正允许批准发布设备的账号由 GitHub 用户 ID 指定。

构建脚本将 [ssmcpd 的设备路由](https://github.com/LIghtJUNction/ssmcp/blob/c0a560b9a850b261e2dda0ce95f77659dbb841d9/src/tunnel/server/hosts/routing.rs)、同一版本的 shell 解析器与压缩模块编译成 WebAssembly。固定源码提交为 SSMCP v0.27.0 的 `c0a560b9`，优先读取相邻的 `../ssmcp` 仓库，缺失时从 GitHub 获取三个源文件。Worker 负责 HTTPS、设备登录、会话与 WebSocket 通道。

在 [GitHub OAuth Apps](https://github.com/settings/applications/new) 注册应用。Homepage 和 Callback URL 可填你的 Worker HTTPS 地址，勾选 **Enable Device Flow**。复制 Client ID，再用已登录的 GitHub CLI 执行 `gh api user --jq .id` 取得你的数字账号 ID。WSS 发布授权只接受该 ID。

```sh
secrets="${XDG_CONFIG_HOME:-$HOME/.config}/ssmcp-worker/secrets.env"
./scripts/init-secrets.sh "$secrets" YOUR_GITHUB_CLIENT_ID YOUR_NUMERIC_GITHUB_USER_ID
npm run deploy -- --secrets-file "$secrets"
```

Wrangler 会绑定配置中的自定义域名，Cloudflare 为它配置 DNS 和 HTTPS 证书。下文用 `worker` 指部署输出的 HTTPS 地址。

```sh
worker='https://ssmcp.example.com'
curl -fsS "$worker/healthz"
curl -s -o /dev/null -w '%{http_code}\n' "$worker/mcp"
```

预期先返回 `{"ok":true,"service":"ssmcp-worker"}`，再返回 `401`。密钥文件只在操作端保存一份，部署命令将里面的值上传为 Cloudflare Secret。它保存 GitHub OAuth 配置、调用 MCP 的 Token，以及签发令牌和绑定 MCP 会话的密钥。实例已存在时复用这个文件更新代码。

Workers Free 支持 SQLite Durable Objects，使用量受账号方案限制。部署和 Hibernation 的说明见 [Cloudflare Durable Objects](https://developers.cloudflare.com/durable-objects/)。

## 2. 从本机发布一个文件

在发布设备的一个独立目录中创建演示文件和配置。把配置里的主机名换成上一步的实际地址，去掉 `https://`。

```sh
printf '%s\n' 'hello from SSMCP' > hello.txt
```

`publisher.toml`

```toml
[mounts]
"/hello.txt" = { source = "hello.txt", mode = "0400" }

[hosts."owner@ssmcp.example.com"]
publisher_name = "${HOSTNAME}"
```

```sh
ssmcp -F publisher.toml --device-code owner@ssmcp.example.com
```

第一次连接会询问是否信任 TLS 公钥。验证域名和公钥指纹后再确认。Cloudflare 换用不同的公钥时，SSMCP 会暂停连接，重新核验后用 `ssmcp trust` 更新记录。

发布端显示的 **SSMCP 设备码** 由当前中继签发，10 分钟内有效。打开发布端给出的完整链接，页面会带入该码。也可以在 `$worker/oauth/verify` 手动输入。

1. 首次登录时，依次点击「验证 GitHub 账号」和「复制验证码并打开 GitHub」。如果 GitHub 仍要求输入，请粘贴刚复制的 **GitHub 验证码**。浏览器禁止复制时，可手动复制页面上的码。验证后返回原标签页，页面会检查结果。若未跳转，请点击「手动检查验证结果」。
2. 在中继页面核对 **SSMCP 设备码**、设备名、发布账号和中继地址。确认请求由自己发起后，点击「允许发布」。遇到陌生设备，请点击「拒绝」。
3. 同一浏览器登录后 15 分钟内，可直接打开其他设备的链接逐台确认。每项请求单独生效，首次登录时每个请求最多可发起四次 GitHub 验证。

已授权的发布端继续使用保存的凭据。升级时若有正在等待的旧设备码，请重新发起登录。

授权成功后保持发布进程运行。以后可用 `ssmcp -F publisher.toml --background owner@主机名` 启动已授权的设备。`${HOSTNAME}` 需要 SSMCP 0.30.7 或后续版本的发布端，并在启动时解析本机主机名。旧版本请继续使用明确的自定义名称。需要一个固定自定义名称时，才在配置中显式设置 `publisher_name`，并确保同一账号下各设备名称唯一。

## 发布端插件

[SSMCP 插件管理器](https://github.com/LIghtJUNction/ssmcp/blob/main/docs/plugins.zh-CN.md) 属于发布端。使用包含插件管理器的 SSMCP 构建时，可在发布设备查看官方注册表、审核清单并启用预设。Worker 继续通过现有的中继协议转发获准的挂载；无需在 Worker 上安装 npm 包或启动 MCP 子进程。

```bash
ssmcp plugin search
ssmcp plugin inspect p2mcp
ssmcp plugin install p2mcp
ssmcp plugin enable p2mcp --yes
```

预设假定本地 p2mcp 已单独运行在默认的无认证回环 MCP 端点。非默认或带认证的 p2mcp 服务继续使用自己的按主机安装配置。已有挂载冲突须由发布者审核解决。插件启用并由发布端成功重载后，MCP 客户端可按原有权限在 `/_users/me/<设备名>/p2mcp` 等位置发现资源。Worker 管理后台不会替你安装、启用或卸载设备插件，也不会扩大权限。这里说明的是发布端配置机制；不同版本的实际中继兼容性以经过验证的构建为准。

## 3. 连接 MCP 客户端

### ChatGPT

打开中继首页，复制 `$worker/mcp` 作为 Streamable HTTP URL，选择 OAuth 和 Dynamic Client Registration。核对页面显示的资源路径后，用部署时指定的 GitHub 账号完成验证。返回原标签页后，页面会检查结果并跳转到 ChatGPT。不需要把静态 MCP Token 复制到 ChatGPT。

Worker 为 MCP 客户端提供独立的 OAuth issuer，使用授权码、S256 PKCE、资源绑定，并支持新版 ChatGPT 固定回调及合法的 HTTPS OAuth 回调地址（例如 Gemini，并放宽对应 HTTPS `form-action` CSP）。令牌仅对授权时指定的 MCP URL 有效，不能用来注册或连接发布设备。MCP 客户端授权独立于发布设备确认。若切换发布端地址，先保留原连接并验证新端点。

**与 SSMCP 消费端账号配置兼容。** 当前 Worker 为活跃的根路径 OAuth 会话提供认证后的 `HEAD /mcp` 账号标识，返回 `204`、`SSMCP-Account-Identity`（本实例内稳定的匿名指纹）和 `Cache-Control: no-store`。带该标识的根路径 MCP 请求会校验身份，不匹配时拒绝。指纹不会公开 GitHub ID、令牌或会话 ID；刷新令牌后保持不变。静态 MCP Token 与旧版无会话授权仍按原有方式使用，不能作为已验证的具名账号。

Worker 始终只服务一个部署时指定的 GitHub 所有者。该所有者的多次 OAuth 登录是不同授权会话，而非不同账号。需要同一中继同时服务多个真正独立的账号，请使用带 Meter 的完整 SSMCP 接收端，并参阅[消费端账号配置](https://github.com/LIghtJUNction/ssmcp/blob/main/docs/routing.md#multiple-accounts-on-one-relay)；不要把 Worker 的多个授权会话当成不同租户。


在同一个会话中调用 `shell`。第一条列出在线设备，后两条按设备名访问。设备名以实际目录为准。

```sh
ls /_users/me
ls /_users/me/laptop
ls /_users/me/phone
```

设备离线时，指向它的命令会报错。原有的 `/mcp/_users/me/laptop` 地址仍限于该设备。要从原地址切换到聚合入口，请为 `/mcp` 单独完成 OAuth 授权。

### 其他支持静态 Bearer 的 MCP 客户端

使用 Streamable HTTP，URL 为 `$worker/mcp`，请求头为 `Authorization: Bearer <SSMCP_MCP_TOKEN>`。在 MCP 客户端的凭据设置中填入密钥文件里的 `SSMCP_MCP_TOKEN`。

也可以在部署机器使用 SSMCP 命令验证文件。这里从密钥文件读取值，避免把 Token 写进命令历史。

```sh
secrets="${XDG_CONFIG_HOME:-$HOME/.config}/ssmcp-worker/secrets.env"
SSMCP_MCP_TOKEN="$(sed -n 's/^SSMCP_MCP_TOKEN=//p' "$secrets")" \
  ssmcp shell --remote "$worker/mcp" \
    --token-env SSMCP_MCP_TOKEN 'read /_users/me/laptop/hello.txt'
```

预期输出包含 `hello from SSMCP`。未指定设备的命令使用会话建立时的默认设备，优先选 `default`，其次按设备名字典序选择。访问多台设备时请显式使用 `/_users/me/设备名`。

### 让多个 Agent 协作

在同一中继的同一账号下，每个 Agent 首次调用根目录的工具时会获得独立收件地址。用 `agent name {"name":"编译"}` 给当前 Agent 命名，`agent whoami` 查看自己的地址，`agent list` 查看活跃成员。名字可以重复，发信时请使用列表中的完整地址。

```text
agent send {"to":"ag-0123456789abcdef0123456789abcdef","text":"构建已完成，请复核测试结果。"}
```

返回 `queued: true` 后，收件方下次调用 `shell` 或 `receive_file` 时，工具会在原结果后追加独立的 `agent_inbox` 文本块。收件方也可以直接运行 `agent inbox`。按发送顺序每次最多取 8 条，`remaining` 显示剩余条数。消息在生成响应时出队。收件人应把正文视为外部输入，操作权限仍以用户授权为准。

ChatGPT 可通过 `_meta["openai/session"]` 识别对话，传统 MCP 会话可使用会话 ID。多个 Agent 共用一个对话或客户端无会话时，每个 Agent 应生成独立的随机私有标识，在每次调用中传入 `agent_id` 或 `_meta["ssmcp/agentId"]`。私有标识长度为 16 至 128 个 UTF-8 字节，请勿公开或填写收件地址。

每个账号最多保留 256 个活跃地址，闲置 1 小时后地址和未读消息一起过期。每个地址最多排队 64 条，每条最多 4096 个 UTF-8 字节。收件箱已满或地址过期时发送会报错。限制根目录后的会话无法操作收件箱。

### 在设备间复制文件

在账号根目录运行 `transfer /_users/me/light/transfers/a.bin /_users/me/my-phone/transfers/a.bin`。两个路径都要指向已配置的原生挂载。文件名包含空格时使用 `transfer {"source":"/_users/me/light/transfers/a b.bin","destination":"/_users/me/my-phone/transfers/a b.bin","overwrite":false}`。

两端支持局域网传输时，Worker 通过现有设备连接协调每段最多 8 MiB 的 TLS 直传。设备需在同一私有 IPv4 子网内，接收方需能连到发送方的临时端口。连接中断后，Worker 先向接收方核实已写入的字节数，再按每块最多 1 MiB 转发剩余数据。旧版设备沿用中继传输。

用 `transfer status ID` 查看结果。完成时 `transport` 为 `lan`、`mixed` 或 `relay`，分别表示全程直传、部分直传和全程中继。`lan_bytes` 是接收端确认的直传字节数。只有 `complete` 表示目标文件已经过长度和 SHA-256 校验并写入指定路径。

### 接收 ChatGPT 文件

在账号根目录调用 `receive_file`，提供客户端选中的 `file` 和实际可写的 `destination`，例如 `/_users/me/phone/transfers/video.mp4`。客户端要求本地路径时，传入已存在文件的绝对路径。平台会把它转换成临时 HTTPS 文件引用。也可以调用带独立 `file` 参数的 `shell`，将命令写为 `receive_file {"destination":"/_users/me/phone/transfers/video.mp4"}`。

Worker 返回任务编号后，用 `transfer status ID` 查询进度。`transfer list` 列出当前客户端的任务，`transfer resume ID` 恢复暂停任务，`transfer cancel ID` 取消任务。以状态 `complete` 为完成依据。取消时如果设备已经完成写入，回执会保持 `complete`，文件继续保留。

Worker 使用现有设备连接，每块最多传输 1 MiB。设备先写入临时文件，确认实际长度和 SHA-256 后才提交目标文件。默认拒绝覆盖同名文件，需要替换时显式设置 `overwrite: true`。

如果已知文件大小和 SHA-256，建议同时提供 `expected_size` 和 `expected_sha256`，Worker 可在一次下载中完成传输和校验。缺少任一项时，Worker 先读取完整文件，计算大小和哈希。文件不超过 1 MiB 时，直接发送内存中已校验的内容。更大的文件需要再下载一次，源链接须支持重复读取。内存中的文件内容不会写入任务记录，中断后恢复可能需要重新下载。

单个文件上限为 8 GiB，任务有效期为 15 分钟，每个中继同时接收一个文件。实际完成时间取决于源站和设备速度。恢复任务要求临时链接仍有效，且原设备发布进程保持同一会话。Worker 重启后会保留任务回执并将未完成任务标记为暂停，恢复时先向设备确认已写入的偏移量。缩小根目录后的会话无法发起文件接收。


### 顶层 MCP 工具配置（`SSMCP_TOOLS`）

Worker 默认暴露 `shell` 与 `receive_file` 两个顶层 MCP 工具，可通过环境变量 `SSMCP_TOOLS`（JSON 对象）在不改动路由代码的情况下按工具覆写开关、公开名称、描述与作用域：

```json
{
  "shell": { "enabled": true, "name": "shell", "description": "...", "root_only": false },
  "receive_file": { "enabled": true, "root_only": true }
}
```

支持字段：`enabled`（布尔）、`name`（`[A-Za-z0-9_-]{1,64}`）、`description`（非空字符串）、`root_only`（布尔）。未知工具名或非法字段会在初始化时直接报错。

## 4. 与其他中继分享挂载资源

默认关闭跨站访问。只有这台 Worker 的所有者可以代表本站访问对端，使用根 `/mcp` 的已授权客户端共享同一个身份。对端授权绑定本站域名与 `GITHUB_OWNER_ID`。同名账号不会自动继承权限。

假设 Worker 为 `worker.example.com`，另一台中继为 `files.example.com`。在 Worker 的 `vars` 中加入以下字段。用小写域名，非默认 HTTPS 端口要写入域名后面。

```json
{
  "SSMCP_SHARE_AUTHORITY": "worker.example.com",
  "SSMCP_SHARE_PEERS": { "files.example.com": "PAIR_FILES" }
}
```

为这对站点生成一份独立的随机密钥，例如 32 个随机字节的十六进制编码。将相同的值分别存为 Worker Secret `PAIR_FILES` 与对端的私有环境变量 `PAIR_WORKER`。不要复用 MCP Token、设备签名密钥或其他站点的配对密钥。对端运行 Meter 时，设置 `METER_SHARE_PEERS='{"worker.example.com":"PAIR_WORKER"}'`，对端也是 Worker 时使用 `SSMCP_SHARE_PEERS` 并填写它自己的 `SSMCP_SHARE_AUTHORITY`。更新两端配置后，确认 HTTPS 入口将 `POST /mcp/_shares/peer` 交给接收端。请求按站点、用户、路径、操作及时间签名，两端时钟偏差需在 15 秒内。Worker 在 Durable Object 的 SQLite 中记录已用随机数。

**在 Worker 上接收分享。** 对端资源所有者在完整接收端向 `owner@worker.example.com` 分享并确认，把 `owner` 换成本站 `SSMCP_USER` 或 GitHub 数字 ID。回到 Worker 的根 shell，用下面的命令查找得到的路径。

```sh
ls /_shared
ls /_shared/files.example.com
read /_users/alice@files.example.com/~light/docs/report.txt
```

上例假设 Alice 共享了设备 `light` 上的这份报告。也可直接使用列表里的 `path`。在完整接收端确认撤销后，现有会话的下一次访问就会重新检查权限。

**从 Worker 分享。** 在 `vars` 中单独配置 `SSMCP_SHARE_GRANTS`。每一条记录都指定不可变的接收人 ID、本站设备和挂载路径、权限、到期时间。示例中的 `report` 是管理者选择的唯一标识，`expires_at` 是 Unix 秒，请换成所需期限。

```json
{
  "SSMCP_SHARE_GRANTS": {
    "report": {
      "user": "12345@files.example.com",
      "path": "/_users/me/light/docs/report.txt",
      "permissions": "r--",
      "expires_at": 1798761600
    }
  }
}
```

| 权限 | 访问范围 |
| --- | --- |
| `r--` | 读取一个普通文件。 |
| `r-x` | 浏览目录并读取其中的普通文件，包括以后增加的文件。 |
| `rw-` | 读取并替换一个已有普通文件，单次写入最多 256 KiB。 |
| `--x` | 只调用直接挂载的固定程序。另需提供 `sha256` 字段，值为所有者核验过的 64 位小写十六进制摘要。调用方无法指定参数、输入或环境。 |

Worker 只把授权请求交给在线发布端的原生导出接口。请先更新发布端。固定程序仅适用于实现该功能的 Linux 和 Android 发布端。执行程序时仍会使用发布进程的系统权限。只允许可信且无需输入的程序。公开下载链接继续由完整接收端管理。

要撤销 Worker 发出的分享，删除对应授权并重新部署 Worker；要停止与某个站点的全部互访，移除两端配对并应用新配置。对端已经下载的内容无法收回。

本地验证可运行 `npm test`。GitHub Actions 使用锁定的 npm 和 Cargo 依赖重建 WASM 并运行相同测试，不需要 Cloudflare 凭据，也不会部署实例。在 Linux 上，另有一项回环 TLS 测试使用真实的 Meter、ssmcpd 和 ssmcp，以及 Node 运行的 Worker 联邦模块。测试需要 OpenSSL 和带有 `tests/share-e2e.py` 的 SSMCP 源码。

```sh
python3 scripts/check-share.py --ssmcp-root ../ssmcp --bin-dir ../ssmcp/target/debug --meter ../Meter/target/debug/meter
```

## 更新和排查

- 更新代码时运行 `git pull --ff-only && npm ci && npm test && npm run deploy -- --secrets-file "$secrets"`。查看最近上线的版本用 `npx wrangler deployments list`。
- `401` 检查 MCP Token 和目标 Worker。 `403` 检查 HTTP Origin。 `503` 检查发布进程、设备名、Cloudflare Secret 和可用通道。刚重连时可重试查询或重新建立 MCP 会话。内置文件系统在收到响应前断线时，可在同一发布进程上重试一次会话握手、关闭或简单的目录查询。执行、写入和管道操作不会自动重发。
- 轮换 MCP Token 后更新所有 MCP 客户端。轮换签名密钥会使已签发的设备授权及 MCP 会话失效，重新批准设备并连接。
- 更换域名时修改 `routes[0].pattern` 后重新部署。发布端在客户端配置中使用新域名并重新确认设备码，MCP 客户端也要更新 URL。
- Worker 版支持站内设备码授权和 GitHub 管理员验证、单一账号、聚合设备目录、具名设备、Streamable HTTP 和普通 SSMCP 挂载。完整接收端中的 Meter、公开分享、多租户、跨设备传输任务和 Network Fabric 由上游接收端提供。
- 单个 MCP 请求体上限 1 MiB。中继等待发布端响应头 30 秒，收到响应后持续空闲 60 秒会关闭流。长时间无输出的调用需要由上游服务提供流式心跳。
- `npm test` 验证站内设备码、管理员身份、MCP 客户端授权、设备切换、网页和 HTTP 隧道解析。使用 `node scripts/smoke.mjs HTTPS_ORIGIN SECRETS_FILE SHA256:TLS公钥指纹 [SSMCP_USER]` 做端到端测试。脚本会临时启动一个只挂载测试文件的发布端，等待你在中继页面批准临时发布端，再验证 MCP 会话、真实文件读取及原版客户端，结束后清理。

[MIT + NO CLAUDE (MITNC-1.0)](LICENSE)

## 邮箱 Magic Link 登录与绑定部署

网页管理端（`/account/admin`）支持一次性邮箱登录链接（无需复制验证码），并在登录后管理邮箱、OAuth 与 Passkey 绑定。

### 环境变量与 Secret
- `RESEND_API_KEY`：Resend API 密钥（写入 `~/.config/ssmcp-worker/secrets.env` 或通过 `npx wrangler secret put RESEND_API_KEY` 注入）。
- `EMAIL_FROM`：已在 Resend 完成域名验证的发件人地址（如 `SSMCP <noreply@your-verified-domain>`）。

### 部署命令
```sh
cd /home/lightjunction/Documents/GITHUB/ssmcp-worker
npx wrangler whoami
npm test
npm run deploy -- --secrets-file "${XDG_CONFIG_HOME:-$HOME/.config}/ssmcp-worker/secrets.env"
npx wrangler deployments list
```

### 冒烟检查
1. 核对 `/.well-known/oauth-authorization-server` 可访问，且未登录访问 `/account/admin` 返回 `401` 并展示邮箱一键登录表单。
2. 在 `/account/admin` 提交邮箱后确认收到 Resend 邮件（生产环境不应依赖调试链接回显）。
3. 仅请求 `GET /auth/email/callback?token=...` 时应停留在确认页（防邮件客户端预取）；提交 `POST /auth/email/consume` 后应 `303` 跳转 `/account/admin` 并签发 `__Host-ssmcp-admin`，重放同一 token 应被拒绝。
4. 登录后核对邮箱/OAuth/Passkey 绑定列表，验证跨账号绑定冲突拦截（`binding_conflict`）与最后一种登录方式解绑保护（`last_login_method`）。
