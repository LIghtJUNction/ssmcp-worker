import { json, nonce, now, readLimited, sign, verify } from "./auth.js";

export const oauthPrefix = "/client-oauth";
export const resourcePrefix = "/.well-known/oauth-protected-resource";
const chatgptRedirect = "https://chatgpt.com/connector_platform_oauth_redirect";
const scope = "mcp";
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
      scopes_supported: [scope], authorization_response_iss_parameter_supported: true,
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

function esc(value) {
  return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function page(form, browser, status = 200) {
  return new Response('<!doctype html><meta charset="utf-8"><title>SSMCP consent</title><h1>Connect ChatGPT to SSMCP</h1>' + form, {
    status, headers: {
      "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store",
      "Referrer-Policy": "same-origin", "X-Frame-Options": "DENY",
      "Content-Security-Policy": "default-src 'none'; form-action 'self' https://chatgpt.com/connector_platform_oauth_redirect; base-uri 'none'; frame-ancestors 'none'",
      ...(browser ? { "Set-Cookie": cookie + "=" + browser + "; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=600" } : {}),
    },
  });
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
    sql.exec("CREATE TABLE IF NOT EXISTS mcp_oauth_grants (id TEXT PRIMARY KEY, expires INTEGER)");
  }

  sign(kind, data) { return sign(this.env.SSMCP_SIGNING_KEY, purpose(this.env, kind), data); }
  verify(kind, token) { return verify(this.env.SSMCP_SIGNING_KEY, purpose(this.env, kind), token); }

  // Consuming a signed ID and recording it as spent is one atomic SQLite statement.
  use(id, expires) {
    this.sql.exec("DELETE FROM mcp_oauth_grants WHERE expires<=?", now());
    return this.sql.exec("INSERT OR IGNORE INTO mcp_oauth_grants VALUES (?,?) RETURNING id", id, expires).toArray().length === 1;
  }

  async handle(request, url) {
    const path = url.pathname.slice(oauthPrefix.length);
    if (path === "/authorize" && request.method === "GET") return this.authorize(url);
    if (request.method !== "POST") return error("invalid_request", 405);
    const payload = await readLimited(request, 8192);
    if (!payload) return error("invalid_request", 413);
    const body = new TextDecoder().decode(payload);
    if (path === "/register") {
      let data;
      try { data = JSON.parse(body); } catch { return error("invalid_client_metadata"); }
      if (JSON.stringify(data?.redirect_uris) !== JSON.stringify([chatgptRedirect]) ||
          (data.token_endpoint_auth_method && data.token_endpoint_auth_method !== "none")) return error("invalid_redirect_uri");
      const client_id = await this.sign("registration", { id: nonce(), issuer: url.origin });
      return json({ client_id, redirect_uris: [chatgptRedirect], token_endpoint_auth_method: "none",
        response_types: ["code"], grant_types: ["authorization_code", "refresh_token"] }, 201);
    }
    const form = new URLSearchParams(body);
    if (path === "/token") return this.token(url, form);
    if (path !== "/start" && path !== "/finish") return new Response(null, { status: 404 });
    if (request.headers.get("Origin") !== url.origin) return error("invalid_request", 403);
    const browser = new RegExp("(?:^|;\\s*)" + cookie + "=([\\w-]{43})(?:;|$)").exec(request.headers.get("Cookie") ?? "")?.[1];
    const ticket = form.get("ticket");
    const flow = await this.verify(path === "/start" ? "consent" : "device", ticket);
    if (!flow || !browser || flow.browser !== browser || flow.exp <= now() || flow.issuer !== url.origin) return page("Authorization expired. Reopen it from ChatGPT.", null, 400);
    if (path === "/start") {
      if (!this.use(flow.browser, flow.exp)) return page("This authorization was already started. Reopen it from ChatGPT.", null, 400);
      const result = await this.devices.start(flow.browser, url, now());
      const started = await result.json();
      if (!result.ok) return page("Could not start GitHub approval. Reopen authorization from ChatGPT.", null, result.status);
      const next = await this.sign("device", { ...flow, device: started.device_code, userCode: started.user_code });
      return this.approvalPage(started.user_code, next);
    }
    const approved = await this.devices.poll(flow.device, flow.browser, now(), async () => json({ approved: true }));
    const result = await approved.json();
    if (!result.approved) {
      if (["authorization_pending", "slow_down"].includes(result.error)) return this.approvalPage(flow.userCode, ticket);
      return page("GitHub did not approve the configured owner. Reopen authorization from ChatGPT.", null, 403);
    }
    const code = await this.sign("code", {
      id: nonce(), client: flow.client, challenge: flow.challenge, resource: flow.resource, exp: now() + 90,
    });
    const redirect = new URL(chatgptRedirect);
    redirect.search = new URLSearchParams({ code, state: flow.state, iss: url.origin + oauthPrefix }).toString();
    return new Response(null, { status: 303, headers: {
      Location: redirect.href, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer",
      "Set-Cookie": cookie + "=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0",
    } });
  }

  approvalPage(userCode, ticket) {
    return page('<p>Enter <strong>' + esc(userCode) + '</strong> at <a href="https://github.com/login/device" target="_blank" rel="noopener noreferrer">GitHub</a>, then return here.</p>' +
      button("finish", ticket, "I approved on GitHub"), null);
  }

  async authorize(url) {
    const p = url.searchParams;
    const client = p.get("client_id");
    const registration = await this.verify("registration", client);
    if (!registration || registration.issuer !== url.origin) return error("invalid_client");
    const state = p.get("state");
    const resource = p.get("resource");
    const challenge = p.get("code_challenge");
    if (p.get("response_type") !== "code" || p.get("redirect_uri") !== chatgptRedirect ||
        !state || state.length > 512 || p.get("code_challenge_method") !== "S256" ||
        !challengePattern.test(challenge ?? "") || !validResource(resource, url.origin) ||
        (p.has("scope") && p.get("scope") !== scope)) return error("invalid_request");
    const browser = nonce(32);
    const signed = await this.sign("consent", { browser, state, resource, challenge, client, issuer: url.origin, exp: now() + 600 });
    return page("<p>This grants ChatGPT access to the tools mounted at <code>" + esc(new URL(resource).pathname) +
      "</code>. Tools may modify resources if your publisher allows it.</p>" + button("start", signed, "Continue with GitHub"), browser);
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
      if (!grant || form.get("redirect_uri") !== chatgptRedirect ||
          !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier ?? "") || await digest(verifier) !== grant.challenge) return error("invalid_grant");
    } else if (kind === "refresh_token") {
      grant = await this.verify("refresh", form.get("refresh_token"));
      resource ??= grant?.resource;
      if (form.has("scope") && form.get("scope") !== scope) return error("invalid_scope");
    } else return error("unsupported_grant_type");
    if (!validResource(resource, url.origin)) return error("invalid_target");
    if (!grant || grant.client !== client || grant.resource !== resource || grant.exp <= now() ||
        !this.use(grant.id, grant.exp)) return error("invalid_grant");
    return json({ token_type: "Bearer", scope, expires_in: accessTtl,
      access_token: await this.sign("access", { resource, scope, exp: now() + accessTtl }),
      refresh_token: await this.sign("refresh", { id: nonce(), client, resource, exp: now() + refreshTtl }),
    });
  }
}
