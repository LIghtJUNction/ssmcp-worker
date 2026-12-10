# SSMCP Worker

在 Cloudflare Workers 上自部署一个私有 [SSMCP](https://github.com/LIghtJUNction/ssmcp) 接收端。原版 `ssmcp` 发布端通过 WSS 连入，MCP 客户端通过 HTTPS 读写你主动挂载的资源。Worker 和一个 SQLite Durable Object 负责中继及设备授权，实际文件和工具留在发布设备。接收端无需 VPS、Meter 或 GitHub 登录。

这个版本面向单个管理员和一组互信的发布设备。所有持有同一个 MCP Token 的客户端共享这些设备的权限。请从小范围、只读的文件或目录开始。

## 1. 部署 Worker

准备 Cloudflare 账号、Node.js 22 或更新版本、Git、OpenSSL 和 curl。在发布设备上安装原版 [SSMCP 0.20.1](https://github.com/LIghtJUNction/ssmcp/releases/tag/v0.20.1)。命令示例使用 POSIX shell。

```sh
git clone https://github.com/LIghtJUNction/ssmcp-worker.git
cd ssmcp-worker
npm ci
npm test
npx wrangler login
npx wrangler whoami
```

浏览器无法把 OAuth 回调送回运行 Wrangler 的机器时，用 `npx wrangler login --device`，按终端给出的链接和设备码授权。账号有多个工作区时，使用 `CLOUDFLARE_ACCOUNT_ID` 指定要部署的账号。每个账号下同名 Worker 只有一个。需要第二套实例时，先修改 `wrangler.jsonc` 的 `name`，并为它生成一套独立密钥。默认发布用户名是 `owner`，对应配置中的 `SSMCP_USER`。

```sh
secrets="${XDG_CONFIG_HOME:-$HOME/.config}/ssmcp-worker/secrets.env"
./scripts/init-secrets.sh "$secrets"
npm run deploy -- --secrets-file "$secrets"
```

首次部署如果提示注册 `workers.dev` 子域名，在 Cloudflare 的 Workers & Pages 页面完成注册再执行部署。Wrangler 输出的 HTTPS 地址形如 `https://ssmcp-worker.<你的子域名>.workers.dev`。下文用 `worker` 指这个地址。

```sh
worker='https://ssmcp-worker.YOUR-SUBDOMAIN.workers.dev'
curl -fsS "$worker/healthz"
curl -s -o /dev/null -w '%{http_code}\n' "$worker/mcp"
```

预期先返回 `{"ok":true,"service":"ssmcp-worker"}`，再返回 `401`。密钥文件只在操作端保存一份，部署命令将里面的值上传为 Cloudflare Secret。三个值分别用于批准设备、调用 MCP、签发令牌和绑定 MCP 会话。实例已存在时复用这个文件更新代码。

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

[hosts."owner@ssmcp-worker.YOUR-SUBDOMAIN.workers.dev"]
publisher_name = "laptop"
```

```sh
ssmcp -F publisher.toml --device-code owner@ssmcp-worker.YOUR-SUBDOMAIN.workers.dev
```

第一次连接会询问是否信任 TLS 公钥。验证域名和公钥指纹后再确认。Cloudflare 换用不同的公钥时，SSMCP 会暂停连接，重新核验后用 `ssmcp trust` 更新记录。

当发布端显示设备码，在部署机器的新终端执行以下命令。确认设备码来自你正在配置的设备。该码只使用一次，10 分钟后过期。

```sh
worker='https://ssmcp-worker.YOUR-SUBDOMAIN.workers.dev'
./scripts/approve.sh "$worker" AAAAAA-BBBBBB
```

如果部署时使用了自定义密钥文件，把它作为第三个参数传入。授权成功后保持发布进程运行。以后可用 `ssmcp -F publisher.toml --background owner@主机名` 启动已授权的设备。每台设备在配置中使用不同的 `publisher_name`。

## 3. 连接 MCP 客户端

使用 Streamable HTTP，URL 为 `$worker/mcp/_hosts/laptop`，请求头为 `Authorization: Bearer <SSMCP_MCP_TOKEN>`。在 MCP 客户端的凭据设置中填入密钥文件里的 `SSMCP_MCP_TOKEN`。

也可以在部署机器使用 SSMCP 命令验证文件。这里从密钥文件读取值，避免把 Token 写进命令历史。

```sh
secrets="${XDG_CONFIG_HOME:-$HOME/.config}/ssmcp-worker/secrets.env"
SSMCP_MCP_TOKEN="$(sed -n 's/^SSMCP_MCP_TOKEN=//p' "$secrets")" \
  ssmcp shell --remote "$worker/mcp/_hosts/laptop" \
    --token-env SSMCP_MCP_TOKEN 'read /hello.txt'
```

预期输出包含 `hello from SSMCP`。`/mcp` 默认选择名为 `default` 的发布端，或名称按字典序排第一的在线发布端。多设备使用具名 URL，避免选错设备。每个 MCP 会话绑定到建立它的 URL 和发布进程，发布进程重新启动后客户端应重新初始化。

## 更新和排查

- 更新代码时运行 `git pull --ff-only && npm ci && npm test && npm run deploy -- --secrets-file "$secrets"`。查看最近上线的版本用 `npx wrangler deployments list`。
- `401` 检查 MCP Token 和目标 Worker。 `403` 检查 HTTP Origin。 `503` 检查发布进程、设备名、Cloudflare Secret 和可用通道。刚重连时可重试查询或重新建立 MCP 会话。工具执行由客户端决定是否重试。
- 轮换 MCP Token 后更新所有 MCP 客户端。轮换签名密钥会使已签发的设备授权及 MCP 会话失效，重新批准设备并连接。
- 需要自定义域名时，在 Cloudflare Worker 的 **Settings → Domains & Routes** 添加 Custom Domain，然后在客户端配置中使用新域名并重新登录。
- Worker 版支持设备码、一个管理员、具名设备、Streamable HTTP 和普通 SSMCP 挂载。完整接收端中的 Meter、公开分享、多租户、跨设备传输任务、Network Fabric 和聚合设备目录由上游接收端提供。
- 单个 MCP 请求体上限 1 MiB。中继等待发布端响应头 30 秒，收到响应后持续空闲 60 秒会关闭流。长时间无输出的调用需要由上游服务提供流式心跳。
- `npm test` 验证 HTTP 隧道解析。使用 `node scripts/smoke.mjs HTTPS_ORIGIN SECRETS_FILE SHA256:TLS公钥指纹 [SSMCP_USER]` 做端到端测试。脚本会临时启动一个只挂载测试文件的发布端，验证授权分离、一次性设备码、MCP 会话、真实文件读取及原版客户端，结束后清理。

[MIT License](LICENSE)
