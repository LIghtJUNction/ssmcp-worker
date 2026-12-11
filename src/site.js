// Match the shared layout in LIghtJUNction/meter, src/site.css.
const css = `:root {
  color-scheme: light dark;
  --page: #faf9f6;
  --ink: #25241f;
  --text: #4e4b43;
  --muted: #6b685e;
  --line: #dedbd2;
  --code: #f0eee8;
  --hover: #f1efe9;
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
  }
}

body { margin: 0; color: var(--ink); background: var(--page); font: 1rem/1.8 system-ui, sans-serif; }
a { color: inherit; text-decoration-color: var(--muted); text-underline-offset: .24em; }
a:hover { text-decoration-color: currentColor; }
:focus-visible { outline: 1px solid var(--ink); outline-offset: 5px; }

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
.wordmark {
  font: 650 1.12rem var(--mono);
  letter-spacing: .025em;
  text-decoration: none;
}
.masthead nav { display: flex; flex-wrap: wrap; gap: 0 clamp(.95rem, 3vw, 1.7rem); }
.masthead nav a {
  padding-block: .35rem;
  color: var(--muted);
  font-size: .84rem;
  text-decoration: none;
  white-space: nowrap;
}
.masthead nav a:hover, .masthead nav :focus-visible { color: var(--ink); text-decoration: underline; }

main {
  max-width: 40rem;
  margin: 0 auto;
  padding: clamp(3.5rem, 11vw, 9rem) var(--gutter) clamp(5rem, 13vw, 10rem);
}
h1, h2 { font-family: var(--serif); line-height: 1.24; }
h1 {
  margin: 0;
  font-size: clamp(2.2rem, 5vw, 3.8rem);
  font-weight: 650;
  letter-spacing: -.045em;
  text-wrap: balance;
}
p { color: var(--text); margin: .8rem 0 0; overflow-wrap: anywhere; }
.intro {
  max-width: 34rem;
  margin-top: 1.65rem;
  font-size: clamp(1rem, 2vw, 1.12rem);
  line-height: 1.9;
}
main section {
  margin-top: clamp(2.5rem, 7vw, 4.5rem);
  padding-top: clamp(1.35rem, 3vw, 2rem);
  border-top: 1px solid var(--line);
}
h2 { margin: 0; font-size: 1.45rem; font-weight: 650; }
code, strong, input { font-family: var(--mono); }
code { font-size: .9em; }
.account main { padding-top: clamp(2.8rem, 7vw, 6rem); }
.account h1 { font-size: clamp(2rem, 5vw, 3rem); overflow-wrap: anywhere; }
.account h2 { margin-top: 2.3rem; }
form, .snippet, .entry { display: flex; align-items: center; flex-wrap: wrap; gap: .7rem; }
form, .snippet { margin-top: 1.25rem; }
.entry { width: 100%; }
input, button {
  box-sizing: border-box;
  min-height: 2.75rem;
  max-width: 100%;
  padding: .38rem .85rem;
  color: var(--ink);
  background: transparent;
  border: 1px solid var(--muted);
  border-radius: .15rem;
}
textarea { box-sizing: border-box; width: 100%; padding: .8rem; resize: vertical;
  font: .94rem/1.55 var(--mono); color: var(--ink); background: var(--page); border: 1px solid var(--line); }
input[name=skill] { width: 16ch; text-transform: none; letter-spacing: normal; font-size: 1rem; }
input { font-size: 1.12rem; letter-spacing: .08em; width: 11ch; box-sizing: content-box; min-height: 1.9rem; text-transform: uppercase; }
button { font: inherit; cursor: pointer; }
#github-device { display: inline-flex; align-items: center; min-height: 2.75rem; padding: .2rem 1rem;
  background: var(--ink); color: var(--page); text-decoration: none; border-radius: .15rem; }
#github-note { font-size: .94rem; color: var(--muted); }
main:has(#github-device) form button { border: none; padding-inline: 0; text-decoration: underline; text-underline-offset: .25em; }
button:hover { background: var(--hover); }
button[value=deny] { border-color: transparent; }
.snippet { background: var(--code); border-left: 2px solid var(--line); padding: .4rem 1rem; flex-wrap: nowrap; }
.snippet > :first-child { flex: 1; overflow-wrap: anywhere; white-space: pre-wrap; user-select: all; }
.snippet button { color: var(--muted); font-size: .85rem; padding-inline: .4rem; border: 0; flex: none; }
.snippet button:hover { color: var(--ink); text-decoration: underline; text-underline-offset: .25em; }
strong { font-size: 1.6rem; letter-spacing: .05em; }
dl { display: grid; gap: .5rem 1.5rem; grid-template-columns: auto 1fr; }
dt { color: var(--muted); }
.devices { grid-template-columns: minmax(0, 1fr) auto; overflow-wrap: anywhere; }
dd { margin: 0; font-family: var(--mono); overflow-wrap: anywhere; }
`;

const copyScript = `for (const button of document.querySelectorAll(".snippet button")) {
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
    setTimeout(() => button.textContent = "复制", 2200);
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
<label for="device-code">输入发布设备上显示的 SSMCP 设备码</label>
<div class="entry"><input id="device-code" name="user_code" placeholder="XXXX-XXXX" maxlength="9" required
  autocapitalize="characters" autocomplete="off" spellcheck="false"><button>继续</button></div></form>`;

export function page(title, body, status = 200, setCookie, redirect = "", webOwner = null) {
  return new Response(`<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title ? escape(title) + " · " : ""}SSMCP</title>
  <link rel="stylesheet" href="/site.css">
  <script defer src="/copy.js"></script>
</head>
<body class="${title ? "account" : "home"}">
  <header class="masthead">
    <a class="wordmark" href="/">SSMCP</a>
    <nav aria-label="网站导航">
      <a href="/guide">使用指南</a>
      <a href="https://github.com/LIghtJUNction/ssmcp-worker">GitHub</a>
      <a href="/oauth/verify">设备授权</a>
      <a href="/account/admin">${webOwner ? "账号管理" : "登录 / 账号"}</a>
    </nav>
  </header>
  <main>${title ? "<h1>" + escape(title) + "</h1>" : ""}${body}</main>
</body>
</html>`, {
    status, headers: {
      "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store",
      "Referrer-Policy": "same-origin", "X-Frame-Options": "DENY", "X-Robots-Tag": "noindex, nofollow",
      "Content-Security-Policy": `default-src 'none'; style-src 'self'; script-src 'self'; base-uri 'none'; form-action 'self'${redirect ? " " + redirect : ""}; frame-ancestors 'none'`,
      ...(setCookie ? { "Set-Cookie": setCookie } : {}),
    },
  });
}

export function site(request, url, user, webOwner = null) {
  if (request.method !== "GET" && request.method !== "HEAD") return null;
  const endpoint = url.origin + "/mcp";
  switch (url.pathname) {
    case "/site.css":
      return new Response(css, { headers: { "Content-Type": "text/css; charset=utf-8" } });
    case "/copy.js":
      return new Response(copyScript, { headers: { "Content-Type": "text/javascript; charset=utf-8" } });
    case "/":
      if (url.searchParams.has("user_code")) {
        const target = new URL("/oauth/verify", url);
        target.searchParams.set("user_code", url.searchParams.get("user_code"));
        return new Response(null, { status: 302, headers: { Location: target.href, "Cache-Control": "no-store" } });
      }
      return page("", `<article>
        <h1>把自己的设备<br>接到同一个入口</h1>
        <p class="intro">在电脑和手机上<a href="/guide">启动 SSMCP</a>，再将下面的地址填入 MCP 客户端，就能访问各台设备上挂载的文件、工具和服务。</p>
        ${snippet(endpoint)}
        <section aria-label="网页账号"><h2>账号与通行密钥</h2>
        ${webOwner ? `<p>已登录：<strong>${escape(webOwner)}</strong></p>
        <p><a href="/account/admin">账号管理</a> · <a href="/account/admin#passkeys">管理通行密钥</a></p>`
        : `<p>网页未登录。Android 和 MCP 客户端的登录不会自动登录这个网页。</p>
        <p><a href="/account/admin">登录账号</a> · <a href="/account/admin#passkeys">绑定通行密钥</a></p>`}
        </section>
        <section><h2>连接新设备</h2>${deviceForm}</section>
      </article>`, 200, undefined, "", webOwner);
    case "/guide":
      return page("使用指南", `<h2>在设备上启动 SSMCP</h2>
        <p><a href="https://github.com/LIghtJUNction/ssmcp/releases">安装 SSMCP</a>，配置要发布的资源。每台设备用不同的 <code>publisher_name</code>，例如 <code>light</code>。</p>
        ${snippet("ssmcp --device-code " + user + "@" + url.host)}
        <p>打开终端中的完整链接，SSMCP 设备码会自动填入。也可以在<a href="/oauth/verify">设备授权</a>页手动输入。</p>
        <p>首次登录时，点击「复制验证码并打开 GitHub」。如需输入，请粘贴刚复制的 GitHub 验证码。验证后返回本站，核对设备并点击「允许发布」。请保持发布进程运行。</p>
        <h2>连接 MCP 客户端</h2>
        <p>在 ChatGPT 中添加以下地址，选择 OAuth 和动态客户端注册，按提示完成授权。</p>
        ${snippet(endpoint)}
        <h2>查看挂载资源</h2>
        <p>用 MCP 客户端的 <code>shell</code> 工具列出在线设备，再查看其中一台的挂载目录。将 <code>light</code> 换成实际设备名。</p>
        ${snippet("ls /_hosts")}
        ${snippet("ls /_hosts/light")}`, 200, undefined, "", webOwner);
    default:
      return null;
  }
}
