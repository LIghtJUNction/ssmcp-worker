import { createHash } from "node:crypto";

const css = `:root {
  color-scheme: light dark;
  --page: #fff;
  --ink: #141b1c;
  --text: #485356;
  --muted: #576569;
  --line: #dfe6e5;
  --soft: #f3f6f6;
  --accent: #006b59;
  --tint: #e2f5ee;
  --danger: #a72e3d;
  --mono: ui-monospace, "SFMono-Regular", Consolas, monospace;
  --gutter: clamp(1.2rem, 5vw, 4rem);
}
@media (prefers-color-scheme: dark) {
  :root {
    --page: #0c1011;
    --ink: #eff4f3;
    --text: #bdc8c8;
    --muted: #99aaaa;
    --line: #293536;
    --soft: #171e20;
    --accent: #69dfbf;
    --tint: #15372f;
    --danger: #ff99a1;
  }
}
* { box-sizing: border-box; }
body {
  margin: 0 auto;
  max-width: 72rem;
  padding: 0 var(--gutter);
  color: var(--ink);
  background: var(--page);
  font: 1rem/1.65 system-ui, sans-serif;
  overflow-wrap: anywhere;
}
a { color: var(--accent); text-decoration: none; }
a:hover { text-decoration: underline; text-underline-offset: .24em; }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 3px; }
a, button, summary { touch-action: manipulation; }
.masthead, nav, .actions, .entry, .snippet, form {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: .65rem;
}
.masthead {
  justify-content: space-between;
  gap: 0 1rem;
  padding-block: clamp(.75rem, 2vw, 1.5rem);
}
.wordmark { color: var(--ink); font: 700 1.15rem var(--mono); letter-spacing: .035em; }
.wordmark::before { content: ">_"; color: var(--accent); margin-right: .55rem; }
nav { gap: 0 clamp(1rem, 3vw, 2rem); font-size: .9rem; }
nav a, .wordmark, .actions a { display: inline-flex; align-items: center; min-height: 2.75rem; }
nav a { color: var(--text); }
nav a:hover { color: var(--accent); }
main { padding: clamp(2rem, 8vw, 6rem) 0 4rem; }
h1, h2, p { margin: 0; }
h1, h2 { font-weight: 620; line-height: 1.25; text-wrap: balance; }
h1 { font-size: clamp(2rem, 4vw, 2.65rem); letter-spacing: -.035em; }
h2 { font-size: 1.25rem; }
p { color: var(--text); margin-top: .8rem; }
.hero, .setup {
  display: grid;
  grid-template-columns: minmax(0, 1.16fr) minmax(0, 1fr);
  gap: clamp(2rem, 7vw, 6rem);
  align-items: center;
}
.hero h1 { font-size: clamp(2.25rem, 4.6vw, 3.55rem); }
.hero p { max-width: 28rem; margin: 1.35rem 0 1.65rem; line-height: 1.8; font-size: 1.06rem; }
.hero code { font-size: clamp(.82rem, 1.7vw, .93rem); }
.diagram { width: 100%; color: var(--ink); }
.setup {
  align-items: start;
  padding-top: clamp(2rem, 5vw, 3rem);
  margin-top: clamp(3rem, 7vw, 6rem);
  border-top: 1px solid var(--line);
}
.setup form { margin-top: .8rem; }
.setup p, label { color: var(--text); font-size: .94rem; }
.actions { margin-top: .65rem; gap: .2rem 1.5rem; font-size: .95rem; }
.actions a { font-weight: 550; }
.account main { max-width: 42rem; margin: auto; padding-top: clamp(2rem, 6vw, 5rem); }
.account section { margin-top: 2.2rem; border-top: 1px solid var(--line); padding-top: 2rem; }
.account main > h2 { margin-top: 2.3rem; }
code, strong, input { font-family: var(--mono); }
code { font-size: .93em; }
main > strong, .snippet strong { font-size: 1.55rem; letter-spacing: .06em; user-select: all; }
main > strong { display: block; margin-top: 1rem; }
form, .snippet { margin-top: 1.2rem; }
.entry { width: 100%; margin-top: .35rem; max-width: 23rem; }
input, textarea, button, #github-device {
  min-height: 2.85rem;
  max-width: 100%;
  border-radius: .65rem;
  padding: .5rem 1rem;
  border: 1px solid var(--line);
  background: var(--page);
  color: var(--ink);
}
input[name=user_code] {
  font-size: 1.1rem;
  letter-spacing: .09em;
  text-transform: uppercase;
  width: 10ch;
  min-width: 0;
  flex: 1;
}
input::placeholder { color: var(--muted); opacity: 1; }
input[name=skill] { font-size: 1rem; width: 18ch; }
textarea { width: 100%; resize: vertical; font: 1rem/1.55 var(--mono); padding: .9rem; }
button, summary { cursor: pointer; }
summary { display: list-item; padding-block: .6rem; color: var(--text); }
details { margin-top: 1rem; }
details form { margin-top: .5rem; }
button, #github-device {
  font: 550 .95rem/1.4 system-ui, sans-serif;
  background: var(--ink);
  color: var(--page);
  border-color: transparent;
}
button:disabled { opacity: .55; cursor: default; }
button[value=deny], button[value=logout], main:has(#github-device) form button {
  color: var(--text);
  background: var(--soft);
}
button[value=reset], button[value=clear-keys] { color: var(--danger); background: var(--soft); }
#github-device { display: inline-flex; align-items: center; margin-top: .4rem; }
#github-note { font-size: .94rem; color: var(--muted); }
.snippet { background: var(--soft); padding: .45rem .55rem .45rem 1.1rem; border-radius: .9rem; flex-wrap: nowrap; }
.snippet > :first-child { flex: 1; min-width: 0; white-space: pre-wrap; user-select: all; }
.snippet button { flex: none; padding-inline: .9rem; background: var(--tint); color: var(--accent); font-size: .9rem; }
@media (hover: hover) {
  button:enabled:hover, #github-device:hover { color: var(--page); background: var(--accent); text-decoration: none; }
  button:is([value=reset], [value=clear-keys]):hover { background: var(--danger); }
}
dl { display: grid; gap: .75rem 1.5rem; grid-template-columns: auto minmax(0, 1fr); }
dt { color: var(--muted); }
dd { margin: 0; font-family: var(--mono); }
.devices { grid-template-columns: minmax(0, 1fr) auto; align-items: center; padding-block: .5rem; }
.devices dt { color: var(--ink); font-family: var(--mono); }
.devices dt::before { display: inline-block; content: ""; border-radius: 50%; background: var(--accent); width: .5rem; height: .5rem; margin: 0 .65rem .09rem 0; }
.devices dd { color: var(--text); font: .9rem/1.6 system-ui, sans-serif; }
@media (max-width: 46rem) {
  .diagram { display: none; }
  .hero, .setup { grid-template-columns: minmax(0, 1fr); gap: 0; }
  .hero p { margin: 1rem 0 1.4rem; font-size: 1rem; }
  .hero code { font-size: clamp(.8rem, 3.7vw, .93rem); }
  .setup, .setup section + section { margin-top: 2rem; padding-top: 1.8rem; }
  .setup section + section { border-top: 1px solid var(--line); }
  .snippet { gap: .4rem; padding-inline-start: .8rem; }
  .snippet button { padding-inline: .65rem; }
  .snippet strong { font-size: 1.24rem; }
  .account nav { width: 100%; justify-content: space-between; }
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

const diagram = `<svg class="diagram" viewBox="0 0 380 244" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round">
  <defs>
    <pattern id="dots" width="16" height="16" patternUnits="userSpaceOnUse">
      <circle cx="8" cy="8" r="1.05" fill="var(--line)" stroke="none"/>
    </pattern>
  </defs>
  <rect width="380" height="244" fill="url(#dots)" stroke="none"/>
  <g stroke="var(--accent)">
    <path d="M72 56h42q12 0 12 12v42q0 12 12 12h52m0 0h52q12 0 12-12V68q0-12 12-12h42M190 122v65q0 12 12 12h106" opacity=".55"/>
    <path d="M126 74v15m128 5V79m-19 120h15" stroke-width="3"/>
    <circle cx="190" cy="122" r="47" fill="var(--page)" stroke-dasharray="2 6" opacity=".6"/>
    <circle cx="190" cy="122" r="34" fill="var(--tint)" stroke="none"/>
    <path d="m175 112 12 10-12 10m16 0h14" stroke-width="3.5"/>
  </g>
  <g fill="var(--page)">
    <rect x="32" y="24" width="64" height="64" rx="19" stroke="var(--line)"/>
    <rect x="280" y="24" width="64" height="64" rx="19" stroke="var(--line)"/>
    <rect x="280" y="167" width="64" height="64" rx="19" stroke="var(--line)"/>
    <rect x="50" y="45" width="28" height="19" rx="2"/>
    <path d="M46 67h36"/>
    <rect x="303" y="40" width="18" height="32" rx="4"/>
    <path d="M310 67h4"/>
    <rect x="297" y="187" width="30" height="10" rx="3"/>
    <rect x="297" y="201" width="30" height="10" rx="3"/>
    <path d="M302 192h3m-3 14h3" stroke="var(--accent)"/>
  </g>
</svg>`;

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
    <a class="wordmark" href="/">SSMCP</a>
    <nav aria-label="网站导航">
      <a href="/guide">使用指南</a>
      <a href="https://github.com/LIghtJUNction/ssmcp-worker">GitHub</a>
      ${title ? `<a href="/oauth/verify">设备授权</a>
      <a href="/account/admin">${webOwner ? "账号管理" : "登录 / 账号"}</a>` : ""}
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
      return styles.serve(request, url);
    case "/copy.js":
      return copy.serve(request, url);
    case "/":
      if (url.searchParams.has("user_code")) {
        const target = new URL("/oauth/verify", url);
        target.searchParams.set("user_code", url.searchParams.get("user_code"));
        return new Response(null, { status: 302, headers: { Location: target.href, "Cache-Control": "no-store" } });
      }
      return page("", `<div class="hero">
        <div>
          <h1>连接你的设备</h1>
          <p>将下方地址添加到 MCP 客户端，即可访问设备上已挂载的文件和工具。</p>
          ${snippet(endpoint)}
        </div>
        ${diagram}
      </div>
      <div class="setup">
        <section><h2>授权新设备</h2>${deviceForm}</section>
        <section aria-label="网页账号"><h2>中继账号</h2>
          ${webOwner ? `<p>已登录：<strong>${escape(webOwner)}</strong></p>`
            : "<p>网页未登录。登录后可管理设备和通行密钥。</p>"}
          <div class="actions">
            <a href="/account/admin">${webOwner ? "账号管理" : "登录账号"}</a>
            <a href="/account/admin#passkeys">${webOwner ? "管理通行密钥" : "绑定通行密钥"}</a>
          </div>
        </section>
      </div>`);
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
