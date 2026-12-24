import { controls, clientScript, finishKey } from "./passkeys.js";
import { Account } from "./account.js";
import { escape as esc, githubCode, page as renderPage } from "./site.js";
import { accountFingerprint, bearer, deny, json, matches, nonce, now, readLimited, sign, verify } from "./auth.js";

export const oauthPrefix = "/client-oauth";
export const resourcePrefix = "/.well-known/oauth-protected-resource";
export const accountIdentityHeader = "ssmcp-account-identity";
const chatgptRedirect = "https://chatgpt.com/connector_platform_oauth_redirect";
const scope = "mcp";
const management = "ssmcp.manage";
const combined = scope + " " + management;

function nativeRedirect(value) {
  const match = typeof value === "string" && /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/callback$/.exec(value);
  return !!match && Number(match[1]) <= 65535;
}
function httpsRedirect(value) {
  if (typeof value !== "string" || value.length < 1 || value.length > 512) return false;
  try {
    const u = new URL(value);
    return u.protocol === "https:" && !!u.hostname && !u.username && !u.password && !u.hash && !u.search;
  } catch { return false; }
}
function validRedirect(value) {
  return httpsRedirect(value) || nativeRedirect(value);
}
const cookie = "__Host-ssmcp-flow";
const accessTtl = 900;
const refreshTtl = 30 * 86400;
const error = (reason, status = 400) => json({ error: reason }, status);
const challengePattern = /^[A-Za-z0-9_-]{43}$/;
const encoder = new TextEncoder();
const purpose = (env, kind) => "mcp-client/" + kind + "/" + env.GITHUB_OWNER_ID;

export function validResource(value, origin) {
  try {
    const url = new URL(value);
    return url.origin === origin && value === url.origin + url.pathname &&
      /^\/mcp(?:\/[A-Za-z0-9._~!$-]+)*$/.test(url.pathname);
  } catch { return false; }
}

export function metadata(url) {
  const issuer = url.origin + oauthPrefix;
  if (url.pathname === "/.well-known/oauth-authorization-server" + oauthPrefix) {
    return json({
      issuer, authorization_endpoint: issuer + "/authorize", token_endpoint: issuer + "/token",
      registration_endpoint: issuer + "/register",
      response_types_supported: ["code"], grant_types_supported: ["authorization_code", "refresh_token"],
      token_endpoint_auth_methods_supported: ["none"], code_challenge_methods_supported: ["S256"],
      scopes_supported: [scope, management], authorization_response_iss_parameter_supported: true,
      ssmcp_account_management: true, ssmcp_passkeys: true,
      ssmcp_management_endpoint: issuer + "/mobile",
      ssmcp_completion_endpoint: issuer + "/complete",
    });
  }
  if (url.pathname === resourcePrefix || url.pathname.startsWith(resourcePrefix + "/mcp")) {
    const resource = url.origin + (url.pathname.slice(resourcePrefix.length) || "/mcp");
    if (validResource(resource, url.origin)) {
      return json({ resource, authorization_servers: [issuer], scopes_supported: [scope] });
    }
  }
  return null;
}

export function denyMcp(url) {
  return new Response(null, { status: 401, headers: {
    "WWW-Authenticate": 'Bearer resource_metadata="' + url.origin + resourcePrefix + url.pathname + '"',
    "Cache-Control": "no-store",
  } });
}

export async function allowMcp(env, url, token) {
  const grant = await verify(env.SSMCP_SIGNING_KEY, purpose(env, "access"), token);
  return !!grant && grant.exp > now() && grant.resource === url.origin + url.pathname && grant.scope === scope;
}

function page(form, browser, status = 200, redirect = chatgptRedirect) {
  const setCookie = browser ? cookie + "=" + browser + "; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=600" : null;
  const title = nativeRedirect(redirect)
    ? "连接本机应用"
    : redirect === chatgptRedirect
      ? "连接 ChatGPT"
      : "连接 MCP 客户端";
  return renderPage(title, form, status, setCookie, redirect);
}

function button(phase, ticket, label) {
  return '<form method="post" action="' + oauthPrefix + '/' + phase + '"><input type="hidden" name="ticket" value="' +
    esc(ticket) + '"><button>' + esc(label) + '</button></form>';
}

async function digest(value) {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value)));
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export class ClientOAuth {
  constructor(sql, env, devices) {
    this.sql = sql;
    this.env = env;
    this.devices = devices;
    this.account = new Account(sql, env);
    sql.exec("CREATE TABLE IF NOT EXISTS mcp_oauth_grants (id TEXT PRIMARY KEY, expires INTEGER)");
    sql.exec(`CREATE TABLE IF NOT EXISTS mcp_loopback (
      receipt TEXT PRIMARY KEY, ticket TEXT NOT NULL, expires INTEGER NOT NULL, code TEXT
    )`);
  }

  sign(kind, data) { return sign(this.env.SSMCP_SIGNING_KEY, purpose(this.env, kind), data); }
  verify(kind, token) { return verify(this.env.SSMCP_SIGNING_KEY, purpose(this.env, kind), token); }

  // Consuming a signed ID and recording it as spent is one atomic SQLite statement.
  use(id, expires) {
    this.sql.exec("DELETE FROM mcp_oauth_grants WHERE expires<=?", now());
    return this.sql.exec("INSERT OR IGNORE INTO mcp_oauth_grants VALUES (?,?) RETURNING id", id, expires).toArray().length === 1;
  }

  async activeAccess(request) {
    const grant = await this.verify("access",bearer(request));
    // Static MCP tokens have already been separately verified by the front Worker.
    return !grant || this.account.active(grant.sid);
  }

  // Worker is single-owner by design. A current OAuth session proves the
  // configured GitHub owner, never a caller's requested name or a grant ID.
  // Static and old sessionless tokens have no verified human identity.
  async accountIdentity(request) {
    const url = new URL(request.url);
    const grant = await this.verify("access", bearer(request));
    if (url.pathname !== "/mcp" || !grant || !(grant.exp > now()) ||
        grant.resource !== url.origin + "/mcp" || grant.scope !== scope ||
        typeof grant.sid !== "string" || !grant.sid || !this.account.active(grant.sid)) return null;
    return accountFingerprint(this.env.SSMCP_SIGNING_KEY, grant.resource, this.env.GITHUB_OWNER_ID);
  }

  // Called by the Durable Object before root/forward dispatch. Its OAuth
  // session check is authoritative after the front Worker's bearer check.
  async accountIdentityGate(request) {
    const url = new URL(request.url);
    const inspect = request.method === "HEAD";
    const expected = request.headers.get(accountIdentityHeader);
    if (!inspect && expected === null) return null;
    const noStore = { "Cache-Control": "no-store" };
    if (inspect && (url.pathname !== "/mcp" || url.search))
      return new Response(null, { status: 405, headers: noStore });
    const origin = request.headers.get("Origin");
    if (origin !== null && origin !== url.origin)
      return new Response(null, { status: 403, headers: noStore });
    const identity = await this.accountIdentity(request);
    if (!identity || (expected !== null && expected !== identity))
      return new Response(null, { status: 403, headers: noStore });
    if (inspect) return new Response(null, { status: 204,
      headers: { ...noStore, [accountIdentityHeader]: identity } });
    return null;
  }

  async filePrincipal(request) {
    const token = bearer(request);
    if (await matches(token, this.env.SSMCP_MCP_TOKEN)) return "static:" + token;
    const grant = await this.verify("access", token);
    const url = new URL(request.url);
    if (!grant || !(grant.exp > now()) || grant.resource !== url.origin + url.pathname ||
        grant.scope !== scope || !this.account.active(grant.sid)) return null;
    // Refresh rotates the bearer while retaining this revocable authorization.
    // Legacy grants without a session must remain isolated by their own bearer.
    return typeof grant.sid === "string" && grant.sid ? "oauth:" + grant.sid : "legacy:" + token;
  }

  async handle(request, url, peers = async () => []) {
    const path = url.pathname.slice(oauthPrefix.length);
    if (path === "/keys.js" && request.method === "GET") return clientScript();
    if (path === "/mobile") {
      if (request.headers.has("Origin") && request.headers.get("Origin") !== url.origin) return error("invalid_request", 403);
      const grant = await this.verify("management", bearer(request));
      if (!grant || grant.audience !== this.devices.publisher.audience(url) || grant.exp <= now()) return deny();
      if (!this.account.active(grant.sid)) return deny();
      if (url.searchParams.get("view")==="account") return this.account.handle(request,grant,peers);
      if (request.method !== "GET") return this.devices.publisher.mobile(request, grant);
      const result=await this.devices.publisher.mobile(request,grant);
      if (!result.ok) return result;
      return json({ ...await result.json(), ...this.account.profile });
    }
    if (path === "/authorize" && request.method === "GET") return this.authorize(url);
    if (request.method !== "POST") return error("invalid_request", 405);
    const payload = await readLimited(request, path === "/passkey" ? 32768 : 8192);
    if (!payload) return error("invalid_request", 413);
    const body = new TextDecoder().decode(payload);
    if (path === "/register") {
      let data;
      try { data = JSON.parse(body); } catch { return error("invalid_client_metadata"); }
      const uris = data?.redirect_uris;
      if (!Array.isArray(uris) || uris.length < 1 || uris.length > 10 ||
          new Set(uris).size !== uris.length || !uris.every(validRedirect) ||
          (uris.some(nativeRedirect) && uris.length !== 1) ||
          (data.token_endpoint_auth_method != null && data.token_endpoint_auth_method !== "none")) return error("invalid_redirect_uri");
      const clientName = typeof data.client_name === "string" ? data.client_name.trim().slice(0, 100) : "";
      const reg = uris.length === 1
        ? { id: nonce(), issuer: url.origin, redirect: uris[0], ...(clientName ? { name: clientName } : {}) }
        : { id: nonce(), issuer: url.origin, redirects: uris, ...(clientName ? { name: clientName } : {}) };
      const client_id = await this.sign("registration", reg);
      return json({ client_id, redirect_uris: uris, token_endpoint_auth_method: "none",
        response_types: ["code"], grant_types: ["authorization_code", "refresh_token"],
        ...(clientName ? { client_name: clientName } : {}) }, 201);
    }
    const form = new URLSearchParams(body);
    if (path === "/token") return this.token(url, form);
    if (path === "/complete") {
      if (request.headers.has("Origin")) return error("invalid_request", 403);
      return this.complete(url, form);
    }
    if (path !== "/start" && path !== "/finish" && path !== "/passkey") return new Response(null, { status: 404 });
    if (request.headers.get("Origin") !== url.origin) return error("invalid_request", 403);
    const browser = new RegExp("(?:^|;\\s*)" + cookie + "=([\\w-]{43})(?:;|$)").exec(request.headers.get("Cookie") ?? "")?.[1];
    const ticket = form.get("ticket");
    const flow = await this.verify(path === "/finish" ? "device" : "consent", ticket);
    if (!flow || !browser || flow.browser !== browser || flow.exp <= now() || flow.issuer !== url.origin ||
        (flow.audience && flow.audience !== this.devices.publisher.audience(url))) {
      return renderPage("授权已过期", "<p>请重新发起连接。</p>", 400);
    }
    const problem = (message, status) => page("<p>" + message + "</p>", null, status, flow.redirect);
    if (path === "/passkey") {
      if (!nativeRedirect(flow.redirect) || !await finishKey(this.devices,url,false,browser,form)
          || flow.exp <= now() || !this.use(flow.browser,flow.exp)) return problem("通行密钥验证失败，请重新登录。",403);
      return this.redirectToApp(flow,url);
    }
    if (path === "/start") {
      if (!this.use(flow.browser, flow.exp)) return problem("已经发起过这次授权，请重新连接。", 400);
      const result = await this.devices.start(flow.browser, url, now());
      const started = await result.json();
      if (!result.ok) return problem("暂时无法连接 GitHub，请重新发起授权。", result.status);
      if (flow.loopback) {
        // Visit the local listener before GitHub takes over the Custom Tab. The app
        // can then finish even if this browser page never regains focus.
        const receipt = nonce(32);
        const expires = Math.min(flow.exp, now() + started.expires_in);
        const ticket = await this.sign("loopback", { ...flow, device: started.device_code, exp: expires });
        this.sql.exec("DELETE FROM mcp_loopback WHERE expires<=?", now());
        this.sql.exec("INSERT INTO mcp_loopback VALUES (?,?,?,NULL)", await digest(receipt), ticket, expires);
        const link = new URL(flow.redirect);
        link.search = new URLSearchParams({ state: flow.state, iss: url.origin + oauthPrefix,
          ssmcp_pending: receipt, user_code: started.user_code }).toString();
        return page(githubCode(started.user_code, false, link.href), null, 200, flow.redirect);
      }
      const next = await this.sign("device", { ...flow, device: started.device_code, userCode: started.user_code });
      return this.approvalPage(started.user_code, next, false, flow.redirect);
    }
    const approved = await this.devices.poll(flow.device, flow.browser, now(), async () => json({ approved: true }));
    const result = await approved.json();
    if (!result.approved) {
      if (["authorization_pending", "slow_down"].includes(result.error)) return this.approvalPage(flow.userCode, ticket, true, flow.redirect);
      return problem("管理员身份验证未通过，请重新发起授权。", 403);
    }
    return this.redirectToApp(flow,url);
  }

  async redirectToApp(flow,url) {
    const code = await this.issueCode(flow);
    const redirect = new URL(flow.redirect ?? chatgptRedirect);
    redirect.search = new URLSearchParams({ code, state: flow.state, iss: url.origin + oauthPrefix }).toString();
    return new Response(null, { status: 303, headers: {
      Location: redirect.href, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer",
      "Set-Cookie": cookie + "=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0",
    } });
  }

  issueCode(flow) {
    return this.sign("code", {
      id: nonce(), client: flow.client, challenge: flow.challenge, resource: flow.resource, exp: now() + 90,
      redirect: flow.redirect, audience: flow.audience, account: flow.account,
    });
  }

  async complete(url, form) {
    const receipt = form.get("receipt");
    const verifier = form.get("code_verifier");
    if (!challengePattern.test(receipt ?? "") || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier ?? "")) return error("invalid_grant");
    const key = await digest(receipt);
    const row = this.sql.exec("SELECT ticket,code FROM mcp_loopback WHERE receipt=? AND expires>?", key, now()).toArray()[0];
    if (!row) return error("expired_token", 410);
    const flow = await this.verify("loopback", row.ticket);
    if (!flow?.loopback || flow.exp <= now() || flow.issuer !== url.origin || !nativeRedirect(flow.redirect) ||
        flow.client !== form.get("client_id") || flow.resource !== form.get("resource") ||
        flow.redirect !== form.get("redirect_uri") || await digest(verifier) !== flow.challenge ||
        (flow.audience && flow.audience !== this.devices.publisher.audience(url))) return error("invalid_grant");
    const approved = code => json({ status: "approved", code, state: flow.state, iss: url.origin + oauthPrefix });
    // Retries after lost responses get the same single-use code, never a second grant.
    if (row.code) return approved(row.code);
    const result = await this.devices.poll(flow.device, flow.browser, now(), async () => json({ approved: true }));
    const data = await result.json();
    if (data.error === "authorization_pending" || data.error === "slow_down") {
      const next = this.sql.exec("SELECT next_poll FROM github_devices WHERE device=?", flow.device).toArray()[0];
      return json({ status: "pending", interval: Math.max(1, (next?.next_poll ?? now() + 5) - now()) }, 202);
    }
    if (!data.approved) {
      if (data.error === "expired_token") return error("expired_token", 410);
      return error("access_denied", 403);
    }
    const code = await this.issueCode(flow);
    const saved = this.sql.exec("UPDATE mcp_loopback SET code=?, expires=MIN(expires,?) WHERE receipt=? AND expires>? AND code IS NULL RETURNING receipt",
      code, now() + 90, key, now()).toArray();
    return saved.length ? approved(code) : error("expired_token", 410);
  }

  approvalPage(userCode, ticket, pending, redirect) {
    return page(githubCode(userCode, pending) + button("finish", ticket, "手动检查验证结果"), null, 200, redirect);
  }

  async authorize(url) {
    const p = url.searchParams;
    const client = p.get("client_id");
    const registration = await this.verify("registration", client);
    if (!registration || registration.issuer !== url.origin) return error("invalid_client");
    const state = p.get("state");
    const resource = p.get("resource") || (url.origin + "/mcp");
    const challenge = p.get("code_challenge");
    // Only a loopback client may request management, explicitly, for the root MCP resource.
    const allowedRedirects = Array.isArray(registration.redirects)
      ? registration.redirects
      : [registration.redirect ?? chatgptRedirect];
    const requestedRedirect = p.get("redirect_uri");
    const redirect = allowedRedirects.includes(requestedRedirect) ? requestedRedirect : null;
    const native = !!redirect && nativeRedirect(redirect);
    const loopback = native && p.get("ssmcp_completion") === "loopback";
    if (p.has("ssmcp_completion") && !loopback) return error("invalid_request");
    const rawScope = p.get("scope")?.trim() ?? "";
    const manage = native && rawScope === combined && resource === url.origin + "/mcp";
    if (p.get("response_type") !== "code" || !redirect ||
        !state || state.length > 512 || p.get("code_challenge_method") !== "S256" ||
        !challengePattern.test(challenge ?? "") || !validResource(resource, url.origin) ||
        (rawScope && rawScope !== scope && !manage)) return error("invalid_request");
    const browser = nonce(32);
    const audience = manage ? this.devices.publisher.audience(url) : undefined;
    const signed = await this.sign("consent", { browser, state, resource, challenge, client, issuer: url.origin,
      redirect, audience, account: manage && p.get("ssmcp_account")==="1", loopback, exp: now() + 600 });
    if (native) {
      const notice = "<p>本机应用将能调用 <code>" + esc(new URL(resource).pathname) +
        "</code> 下的工具，包括设备允许的写入操作。</p>" +
        (manage ? "<p>应用还将能查看、批准和拒绝新设备的发布请求。请仅授权你刚刚打开并信任的应用。</p>" : "") +
        "<p>授权结果将返回 <code>" + esc(redirect) + "</code>。</p>";
      const extra = manage && p.get("ssmcp_account")==="1"
        ? "<p>还允许管理连接名、会话和服务器公告。仅在你信任此应用时继续。</p>" : "";
      const keys = await controls(this.devices,url,false,browser,signed);
      const setup = !keys && p.get("ssmcp_passkey")==="1"
        ? '<p>此中继还没有通行密钥。请先用 GitHub 登录，再从「管理通行密钥」添加。</p>' : "";
      return page(notice + extra + keys + setup + button("start", signed, manage ? "同意管理设备并验证 GitHub 账号" : "同意并验证 GitHub 账号"),
        browser, 200, redirect);
    }
    const clientLabel = registration.name || (redirect === chatgptRedirect ? "ChatGPT" : new URL(redirect).host);
    return page("<p>授权后，<strong>" + esc(clientLabel) + "</strong> 可以调用 <code>" + esc(new URL(resource).pathname) +
      "</code> 下挂载的工具。若设备允许写入，工具也可以修改资源。</p>" +
      "<p>授权结果将返回 <code>" + esc(new URL(redirect).origin) + "</code>。</p>" +
      button("start", signed, "验证 GitHub 账号"), browser, 200, redirect);
  }

  async token(url, form) {
    const client = form.get("client_id");
    const registration = await this.verify("registration", client);
    if (!registration || registration.issuer !== url.origin) return error("invalid_client", 401);
    const kind = form.get("grant_type");
    let resource = form.get("resource");
    let grant;
    if (kind === "authorization_code") {
      const verifier = form.get("code_verifier");
      grant = await this.verify("code", form.get("code"));
      const allowedRedirects = Array.isArray(registration.redirects)
        ? registration.redirects
        : [registration.redirect ?? chatgptRedirect];
      const reqRedirect = form.get("redirect_uri");
      if (!grant || !allowedRedirects.includes(reqRedirect) || (grant.redirect ?? chatgptRedirect) !== reqRedirect ||
          !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier ?? "") || await digest(verifier) !== grant.challenge) return error("invalid_grant");
      resource ||= grant.resource;
    } else if (kind === "refresh_token") {
      grant = await this.verify("refresh", form.get("refresh_token"));
      resource ??= grant?.resource;
      if (form.has("scope") && form.get("scope") !== (grant?.audience ? combined : scope)) return error("invalid_scope");
    } else return error("unsupported_grant_type");
    if (!validResource(resource, url.origin)) return error("invalid_target");
    const audience = grant?.audience;
    if (!grant || grant.client !== client || grant.resource !== resource || grant.exp <= now() ||
        (audience && (!nativeRedirect(registration.redirect) || audience !== this.devices.publisher.audience(url))) ||
        !this.use(grant.id, grant.exp)) return error("invalid_grant");
    const exp = now() + accessTtl;
    const sid = this.account.session(grant,now()+refreshTtl);
    if (!sid) return error("invalid_grant");
    const account = !!grant.account;
    return json({ token_type: "Bearer", scope: audience ? combined : scope, expires_in: accessTtl,
      access_token: await this.sign("access", { resource, scope, exp, sid }),
      management_token: audience ? await this.sign("management", { id: nonce(), audience, exp, sid, account }) : undefined,
      refresh_token: await this.sign("refresh", { id: nonce(), client, resource, audience, sid, account, exp: now() + refreshTtl }),
    });
  }
}
