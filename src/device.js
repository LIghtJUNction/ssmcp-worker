import { Account } from "./account.js";
import { Publisher } from "./publisher.js";
import { json, nonce, now, readLimited, sign, verify } from "./auth.js";

const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
const ACCESS_TTL = 3600;
const REFRESH_TTL = 30 * 86400;
const DEVICE_TTL = 600;
const error = (reason, status = 400) => json({ error: reason }, status);
export const publisherPurpose = (env) => "github-publisher:" + env.GITHUB_OWNER_ID;
const refreshPurpose = (env) => "github-refresh:" + env.GITHUB_OWNER_ID;

export function discovery(url, user) {
  if (url.pathname === "/.well-known/oauth-protected-resource/tunnel") {
    return json({ resource: url.origin + "/tunnel", authorization_servers: [url.origin + "/"], scopes_supported: ["publish"] });
  }
  const resource = url.origin + "/tunnel/" + user;
  if (user && url.pathname === "/.well-known/oauth-protected-resource/tunnel/" + user) {
    return json({ resource, authorization_servers: [url.origin + "/"], scopes_supported: ["publish"] });
  }
  if (url.pathname === "/.well-known/oauth-authorization-server") {
    return json({
      issuer: url.origin + "/",
      authorization_endpoint: url.origin + "/oauth/verify",
      token_endpoint: url.origin + "/oauth/token",
      registration_endpoint: url.origin + "/oauth/register",
      device_authorization_endpoint: url.origin + "/oauth/device",
      ssmcp_mobile_device_approval: true,
      grant_types_supported: [DEVICE_GRANT, "refresh_token"],
      token_endpoint_auth_methods_supported: ["none"],
    });
  }
  return new Response(null, { status: 404 });
}

async function issue(env, client) {
  const time = now();
  return json({
    token_type: "Bearer", expires_in: ACCESS_TTL,
    access_token: await sign(env.SSMCP_SIGNING_KEY, publisherPurpose(env), { client, exp: time + ACCESS_TTL }),
    refresh_token: await sign(env.SSMCP_SIGNING_KEY, refreshPurpose(env), { client, exp: time + REFRESH_TTL }),
  });
}

async function githubJson(url, options) {
  const response = await fetch(url, { ...options, redirect: "manual", signal: AbortSignal.timeout(8000) });
  if (!response.ok) throw new Error("GitHub OAuth returned HTTP " + response.status);
  return response.json();
}

function githubForm(endpoint, fields) {
  return githubJson("https://github.com/login/" + endpoint, {
    method: "POST", headers: { Accept: "application/json", "User-Agent": "ssmcp-worker" },
    body: new URLSearchParams(fields),
  });
}

async function githubOwner(token, ownerId) {
  const identity = await githubJson("https://api.github.com/user", {
    headers: { Accept: "application/vnd.github+json", Authorization: "Bearer " + token, "User-Agent": "ssmcp-worker" },
  });
  return Number.isSafeInteger(identity.id) && String(identity.id) === ownerId;
}

export class Devices {
  creating = 0;

  constructor(sql, env) {
    this.sql = sql;
    this.env = env;
    this.publisher = new Publisher(sql, env, this);
    sql.exec(`CREATE TABLE IF NOT EXISTS github_devices (
      device TEXT PRIMARY KEY, upstream TEXT, client TEXT UNIQUE,
      expires INTEGER, next_poll INTEGER, interval INTEGER
    )`);
  }

  async start(client, url, time) {
    this.sql.exec("DELETE FROM github_devices WHERE expires<=?", time);
    if (this.sql.exec("SELECT COUNT(*) AS n FROM github_devices").one().n + this.creating >= 128) {
      return error("temporarily_unavailable", 503);
    }
    this.creating++;
    try {
      const ticket = await githubForm("device/code", { client_id: this.env.GITHUB_CLIENT_ID });
      if (!/^[a-zA-Z0-9_-]{32,256}$/.test(ticket.device_code ?? "") ||
          !/^[a-zA-Z0-9-]{1,64}$/.test(ticket.user_code ?? "") ||
          !Number.isInteger(ticket.interval) || ticket.interval < 1 || ticket.interval > 60 ||
          !Number.isInteger(ticket.expires_in) || ticket.expires_in < 1) {
        const reason = /^[a-z_]+$/.test(ticket.error ?? "") ? ticket.error : "invalid_device_ticket";
        return json({ error: "temporarily_unavailable", error_description: reason }, 502);
      }
      const device = nonce(32);
      const issued = now();
      const expiresIn = Math.min(ticket.expires_in, DEVICE_TTL);
      const created = this.sql.exec(`INSERT OR IGNORE INTO github_devices
        (device, upstream, client, expires, next_poll, interval) VALUES (?,?,?,?,?,?) RETURNING device`,
        device, ticket.device_code, client, issued + expiresIn, issued + ticket.interval, ticket.interval).toArray();
      if (!created.length) return error("invalid_request");
      return json({ device_code: device, user_code: ticket.user_code, verification_uri: url.origin + "/oauth/verify",
        expires_in: expiresIn, interval: ticket.interval });
    } catch (failure) {
      const reason = /^GitHub OAuth returned HTTP [0-9]{3}$/.test(failure.message) ? failure.message : "github_device_request_failed";
      return json({ error: "temporarily_unavailable", error_description: reason }, 502);
    } finally {
      this.creating--;
    }
  }

  async poll(device, client, time, onOwner) {
    if (!/^[\w-]{43}$/.test(device ?? "")) return error("invalid_grant");
    const row = this.sql.exec("SELECT upstream, next_poll, interval FROM github_devices WHERE device=? AND client=? AND expires>?",
      device, client, time).toArray()[0];
    if (!row) return error("expired_token");
    if (row.next_poll > time) return error("slow_down");
    this.sql.exec("UPDATE github_devices SET next_poll=? WHERE device=?", time + row.interval, device);
    let upstream;
    try {
      upstream = await githubForm("oauth/access_token", {
        client_id: this.env.GITHUB_CLIENT_ID, device_code: row.upstream, grant_type: DEVICE_GRANT,
      });
    } catch {
      return error("authorization_pending");
    }
    if (upstream.error === "authorization_pending") return error("authorization_pending");
    if (upstream.error === "slow_down") {
      const interval = Math.max(row.interval + 5, Number(upstream.interval) || 0);
      this.sql.exec("UPDATE github_devices SET interval=?, next_poll=? WHERE device=?", interval, now() + interval, device);
      return error("slow_down");
    }
    if (!this.sql.exec("DELETE FROM github_devices WHERE device=? AND expires>? RETURNING device", device, now()).toArray().length) {
      return error("expired_token");
    }
    if (upstream.error === "expired_token" || upstream.error === "token_expired") return error("expired_token");
    if (typeof upstream.access_token !== "string" || upstream.token_type?.toLowerCase() !== "bearer") {
      return error("access_denied");
    }
    try {
      if (await githubOwner(upstream.access_token, this.env.GITHUB_OWNER_ID)) return onOwner();
    } catch {
      return error("temporarily_unavailable", 502);
    }
    return error("access_denied");
  }

  async handle(request, url) {
    if (url.pathname === "/oauth/verify") return this.publisher.verify(request, url);
    if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
    const data = await readLimited(request, 4096);
    if (!data) return error("invalid_request", 413);
    const form = new URLSearchParams(new TextDecoder().decode(data));
    const client = form.get("client_id");
    const time = now();
    const profile = new Account(this.sql,this.env);
    const resource = url.origin + "/tunnel/" + this.env.SSMCP_USER;
    const key = this.env.SSMCP_SIGNING_KEY;

    if (url.pathname === "/oauth/register") {
      return json({ client_id: await sign(key, "registration", { id: nonce(), exp: time + DEVICE_TTL }) }, 201);
    }
    const reqResource = form.get("resource");
    if ((reqResource !== url.origin + "/tunnel" && reqResource !== resource && reqResource !== url.origin + "/tunnel/" + profile.profile.account) || !client) return error("invalid_request");
    if (url.pathname === "/oauth/device") {
      const registered = await verify(key, "registration", client);
      if (!registered || registered.exp <= time || form.get("scope") !== "publish") return error("invalid_client");
      return this.publisher.create(client, url, form.get("device_name") || "SSMCP Publisher", form.get("approval_mode"));
    }
    if (form.get("grant_type") === "refresh_token") {
      const previous = await verify(key, refreshPurpose(this.env), form.get("refresh_token"));
      if (!previous || previous.client !== client || previous.exp <= time) return error("invalid_grant");
      return issue(this.env, client);
    }
    if (form.get("grant_type") !== DEVICE_GRANT) return error("unsupported_grant_type");
    const registered = await verify(key, "registration", client);
    if (!registered) return error("invalid_client");
    return this.publisher.poll(client, form.get("device_code"), url, () => issue(this.env, client));
  }
}
