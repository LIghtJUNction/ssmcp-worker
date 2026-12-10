import { bearer, deny, json, matches, nonce, now, readLimited, sign, verify } from "./auth.js";

const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
const ACCESS_TTL = 3600;
const REFRESH_TTL = 30 * 86400;
const DEVICE_TTL = 600;
const POLL_INTERVAL = 5;
const error = (reason, status = 400) => json({ error: reason }, status);

export function discovery(url, user) {
  const resource = url.origin + "/tunnel/" + user;
  if (url.pathname === "/.well-known/oauth-protected-resource/tunnel/" + user) {
    return json({ resource, authorization_servers: [url.origin + "/"], scopes_supported: ["publish"] });
  }
  if (url.pathname === "/.well-known/oauth-authorization-server") {
    return json({
      issuer: url.origin + "/",
      authorization_endpoint: url.origin + "/oauth/verify",
      token_endpoint: url.origin + "/oauth/token",
      registration_endpoint: url.origin + "/oauth/register",
      device_authorization_endpoint: url.origin + "/oauth/device",
      grant_types_supported: [DEVICE_GRANT, "refresh_token"],
      token_endpoint_auth_methods_supported: ["none"],
    });
  }
  return new Response(null, { status: 404 });
}

async function issue(key, client) {
  const time = now();
  return json({
    token_type: "Bearer", expires_in: ACCESS_TTL,
    access_token: await sign(key, "publisher", { client, exp: time + ACCESS_TTL }),
    refresh_token: await sign(key, "refresh", { client, exp: time + REFRESH_TTL }),
  });
}

export class Devices {
  constructor(sql, env) {
    this.sql = sql;
    this.env = env;
    sql.exec(`CREATE TABLE IF NOT EXISTS devices (
      code TEXT PRIMARY KEY, device TEXT UNIQUE, client TEXT, expires INTEGER,
      next_poll INTEGER, approved INTEGER DEFAULT 0
    )`);
  }

  async handle(request, url) {
    if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
    const key = this.env.SSMCP_SIGNING_KEY;
    if (url.pathname === "/oauth/approve" && !await matches(bearer(request), this.env.SSMCP_ADMIN_TOKEN)) return deny();
    const data = await readLimited(request, 4096);
    if (!data) return error("invalid_request", 413);
    const form = new URLSearchParams(new TextDecoder().decode(data));
    const client = form.get("client_id");
    const time = now();
    const resource = url.origin + "/tunnel/" + this.env.SSMCP_USER;

    if (url.pathname === "/oauth/register") {
      return json({ client_id: await sign(key, "registration", { id: nonce(), exp: time + DEVICE_TTL }) }, 201);
    }

    if (url.pathname === "/oauth/approve") {
      const code = form.get("user_code")?.toUpperCase();
      if (!/^[A-F0-9]{6}-[A-F0-9]{6}$/.test(code ?? "")) return error("invalid_request");
      const updated = this.sql.exec("UPDATE devices SET approved=1 WHERE code=? AND expires>? AND approved=0 RETURNING code", code, time).toArray();
      return updated.length ? json({ approved: true }) : error("expired_or_used_code", 404);
    }

    if (form.get("resource") !== resource || !client) return error("invalid_request");
    if (url.pathname === "/oauth/device") {
      const registered = await verify(key, "registration", client);
      if (!registered || registered.exp <= time || form.get("scope") !== "publish") return error("invalid_client");
      this.sql.exec("DELETE FROM devices WHERE expires<=?", time);
      if (this.sql.exec("SELECT COUNT(*) AS n FROM devices").one().n >= 256) return error("temporarily_unavailable", 429);
      const hex = Array.from(crypto.getRandomValues(new Uint8Array(6)), (byte) => byte.toString(16).padStart(2, "0")).join("").toUpperCase();
      const code = hex.slice(0, 6) + "-" + hex.slice(6);
      const device = nonce(32);
      this.sql.exec("INSERT OR IGNORE INTO devices(code,device,client,expires,next_poll) VALUES (?,?,?,?,?)", code, device, client, time + DEVICE_TTL, time + POLL_INTERVAL);
      if (!this.sql.exec("SELECT code FROM devices WHERE device=?", device).toArray().length) return error("temporarily_unavailable", 503);
      return json({ device_code: device, user_code: code, verification_uri: url.origin + "/oauth/verify", expires_in: DEVICE_TTL, interval: POLL_INTERVAL });
    }

    if (url.pathname !== "/oauth/token") return error("invalid_request", 404);
    if (form.get("grant_type") === "refresh_token") {
      const previous = await verify(key, "refresh", form.get("refresh_token"));
      if (!previous || previous.client !== client || previous.exp <= time) return error("invalid_grant");
      return issue(key, client);
    }
    if (form.get("grant_type") !== DEVICE_GRANT) return error("unsupported_grant_type");
    const device = form.get("device_code");
    if (!/^[\w-]{43}$/.test(device ?? "")) return error("invalid_grant");
    const row = this.sql.exec("SELECT approved, next_poll FROM devices WHERE device=? AND client=? AND expires>?", device, client, time).toArray()[0];
    if (!row) return error("expired_token");
    if (row.next_poll > time) return error("slow_down");
    if (!row.approved) {
      this.sql.exec("UPDATE devices SET next_poll=? WHERE device=?", time + POLL_INTERVAL, device);
      return error("authorization_pending");
    }
    this.sql.exec("DELETE FROM devices WHERE device=?", device);
    return issue(key, client);
  }
}
