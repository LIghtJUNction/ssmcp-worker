import { json, nonce, now, readLimited } from "./auth.js";

const sessionHeader = "mcp-session-id";
const protocolHeader = "mcp-protocol-version";
const protocols = ["2025-11-25", "2025-06-18", "2025-03-26"];
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const empty = status => new Response(null, { status });
const output = data => ({ structuredContent: data, content: [{ type: "text", text: JSON.stringify(data) }] });
const failure = text => ({ isError: true, content: [{ type: "text", text }] });
const list = peers => [...new Set(peers.map(p => p.name))].sort();

// The Rust program owns parsing, per-stage routing, qualified paths and pipes.
// A call never shares its buffer with another in-flight program.
export function program(module) {
  const { buffer, memory, step } = new WebAssembly.Instance(module).exports;
  return value => {
    const input = encoder.encode(JSON.stringify(value));
    const ptr = buffer(input.length);
    new Uint8Array(memory.buffer, ptr, input.length).set(input);
    const length = step();
    const start = buffer(length);
    return JSON.parse(decoder.decode(new Uint8Array(memory.buffer, start, length)));
  };
}

export class Root {
  queues = new Map();

  constructor(sql, module) {
    this.sql = sql;
    this.module = module;
    this.tool = program(module)({ tool: true });
    sql.exec("CREATE TABLE IF NOT EXISTS root_sessions (id TEXT PRIMARY KEY, epoch TEXT, expires INTEGER, state TEXT)");
  }

  async handle(request, epoch, peers, send) {
    const id = request.headers.get(sessionHeader);
    const version = request.headers.get(protocolHeader);
    if (version && !protocols.includes(version)) return empty(400);
    if (request.method === "GET") return new Response(null, { status: 405, headers: { Allow: "POST, DELETE" } });
    let rpc;
    if (request.method === "POST") {
      if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json")) return empty(415);
      const bytes = await readLimited(request, 1024 * 1024);
      if (!bytes) return empty(413);
      try { rpc = JSON.parse(decoder.decode(bytes)); } catch { return empty(400); }
      if (rpc?.jsonrpc !== "2.0" || typeof rpc.method !== "string" ||
          ("id" in rpc && typeof rpc.id !== "string" && !Number.isSafeInteger(rpc.id))) return empty(400);
    }
    this.sql.exec("DELETE FROM root_sessions WHERE expires<=?", now());
    if (rpc?.method === "initialize") {
      if (id !== null || !("id" in rpc) || typeof rpc.params?.protocolVersion !== "string") return empty(400);
      if (this.sql.exec("SELECT COUNT(*) AS n FROM root_sessions").one().n >= 1024) return empty(503);
      const protocolVersion = protocols.includes(rpc.params.protocolVersion) ? rpc.params.protocolVersion : protocols[0];
      const key = "ssmcp-" + nonce();
      const devices = peers();
      const names = list(devices);
      const primary = names.includes("default") ? "default" : names[0];
      const state = { ready: false, links: [], primary, tunnel: devices.find(p => p.name === primary)?.session };
      this.sql.exec("INSERT INTO root_sessions VALUES (?,?,?,?)", key, epoch, now()+3600, JSON.stringify(state));
      const reply = json({ jsonrpc: "2.0", id: rpc.id, result: { protocolVersion, capabilities: { tools: {} },
        serverInfo: { name: "ssmcpd", version: "0.20.2" }, instructions: "Use ls /_hosts to list devices, then /_hosts/NAME/path." } });
      reply.headers.set(sessionHeader, key);
      return reply;
    }
    if (!/^ssmcp-[\w-]{32}$/.test(id ?? "")) return empty(404);
    // Preserve shell context in order even when several requests arrive together.
    const prev = this.queues.get(id);
    const gate = Promise.withResolvers();
    this.queues.set(id, gate.promise);
    try {
      await prev;
      const row = this.sql.exec("SELECT state FROM root_sessions WHERE id=? AND epoch=? AND expires>?", id, epoch, now()).toArray()[0];
      if (!row) return empty(404);
      const state = JSON.parse(row.state);
      if (request.method === "DELETE") {
        this.sql.exec("DELETE FROM root_sessions WHERE id=?", id);
        await Promise.allSettled(state.links.map(link => send(link, null, link.id, "DELETE").then(r => r.body?.cancel())));
        return empty(200);
      }
      let response;
      if (rpc.method === "notifications/initialized" && !("id" in rpc)) {
        state.ready = true;
        response = empty(202);
      } else if (!("id" in rpc)) return empty(202);
      else if (rpc.method === "ping") response = json({ jsonrpc: "2.0", id: rpc.id, result: {} });
      else if (!state.ready) return empty(400);
      else if (rpc.method === "tools/list") response = json({ jsonrpc: "2.0", id: rpc.id, result: { tools: [this.tool] } });
      else if (rpc.method === "tools/call" && rpc.params?.name === "shell") {
        const result = await this.shell(state, rpc.params.arguments, peers, send);
        response = json({ jsonrpc: "2.0", id: rpc.id, result });
      } else return json({ jsonrpc: "2.0", id: rpc.id, error: { code: -32601, message: "Only the filesystem shell is exposed" } });
      this.sql.exec("UPDATE root_sessions SET state=?,expires=? WHERE id=?", JSON.stringify(state), now()+3600, id);
      return response;
    } finally {
      gate.resolve();
      if (this.queues.get(id) === gate.promise) this.queues.delete(id);
    }
  }

  async shell(state, args, peers, send) {
    const next = program(this.module);
    let action = next({ args, names: list(peers()), restricted: !!state.restricted });
    while (!action.result) {
      const { host, command, root } = action;
      let result;
      const name = host ?? state.primary;
      const peer = peers().find(p => p.name === name && (host || p.session === state.tunnel));
      if (!name && root) result = output({ path: "/", kind: "directory", mode: "0555", entries: [] });
      else if (!peer) result = failure("Device is offline or unavailable. Use ls /_hosts.");
      else if (!host && command.trim() === "help" && !state.restricted) {
        result = { content: [{ type: "text", text: this.tool.description }] };
      } else {
        try {
          result = await this.call(state, peer, command, !!host, send);
        } catch {
          result = failure("Device connection unavailable. Check ls /_hosts before retrying.");
        }
      }
      if (root && Array.isArray(result.structuredContent?.entries)) {
        const data = result.structuredContent;
        data.entries.push({ name: "_hosts", path: "/_hosts", mode: "0555", kind: "directory" });
        result = output(data);
      }
      action = next({ result, names: list(peers()) });
    }
    return action.result;
  }

  async call(state, peer, command, qualified, send) {
    // Keep the primary shell and each explicitly selected device in separate sessions.
    const { name, session } = peer;
    let link = state.links.find(l => l.name === name && l.qualified === qualified && l.session === session);
    const post = (method, params, id) => send(peer, { jsonrpc: "2.0", id, method, params }, link?.id, "POST");
    const read = async (response, id) => {
      if (!response.ok) { await response.body?.cancel(); throw Error("publisher HTTP " + response.status); }
      const data = await readLimited(response, 8 * 1024 * 1024);
      const message = data && JSON.parse(decoder.decode(data));
      if (message?.id !== id || !message.result) throw Error("invalid device reply");
      return message.result;
    };
    if (!link) {
      if (state.restricted) return failure("Directory context unavailable. Reconnect to the relay.");
      const initial = await post("initialize", { protocolVersion: protocols[0], capabilities: {},
        clientInfo: { name: "ssmcp-relay", version: "0.20.2" } }, 1);
      const opened = await read(initial, 1);
      const id = initial.headers.get(sessionHeader);
      if (!id || id.length > 1024 || !protocols.includes(opened.protocolVersion)) throw Error("invalid publisher session");
      link = { name, session, qualified, id };
      const ready = await post("notifications/initialized");
      await ready.body?.cancel();
      if (!ready.ok) throw Error("device not ready");
      state.links = state.links.filter(l => l.name !== name || l.qualified !== qualified);
      state.links.push(link);
    }
    const response = await post("tools/call", { name: "shell", arguments: { command } }, 2);
    if (response.status === 404) state.links = state.links.filter(l => l !== link);
    const result = await read(response, 2);
    if (!qualified && !result.isError && /^(?:resume\s+\S+\s+)?chroot(?:\s|$)/.test(command.trim())) state.restricted = true;
    return result;
  }
}
