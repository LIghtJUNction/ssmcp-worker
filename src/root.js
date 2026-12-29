import { agentIdField, mailboxHelp, Mailboxes } from "./mailboxes.js";
import { ToolRegistry } from "./tools.js";
import { terminalResult } from "./terminal.js";
import { AgentFiles, instructions } from "./agents.js";
import { Federation } from "./federation.js";
import { json, nonce, now, readLimited } from "./auth.js";
import { receiveTool } from "./transfers.js";
import { icon } from "./brand.js";

const sessionHeader = "mcp-session-id";
const protocolHeader = "mcp-protocol-version";
export const modern = "2026-07-28";
const mcp = "io.modelcontextprotocol/";
// Publisher sessions and legacy clients still negotiate via initialize.
const protocols = ["2025-11-25", "2025-06-18", "2025-03-26"];
const supported = [modern, ...protocols];
const serverInfo = { name: "ssmcpd", version: "0.27.0" };
const brandedServerInfo = { ...serverInfo, title: "SSMCP Worker Relay",
  description: "Secure Sharing MCP: access explicitly authorized mounted resources through the Worker relay.",
  websiteUrl: "https://github.com/LIghtJUNction/ssmcp-worker", icons: [icon] };
const capabilities = { tools: {} };
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const empty = status => new Response(null, { status });
const output = data => ({ structuredContent: data, content: [{ type: "text", text: JSON.stringify(data) }] });
const failure = text => ({ isError: true, content: [{ type: "text", text }] });
const list = peers => [...new Set(peers.map(p => p.name))].sort();

function shellState(devices) {
  const names = list(devices);
  const primary = names.includes("default") ? "default" : names[0];
  return { links: [], primary, tunnel: devices.find(p => p.name === primary)?.session };
}

function closeLinks(links, send) {
  return Promise.allSettled(links.map(async link => {
    const response = await send(link, null, link.id, "DELETE", link.protocolVersion ?? protocols[0]);
    await response.body?.cancel();
  }));
}

function matchesName(value, name) {
  if (typeof name !== "string" || value === null || /[^\x20-\x7e\t]/.test(value)) return false;
  if (!value.startsWith("=?base64?") || !value.endsWith("?=")) return value === name;
  try {
    const encoded = value.slice(9, -2);
    const binary = atob(encoded);
    if (btoa(binary) !== encoded) return false;
    const bytes = Uint8Array.from(binary, c => c.charCodeAt(0));
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes) === name;
  } catch { return false; }
}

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

  constructor(sql, module, env = {}, transfers = null) {
    // Malformed optional guides must not interrupt OAuth, sessions, or mounted tools.
    try {
      this.guides = new AgentFiles(env, sql);
    } catch {
      this.guides = new AgentFiles({ SSMCP_AGENTS_TEXT: "Relay guide settings are invalid. Contact the relay owner.\n" }, sql);
    }
    this.sql = sql;
    this.module = module;
    this.mailboxes = new Mailboxes(sql);
    this.transfers = transfers;
    this.federation = new Federation(sql, env);
    this.tool = program(module)({ tool: true });
    this.tool.description = instructions + " " + this.tool.description;
    if (transfers) {
      this.tool.inputSchema.properties.file = receiveTool.inputSchema.properties.file;
      this.tool._meta = { ...this.tool._meta, "openai/fileParams": ["file"] };
      this.tool.description += "\nCopy between devices with transfer SOURCE DESTINATION or transfer JSON. Receive a selected file with receive_file JSON and the separate file input. Inspect jobs with transfer status/list/resume/cancel. File transfers require the account root.";
    }
    if (this.federation.config) this.tool.description += "\nUse ls /_shared for trusted relays. Access grants with /_shared/RELAY/NAME or /_users/OWNER@RELAY/~DEVICE/PATH. Only explicitly granted files support write or fixed exec without arguments.";
    const withAgent = tool => ({
      ...tool,
      description: tool.name === "shell" ? tool.description + "\n" + mailboxHelp : tool.description,
      inputSchema: { ...tool.inputSchema, properties: { ...tool.inputSchema.properties, agent_id: agentIdField } },
    });
    const shellAccountTool = withAgent(this.tool);
    const receiveAccountTool = withAgent(receiveTool);
    this.accountTools = [shellAccountTool, receiveAccountTool];
    this.toolRegistry = new ToolRegistry(
      env,
      {
        shell: shellAccountTool,
        receive_file: receiveAccountTool,
      },
      id => id !== "receive_file" || Boolean(this.transfers),
    );
    sql.exec("CREATE TABLE IF NOT EXISTS root_sessions (id TEXT PRIMARY KEY, epoch TEXT, expires INTEGER, state TEXT)");
  }

  tools(restricted = false) {
    return this.toolRegistry.list(restricted);
  }

  async handle(request, epoch, peers, send, audience = epoch, files) {
    const id = request.headers.get(sessionHeader);
    const version = request.headers.get(protocolHeader);
    if (request.method !== "POST" && (version === modern || request.method !== "DELETE")) {
      return new Response(null, { status: 405, headers: { Allow: version === modern ? "POST" : "POST, DELETE" } });
    }
    let rpc;
    if (request.method === "POST") {
      if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json")) return empty(415);
      const bytes = await readLimited(request, 1024 * 1024);
      if (!bytes) return empty(413);
      try { rpc = JSON.parse(decoder.decode(bytes)); } catch { return empty(400); }
      if (rpc?.jsonrpc !== "2.0" || typeof rpc.method !== "string" ||
          ("id" in rpc && typeof rpc.id !== "string" && !Number.isSafeInteger(rpc.id))) return empty(400);
      const meta = rpc.params?._meta;
      if (version === modern || rpc.method === "server/discover" ||
          meta?.[mcp + "protocolVersion"] !== undefined || meta?.[mcp + "clientCapabilities"] !== undefined) {
        return this.stateless(request.headers, rpc, peers, send, audience, new URL(request.url).origin, files, epoch);
      }
    }
    if (version && !protocols.includes(version)) return empty(400);
    this.sql.exec("DELETE FROM root_sessions WHERE expires<=?", now());
    if (rpc?.method === "initialize") {
      if (id !== null || !("id" in rpc) || typeof rpc.params?.protocolVersion !== "string") return empty(400);
      if (this.sql.exec("SELECT COUNT(*) AS n FROM root_sessions").one().n >= 1024) return empty(503);
      const protocolVersion = protocols.includes(rpc.params.protocolVersion) ? rpc.params.protocolVersion : protocols[0];
      const key = "ssmcp-" + nonce();
      const state = { ...shellState(peers()), ready: false };
      this.sql.exec("INSERT INTO root_sessions VALUES (?,?,?,?)", key, epoch, now()+3600, JSON.stringify(state));
      const reply = json({ jsonrpc: "2.0", id: rpc.id, result: { protocolVersion, capabilities, serverInfo: protocolVersion === protocols[0] ? brandedServerInfo : serverInfo, instructions } });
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
        this.mailboxes.close(epoch, files?.owner, id);
        await closeLinks(state.links, send);
        return empty(200);
      }
      let response;
      if (rpc.method === "notifications/initialized" && !("id" in rpc)) {
        state.ready = true;
        response = empty(202);
      } else if (!("id" in rpc)) return empty(202);
      else if (rpc.method === "ping") response = json({ jsonrpc: "2.0", id: rpc.id, result: {} });
      else if (!state.ready) return empty(400);
      else if (rpc.method === "tools/list") response = json({ jsonrpc: "2.0", id: rpc.id, result: { tools: this.tools(state.restricted) } });
      else if (rpc.method === "tools/call" && this.toolRegistry.isAllowed(rpc.params?.name)) {
        const result = await this.invoke(state, rpc.params, peers, send, audience, new URL(request.url).origin, files, epoch, id);
        response = json({ jsonrpc: "2.0", id: rpc.id, result });
      } else return json({ jsonrpc: "2.0", id: rpc.id, error: { code: -32601, message: "Only the filesystem shell is exposed" } });
      this.sql.exec("UPDATE root_sessions SET state=?,expires=? WHERE id=?", JSON.stringify(state), now()+3600, id);
      return response;
    } finally {
      gate.resolve();
      if (this.queues.get(id) === gate.promise) this.queues.delete(id);
    }
  }

  async stateless(headers, { id, method, params }, peers, send, audience, origin, files, epoch) {
    if (id === undefined) return empty(202);
    const error = (code, message, data) => json({ jsonrpc: "2.0", id, error: { code, message, data } },
      code === -32601 ? 404 : 400);
    const requested = params?._meta?.[mcp + "protocolVersion"];
    const caps = params?._meta?.[mcp + "clientCapabilities"];
    if (typeof requested !== "string" || !caps || typeof caps !== "object" || Array.isArray(caps)) {
      return error(-32602, "Expected protocolVersion and clientCapabilities in params._meta");
    }
    const named = ["tools/call", "prompts/get", "resources/read"].includes(method);
    const name = method === "resources/read" ? params.uri : params.name;
    if (headers.get(protocolHeader) !== requested || headers.get("mcp-method") !== method ||
        (named ? !matchesName(headers.get("mcp-name"), name) : headers.has("mcp-name"))) {
      return error(-32020, "Missing or mismatched MCP request headers");
    }
    if (requested !== modern) return error(-32022, "Unsupported protocol version", { requested, supported });

    const complete = result => json({ jsonrpc: "2.0", id, result: { ...result, resultType: "complete",
      _meta: { ...result._meta, [mcp + "serverInfo"]: ["server/discover", "tools/list"].includes(method) ? brandedServerInfo : serverInfo } } });
    const cache = { ttlMs: 0, cacheScope: "private" };
    if (method === "server/discover") return complete({ supportedVersions: supported, capabilities, instructions, ...cache });
    if (method === "tools/list") return complete({ tools: this.tools(), ...cache });
    if (method !== "tools/call") return error(-32601, "Method not found");
    if (!this.toolRegistry.isAllowed(name)) return error(-32602, "Unknown tool");

    // A single program can use cd/chroot across stages. No publisher session
    // survives the request, even if initialization fails or a link is evicted.
    const state = { ...shellState(peers()), opened: [] };
    try {
      return complete(await this.invoke(state, params, peers, send, audience, origin, files, epoch));
    } finally {
      await closeLinks(state.opened, send);
    }
  }

  async invoke(state, params, peers, send, audience, origin, files, epoch, session) {
    const toolId = this.toolRegistry.resolve(params.name);
    if (!toolId) return failure("Unknown tool");
    if (this.toolRegistry.isRootOnly(toolId) && state.restricted) {
      return failure(`${params.name} requires the authenticated account root MCP endpoint`);
    }
    return this.mailboxes.run(epoch, files?.owner, session, state, params, async () => {
      if (toolId === "receive_file") {
        return this.transfers.receive(params.arguments, { ...files, restricted: !!state.restricted });
      }
      return terminalResult(params, await this.shell(state, params.arguments, peers, send, audience, origin, files));
    });
  }

  async shell(state, args, peers, send, audience, origin, files) {
    if (args?.file !== undefined && args?.interpreter !== undefined) return failure("A file input requires a direct receive_file command");
    if (this.transfers && args?.interpreter === undefined) {
      const result = await this.transfers.command(args?.command, { ...files, restricted: !!state.restricted }, args?.file);
      if (result !== null) return result;
    }
    const next = program(this.module);
    let action = next({ args, names: list(peers()), restricted: !!state.restricted });
    while (!action.result) {
      const { host, command, root } = action;
      let result;
      const name = host ?? state.primary;
      const peer = peers().find(p => p.name === name && (host || p.session === state.tunnel));
      const limited = state.restricted || state.links.some(link => link.restricted && link.name === name &&
        link.session === peer?.session && link.qualified === !!host);
      const mounted = cmd => this.call(state, peer, cmd, !!host, send);
      try {
        if (host && !peer) result = failure("Device is offline or unavailable. Use ls /_users/me.");
        if (!host && !limited) result = await this.federation.shell(command, origin);
        if (!result && !limited) result = await this.guides.handle(command, host, mounted, audience);
        if (!result) {
          if (!host && command.trim() === "help" && !limited) {
            result = { content: [{ type: "text", text: this.accountTools[0].description }] };
          } else if (!peer && root && !limited) result = output({ path: "/", kind: "directory", mode: "0555", entries: [] });
          else if (!peer) result = failure("Device is offline or unavailable. Use ls /_users/me.");
          else result = await mounted(command);
          if (!limited && (root || (host && /^ls(?:\s|$)/.test(command)))) {
            result = this.guides.decorate(result, host, audience, this.federation.active(origin));
          }
        }
      } catch (error) {
        const message = typeof error?.message === "string" ? error.message : "";
        const detail = /^(?:publisher HTTP \d{3}|invalid device reply|unexpected device result|invalid publisher session|device not ready)$/.test(message)
          ? ` (${message})`
          : "";
        result = failure(`Device connection unavailable${detail}. Check ls /_users/me before retrying.`);
      }
      action = next({ result, names: list(peers()) });
    }
    return action.result;
  }

  async call(state, peer, command, qualified, send) {
    // Keep the primary shell and each explicitly selected device in separate sessions.
    const { name, session } = peer;
    let link = state.links.find(l => l.name === name && l.qualified === qualified && l.session === session);
    const post = (method, params, id) => send(peer, { jsonrpc: "2.0", id, method, params },
      link?.id, "POST", link?.protocolVersion ?? protocols[0]);
    const read = async (response, id) => {
      if (!response.ok) { await response.body?.cancel(); throw Error("publisher HTTP " + response.status); }
      const data = await readLimited(response, 8 * 1024 * 1024);
      const message = data && JSON.parse(decoder.decode(data));
      if (message?.id !== id || !message.result) throw Error("invalid device reply");
      return message.result;
    };
    // Sessionful clients and programs that change scope need the same shell
    // across stages. Plain modern calls only need one publisher exchange.
    if (state.opened && peer.stateless && !link && !state.restricted && !/^(?:cd|chroot|resume)(?:\s|$)/.test(command.trim())) {
      const _meta = { [mcp + "protocolVersion"]: modern, [mcp + "clientCapabilities"]: {},
        [mcp + "clientInfo"]: { name: "ssmcp-relay", version: serverInfo.version } };
      const rpc = { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "shell", arguments: { command }, _meta } };
      const result = await read(await send(peer, rpc, undefined, "POST", modern), rpc.id);
      if (result.resultType !== "complete") throw Error("unexpected device result");
      delete result.resultType;
      if (result._meta && typeof result._meta === "object") {
        delete result._meta[mcp + "serverInfo"];
        if (!Object.keys(result._meta).length) delete result._meta;
      }
      return result;
    }
    if (!link) {
      if (state.restricted) return failure("Directory context unavailable. Reconnect to the relay.");
      const initial = await post("initialize", { protocolVersion: protocols[0], capabilities: {},
        clientInfo: { name: "ssmcp-relay", version: serverInfo.version } }, 1);
      const id = initial.headers.get(sessionHeader);
      if (initial.ok && id && id.length <= 1024) {
        link = { name, session, qualified, id };
        state.opened?.push(link);
      }
      const opened = await read(initial, 1);
      if (!link || !protocols.includes(opened.protocolVersion)) throw Error("invalid publisher session");
      link.protocolVersion = opened.protocolVersion;
      const ready = await post("notifications/initialized");
      await ready.body?.cancel();
      if (!ready.ok) throw Error("device not ready");
      state.links = state.links.filter(l => l.name !== name || l.qualified !== qualified);
      state.links.push(link);
    }
    const response = await post("tools/call", { name: "shell", arguments: { command } }, 2);
    if (response.status === 404) state.links = state.links.filter(l => l !== link);
    const result = await read(response, 2);
    if (!result.isError && /^(?:resume\s+\S+\s+)?chroot(?:\s|$)/.test(command.trim())) {
      if (qualified) link.restricted = true;
      else state.restricted = true;
    }
    return result;
  }
}
