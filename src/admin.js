import { controls, clearKeys, finishKey } from "./passkeys.js";
import { json, nonce, now, readLimited, sign, verify } from "./auth.js";
import { context, contextPath } from "./context.js";
import { revision } from "./receiver-revision.js";
import { publisherAudience } from "./publisher.js";
import { escape, githubCode, page } from "./site.js";
import {
  consumeMagicToken,
  ensureAuthTables,
  inspectMagicToken,
  issueMagicLink,
  listBindings,
  removeBinding,
  upsertBinding,
} from "./email-auth.js";

export const adminPath = "/account/admin";

export function relayInfo(url) {
  return json({ schema_version: 1, runtime: "worker", resource: url.origin + "/mcp",
    billing_mode: "free", admin_path: adminPath, context_path: contextPath,
    capabilities: ["devices", "agents", "skills", "receive_file"], receiver_revision: revision });
}

const ttl = 600;
const name = "__Host-ssmcp-admin";
const cookie = (value, seconds) => `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${seconds}`;
const button = (action, label) => `<form method="post" action="${adminPath}">
<button name="action" value="${action}">${label}</button></form>`;

function loginPage(notice = "", status = 401) {
  const noticeHtml = notice ? `<div class="notice">${escape(notice)}</div>` : "";
  return page("登录中继账号", `${noticeHtml}
<div class="auth-grid">
  <section class="card">
    <h2>邮箱一键登录链接</h2>
    <p>输入邮箱后直接发送一次性登录链接，点击链接即可登录，无需复制验证码。</p>
    <form method="post" action="${adminPath}">
      <input type="hidden" name="action" value="email-link">
      <label class="sr-only" for="magic-email">邮箱地址</label>
      <input id="magic-email" name="email" type="email" required autocomplete="email" placeholder="you@example.com">
      <button type="submit">发送登录链接</button>
    </form>
  </section>
  <section class="card">
    <h2>GitHub OAuth 登录</h2>
    <p>使用此中继指定的 GitHub 账号登录，也可在登录后绑定邮箱与通行密钥。</p>
    ${button("login", "用 GitHub 登录")}
  </section>
</div>`, status);
}

const denied = (clear = false) => page("未通过管理员验证", `<p>请核对账号后<a href="${adminPath}">重新登录</a>。</p>`, 403, clear ? cookie("", 0) : undefined);
const challenge = (code, pending, setCookie) => page("验证管理员身份",
  githubCode(code, pending) + button("finish", "检查验证结果"), 200, setCookie);
const redirect = (value, location = adminPath) => new Response(null, { status: 303,
  headers: { Location: location, "Set-Cookie": value, "Cache-Control": "no-store" } });

function renderBindings(bindings, ownerUser) {
  const items = bindings.map(b => {
    const providerLabel = b.provider === "email" ? "邮箱" : b.provider === "github" ? "GitHub OAuth" : b.provider;
    const canRemove = bindings.length > 1;
    return `<li class="binding-item">
      <div><span class="badge ok">${escape(providerLabel)}</span> <code>${escape(b.subject)}</code></div>
      ${canRemove ? `<form method="post" action="${adminPath}">
        <input type="hidden" name="action" value="unbind">
        <input type="hidden" name="provider" value="${escape(b.provider)}">
        <input type="hidden" name="subject" value="${escape(b.subject)}">
        <button type="submit">解绑</button>
      </form>` : `<span class="badge">主登录方式</span>`}
    </li>`;
  }).join("");
  const hasGithub = bindings.some(b => b.provider === "github");
  return `<div class="auth-grid">
    <section class="card">
      <h2>已绑定登录方式</h2>
      <ul class="binding-list">${items || `<li class="binding-item"><code>${escape(ownerUser)}</code><span class="badge ok">当前会话</span></li>`}</ul>
    </section>
    <section class="card">
      <h2>绑定或更换邮箱</h2>
      <p>发送一次性绑定链接到目标邮箱，确认后即可使用该邮箱一键登录。</p>
      <form method="post" action="${adminPath}">
        <input type="hidden" name="action" value="bind-email">
        <input name="email" type="email" required autocomplete="email" placeholder="bind@example.com">
        <button type="submit">发送绑定链接</button>
      </form>
    </section>
    <section class="card">
      <h2>OAuth 登录绑定</h2>
      <p>当前状态：${hasGithub ? `<span class="badge ok">已关联 GitHub</span>` : `<span class="badge">未关联 GitHub</span>`}</p>
      ${button("login", hasGithub ? "重新验证 GitHub" : "绑定 GitHub OAuth")}
    </section>
  </div>`;
}

function dashboard(peers, keys, user, bindings, notice = "") {
  const devices = new Map();
  for (const { name, busy } of peers) {
    const status = devices.get(name) ?? { active: 0, total: 0 };
    status.total++;
    if (busy) status.active++;
    devices.set(name, status);
  }
  const rows = [...devices.keys()].sort().map(name => {
    const { active, total } = devices.get(name);
    return `<dt>${escape(name)}</dt><dd>${active} / ${total} 个通道使用中</dd>`;
  }).join("");
  const noticeHtml = notice ? `<div class="notice">${escape(notice)}</div>` : "";
  return page("账号管理", `<p>已登录：<strong>${escape(user)}</strong> · 个人中继 · 免费</p>
${noticeHtml}
<div class="actions"><a href="${contextPath}">指引与技能</a><a href="${adminPath}">刷新设备</a></div>
${renderBindings(bindings, user)}
<section><h2>在线设备 · ${devices.size}</h2>${rows ? `<dl class="devices">${rows}</dl>` : "<p>目前没有设备连接。</p>"}</section>
<section id="passkeys">${keys}<p>如需保存到 Google 密码管理工具，请在浏览器或系统弹窗中选择它。</p>
<details><summary>移除通行密钥</summary>${button("clear-keys", "确认移除全部通行密钥")}</details></section>
${button("logout", "退出管理")}`, 200, undefined, "", user);
}

const adminPurpose = (env, url) => "relay-admin/" + publisherAudience(env, url);

async function adminState(request, url, env) {
  const cookies = (request.headers.get("Cookie") ?? "").split(/;\s*/).filter(part => part.startsWith(name + "="));
  if (cookies.length !== 1) return null;
  const state = await verify(env.SSMCP_SIGNING_KEY, adminPurpose(env, url), cookies[0].slice(name.length + 1));
  return state && state.exp > now() ? state : null;
}

export async function signedInWebOwner(request, url, env) {
  return (await adminState(request, url, env))?.phase === "owner" ? env.SSMCP_USER : null;
}

export async function handleEmailCallback(request, url, devices) {
  const sql = devices.sql ?? devices.storage?.sql;
  const token = url.searchParams.get("token") ?? "";
  if (request.method === "GET") {
    const info = sql ? inspectMagicToken(sql, token) : null;
    if (!info) return loginPage("登录链接无效或已过期，请重新发送。", 400);
    const label = info.purpose === "bind" ? "确认绑定邮箱" : "确认一键登录";
    return page(label, `<p>即将对邮箱 <strong>${escape(info.email)}</strong> 执行${info.purpose === "bind" ? "绑定" : "登录"}。点击下方按钮完成（防止邮件客户端自动预取失效）。</p>
      <form method="post" action="/auth/email/consume">
        <input type="hidden" name="token" value="${escape(token)}">
        <button type="submit">${label}</button>
      </form>`, 200);
  }
  if (request.method === "POST") {
    const raw = await readLimited(request, 8192);
    if (!raw) return new Response(null, { status: 413 });
    const params = new URLSearchParams(new TextDecoder().decode(raw));
    const postToken = params.get("token") || token;
    if (!sql) return loginPage("存储未就绪，请稍后重试。", 503);
    const consumed = consumeMagicToken(sql, postToken, devices.env.SSMCP_USER);
    if (!consumed.ok) return loginPage("登录链接已使用或已过期，请重新申请。", 400);
    const key = devices.env.SSMCP_SIGNING_KEY;
    const purpose = adminPurpose(devices.env, url);
    const session = await sign(key, purpose, { phase: "owner", id: nonce(), email: consumed.email, exp: now() + ttl });
    return redirect(cookie(session, ttl), adminPath);
  }
  return new Response(null, { status: 405 });
}

export async function admin(request, url, devices, peers, guides) {
  const key = devices.env.SSMCP_SIGNING_KEY;
  const purpose = adminPurpose(devices.env, url);
  const state = await adminState(request, url, devices.env);
  const active = state !== null;
  const sql = devices.sql ?? devices.storage?.sql;
  const ownerId = devices.env.GITHUB_OWNER_ID || devices.env.SSMCP_USER || "owner";

  if (url.pathname === contextPath) {
    if (!active || state.phase !== "owner") return request.method === "GET" ? loginPage() : denied();
    return context(request, url, devices.publisher.audience(url), guides, peers, state.exp);
  }
  if (request.method === "GET") {
    if (!active) return loginPage();
    if (state.phase === "owner") {
      const bindings = sql ? listBindings(sql, ownerId) : [];
      const [online, keys] = await Promise.all([peers(), controls(devices, url, true, state.id)]);
      return dashboard(online, keys, state.email || devices.env.SSMCP_USER, bindings);
    }
    if (state.phase === "verify") return challenge(state.code, false);
    return loginPage();
  }
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "GET, POST" } });
  if (request.headers.get("Origin") !== url.origin) return denied();
  const data = await readLimited(request, 32768);
  if (!data) return new Response(null, { status: 413 });
  const form = new URLSearchParams(new TextDecoder().decode(data));
  const action = form.get("action");

  if (action === "email-link" || action === "bind-email") {
    const email = form.get("email") ?? "";
    if (!sql) return loginPage("邮件服务存储不可用。", 503);
    if (action === "bind-email" && (!active || state.phase !== "owner")) return denied();
    const issued = await issueMagicLink(devices.env, sql, url.origin, {
      email,
      purpose: action === "bind-email" ? "bind" : "login",
      ownerId,
    });
    if (!issued.ok) {
      const msg = issued.error === "rate_limited"
        ? `发送过于频繁，请在 ${issued.retryAfter} 秒后重试。`
        : "请输入有效的邮箱地址。";
      return active && state.phase === "owner"
        ? page("账号管理", `<div class="notice warn">${escape(msg)}</div><p><a href="${adminPath}">返回账号管理</a></p>`, 400)
        : loginPage(msg, 400);
    }
    const hint = issued.delivery?.sent
      ? `已向 ${issued.email} 发送一次性登录链接，点击邮件即可登录（15 分钟内有效）。`
      : `已生成一次性登录链接（当前未配置发信密钥，调试链接：${issued.link}）。`;
    return active && state.phase === "owner"
      ? page("绑定链接已生成", `<div class="notice">${escape(hint)}</div><p><a href="${adminPath}">返回账号管理</a></p>`, 200)
      : loginPage(hint, 200);
  }

  if (action === "unbind") {
    if (!active || state.phase !== "owner") return denied();
    const provider = form.get("provider") ?? "";
    const subject = form.get("subject") ?? "";
    if (sql) {
      const removed = removeBinding(sql, ownerId, provider, subject);
      if (!removed.ok) {
        const msg = removed.error === "last_login_method" ? "至少保留一种登录方式，无法解绑最后一项。" : "未找到该绑定记录。";
        return page("账号管理", `<div class="notice warn">${escape(msg)}</div><p><a href="${adminPath}">返回账号管理</a></p>`, 400);
      }
    }
    return redirect(cookie(await sign(key, purpose, { phase: "owner", id: state.id, email: state.email, exp: now() + ttl }), ttl));
  }

  if (action === "passkey" || action === "clear-keys") {
    if (!active || state.phase !== "owner") return denied();
    if (action === "clear-keys") clearKeys(devices, url);
    else if (!await finishKey(devices, url, true, state.id, form)) return denied();
    return new Response(null, { status: 303, headers: { Location: adminPath, "Cache-Control": "no-store" } });
  }
  if (action === "logout") return redirect(cookie("", 0));
  if (action === "login") {
    const client = "admin-" + nonce();
    const start = await devices.start(client, url, now());
    if (!start.ok) return page("暂时无法登录", `<p>请稍后<a href="${adminPath}">重试</a>。</p>`, start.status);
    const { device_code, user_code, expires_in } = await start.json();
    const ticket = await sign(key, purpose, { phase: "verify", client, device: device_code,
      code: user_code, exp: now() + expires_in });
    return challenge(user_code, false, cookie(ticket, expires_in));
  }
  if (action !== "finish" || !active || state.phase !== "verify") return denied();
  const result = await (await devices.poll(state.device, state.client, now(), () => json({ owner: true }))).json();
  if (["authorization_pending", "slow_down"].includes(result.error)) return challenge(state.code, true);
  if (!result.owner) return denied(true);
  if (sql) {
    ensureAuthTables(sql);
    upsertBinding(sql, { provider: "github", subject: ownerId, ownerId, label: devices.env.SSMCP_USER || "github" });
  }
  const session = await sign(key, purpose, { phase: "owner", id: nonce(), exp: now() + ttl });
  return redirect(cookie(session, ttl));
}
