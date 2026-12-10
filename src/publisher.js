import { json, nonce, now, readLimited, sign, verify } from "./auth.js";

const ttl = 600;
const sessionTtl = 900;
const ownerCookie = "__Host-ssmcp-owner";
const failure = (error, status = 400) => json({ error }, status);
const escape = (text) => text.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const cookie = (name, value, seconds) => name + "=" + value + "; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=" + seconds;
const readCookie = (request, name) => (request.headers.get("Cookie") || "").split(/;\s*/)
  .find(entry => entry.startsWith(name + "="))?.slice(name.length + 1);

function userCode() {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const code = Array.from(crypto.getRandomValues(new Uint8Array(8)), n => alphabet[n & 31]).join("");
  return code.slice(0, 4) + "-" + code.slice(4);
}

function page(title, body, status = 200, setCookie) {
  return new Response(`<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · SSMCP</title>
<style>
:root{color-scheme:light dark;--ink:#191c20;--bg:#fafbfc;--sub:#59636e;--accent:#006c59;--soft:#eef1f4}
@media(prefers-color-scheme:dark){:root{--ink:#f0f2f4;--bg:#0c0e11;--sub:#a3acb6;--accent:#6adfc3;--soft:#191d23}}
body{margin:8vh auto;padding:0 1.4rem;max-width:27rem;font:16px/1.65 system-ui,sans-serif;color:var(--ink);background:var(--bg);overflow-wrap:anywhere}
header{font:700 1.1rem monospace;letter-spacing:.07em}header::before{content:">_ ";color:var(--accent)}
h1{font-size:1.55rem;margin:2.75rem 0 1rem}p,dt{font-size:.92rem;color:var(--sub)}
strong,input:not([type=hidden]){font:600 1.65rem monospace;letter-spacing:.05em;user-select:all}
dt{margin-top:.75rem}dd{margin:0;font:1rem/1.65 monospace}
button,a,input:not([type=hidden]){box-sizing:border-box;display:block;width:100%;border:0;border-radius:.65rem;
padding:.8rem;margin:.8rem 0;cursor:pointer;text-align:center;text-decoration:none;background:var(--soft);color:var(--ink)}
button,a{font:550 1rem system-ui}button:first-of-type{background:var(--accent);color:var(--bg)}
</style><header>SSMCP</header><main><h1>${title}</h1>${body}</main></html>`, {
    status, headers: {
      "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store",
      "Referrer-Policy": "same-origin", "X-Frame-Options": "DENY", "X-Robots-Tag": "noindex, nofollow",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
      ...(setCookie ? { "Set-Cookie": setCookie } : {}),
    },
  });
}

const form = (code, ticket, actions) => `<form action="/oauth/verify" method="post">
<input type="hidden" name="user_code" value="${code}"><input type="hidden" name="ticket" value="${ticket}">
${actions.map(([value, label]) => `<button name="action" value="${value}">${label}</button>`).join("")}</form>`;
const expired = () => page("请求已失效", "<p>请返回设备，重新打开最新的登录链接。</p>", 400);
const denied = () => page("未通过管理员验证", "<p>请使用此中继指定的 GitHub 账号重新验证。</p>", 403);

function githubPage(code, ticket, pending, localCode) {
  return page("验证管理员身份", `<p>这是 GitHub 验证码，仅用于登录。请在新标签页输入此码，完成后回到本页。</p>
<strong>${escape(code)}</strong>
<a href="https://github.com/login/device" target="_blank" rel="noopener noreferrer">打开 GitHub</a>
${pending ? "<p>还未收到 GitHub 的确认，请稍后再试。</p>" : ""}
${form(localCode, ticket, [["finish", "已完成 GitHub 验证"]])}
<p>验证通过后，还需在此核对 SSMCP 设备码并确认授权。</p>`);
}

// GitHub authenticates the browser. Only the operator's subsequent local
// decision can release a grant to the device holding the polling secret.
export class Publisher {
  constructor(sql, env, github) {
    this.sql = sql;
    this.env = env;
    this.github = github;
    sql.exec(`CREATE TABLE IF NOT EXISTS publisher_requests (
      id TEXT PRIMARY KEY, code TEXT UNIQUE, device TEXT UNIQUE, client TEXT UNIQUE,
      name TEXT, audience TEXT, expires INTEGER, next_poll INTEGER, state TEXT DEFAULT 'pending'
    )`);
    sql.exec("CREATE TABLE IF NOT EXISTS publisher_logins (id TEXT PRIMARY KEY, request TEXT, expires INTEGER)");
  }

  audience(url) {
    return [url.origin, this.env.GITHUB_OWNER_ID, this.env.GITHUB_CLIENT_ID, this.env.SSMCP_USER].join("/");
  }

  create(client, url, name) {
    const time = now();
    if (!name || name.length > 100 || /[\p{Cc}\p{Cf}]/u.test(name)) return failure("invalid_request");
    this.sql.exec("DELETE FROM publisher_requests WHERE expires<=?", time);
    this.sql.exec("DELETE FROM publisher_logins WHERE expires<=?", time);
    if (this.sql.exec("SELECT COUNT(*) AS n FROM publisher_requests").one().n >= 128) {
      return failure("temporarily_unavailable", 503);
    }
    const code = userCode();
    const device = nonce(32);
    const rows = this.sql.exec(`INSERT OR IGNORE INTO publisher_requests
      (id, code, device, client, name, audience, expires, next_poll) VALUES (?,?,?,?,?,?,?,?) RETURNING id`,
      nonce(), code, device, client, name, this.audience(url), time + ttl, time + 5).toArray();
    if (!rows.length) return failure("invalid_request");
    const uri = url.origin + "/oauth/verify";
    return json({ device_code: device, user_code: code, verification_uri: uri,
      verification_uri_complete: uri + "?user_code=" + code, expires_in: ttl, interval: 5 });
  }

  poll(client, device, url, issue) {
    if (!/^[\w-]{43}$/.test(device ?? "")) return failure("invalid_grant");
    const time = now();
    const row = this.sql.exec(`SELECT id, state, next_poll FROM publisher_requests
      WHERE device=? AND client=? AND audience=? AND expires>? AND state!='spent'`,
      device, client, this.audience(url), time).toArray()[0];
    if (!row) return failure("expired_token");
    if (time < row.next_poll) return failure("slow_down");
    if (row.state === "pending") {
      this.sql.exec("UPDATE publisher_requests SET next_poll=? WHERE id=?", time + 5, row.id);
      return failure("authorization_pending");
    }
    this.sql.exec("UPDATE publisher_requests SET state='spent', device=NULL WHERE id=?", row.id);
    return row.state === "approve" ? issue() : failure("access_denied");
  }

  async verify(request, url) {
    const key = this.env.SSMCP_SIGNING_KEY;
    const audience = this.audience(url);
    const ownerPurpose = "publisher-owner/" + audience;
    const ownerToken = readCookie(request, ownerCookie);
    const owner = await verify(key, ownerPurpose, ownerToken);
    const signedIn = owner && owner.exp > now();
    const find = code => this.sql.exec(`SELECT id, code, name, expires FROM publisher_requests
      WHERE code=? AND audience=? AND state='pending' AND expires>?`, code, audience, now()).toArray()[0];
    const csrf = (binding) => "publisher-form/" + audience + "/" + binding;
    const review = async (row, session, setCookie) => {
      const ticket = await sign(key, csrf(session), { phase: "review", id: row.id, code: row.code, exp: row.expires });
      return page("确认发布设备", `<p>核对设备上的 SSMCP 设备码。只批准你刚刚发起的请求。</p>
<strong>${row.code}</strong><dl><dt>申请设备</dt><dd>${escape(row.name)}</dd>
<dt>发布账号</dt><dd>${escape(this.env.SSMCP_USER)}</dd><dt>中继地址</dt><dd>${escape(url.origin)}</dd></dl>
<p>允许后，这台设备可以向此中继发布已配置的资源。</p>
${form(row.code, ticket, [["approve", "允许发布"], ["deny", "拒绝"]])}`, 200, setCookie);
    };

    if (request.method === "GET") {
      const input = url.searchParams.get("user_code");
      if (!input) return page("输入 SSMCP 设备码", `<form action="/oauth/verify" method="get">
<label>请填写发布设备上显示的短码<input name="user_code" placeholder="XXXX-XXXX" maxlength="9" autocomplete="off" required></label>
<button>继续</button></form>`);
      const code = input.trim().toUpperCase().replace(/^([A-Z2-9]{4})([A-Z2-9]{4})$/, "$1-$2");
      const row = find(code);
      if (!row) return expired();
      if (signedIn) return review(row, ownerToken);
      const browser = nonce(32);
      const ticket = await sign(key, csrf(browser), { phase: "login", id: row.id, code, exp: row.expires, login: nonce() });
      return page("登录 SSMCP", `<p>本站设备码</p><strong>${row.code}</strong>
<p>先用 GitHub 验证管理员身份，再回到本站确认设备。GitHub 会使用另一组验证码。登录后 15 分钟内可继续确认其他设备。</p>
${form(row.code, ticket, [["login", "验证 GitHub 账号"]])}`, 200, cookie("__Host-ssmcp-login-" + row.code, browser, ttl));
    }
    if (request.method !== "POST") return failure("invalid_request", 405);
    if (request.headers.get("Origin") !== url.origin) return denied();
    const data = await readLimited(request, 4096);
    if (!data) return failure("invalid_request", 413);
    const body = new URLSearchParams(new TextDecoder().decode(data));
    const action = body.get("action");
    const ticket = body.get("ticket");
    const decision = action === "approve" || action === "deny";
    const code = body.get("user_code");
    if (!/^[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(code || "")) return expired();
    const binding = decision ? signedIn && ownerToken : readCookie(request, "__Host-ssmcp-login-" + code);
    if (!binding) return denied();
    const flow = await verify(key, csrf(binding), ticket);
    if (!flow || flow.code !== code || flow.exp <= now() || flow.phase !== (decision ? "review" : action)) return expired();
    const row = find(code);
    if (!row || row.id !== flow.id) return expired();
    if (decision) {
      const changed = this.sql.exec(`UPDATE publisher_requests SET state=? WHERE id=? AND state='pending'
        AND expires>? RETURNING id`, action, row.id, now()).toArray();
      if (!changed.length) return expired();
      return page(action === "approve" ? "已允许发布" : "已拒绝发布", "<p>可以关闭此页，返回设备查看状态。</p>");
    }
    if (signedIn) return review(row, ownerToken);
    const client = "browser-" + flow.login;
    if (action === "login") {
      const inserted = this.sql.exec(`INSERT OR IGNORE INTO publisher_logins
        SELECT ?,?,? WHERE (SELECT COUNT(*) FROM publisher_logins WHERE request=?)<4 RETURNING id`,
        flow.login, row.id, row.expires, row.id).toArray();
      if (!inserted.length) return page("无法再次验证", "<p>请返回设备，换一个新的设备码。</p>", 429);
      const start = await this.github.start(client, url, now());
      if (!start.ok) return page("暂时无法连接 GitHub", "<p>请重新打开设备上的链接。</p>", 502);
      const result = await start.json();
      const next = await sign(key, csrf(binding), { ...flow, phase: "finish", github: result.user_code });
      return githubPage(result.user_code, next, false, code);
    }
    if (action !== "finish") return expired();
    const upstream = this.sql.exec("SELECT device FROM github_devices WHERE client=?", client).toArray()[0];
    if (!upstream) return expired();
    const result = await (await this.github.poll(upstream.device, client, now(), () => json({ owner: true }))).json();
    if (["authorization_pending", "slow_down"].includes(result.error)) return githubPage(flow.github, ticket, true, code);
    if (!result.owner) return denied();
    if (find(code)?.id !== row.id) return expired();
    const session = await sign(key, ownerPurpose, { id: nonce(), exp: now() + sessionTtl });
    return review(row, session, cookie(ownerCookie, session, sessionTtl));
  }
}
