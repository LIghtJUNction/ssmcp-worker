import { deviceForm, escape, githubCode, page } from "./site.js";
import { json, nonce, now, readLimited, sign, verify } from "./auth.js";

const ttl = 600;
const sessionTtl = 900;
const ownerCookie = "__Host-ssmcp-owner";
const failure = (error, status = 400) => json({ error }, status);
const cookie = (name, value, seconds) => name + "=" + value + "; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=" + seconds;
const readCookie = (request, name) => (request.headers.get("Cookie") || "").split(/;\s*/)
  .find(entry => entry.startsWith(name + "="))?.slice(name.length + 1);

function userCode() {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  // Both alphabets are powers of two, so each character is sampled uniformly.
  const chars = (set) => Array.from(crypto.getRandomValues(new Uint8Array(4)), n => set[n & (set.length - 1)]).join("");
  return chars(alphabet) + "-" + chars("23456789");
}

const form = (code, ticket, actions) => `<form action="/oauth/verify" method="post">
<input type="hidden" name="user_code" value="${code}"><input type="hidden" name="ticket" value="${ticket}">
${actions.map(([value, label]) => `<button name="action" value="${value}">${label}</button>`).join("")}</form>`;
const expired = () => page("请求已失效", `<p>请打开设备上最新的登录链接，或<a href="/oauth/verify">重新输入设备码</a>。</p>`, 400);
const denied = () => page("未通过管理员验证", "<p>请使用此中继指定的 GitHub 账号重新验证。</p>", 403);

function githubPage(code, ticket, pending, localCode) {
  return page("验证管理员身份", `${githubCode(code, pending)}
${form(localCode, ticket, [["finish", "手动检查验证结果"]])}
<p>验证通过后，请核对设备并确认发布。</p>`);
}

// GitHub authenticates the browser. Only the operator's subsequent local
// decision can release a grant to the device holding the polling secret.
export function publisherAudience(env, url) {
  return [url.origin, env.GITHUB_OWNER_ID, env.GITHUB_CLIENT_ID, env.SSMCP_USER].join("/");
}

export class Publisher {
  constructor(sql, env, github) {
    this.sql = sql;
    this.env = env;
    this.github = github;
    sql.exec(`CREATE TABLE IF NOT EXISTS publisher_requests (
      id TEXT PRIMARY KEY, code TEXT UNIQUE, device TEXT UNIQUE, client TEXT UNIQUE,
      name TEXT, audience TEXT, expires INTEGER, next_poll INTEGER, state TEXT DEFAULT 'pending', mobile INTEGER NOT NULL DEFAULT 0
    )`);
    try { sql.exec("ALTER TABLE publisher_requests ADD COLUMN mobile INTEGER NOT NULL DEFAULT 0"); } catch {}
    sql.exec("CREATE TABLE IF NOT EXISTS mobile_attempts (id TEXT PRIMARY KEY, failures INTEGER, expires INTEGER)");
    sql.exec("CREATE TABLE IF NOT EXISTS publisher_logins (id TEXT PRIMARY KEY, request TEXT, expires INTEGER)");
  }

  audience(url) {
    return publisherAudience(this.env, url);
  }

  create(client, url, name, approvalMode) {
    if (approvalMode != null && approvalMode !== "mobile") return failure("invalid_request");
    const mobile = approvalMode === "mobile" ? 1 : 0;
    const time = now();
    if (!name || name.length > 100 || /[\p{Cc}\p{Cf}]/u.test(name)) return failure("invalid_request");
    this.sql.exec("DELETE FROM publisher_requests WHERE expires<=?", time);
    this.sql.exec("DELETE FROM publisher_logins WHERE expires<=?", time);
    if (this.sql.exec("SELECT COUNT(*) AS n FROM publisher_requests").one().n >= 128) {
      return failure("temporarily_unavailable", 503);
    }
    const audience = this.audience(url);
    // Avoid ambiguous matches between two pending devices on the same relay.
    const used = new Set(this.sql.exec(`SELECT substr(code,-4) AS suffix FROM publisher_requests
      WHERE audience=? AND state='pending'`, audience).toArray().map(row => row.suffix));
    let code = userCode();
    for (let i = 0; i < 8 && used.has(code.slice(-4)); i++) code = userCode();
    if (used.has(code.slice(-4))) return failure("temporarily_unavailable", 503);
    const device = nonce(32);
    const rows = this.sql.exec(`INSERT OR IGNORE INTO publisher_requests
      (id, code, device, client, name, audience, expires, next_poll, mobile) VALUES (?,?,?,?,?,?,?,?,?) RETURNING id`,
      nonce(), code, device, client, name, audience, time + ttl, time + 5, mobile).toArray();
    if (!rows.length) return failure("invalid_request");
    const uri = url.origin + "/oauth/verify";
    return json({ device_code: device, user_code: code, verification_uri: uri,
      verification_uri_complete: uri + "?user_code=" + code, expires_in: ttl, interval: 5 });
  }

  async mobile(request, grant) {
    if (request.method === "GET") {
      const rows = this.sql.exec(`SELECT id, name, expires, mobile FROM publisher_requests WHERE audience=?
        AND state='pending' AND expires>? AND code GLOB '????-[2-9][2-9][2-9][2-9]' ORDER BY expires`,
        grant.audience, now()).toArray();
      return json({ account: this.env.SSMCP_USER, requests: rows.map(row => row.mobile ? ({
        id: row.id, title: "允许新设备登录？", detail: "设备名称「" + row.name + "」。请确认这是你刚刚发起的登录。",
        expires_at: row.expires, mode: "tap",
      }) : ({
        id: row.id, title: "允许新设备发布资源？", detail: "设备名称「" + row.name + "」。请核对设备码的后四位。",
        expires_at: row.expires, mode: "number", digits: 4,
      })) });
    }
    if (request.method !== "POST") return failure("invalid_request", 405);
    if (request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
      return failure("invalid_request", 415);
    }
    const payload = await readLimited(request, 1024);
    if (!payload) return failure("invalid_request", 413);
    let data;
    try { data = JSON.parse(new TextDecoder().decode(payload)); } catch { return failure("invalid_request"); }
    const { id, decision, number } = data ?? {};
    if (typeof id !== "string" || !/^[\w-]{32}$/.test(id) || !["approve", "deny"].includes(decision)) {
      return failure("invalid_request");
    }
    // All SQL below runs synchronously on the same Durable Object as web decisions.
    const time = now();
    if (grant.exp <= time) return failure("invalid_token", 401);
    const row = this.sql.exec(`SELECT code, expires, mobile FROM publisher_requests WHERE id=? AND audience=?
      AND state='pending' AND expires>? AND code GLOB '????-[2-9][2-9][2-9][2-9]'`, id, grant.audience, time).toArray()[0];
    if (!row) return failure("expired_request", 410);
    if (decision === "approve" && !row.mobile) {
      this.sql.exec("DELETE FROM mobile_attempts WHERE expires<=?", time);
      const attempts = this.sql.exec("SELECT failures FROM mobile_attempts WHERE id=?", id).toArray()[0]?.failures ?? 0;
      if (attempts >= 5) return failure("too_many_attempts", 429);
      if (typeof number !== "string" || row.code.slice(-4) !== number) {
        this.sql.exec("INSERT OR REPLACE INTO mobile_attempts VALUES (?,?,?)", id, attempts + 1, row.expires);
        return attempts === 4 ? failure("too_many_attempts", 429) : failure("invalid_number");
      }
    }
    const changed = this.sql.exec(`UPDATE publisher_requests SET state=? WHERE id=? AND audience=?
      AND state='pending' AND expires>? RETURNING id`, decision, id, grant.audience, time).toArray();
    return changed.length ? json({ ok: true }) : failure("expired_request", 410);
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
      if (!input) return page("连接新设备", deviceForm);
      const code = input.trim().toUpperCase().replace(/^([A-Z2-9]{4})([A-Z2-9]{4})$/, "$1-$2");
      const row = find(code);
      if (!row) return expired();
      if (signedIn) return review(row, ownerToken);
      const browser = nonce(32);
      const ticket = await sign(key, csrf(browser), { phase: "login", id: row.id, code, exp: row.expires, login: nonce() });
      return page("登录 SSMCP", `<p>已带入 SSMCP 设备码</p><strong>${row.code}</strong>
<p>先用 GitHub 验证身份，再核对设备。15 分钟内可在此浏览器继续确认其他设备。</p>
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
