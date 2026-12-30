import { createHash } from "node:crypto";

const css = `.auth-grid { display: grid; gap: 1rem; margin-top: 1.25rem; }
.card { border: 1px solid var(--line); border-radius: .35rem; padding: 1.15rem 1.25rem; background: var(--code); }
.card h2 { font-size: 1.15rem; margin: 0 0 .45rem; }
.badge { display: inline-flex; align-items: center; gap: .3rem; padding: .15rem .55rem; border-radius: 999px; font: 500 .76rem/1.4 var(--mono); border: 1px solid var(--line); color: var(--muted); background: var(--page); }
.badge.ok { color: var(--ink); border-color: var(--ink); }
.binding-list { list-style: none; padding: 0; margin: .75rem 0 0; display: grid; gap: .55rem; }
.binding-item { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: .6rem; padding: .6rem .75rem; border: 1px solid var(--line); border-radius: .25rem; background: var(--page); }
.notice { margin-top: 1rem; padding: .75rem .95rem; border-inline-start: 3px solid var(--ink); background: var(--code); font-size: .94rem; }
.notice.warn { border-inline-start-color: var(--danger); }

:root {
  color-scheme: light dark;
  --page: #faf9f6;
  --ink: #25241f;
  --text: #4e4b43;
  --muted: #6b685e;
  --line: #dedbd2;
  --code: #f0eee8;
  --hover: #f1efe9;
  --danger: #992f36;
  --mono: ui-monospace, "SFMono-Regular", Consolas, monospace;
  --serif: "Noto Serif CJK SC", "Songti SC", "STSong", SimSun, ui-serif, Georgia, serif;
  --gutter: clamp(1.4rem, 5vw, 3.5rem);
}
@media (prefers-color-scheme: dark) {
  :root {
    --page: #191917;
    --ink: #e9e7e1;
    --text: #d0cdc3;
    --muted: #aba79c;
    --line: #3d3b35;
    --code: #23231f;
    --hover: #22221e;
    --danger: #f3a0a4;
  }
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--page); color: var(--ink); font: 1rem/1.8 system-ui, sans-serif; overflow-wrap: anywhere; }
a { color: inherit; text-decoration-color: var(--muted); text-underline-offset: .24em; }
a:hover { text-decoration-color: currentColor; }
:focus-visible { outline: 1px solid var(--ink); outline-offset: 5px; }
a, button, summary { touch-action: manipulation; }
.masthead {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  justify-content: space-between;
  gap: .35rem 1.25rem;
  max-width: 62rem;
  margin: 0 auto;
  padding: clamp(1.75rem, 5vw, 3.5rem) var(--gutter) 0;
}
.wordmark { font: 650 1.12rem var(--mono); letter-spacing: .025em; text-decoration: none; }
.masthead nav { display: flex; flex-wrap: wrap; gap: 0 clamp(.95rem, 3vw, 1.7rem); }
.masthead nav a { padding-block: .35rem; color: var(--muted); font-size: .84rem; text-decoration: none; white-space: nowrap; }
.masthead nav a:hover, .masthead nav :focus-visible { color: var(--ink); text-decoration: underline; }
.masthead nav a.nav-device { display: inline-flex; align-items: center; padding: .2rem .75rem; border: 1.5px solid var(--ink); border-radius: 999px; color: var(--ink); font-weight: 600; }
.masthead nav a.nav-device:hover, .masthead nav a.nav-device:focus-visible { background: var(--ink); color: var(--page); text-decoration: none; }
.device-hero { margin-top: 1.65rem; padding: 1.15rem 1.25rem; border: 1.5px solid var(--ink); border-radius: .45rem; background: var(--code); }
.device-hero-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: .5rem; }
.device-hero h2 { margin: 0; font-size: 1.2rem; }
.device-hero .entry { max-width: 100%; margin-top: .55rem; }
.device-hero button[type=submit] { background: var(--ink); color: var(--page); border-color: var(--ink); font-weight: 600; padding-inline: 1.15rem; }
.device-hero button[type=submit]:hover { opacity: .88; background: var(--ink); }
main { max-width: 40rem; margin: 0 auto; padding: clamp(3.5rem, 11vw, 9rem) var(--gutter) clamp(5rem, 13vw, 10rem); }
h1, h2 { font-family: var(--serif); line-height: 1.24; font-weight: 650; }
h1 { margin: 0; font-size: clamp(2.2rem, 5vw, 3.8rem); letter-spacing: -.045em; text-wrap: balance; }
h2 { margin: 0; font-size: 1.45rem; }
p { color: var(--text); margin: .8rem 0 0; }
.intro { max-width: 34rem; margin-top: 1.65rem; font-size: clamp(1rem, 2vw, 1.12rem); line-height: 1.9; }
main section { margin-top: clamp(2.5rem, 7vw, 4.5rem); padding-top: clamp(1.35rem, 3vw, 2rem); border-top: 1px solid var(--line); }
.eyebrow { color: var(--muted); font: 500 .8rem/1.5 var(--mono); margin-top: 1.7rem; }
code, input[name=user_code], input[name=skill], textarea { font-family: var(--mono); }
code { font-size: .9em; }
.intro code { color: var(--ink); }
.account main { padding-top: clamp(2.8rem, 7vw, 6rem); }
.account h1 { font-size: clamp(2rem, 5vw, 3rem); }
.account main > h2 { margin-top: 2.3rem; }
.account section h2 { margin-top: 0; }
.actions, .entry, .snippet, form { display: flex; flex-wrap: wrap; align-items: center; gap: .65rem; }
.actions { margin-top: .9rem; gap: .4rem 1.25rem; font-size: .92rem; }
form { margin-top: .85rem; }
label { color: var(--text); font-size: .94rem; }
.entry { width: 100%; max-width: 23rem; margin-top: .2rem; }
input:not([type=checkbox], [type=hidden]), textarea, button, #github-device {
  min-height: 2.75rem;
  max-width: 100%;
  border-radius: .15rem;
  padding: .4rem .75rem;
  border: 1px solid var(--muted);
  background: var(--page);
  color: var(--ink);
}
input[name=user_code] { font-size: 1rem; letter-spacing: .08em; text-transform: uppercase; min-width: 0; flex: 1; width: 10ch; }
input::placeholder { color: var(--muted); opacity: 1; }
input[name=skill] { font-size: 1rem; width: 18ch; }
textarea { display: block; width: 100%; resize: vertical; font-size: .94rem; line-height: 1.6; }
button, #github-device { font: 500 .92rem/1.4 system-ui, sans-serif; cursor: pointer; text-decoration: none; }
button:disabled { opacity: .55; cursor: default; }
button[value=reset], button[value=clear-keys] { color: var(--danger); }
@media (hover: hover) {
  button:enabled:hover, #github-device:hover { background: var(--hover); }
}
summary { cursor: pointer; color: var(--text); padding-block: .6rem; }
details { margin-top: 1.1rem; }
details form { margin-top: .5rem; }
#github-device { display: inline-flex; align-items: center; margin-top: .4rem; }
#github-note { font-size: .94rem; color: var(--muted); }
.snippet { margin-top: .8rem; padding: .65rem .8rem; border-inline-start: 2px solid var(--line); background: var(--code); flex-wrap: nowrap; gap: .6rem; }
.snippet > :first-child { flex: 1; min-width: 0; white-space: pre-wrap; overflow-wrap: anywhere; user-select: all; }
.snippet button { flex: none; background: transparent; border-color: var(--line); padding-inline: .65rem; }
.snippet strong, main > strong { font: 600 1.4rem/1.5 var(--mono); letter-spacing: .04em; user-select: all; }
main > strong { display: block; margin-top: 1rem; }
dl { display: grid; gap: .75rem 1.25rem; grid-template-columns: auto minmax(0, 1fr); }
dt { color: var(--muted); }
dd { margin: 0; font-family: var(--mono); }
.devices { grid-template-columns: minmax(0, 1fr) auto; align-items: center; padding-block: .5rem; }
.devices dt { color: var(--ink); font-family: var(--mono); }
.devices dt::before { display: inline-block; content: ""; border-radius: 50%; background: var(--muted); width: .4rem; height: .4rem; margin: 0 .65rem .09rem 0; }
.devices dd { color: var(--text); font: .9rem/1.6 system-ui, sans-serif; }
@media (max-width: 32rem) {
  .snippet { padding: .6rem; gap: .45rem; }
  .snippet button { padding-inline: .5rem; }
  .snippet strong { font-size: 1.2rem; }
  .masthead nav { gap: .2rem .95rem; }
}
`;

const copyScript = `for (const button of document.querySelectorAll(".snippet button")) {
  let reset;
  button.hidden = false;
  button.onclick = async () => {
    const text = button.previousElementSibling;
    try {
      await navigator.clipboard.writeText(text.textContent);
      button.textContent = "已复制";
    } catch {
      window.getSelection().selectAllChildren(text);
      button.textContent = "请手动复制";
    }
    clearTimeout(reset);
    reset = setTimeout(() => button.textContent = "复制", 2200);
  };
}

const github = document.getElementById("github-device");
if (github) {
  const finish = document.querySelector('main button[value="finish"], main form[action="/client-oauth/finish"] button');
  const note = document.getElementById("github-note");
  const code = document.querySelector("main .snippet strong");
  let opened = false;
  let left = false;
  let submitting = false;
  if (navigator.clipboard?.writeText) github.textContent = "复制验证码并打开 GitHub";
  github.addEventListener("click", async () => {
    opened = true;
    try {
      await navigator.clipboard.writeText(code.textContent);
      note.textContent = github.dataset?.returnApp ? "验证码已复制。验证成功后可直接返回 SSMCP。" : "验证码已复制。完成 GitHub 验证后，请返回此页。";
    } catch {
      note.textContent = "浏览器未允许复制，请手动复制上方验证码。";
    }
  });
  // A return from GitHub may check identity, never approve a publisher.
  const resume = () => {
    if (!opened || !finish || submitting) return;
    if (document.hidden || !document.hasFocus()) {
      left = true;
    } else if (left) {
      opened = false;
      finish.form.requestSubmit(finish);
    }
  };
  window.addEventListener("blur", resume);
  window.addEventListener("focus", resume);
  document.addEventListener("visibilitychange", resume);
  finish?.form.addEventListener("submit", event => {
    if (submitting) event.preventDefault();
    submitting = true;
  });
}`;

// Only content-addressed static assets may outlive a deployment in the browser.
function asset(path, type, body) {
  const version = createHash("sha256").update(body).digest("hex").slice(0, 16);
  const href = path + "?v=" + version;
  return {
    href,
    serve(request, url) {
      const current = url.pathname + url.search === href;
      return new Response(request.method === "HEAD" ? null : body, { headers: {
        "Content-Type": type + "; charset=utf-8",
        "Cache-Control": current ? "public, max-age=31536000, immutable" : "no-cache",
      } });
    },
  };
}

const styles = asset("/site.css", "text/css", css);
const copy = asset("/copy.js", "text/javascript", copyScript);

export function escape(value) {
  return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function snippet(value, tag = "code") {
  return `<div class="snippet"><${tag}>${escape(value)}</${tag}><button hidden type="button" aria-live="polite">复制</button></div>`;
}

export function githubCode(code, pending = false, handoff = "") {
  // GitHub may still ask for a paste. Only its short user code belongs in this link.
  const link = handoff || "https://github.com/login/device?user_code=" + encodeURIComponent(code);
  const target = handoff ? 'data-return-app="true"' : 'target="_blank"';
  const after = handoff ? "验证成功后可直接返回 SSMCP。" : "验证后返回此页。";
  return `<p>GitHub 验证码</p>${snippet(code, "strong")}
<p><a id="github-device" href="${escape(link)}" ${target} rel="noopener noreferrer">打开 GitHub</a></p>
<p id="github-note" role="status">如果 GitHub 没有自动填码，请粘贴上方的验证码。${after}</p>
${pending ? "<p>尚未收到 GitHub 的确认。验证完成后，请稍等几秒再检查。</p>" : ""}`;
}

export const deviceForm = `<form action="/oauth/verify" method="get">
<label for="device-code">输入新设备上显示的 SSMCP 设备码。</label>
<div class="entry"><input id="device-code" name="user_code" placeholder="ABCD-2345" maxlength="9" required
  pattern="[A-Za-z2-9]{4}-?[A-Za-z2-9]{4}" title="请输入 8 位设备码，例如 ABCD-2345"
  autocapitalize="characters" autocomplete="off" enterkeyhint="go" spellcheck="false"><button>继续</button></div></form>`;

export function page(title, body, status = 200, setCookie, redirect = "", webOwner = null) {
  return new Response(`<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title ? escape(title) + " · " : ""}SSMCP</title>
  <link rel="stylesheet" href="${styles.href}">
  ${body.includes('class="snippet"') ? `<script defer src="${copy.href}"></script>` : ""}
</head>
<body class="${title ? "account" : "home"}">
  <header class="masthead">
    <a class="wordmark" href="/"${title ? "" : ' aria-current="page"'}>SSMCP</a>
    <nav aria-label="网站导航">
      <a href="/guide">使用指南</a>
      <a href="https://github.com/LIghtJUNction/ssmcp-worker">GitHub</a>
      <a class="nav-device" href="/oauth/verify">设备码授权</a>
      <a href="/account/admin">${webOwner ? "账号" : "登录"}</a>
    </nav>
  </header>
  <main>${title ? "<h1>" + escape(title) + "</h1>" : ""}${body}</main>
</body>
</html>`, {
    status, headers: {
      "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store",
      "Referrer-Policy": "same-origin", "X-Frame-Options": "DENY", "X-Robots-Tag": "noindex, nofollow",
      "Content-Security-Policy": `default-src 'none'; style-src 'self'; script-src 'self'; base-uri 'none'; form-action 'self'${redirect ? (redirect.startsWith("https://") ? " https:" : " " + redirect) : ""}; frame-ancestors 'none'`,
      ...(setCookie ? { "Set-Cookie": setCookie } : {}),
    },
  });
}

const INSTALL_UNIX = "curl -fsSL https://github.com/LIghtJUNction/ssmcp/releases/latest/download/install.sh | sh";
const INSTALL_WIN = "$f = Join-Path ([IO.Path]::GetTempPath()) 'ssmcp-install.ps1'; Invoke-WebRequest -UseBasicParsing -Uri 'https://github.com/LIghtJUNction/ssmcp/releases/latest/download/install.ps1' -OutFile $f; & $f";

export function site(request, url, user, webOwner = null) {
  if (request.method !== "GET" && request.method !== "HEAD") return null;
  const endpoint = url.origin + "/mcp";
  switch (url.pathname) {
    case "/site.css":
      return styles.serve(request, url);
    case "/copy.js":
      return copy.serve(request, url);
    case "/":
      if (url.searchParams.has("user_code")) {
        const target = new URL("/oauth/verify", url);
        target.searchParams.set("user_code", url.searchParams.get("user_code"));
        return new Response(null, { status: 302, headers: { Location: target.href, "Cache-Control": "no-store" } });
      }
      return page("", `<article aria-labelledby="home-title">
        <h1 id="home-title">SSMCP<br>跨设备 MCP 网关</h1>
        <p class="intro">在你自己的中继上，连接已授权设备的文件、命令和本地 MCP 服务。将下方地址添加到支持 MCP 的客户端即可开始。</p>
        <div class="device-hero" aria-labelledby="device-title">
          <div class="device-hero-head">
            <h2 id="device-title">设备码授权</h2>
            <span class="badge ok">8 位短码 · 快速入口</span>
          </div>
          ${deviceForm}
          <p>也可以直接打开 <a href="/oauth/verify">设备码授权页</a> 或使用 <strong>SSMCP 安卓版</strong> 扫描终端二维码完成授权。</p>
        </div>
        <p class="eyebrow">MCP ENDPOINT</p>
        ${snippet(endpoint)}
      </article>
      <section aria-labelledby="install-title">
        <h2 id="install-title">一键安装 SSMCP（交互式向导）</h2>
        <p>首次安装自动引导配置中继服务器地址、自动发现并发布本机 Shell、按需开启 Linux <code>mcpfs</code> 挂载，并输出系统专属用法说明。</p>
        <p class="eyebrow">Linux / macOS</p>
        ${snippet(INSTALL_UNIX)}
        <p class="eyebrow">Windows (PowerShell)</p>
        ${snippet(INSTALL_WIN)}
      </section>
      <section aria-labelledby="rescue-title">
        <h2 id="rescue-title">一行命令救援模式</h2>
        <p>无需配置文件，前台运行并自动发现挂载当前系统的可用 Shell，同时展示授权链接、授权码和终端二维码（支持 SSMCP 安卓版扫码授权）。追加 <code>--init</code> 可同时初始化本地配置。</p>
        ${snippet("ssmcp rescue " + url.host)}
      </section>
      <section aria-label="快捷链接">
        <p class="actions"><a href="/oauth/verify">设备码授权页</a><a href="https://github.com/LIghtJUNction/ssmcp/releases">安装客户端</a><a href="/guide">连接指南</a></p>
      </section>
      <section aria-label="网页账号"><h2>中继账号</h2>
        ${webOwner ? `<p>已登录：<strong>${escape(webOwner)}</strong></p>`
          : "<p>网页未登录。登录后可管理设备和通行密钥。</p>"}
        <div class="actions">
          <a href="/account/admin">${webOwner ? "账号管理" : "登录账号"}</a>
          <a href="/account/admin#passkeys">${webOwner ? "管理通行密钥" : "绑定通行密钥"}</a>
        </div>
      </section>`, 200, undefined, "", webOwner);
    case "/guide":
      return page("使用指南", `<h2>一键安装 SSMCP（推荐）</h2>
        <p>支持 Linux、macOS 和 Windows。首次运行会交互式询问中继服务器地址、是否发布本机 Shell 以及（Linux 下）是否启用 <code>mcpfs</code> 挂载，并自动校验配置、展示用法说明：</p>
        <p class="eyebrow">Linux / macOS</p>
        ${snippet(INSTALL_UNIX)}
        <p class="eyebrow">Windows (PowerShell)</p>
        ${snippet(INSTALL_WIN)}
        <h2>一行命令救援模式（零配置）</h2>
        <p>无需配置文件，仅需输入中继地址即可在前台启动，自动发现并挂载当前系统的可用 Shell，同时展示授权链接、授权码与二维码（可用 SSMCP 安卓版扫码授权）：</p>
        ${snippet("ssmcp rescue " + url.host)}
        <p>如需同时生成本地配置文件，追加 <code>--init</code>：</p>
        ${snippet("ssmcp rescue " + url.host + " --init")}
        <h2>在设备上启动 SSMCP</h2>
        <p><a href="https://github.com/LIghtJUNction/ssmcp/releases">安装 SSMCP</a>，配置要发布的资源。用户名现在为可选项，仅需输入中继地址即可登录；只有在同一服务器同时登录多个用户名时才需要 <code>${escape(user)}@${escape(url.host)}</code>。</p>
        ${snippet("ssmcp --device-code " + url.host)}
        <p>打开终端中的完整链接、使用 SSMCP 安卓版扫描终端二维码，或在<a href="/oauth/verify">设备授权</a>页手动输入设备码完成确认。</p>
        <p>首次登录时，点击「复制验证码并打开 GitHub」。如需输入，请粘贴刚复制的 GitHub 验证码。验证后返回本站，核对设备并点击「允许发布」。请保持发布进程运行。</p>
        <h2>连接 MCP 客户端</h2>
        <p>在 ChatGPT 中添加以下地址，选择 OAuth 和动态客户端注册，按提示完成授权。</p>
        ${snippet(endpoint)}
        <h2>查看挂载资源</h2>
        <p>用 MCP 客户端的 <code>shell</code> 工具列出在线设备，再查看其中一台的挂载目录。将 <code>DEVICE</code> 换成在线列表中显示的实际设备名。</p>
        ${snippet("ls /_users/me")}
        ${snippet("ls /_users/me/DEVICE")}`, 200, undefined, "", webOwner);
    default:
      return null;
  }
}
