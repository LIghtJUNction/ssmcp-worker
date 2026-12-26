// Single-owner counterpart to Meter's v1 peer protocol. A peer can attest to
// its own accounts only. Neither OAuth tokens nor shell programs cross relays.
import { Buffer } from "node:buffer";
import { json, namePattern, now, readLimited } from "./auth.js";

export const peerPath = "/mcp/_shares/peer";
const purpose = "SSMCP share v1 POST " + peerPath;
const maxFile = 256 * 1024;
const maxReply = 8 * 1024 * 1024;
const maxEnvelope = 2 * 1024 * 1024;
const windowSeconds = 15;
const dictionary = x => !!x && typeof x === "object" && !Array.isArray(x);
const fields = (object, names) => dictionary(object) && Object.keys(object).every(k => names.includes(k));
const parse = value => typeof value === "string" ? JSON.parse(value) : value;
const validID = id => typeof id === "string" && (/^oidc-[0-9a-f]{64}$/.test(id) ||
  (/^[1-9]\d{0,19}$/.test(id) && BigInt(id) <= 0xffffffffffffffffn));
const validName = name => typeof name === "string" && (namePattern.test(name) || validID(name));
const output = data => ({ structuredContent: data, content: [{ type: "text", text: JSON.stringify(data) }] });
const folder = path => ({ path, kind: "directory", mode: "0500" });
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
const fail = () => { throw Error("Share unavailable"); };
function check(value) { if (!value) fail(); }

function authority(host) {
  if (!host || typeof host !== "string" || host.length > 260 || host.endsWith(".")) return false;
  try {
    const url = new URL("https://" + host);
    return url.origin === "https://" + host && url.port !== "0";
  } catch { return false; }
}

function configuration(env) {
  const host = env.SSMCP_SHARE_AUTHORITY;
  const peers = parse(env.SSMCP_SHARE_PEERS);
  check(authority(host) && dictionary(peers) && validID(env.GITHUB_OWNER_ID) && validName(env.SSMCP_USER));
  const keys = new Map();
  const used = new Set([env.SSMCP_MCP_TOKEN, env.SSMCP_SIGNING_KEY]);
  for (const [peer, binding] of Object.entries(peers)) {
    check(authority(peer) && peer !== host && typeof binding === "string" && /^[A-Z0-9_]+$/.test(binding));
    const value = env[binding];
    check(typeof value === "string" && /^[!-~]{32,}$/.test(value) && !used.has(value));
    used.add(value);
    keys.set(peer, value);
  }
  check(keys.size > 0);
  return { host, keys, sub: env.GITHUB_OWNER_ID, name: env.SSMCP_USER };
}

async function pairKey(secret) {
  const importKey = data => crypto.subtle.importKey("raw", data, { name: "HMAC", hash: "SHA-256" },
    false, ["sign", "verify"]);
  const root = await importKey(encoder.encode(secret));
  return importKey(await crypto.subtle.sign("HMAC", root, encoder.encode(purpose)));
}

function validate(request) {
  const { op, path } = request;
  check(typeof path === "string" && path.startsWith("/") && Buffer.byteLength(path) <= 4096 &&
    !/[\\\p{Cc}]/u.test(path) && !path.split("/").slice(1).some(x => !x || x.startsWith(".")));
  if (op === "write") {
    check(fields(request, ["op", "path", "text", "base64"]) && ("text" in request) !== ("base64" in request));
    if ("text" in request) check(typeof request.text === "string" && Buffer.byteLength(request.text) <= maxFile);
    else {
      check(typeof request.base64 === "string" && request.base64.length <= 349528);
      const value = Buffer.from(request.base64, "base64");
      check(value.length <= maxFile && value.toString("base64") === request.base64);
    }
  } else if (op === "exec") {
    check(fields(request, ["op", "path", "args"]) && (!("args" in request) || fields(request.args, [])));
  } else if (op === "read") {
    const { offset = 0, limit = maxFile, encoding = "text" } = request;
    check(fields(request, ["op", "path", "offset", "limit", "encoding"]) &&
      Number.isSafeInteger(offset) && offset >= 0 && Number.isSafeInteger(limit) && limit > 0 &&
      limit <= maxFile && ["text", "base64"].includes(encoding));
  } else check(["ls", "stat", "resolve"].includes(op) && fields(request, ["op", "path"]));
  const [, scope, who, ...parts] = path.split("/");
  if (scope === "_shared") {
    check(authority(who) && op !== "resolve" && (parts.length || ["ls", "stat"].includes(op)));
    return { peer: who, alias: parts.shift(), suffix: parts.join("/") };
  }
  const [name, host, ...rest] = who?.split("@") ?? [];
  check(scope === "_users" && validName(name) && authority(host) && !rest.length);
  if (op === "resolve") check(!parts.length);
  else check(parts.length >= 2 && parts[0].startsWith("~") &&
    namePattern.test(parts[0].slice(1)) && !parts[1].startsWith("_"));
  return { peer: host, name, device: parts.shift()?.slice(1), suffix: parts.join("/") };
}

function parseCommand(command) {
  const match = /^(\S+)\s+([\s\S]+)$/.exec(command.trim());
  if (!match) return;
  const [, op, arg] = match;
  let data;
  if (arg.startsWith("{")) {
    try { data = JSON.parse(arg); } catch { return; }
  } else if (op === "exec") {
    const [, path, args] = /^(\S+)(?:\s+([\s\S]+))?$/.exec(arg);
    if (!/^\/(?:_users\/[^/]*@|_shared(?:\/|$))/.test(path)) return;
    data = { path, args: args ? JSON.parse(args) : {} };
  } else data = { path: arg };
  if (typeof data?.path !== "string" || !/^\/(?:_users\/[^/]*@|_shared(?:\/|$))/.test(data.path)) return;
  check(!("op" in data) && op !== "resolve");
  return { ...data, op, path: data.path.replace(/\/+$/, "") };
}

async function readJson(response, limit) {
  const bytes = await readLimited(response, limit);
  check(bytes);
  const data = JSON.parse(decoder.decode(bytes));
  check(dictionary(data));
  return data;
}

function grants(env, user) {
  const config = parse(env.SSMCP_SHARE_GRANTS ?? {});
  check(dictionary(config));
  const allowed = [];
  for (const [id, grant] of Object.entries(config)) {
    if (grant?.user !== user) continue;
    check(namePattern.test(id) && fields(grant, ["user", "path", "permissions", "expires_at", "sha256"]));
    const { path, permissions, expires_at, sha256 } = grant;
    check(typeof path === "string" && path.startsWith("/_users/me/") &&
      ["r-x", "r--", "rw-", "--x"].includes(permissions) && Number.isSafeInteger(expires_at));
    check(permissions === "--x" ? (typeof sha256 === "string" && /^[a-f0-9]{64}$/.test(sha256)) :
      sha256 === undefined);
    if (expires_at <= now()) continue;
    const [, , , device, ...parts] = path.split("/");
    check(namePattern.test(device) && parts.length && !parts[0].startsWith("_") &&
      !parts.some(x => !x || x.startsWith(".") || /[\\\p{Cc}]/u.test(x)));
    allowed.push({ device, file: parts.join("/"), directory: permissions === "r-x", sha256, permissions,
      expires: expires_at, alias: parts.at(-1) + "~" + id });
  }
  return allowed;
}

const modes = { "r-x": "0500", "r--": "0400", "rw-": "0600", "--x": "0100" };

function operation(request, grant, file) {
  const path = "/" + file;
  const { op } = request;
  // An active grant is always exact. The receiving publisher checks the mount
  // and file type again; the caller never selects a digest or executable args.
  if (grant.permissions === "--x") {
    if (op === "stat") return { op: "fingerprint", path };
    check(op === "exec");
    return { op, path, sha256: grant.sha256 };
  }
  if (grant.permissions === "rw-" && op === "stat") return { op: "probe_write", path };
  if (op === "write") check(grant.permissions === "rw-");
  else if (op === "ls") check(grant.directory);
  else if (op === "read") check(file !== grant.file || !grant.directory);
  else check(op === "stat");
  return { ...request, path };
}

export class Federation {
  constructor(sql, env) {
    this.sql = sql;
    this.env = env;
    try { this.config = configuration(env); } catch { return; }
    sql.exec("CREATE TABLE IF NOT EXISTS share_nonces (issuer TEXT, nonce TEXT, issued INTEGER, PRIMARY KEY(issuer,nonce))");
    sql.exec("CREATE INDEX IF NOT EXISTS share_age ON share_nonces(issued)");
  }

  active(origin) {
    return !!this.config && origin === "https://" + this.config.host;
  }

  async shell(command, origin) {
    const denied = { isError: true, content: [{ type: "text", text: "Remote share unavailable or access denied." }] };
    try {
      const request = parseCommand(command);
      if (!request) return;
      check(this.active(origin));
      const { host, keys, name, sub } = this.config;
      if (request.path === "/_shared") {
        check(fields(request, ["op", "path"]) && ["ls", "stat"].includes(request.op));
        const root = folder(request.path);
        if (request.op === "ls") root.entries = [...keys.keys()].sort().map(name =>
          ({ ...folder("/_shared/" + name), name }));
        return output(root);
      }
      const { peer } = validate(request);
      check(keys.has(peer));
      const key = await pairKey(keys.get(peer));
      const nonce = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("hex");
      const payload = JSON.stringify({ iss: host, aud: peer, sub, name, issued: now(), nonce, request });
      const mac = Buffer.from(await crypto.subtle.sign("HMAC", key, encoder.encode(payload))).toString("hex");
      const body = JSON.stringify({ payload, mac });
      check(Buffer.byteLength(body) <= maxEnvelope);
      const response = await fetch("https://" + peer + peerPath, {
        method: "POST", headers: { "content-type": "application/json" }, body,
        redirect: "error", signal: AbortSignal.timeout(15000),
      });
      if (response.status !== 200) {
        await response.body?.cancel();
        return denied;
      }
      const result = await readJson(response, maxReply);
      check(Array.isArray(result.content));
      return result;
    } catch { return denied; }
  }

  async incoming(http, publish) {
    try {
      const url = new URL(http.url);
      check(this.active(url.origin) && http.method === "POST" && url.pathname === peerPath &&
        !url.search && !http.headers.has("Origin") && !http.headers.has("Authorization"));
      const { host, keys, name, sub } = this.config;
      const envelope = await readJson(http, maxEnvelope);
      const { payload, mac } = envelope;
      check(fields(envelope, ["payload", "mac"]) && typeof payload === "string" &&
        typeof mac === "string" && /^[0-9a-f]{64}$/.test(mac));
      const claims = JSON.parse(payload);
      const { iss, aud, issued, nonce, request } = claims;
      check(keys.has(iss) && aud === host && fields(claims, ["iss","aud","sub","name","issued","nonce","request"]));
      const key = await pairKey(keys.get(iss));
      check(await crypto.subtle.verify("HMAC", key, Buffer.from(mac, "hex"), encoder.encode(payload)));
      const clock = now();
      check(validID(claims.sub) && validName(claims.name) && Number.isSafeInteger(issued) &&
        Math.abs(clock - issued) <= windowSeconds && typeof nonce === "string" && /^[0-9a-f]{32}$/.test(nonce));
      const route = validate(request);
      check(route.peer === host && (!route.name || route.name === name || route.name === sub));
      // No await between checking the bound and inserting. The SQLite ledger
      // survives Durable Object hibernation and isolates concurrent arrivals.
      this.sql.exec("DELETE FROM share_nonces WHERE issued<?", clock - windowSeconds);
      check(this.sql.exec("SELECT COUNT(*) AS n FROM share_nonces").one().n < 32768);
      check(this.sql.exec("INSERT OR IGNORE INTO share_nonces VALUES(?,?,?) RETURNING nonce",
        iss, nonce, issued).toArray().length === 1);
      if (request.op === "resolve") return json({ id: sub + "@" + host });
      const allowed = grants(this.env, claims.sub + "@" + iss);
      if (!route.name && !route.alias) {
        const root = folder(request.path);
        if (request.op === "ls") root.entries = allowed.map(g => ({
          name: g.alias, path: request.path + "/" + g.alias,
          source: "/_users/" + name + "@" + host + "/~" + g.device + "/" + g.file,
          kind: g.directory ? "directory" : "file", mode: modes[g.permissions],
        }));
        return json(output(root));
      }
      const grant = route.alias ? allowed.find(g => g.alias === route.alias) :
        allowed.filter(g => g.device === route.device && (route.suffix === g.file ||
          (g.directory && route.suffix.startsWith(g.file + "/")))).sort((a,b) => b.file.length - a.file.length)[0];
      check(grant && grant.expires > now());
      const file = route.alias ? grant.file + (route.suffix ? "/" + route.suffix : "") : route.suffix;
      check(grant.directory || file === grant.file);
      const query = operation(request, grant, file);
      const reply = await publish(grant.device, query, grant.expires);
      if (reply.status !== 200 || reply.headers.get("x-ssmcp-export") !== "1") {
        await reply.body?.cancel();
        fail();
      }
      const data = await readJson(reply, maxReply / 2);
      check(grant.expires > now());
      if (request.op === "stat" || request.op === "ls") {
        check(["file","directory"].includes(data.kind));
        if (file === grant.file) check(grant.directory === (data.kind === "directory"));
        if (query.op === "fingerprint") {
          check(data.sha256 === grant.sha256);
          delete data.sha256;
        }
        if (request.op === "ls") {
          check(data.kind === "directory" && Array.isArray(data.entries));
          for (const entry of data.entries) {
            check(typeof entry.name === "string" && entry.name && !entry.name.startsWith(".") &&
              !/[\\/\p{Cc}]/u.test(entry.name));
            entry.path = request.path + "/" + entry.name;
          }
        }
      }
      return json(output({ ...data, path: request.path }));
    } catch {
      return new Response(null, { status: 403, headers: { "cache-control": "no-store" } });
    }
  }
}
