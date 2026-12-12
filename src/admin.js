import { controls, clearKeys, finishKey } from "./passkeys.js";
import { json, nonce, now, readLimited, sign, verify } from "./auth.js";
import { context, contextPath } from "./context.js";
import { revision } from "./receiver-revision.js";
import { publisherAudience } from "./publisher.js";
import { escape, githubCode, page } from "./site.js";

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
const login = () => page("登录中继账号", `<p>未登录网页。使用此中继指定的 GitHub 账号登录后，可管理设备和通行密钥。网页会话有效期为 10 分钟，不影响 Android 或 MCP 的登录。</p>
${button("login", "用 GitHub 登录")}`, 401);
const denied = (clear = false) => page("未通过管理员验证", `<p>请核对 GitHub 账号后<a href="${adminPath}">重新登录</a>。</p>`, 403, clear ? cookie("", 0) : undefined);
const challenge = (code, pending, setCookie) => page("验证管理员身份",
  githubCode(code, pending) + button("finish", "检查验证结果"), 200, setCookie);
const redirect = value => new Response(null, { status: 303,
  headers: { Location: adminPath, "Set-Cookie": value, "Cache-Control": "no-store" } });

function dashboard(peers, keys, user) {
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
  return page("账号管理", `<p>已登录：<strong>${escape(user)}</strong> · 个人中继 · 免费</p>
<div class="actions"><a href="${contextPath}">指引与技能</a><a href="${adminPath}">刷新设备</a></div>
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

// GitHub's device flow verifies the owner. Admin cookies never issue MCP or publisher grants.
export async function admin(request, url, devices, peers, guides) {
  const key = devices.env.SSMCP_SIGNING_KEY;
  const purpose = adminPurpose(devices.env, url);
  const state = await adminState(request, url, devices.env);
  const active = state !== null;

  if (url.pathname === contextPath) {
    if (!active || state.phase !== "owner") return request.method === "GET" ? login() : denied();
    return context(request, url, devices.publisher.audience(url), guides, peers, state.exp);
  }
  if (request.method === "GET") {
    if (!active) return login();
    if (state.phase === "owner") {
      const [online, keys] = await Promise.all([peers(), controls(devices, url, true, state.id)]);
      return dashboard(online, keys, devices.env.SSMCP_USER);
    }
    if (state.phase === "verify") return challenge(state.code, false);
    return login();
  }
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "GET, POST" } });
  if (request.headers.get("Origin") !== url.origin) return denied();
  const data = await readLimited(request, 32768);
  if (!data) return new Response(null, { status: 413 });
  const action = new URLSearchParams(new TextDecoder().decode(data)).get("action");
  if (action === "passkey" || action === "clear-keys") {
    if (!active || state.phase !== "owner") return denied();
    if (action === "clear-keys") clearKeys(devices, url);
    else if (!await finishKey(devices,url,true,state.id,new URLSearchParams(new TextDecoder().decode(data)))) return denied();
    return new Response(null, {status:303,headers:{"Location":adminPath, "Cache-Control":"no-store"}});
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
  const session = await sign(key, purpose, { phase: "owner", id: nonce(), exp: now() + ttl });
  return redirect(cookie(session, ttl));
}
