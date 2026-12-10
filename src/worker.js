import { DurableObject } from "cloudflare:workers";
import { bearer, deny, json, matches, namePattern, now, readLimited, secretPattern, sign, verify } from "./auth.js";
import { Devices, discovery, publisherPurpose } from "./device.js";
import { allowMcp, ClientOAuth, denyMcp, metadata, oauthPrefix } from "./client-oauth.js";
import { Exchange, requestBytes } from "./http-tunnel.js";

const SESSION = "mcp-session-id";
const MAX_SOCKETS = 128;
const MAX_REQUESTS = 24;
const MAX_BODY = 1024 * 1024;
const OAUTH = new Set(["/oauth/register", "/oauth/device", "/oauth/token"]);

function routeMcp(path) {
  const parts = path.replace(/\/$/, "").split("/").slice(2);
  if (parts.some((part) => !/^[a-zA-Z0-9._~!$-]+$/.test(part) || part === "." || part === "..")) return null;
  let name;
  if (parts[0] === "_hosts") {
    parts.shift();
    name = parts.shift();
    if (!namePattern.test(name ?? "")) return null;
  }
  if (["_", "_hosts", "_host", "_users", "_transfer", "_network"].includes(parts[0])) return null;
  return { name, path: "/" + parts.join("/") };
}

function configured(env) {
  const secrets = [env.SSMCP_MCP_TOKEN, env.SSMCP_SIGNING_KEY];
  return namePattern.test(env.SSMCP_USER ?? "") && /^[A-Za-z0-9]{12,64}$/.test(env.GITHUB_CLIENT_ID ?? "") &&
    /^[1-9][0-9]{0,15}$/.test(env.GITHUB_OWNER_ID ?? "") &&
    secrets.every((secret) => secretPattern.test(secret ?? "")) && new Set(secrets).size === 2;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    const ready = configured(env);
    if (path === "/healthz" && request.method === "GET") {
      return json({ ok: ready, service: "ssmcp-worker" }, ready ? 200 : 503);
    }
    if (!ready) return new Response("Configure the Worker secrets first.\n", { status: 503 });

    if (path.startsWith("/.well-known/") && request.method === "GET") return metadata(url) ?? discovery(url, env.SSMCP_USER);
    if (path === "/oauth/verify" && request.method === "GET") {
      return new Response(null, { status: 302, headers: { Location: "https://github.com/login/device", "Cache-Control": "no-store" } });
    }
    const relay = env.RELAY.getByName("instance");
    if (OAUTH.has(path) || path.startsWith(oauthPrefix + "/")) return relay.fetch(request);
    if (path === "/tunnel/" + env.SSMCP_USER) {
      if (request.headers.has("Origin") || url.search) return deny();
      return relay.fetch(request);
    }
    if (path === "/mcp" || path.startsWith("/mcp/")) {
      const origin = request.headers.get("Origin");
      if (origin !== null && origin !== url.origin) return new Response(null, { status: 403 });
      const token = bearer(request);
      if (!await matches(token, env.SSMCP_MCP_TOKEN) && !await allowMcp(env, url, token)) return denyMcp(url);
      if (!["GET", "POST", "DELETE"].includes(request.method)) {
        return new Response(null, { status: 405, headers: { Allow: "GET, POST, DELETE" } });
      }
      return relay.fetch(request);
    }
    return new Response(null, { status: 404 });
  },
};

export class Relay extends DurableObject {
  exchanges = new Map();
  pending = 0;

  constructor(ctx, env) {
    super(ctx, env);
    // Cloudflare handles native WebSocket ping/pong. Idle channels survive hibernation.
    this.devices = new Devices(ctx.storage.sql, env);
    this.clientOAuth = new ClientOAuth(ctx.storage.sql, env, this.devices);
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (OAUTH.has(url.pathname)) return this.devices.handle(request, url);
    if (url.pathname.startsWith(oauthPrefix + "/")) return this.clientOAuth.handle(request, url);
    if (url.pathname.startsWith("/tunnel/")) return this.upgrade(request);
    if (this.pending + this.exchanges.size >= MAX_REQUESTS) return new Response(null, { status: 503 });
    this.pending++;
    try {
      return await this.forward(request, url);
    } finally {
      this.pending--;
    }
  }

  publisherEpoch() {
    this.epoch ??= sign(this.env.SSMCP_SIGNING_KEY, "relay-epoch", [this.env.SSMCP_USER, this.env.GITHUB_OWNER_ID]);
    return this.epoch;
  }

  async upgrade(request) {
    const permit = await verify(this.env.SSMCP_SIGNING_KEY, publisherPurpose(this.env), bearer(request));
    if (!permit || permit.exp <= now()) return deny();
    if (request.method !== "GET" || request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response(null, { status: 426, headers: { Upgrade: "websocket" } });
    }
    const session = request.headers.get("x-ssmcp-session");
    const requested = request.headers.get("x-ssmcp-publisher");
    const name = requested ?? "default";
    if (!/^[a-fA-F0-9]{32}$/.test(session ?? "") || !namePattern.test(name) || requested === "default") {
      return new Response(null, { status: 400 });
    }
    const epoch = await this.publisherEpoch();
    const peers = this.publisherSockets(epoch);
    const sameName = peers.filter((peer) => peer.name === name);
    if (sameName.some((peer) => peer.session !== session)) {
      return new Response(null, { status: 409, headers: { "x-ssmcp-publisher-error": "name-in-use" } });
    }
    if (peers.length >= MAX_SOCKETS || sameName.length >= 32) return new Response(null, { status: 503 });
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server, [name]);
    server.serializeAttachment({ name, session, epoch, exp: permit.exp, busy: false });
    return new Response(null, { status: 101, webSocket: client, headers: requested ? { "x-ssmcp-publisher": name } : {} });
  }

  publisherSockets(epoch) {
    const peers = [];
    for (const ws of this.ctx.getWebSockets()) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      const peer = ws.deserializeAttachment();
      if (peer?.epoch !== epoch || (!peer.busy && peer.exp <= now())) {
        ws.close(1008);
      } else {
        peers.push({ ws, ...peer });
      }
    }
    return peers;
  }

  async forward(request, url) {
    const route = routeMcp(url.pathname);
    if (!route) return new Response(null, { status: 404 });
    const sessionHeader = request.headers.get(SESSION);
    const key = this.env.SSMCP_SIGNING_KEY;
    const session = sessionHeader && await verify(key, "mcp-session", sessionHeader);
    if (sessionHeader !== null && (!session || session.path !== url.pathname || (route.name && session.name !== route.name))) {
      return new Response(null, { status: 404 });
    }
    const body = await readLimited(request, MAX_BODY);
    if (!body) return new Response(null, { status: 413 });
    const peers = this.publisherSockets(await this.publisherEpoch());
    const name = session?.name ?? route.name ?? (peers.some((peer) => peer.name === "default") ?
      "default" : peers.map((peer) => peer.name).sort()[0]);
    const socket = peers.find((peer) => peer.name === name && !peer.busy && (!session || session.tunnel === peer.session));
    if (!socket) {
      const missingSession = session && peers.some((peer) => peer.name === name && peer.session !== session.tunnel);
      return new Response(missingSession ? null : "No idle SSMCP publisher channel.\n",
        { status: missingSession ? 404 : 503, headers: { "Cache-Control": "no-store" } });
    }

    const chunks = requestBytes(request, route.path + url.search, body, session?.upstream);
    socket.ws.serializeAttachment({ name, session: socket.session, epoch: socket.epoch, exp: socket.exp, busy: true });
    const exchange = new Exchange(socket.ws, request, () => this.exchanges.delete(socket.ws));
    this.exchanges.set(socket.ws, exchange);
    const response = await exchange.send(chunks);
    const headers = new Headers(response.headers);
    const upstream = headers.get(SESSION);
    if (upstream) {
      if (upstream.length > 1024) {
        exchange.fail(502, "invalid publisher session");
        return new Response(null, { status: 502 });
      }
      headers.set(SESSION, await sign(key, "mcp-session", { name, tunnel: socket.session, path: url.pathname, upstream }));
    }
    return new Response(response.body, { status: response.status, headers });
  }

  webSocketMessage(ws, message) {
    const exchange = this.exchanges.get(ws);
    if (exchange) exchange.receive(message);
    else ws.close(1008);
  }

  webSocketClose(ws) {
    this.exchanges.get(ws)?.fail(502, "publisher disconnected");
  }

  webSocketError(ws) {
    this.exchanges.get(ws)?.fail(502, "publisher connection failed");
  }
}
