import { Buffer } from "node:buffer";
import { HTTPParser } from "http-parser-js";

export const FRAME_SIZE = 16 * 1024;
const transferPath = /^\/_\/transfer\/[a-f0-9]{32}$/;
const REQUEST_HEADERS = ["accept", "content-type", "last-event-id", "mcp-protocol-version", "mcp-method", "mcp-name", "upload-offset"];
const RESPONSE_HEADERS = new Set(["allow", "content-encoding", "content-type", "mcp-protocol-version", "mcp-session-id", "retry-after", "x-ssmcp-export",
  "upload-offset", "upload-length", "upload-complete", "ssmcp-transfer-status", "etag"]);
const encoder = new TextEncoder();

export function requestBytes(request, path, body, session) {
  const headers = new Headers();
  for (const name of REQUEST_HEADERS) {
    const value = request.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  // Public MCP requests cannot select a transfer endpoint or inject a range.
  if (request.method === "GET" && transferPath.test(path) && request.headers.has("range")) {
    headers.set("range", request.headers.get("range"));
  }
  // Session identity comes only from the relay mapping.
  if (session) headers.set("mcp-session-id", session);
  if (request.headers.has("Origin")) headers.set("Origin", "http://ssmcp.internal");
  headers.set("Host", "ssmcp.internal");
  headers.set("Connection", "close");
  headers.set("Content-Length", String(body.byteLength));
  const head = encoder.encode(request.method + " " + path + " HTTP/1.1\r\n" +
    Array.from(headers, ([name, value]) => name + ": " + value + "\r\n").join("") + "\r\n");
  return [head, body];
}

// Only the built-in filesystem has known read and session semantics.
// Never replay a script, pipeline, modification, or unknown MCP call.
export function retryable(method, path, body) {
  if (path !== "/" && path !== "/_/fs") return false;
  if (method === "DELETE") return true;
  if (method !== "POST" || body.length > 4096) return false;
  let rpc;
  try { rpc = JSON.parse(new TextDecoder().decode(body)); } catch { return false; }
  if (["initialize", "server/discover", "tools/list", "ping", "notifications/initialized"].includes(rpc?.method)) return true;
  const args = rpc?.params?.arguments;
  return rpc?.method === "tools/call" && rpc.params?.name === "shell" && typeof args?.command === "string" &&
    Object.keys(args).length === 1 && /^(?:help|pwd|(?:ls|stat)(?: +\/[a-zA-Z0-9_.$!~/-]*)?)$/.test(args.command);
}

// Only an authenticated publisher can offer compression. Each file exchange
// gets an independent instance of the same block codec as the native relay.
export function transferCodec(module, offered, method, path, compression = "auto") {
  if (compression !== "auto" || !offered || !["GET", "PUT"].includes(method) || !transferPath.test(path)) return null;
  const { buffer, memory, transfer_block } = new WebAssembly.Instance(module).exports;
  return (bytes, encode) => {
    const ptr = buffer(bytes.byteLength);
    new Uint8Array(memory.buffer, ptr, bytes.byteLength).set(bytes);
    const length = transfer_block(encode);
    if (!length) throw new Error("invalid transfer block");
    const start = buffer(length);
    return new Uint8Array(memory.buffer, start, length).slice();
  };
}

function countFrame(leg, frame, bytes) {
  if (!leg) return;
  leg.payload_bytes += frame.byteLength;
  leg.uncompressed_bytes += bytes.byteLength;
  if (frame.byteLength < bytes.byteLength) leg.compressed_blocks++;
}

export class Exchange {
  constructor(socket, request, ended, codec = null) {
    this.codec = codec;
    this.socket = socket;
    this.ended = ended;
    this.request = request;
    this.response = Promise.withResolvers();
    this.parser = new HTTPParser(HTTPParser.RESPONSE);
    this.parser.maxHeaderSize = 32 * 1024;
    this.parser[HTTPParser.kOnHeadersComplete] = ({ statusCode, headers }) => {
      if (statusCode < 200 || statusCode > 599 || this.headersReceived) throw new Error("invalid upstream status");
      this.headersReceived = true;
      const output = new Headers({
        "Cache-Control": "no-store",
        "Content-Security-Policy": "sandbox",
        "X-Content-Type-Options": "nosniff",
      });
      for (let i = 0; i < headers.length; i += 2) {
        const name = headers[i].toLowerCase();
        if (RESPONSE_HEADERS.has(name) || (this.source && ["content-length", "content-range"].includes(name))) {
          output.append(name, headers[i + 1]);
        }
      }
      const noBody = request.method === "HEAD" || [204, 205, 304].includes(statusCode);
      if (noBody) this.response.resolve({ status: statusCode, headers: output, body: null });
      else {
        const stream = new ReadableStream({
          start: (controller) => { this.controller = controller; },
          cancel: () => this.end(),
        }, new ByteLengthQueuingStrategy({ highWaterMark: 1024 * 1024 }));
        this.response.resolve({ status: statusCode, headers: output, body: stream });
      }
      return noBody;
    };
    this.parser[HTTPParser.kOnBody] = (chunk) => {
      if (this.done) return;
      if (this.controller.desiredSize < chunk.byteLength) throw new Error("upstream response exceeded queue limit");
      this.controller.enqueue(Uint8Array.from(chunk));
    };
    this.parser[HTTPParser.kOnMessageComplete] = () => this.end();
    this.abort = () => this.fail(502, "client disconnected");
    this.timer = setTimeout(() => this.fail(504, "publisher response timed out"), 30_000);
    request.signal.addEventListener("abort", this.abort, { once: true });
  }

  send(chunks, leg) {
    if (this.request.method === "GET") this.source = leg;
    const destination = this.request.method === "PUT" ? leg : undefined;
    try {
      this.socket.send(this.codec ? "ssmcp-connect-lz4-v1" : "ssmcp-connect-v1");
      this.sent = true;
      const size = this.codec ? FRAME_SIZE - 1 : FRAME_SIZE;
      for (const chunk of chunks) {
        for (let i = 0; i < chunk.length; i += size) {
          const bytes = chunk.subarray(i, i + size);
          const frame = this.codec ? this.codec(bytes, true) : bytes;
          this.socket.send(frame);
          countFrame(destination, frame, bytes);
        }
      }
      // A GET is complete at Content-Length: 0. Keep the publisher's
      // read half open until the whole response has crossed the edge.
      // Otherwise a fast publisher can close TCP with frames still in flight.
      if (!this.source) this.socket.send(new Uint8Array());
    } catch {
      this.fail(502, "publisher disconnected");
    }
    return this.response.promise;
  }

  receive(message) {
    if (this.done) return;
    try {
      if (typeof message === "string" || message.byteLength > FRAME_SIZE) throw new Error("invalid upstream frame");
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.fail(504, "publisher stopped sending data"), 60_000);
      const bytes = this.codec && message.byteLength ? this.codec(new Uint8Array(message), false) : message;
      countFrame(this.source, message, bytes);
      const result = bytes.byteLength ? this.parser.execute(Buffer.from(bytes)) : this.parser.finish();
      if (result instanceof Error || (!message.byteLength && !this.done)) throw new Error("incomplete HTTP response");
    } catch {
      this.fail(502, "invalid publisher response");
    }
  }

  end(error) {
    if (this.done) return;
    this.done = true;
    clearTimeout(this.timer);
    this.request.signal.removeEventListener("abort", this.abort);
    this.ended();
    if (this.controller) {
      if (error) this.controller.error(error);
      else this.controller.close();
    }
    try { this.socket.close(error ? 1011 : 1000); } catch { /* already closed */ }
  }

  fail(status, message) {
    this.response.resolve({ status, headers: { "Cache-Control": "no-store" }, body: message + "\n" });
    this.end(new Error(message));
  }
}

export function evictStaleIdlePeers(peers, sameName, maxPerPublisher = 32) {
  if (sameName.length < maxPerPublisher) return { peers, sameName, evicted: [] };
  const need = sameName.length - maxPerPublisher + 1;
  const evicted = sameName
    .filter((peer) => !peer.busy)
    .sort((a, b) => (a.connectedAt ?? 0) - (b.connectedAt ?? 0))
    .slice(0, need);
  if (!evicted.length) return { peers, sameName, evicted };
  const removed = new Set();
  for (const peer of evicted) {
    removed.add(peer.ws);
    try { peer.ws.close(1001, "stale"); } catch { /* already closed */ }
  }
  return {
    peers: peers.filter((peer) => !removed.has(peer.ws)),
    sameName: sameName.filter((peer) => !removed.has(peer.ws)),
    evicted,
  };
}

export function selectNewestIdlePeer(peers, name, session) {
  let chosen;
  for (const peer of peers) {
    if (peer.name !== name || peer.busy || (session && peer.session !== session)) continue;
    if (!chosen || (peer.connectedAt ?? 0) >= (chosen.connectedAt ?? 0)) chosen = peer;
  }
  return chosen;
}
