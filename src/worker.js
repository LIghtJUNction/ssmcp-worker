import { DurableObject } from "cloudflare:workers";
import { createHash } from "node:crypto";
import { bearer, deny, json, matches, namePattern, now, readLimited, secretPattern, sign, verify } from "./auth.js";
import { Devices, discovery, publisherPurpose } from "./device.js";
import { allowMcp, ClientOAuth, denyMcp, metadata, oauthPrefix } from "./client-oauth.js";
import { Exchange, evictStaleIdlePeers, requestBytes, retryable, selectNewestIdlePeer, transferCodec } from "./http-tunnel.js";
import { contextPath } from "./context.js";
import { admin, adminPath, handleEmailCallback, relayInfo, signedInWebOwner } from "./admin.js";
import { site } from "./site.js";
import { Root, modern } from "./root.js";
import { Transfers } from "./transfers.js";
import { peerPath } from "./federation.js";
import receiver from "../.wrangler/receiver/ssmcpd.wasm";

const SESSION = "mcp-session-id";
const MAX_SOCKETS = 128;
const MAX_PER_PUBLISHER = 32;
const MAX_REQUESTS = 24;
const MAX_BODY = 1024 * 1024;
const OAUTH = new Set(["/oauth/register", "/oauth/device", "/oauth/token", "/oauth/verify"]);

function routeMcp(path) {
  const parts = path.replace(/\/$/, "").split("/").slice(2);
  if (parts.some((part) => !/^[a-zA-Z0-9._~!$-]+$/.test(part) || part === "." || part === "..")) return null;
  let name;
  if (parts[0] === "_users" && parts[1] === "me" && parts.length >= 3) {
    parts.shift();
    parts.shift();
    name = parts.shift();
    if (!namePattern.test(name ?? "")) return null;
  }
  if (["_", "_hosts", "_host", "_users", "_shared", "_shares", "_transfer", "_network"].includes(parts[0])) return null;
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

    if (path === "/oauth/relay/v1" && request.method === "GET") return relayInfo(url);
    const webOwner = (path === "/" || path === "/guide") && (request.method === "GET" || request.method === "HEAD")
      ? await signedInWebOwner(request, url, env) : null;
    const page = site(request, url, env.SSMCP_USER, webOwner);
    if (page) return page;
    if ((path === "/.well-known/oauth-protected-resource/tunnel" || path.startsWith("/.well-known/oauth-protected-resource/tunnel/")) && request.method === "GET")
      return env.RELAY.getByName("instance").fetch(request);
    if (path.startsWith("/.well-known/") && request.method === "GET") return metadata(url) ?? discovery(url, env.SSMCP_USER);
    const relay = env.RELAY.getByName("instance");
    if (path === adminPath || path === contextPath || OAUTH.has(path) || path.startsWith(oauthPrefix + "/")) return relay.fetch(request);
    if (path === "/tunnel" || (path.startsWith("/tunnel/") && namePattern.test(path.slice(8)))) {
      if (request.headers.has("Origin") || url.search) return deny();
      return relay.fetch(request);
    }
    if (path === peerPath) {
      if (!env.SSMCP_SHARE_AUTHORITY || request.method !== "POST" ||
          url.origin !== "https://" + env.SSMCP_SHARE_AUTHORITY) return new Response(null, { status: 404 });
      return relay.fetch(request);
    }
    if (path === "/mcp" || path.startsWith("/mcp/")) {
      const origin = request.headers.get("Origin");
      if (origin !== null && origin !== url.origin) return new Response(null, { status: 403 });
      const token = bearer(request);
      if (!await matches(token, env.SSMCP_MCP_TOKEN) && !await allowMcp(env, url, token)) return denyMcp(url);
      const inspectIdentity = request.method === "HEAD" && path === "/mcp" && !url.search;
      if (!inspectIdentity && !["GET", "POST", "DELETE"].includes(request.method)) {
        return new Response(null, { status: 405, headers: { Allow: path === "/mcp" ? "GET, POST, DELETE, HEAD" : "GET, POST, DELETE" } });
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
    this.transfers = new Transfers(ctx.storage.sql, { config: env.SSMCP_TRANSFER });
    this.root = new Root(ctx.storage.sql, receiver, env, this.transfers);
    this.devices = new Devices(ctx.storage.sql, env);
    this.clientOAuth = new ClientOAuth(ctx.storage.sql, env, this.devices);
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/auth/email/callback" || url.pathname === "/auth/email/consume") {
      return handleEmailCallback(request, url, relay);
    }
    if (url.pathname === adminPath || url.pathname === contextPath) {
      return admin(request, url, this.devices, async () => this.publisherSockets(await this.publisherEpoch(), false), this.root.guides);
    }
    if (url.pathname === "/.well-known/oauth-protected-resource/tunnel") {
      return discovery(url, null);
    }
    if (url.pathname.startsWith("/.well-known/oauth-protected-resource/tunnel/")) {
      const name = url.pathname.split("/").pop();
      return this.clientOAuth.account.accepts(name) ? discovery(url,name) : deny();
    }
    if (OAUTH.has(url.pathname)) return this.devices.handle(request, url);
    if (url.pathname.startsWith(oauthPrefix + "/")) return this.clientOAuth.handle(request, url, async () => this.publisherSockets(await this.publisherEpoch(),false));
    if (url.pathname === "/tunnel") return this.upgrade(request);
    if (url.pathname.startsWith("/tunnel/")) return this.clientOAuth.account.accepts(url.pathname.slice(8)) ? this.upgrade(request) : deny();
    if (url.pathname === "/mcp" || url.pathname.startsWith("/mcp/")) {
      if (!await this.clientOAuth.activeAccess(request)) return denyMcp(url);
      const identity = await this.clientOAuth.accountIdentityGate(request);
      if (identity) return identity;
    }
    if (this.pending + this.exchanges.size >= MAX_REQUESTS) return new Response(null, { status: 503 });
    this.pending++;
    try {
      if (url.pathname === peerPath) {
        return await this.root.federation.incoming(request, async (device, query, expires) => {
          const socket = await this.available(await this.publisherEpoch(), device);
          if (!socket) return new Response(null, { status: 503 });
          if (expires <= now() || request.signal.aborted) {
            socket.ws.close(1000);
            return new Response(null, { status: 403 });
          }
          const internal = new Request(request.url, { method: "POST", signal: request.signal,
            headers: { "content-type": "application/json" } });
          const active = ["probe_write", "fingerprint", "write", "exec"].includes(query.op);
          return this.exchange(socket, internal, active ? "/_/export/action" : "/_/export",
            new TextEncoder().encode(JSON.stringify(query)));
        });
      }
      if (url.pathname === "/mcp" || url.pathname === "/mcp/") {
        const epoch = await this.publisherEpoch();
        const peers = () => this.publisherSockets(epoch);
        return await this.root.handle(request, epoch, peers, async (peer, rpc, id, method, protocolVersion) => {
          const socket = await this.available(epoch, peer.name, peer.session);
          if (!socket) return new Response(null, { status: 503 });
          // A disconnected caller must not cancel the publisher session cleanup.
          const headers = { "content-type": "application/json", accept: "application/json, text/event-stream",
            "mcp-protocol-version": protocolVersion };
          if (protocolVersion === modern) {
            headers["mcp-method"] = rpc.method;
            headers["mcp-name"] = rpc.params.name;
          }
          const internal = new Request(request.url, { signal: method === "DELETE" ? undefined : request.signal, method, headers });
          const body = rpc ? new TextEncoder().encode(JSON.stringify(rpc)) : new Uint8Array();
          return this.exchange(socket, internal, "/_/fs", body, id);
        }, this.devices.publisher.audience(url), await this.fileContext(request, epoch, peers));
      }
      return await this.forward(request, url);
    } finally {
      this.pending--;
    }
  }

  publisherEpoch() {
    this.epoch ??= sign(this.env.SSMCP_SIGNING_KEY, "relay-epoch", [this.env.SSMCP_USER, this.env.GITHUB_OWNER_ID]);
    return this.epoch;
  }

  async fileContext(request, epoch, peers) {
    const url = new URL(request.url);
    const token = bearer(request);
    const principal = await this.clientOAuth.filePrincipal(request);
    if (!principal) return null;
    return {
      owner: createHash("sha256").update(epoch + "\0" + url.origin + "\0" + principal).digest("hex"),
      peers,
      waitUntil: promise => this.ctx.waitUntil(promise),
      send: async (peer, method, path, body, headers, signal, destination) => {
        if ((!await matches(token, this.env.SSMCP_MCP_TOKEN) && !await allowMcp(this.env, url, token)) ||
            !await this.clientOAuth.activeAccess(request)) return new Response(null, { status: 401 });
        const socket = await this.available(epoch, peer.name, peer.session);
        if (!socket) return new Response(null, { status: 503 });
        // Job lifetime is independent of the original MCP request. Identity and
        // native endpoints come from the authorized job, never caller headers.
        const internal = new Request(url.origin + "/mcp", { method, headers, signal });
        return this.exchange(socket, internal, path, body, undefined, destination);
      },
    };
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
    let peers = this.publisherSockets(epoch);
    let sameName = peers.filter((peer) => peer.name === name);
    if (sameName.some((peer) => peer.session !== session)) {
      return new Response(null, { status: 409, headers: { "x-ssmcp-publisher-error": "name-in-use" } });
    }
    ({ peers, sameName } = evictStaleIdlePeers(peers, sameName, MAX_PER_PUBLISHER));
    if (peers.length >= MAX_SOCKETS || sameName.length >= MAX_PER_PUBLISHER) return new Response(null, { status: 503 });
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server, [name]);
    const stateless = request.headers.get("x-ssmcp-mcp-version") === modern;
    const lz4 = request.headers.get("x-ssmcp-transfer-codec") === "lz4-block-v1";
    server.serializeAttachment({ name, session, epoch, exp: permit.exp, stateless, lz4, busy: false, connectedAt: Date.now() });
    return new Response(null, { status: 101, webSocket: client, headers: requested ? { "x-ssmcp-publisher": name } : {} });
  }

  publisherSockets(epoch, prune = true) {
    const peers = [];
    for (const ws of this.ctx.getWebSockets()) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      const peer = ws.deserializeAttachment();
      if (peer?.epoch !== epoch || (!peer.busy && peer.exp <= now())) {
        if (prune) ws.close(1008);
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
    const socket = await this.available(await this.publisherEpoch(), name, session?.tunnel);
    if (!socket) {
      const missingSession = session && peers.some((peer) => peer.name === name && peer.session !== session.tunnel);
      return new Response(missingSession ? null : "No idle SSMCP publisher channel.\n",
        { status: missingSession ? 404 : 503, headers: { "Cache-Control": "no-store" } });
    }

    const response = await this.exchange(socket, request, route.path + url.search, body, session?.upstream);
    const headers = new Headers(response.headers);
    const upstream = headers.get(SESSION);
    if (upstream) {
      if (upstream.length > 1024) {
        await response.body?.cancel();
        return new Response(null, { status: 502 });
      }
      headers.set(SESSION, await sign(key, "mcp-session", { name, tunnel: socket.session, path: url.pathname, upstream }));
    }
    return new Response(response.body, { status: response.status, headers });
  }

  // A publisher replenishes one-shot sockets asynchronously. Reserve before
  // yielding so two calls cannot select the same socket.
  async available(epoch, name, session) {
    const end = Date.now() + 5000;
    do {
      const peers = this.publisherSockets(epoch);
      const peer = selectNewestIdlePeer(peers, name, session);
      if (peer) {
        peer.ws.serializeAttachment({ name, session: peer.session, epoch, exp: peer.exp, stateless: peer.stateless, lz4: peer.lz4, busy: true, connectedAt: peer.connectedAt ?? 0 });
        return peer;
      }
      if (session ? peers.some(p => p.name === name && p.session !== session) : !peers.some(p => p.name === name)) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    } while (Date.now() < end);
  }

  async exchange(peer, request, path, body, session, destination) {
    const chunks = requestBytes(request, path, body, session);
    const send = async ({ ws, lz4 }) => {
      const codec = transferCodec(receiver, lz4, request.method, path, this.transfers.config?.compression);
      const exchange = new Exchange(ws, request, () => this.exchanges.delete(ws), codec);
      this.exchanges.set(ws, exchange);
      const reply = await exchange.send(chunks, destination);
      return {
        response: new Response(reply.body, reply),
        disconnected: !exchange.headersReceived && reply.status === 502,
        unsent: !exchange.sent,
      };
    };
    const canRetryOnDisconnect = retryable(request.method, path, body);
    let current = peer;
    let retriedAfterSend = false;
    for (let attempt = 0; ; attempt++) {
      const { response, disconnected, unsent } = await send(current);
      // A lost close acknowledgement may mean the same session is already gone.
      if (retriedAfterSend && request.method === "DELETE" && session && response.status === 404) {
        return new Response(null, { status: 204 });
      }
      if (attempt >= 3 || request.signal.aborted || !disconnected || (!unsent && !canRetryOnDisconnect)) {
        return response;
      }
      if (!unsent) retriedAfterSend = true;
      const next = await this.available(current.epoch, current.name, current.session);
      if (!next) return response;
      current = next;
    }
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
