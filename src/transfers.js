import { createHash } from "node:crypto";
import { namePattern, now, readLimited } from "./auth.js";

export const MAX_FILE_SIZE = 8 * 1024 * 1024 * 1024;
export const BLOCK_SIZE = 1024 * 1024;
const LAN_SEGMENT = 8 * 1024 * 1024;
const MIN_BLOCK_SIZE = 128 * 1024;
const emptyLeg = () => ({ payload_bytes: 0, uncompressed_bytes: 0, compressed_blocks: 0 });
const TTL = 900;
const DEFAULT_INLINE_WAIT_MS = 3000;
const endpoint = "/_/transfer";
const empty = new Uint8Array();
const encoder = new TextEncoder();
const hex = /^[a-f0-9]{64}$/;
const idPattern = /^[a-f0-9]{32}$/;
const active = new Set(["preparing", "downloading", "running", "cancelling"]);
const terminal = new Set(["complete", "failed", "cancelled", "expired"]);
const fail = message => ({ isError: true, content: [{ type: "text", text: message }] });
const output = data => ({ structuredContent: data, content: [{ type: "text", text: JSON.stringify(data) }] });
const sha = value => createHash("sha256").update(value).digest("hex");

export const receiveTool = {
  name: "receive_file",
  description: "Receive a selected ChatGPT file into an authorized native device mount. Follow the client's file input type. The client expands an existing local file or selected file into a temporary HTTPS reference. Raw MCP callers supply the actual expanded object. Returns a background job; use shell transfer status/list/resume/cancel. Never invent a download URL.",
  _meta: { "openai/fileParams": ["file"] },
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  inputSchema: {
    type: "object", additionalProperties: false,
    properties: {
      file: { type: "object", additionalProperties: false, required: ["download_url", "file_id"],
        properties: { download_url: { type: "string" }, file_id: { type: "string" },
          mime_type: { type: "string" }, file_name: { type: "string" } } },
      destination: { type: "string", description: "Explicit native file path /_users/me/DEVICE/MOUNT/filename." },
      expected_size: { type: "integer", minimum: 0, maximum: MAX_FILE_SIZE },
      expected_sha256: { type: "string", pattern: "^[0-9a-fA-F]{64}$" },
      overwrite: { type: "boolean", default: false },
    }, required: ["file", "destination"],
  },
};

class TransferError extends Error {
  constructor(message, retry = false) { super(message); this.retry = retry; }
}
class PermissionError extends TransferError {}
class BusyError extends TransferError {}
const broken = (message, retry = false) => { throw new TransferError(message, retry); };
const object = v => v && typeof v === "object" && !Array.isArray(v);
const whole = value => Number.isSafeInteger(value) && value >= 0 && value <= MAX_FILE_SIZE;
const numberHeader = (headers, name) => {
  const value = headers.get(name);
  if (value === null || !/^\d+$/.test(value) || !whole(Number(value))) broken("Invalid publisher transfer metadata");
  return Number(value);
};

function publicAddress(host) {
  if (host.startsWith("[")) {
    const parts = host.slice(1, -1).split(":");
    const a = parseInt(parts[0], 16), b = parseInt(parts[1] || "0", 16);
    return (a & 0xe000) === 0x2000 && !(a === 0x2001 && b < 0x200) &&
      !(a === 0x2001 && b === 0xdb8) && a !== 0x2002 && !(a === 0x3fff && (b & 0xf000) === 0);
  }
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    const [a, b, c] = host.split(".").map(Number);
    return a > 0 && a < 224 && a !== 10 && a !== 127 && !(a === 169 && b === 254) &&
      !(a === 172 && b >= 16 && b <= 31) && !(a === 192 && b === 168) &&
      !(a === 100 && b >= 64 && b <= 127) && !(a === 192 && b === 0 && (c === 0 || c === 2)) &&
      !(a === 192 && b === 88 && c === 99) && !(a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) &&
      !(a === 203 && b === 0 && c === 113);
  }
  return host.includes(".") && !/(^|\.)(localhost|local|internal|lan|home|invalid)\.?$/i.test(host);
}

export function sourceURL(raw) {
  if (typeof raw !== "string" || raw.length > 16384 || /[\x00-\x20\x7f]/.test(raw)) broken("Invalid file download URL");
  let url;
  try { url = new URL(raw); } catch { broken("Invalid file download URL"); }
  if (url.protocol !== "https:" || url.port || url.username || url.password || raw.includes("#") || !publicAddress(url.hostname)) {
    broken("File source must be a public HTTPS URL on port 443 without credentials or fragment");
  }
  return url.href;
}

function nativePath(destination) {
  if (typeof destination !== "string" || encoder.encode(destination).length > 4096 || /[\\\x00-\x1f\x7f]/.test(destination)) broken("Invalid native file path");
  const parts = destination.split("/");
  if (parts.length < 6 || parts[0] || parts[1] !== "_users" || !namePattern.test(parts[2]) ||
      !namePattern.test(parts[3]) || parts.slice(4).some(p => !p || p === "." || p === "..")) {
    broken("Path must be an explicit file in /_users/OWNER/DEVICE/MOUNT/FILE");
  }
  return { device: parts[3], path: "/" + parts.slice(4).join("/") };
}

function privateEndpoint(value) {
  if (typeof value !== "string" || !/^\d{1,3}(?:\.\d{1,3}){3}:\d{1,5}$/.test(value)) return false;
  const [a, b, c, d, port] = value.split(/[.:]/).map(Number);
  return Math.max(a, b, c, d) < 256 && port > 0 && port <= 65535 &&
    (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168));
}

function copyInput(command) {
  let value;
  if (command.startsWith("{")) {
    try { value = JSON.parse(command); } catch { broken("Invalid transfer JSON"); }
  } else {
    const parts = command.split(/\s+/);
    if (parts.length !== 2) broken("Use transfer SOURCE DESTINATION or transfer JSON");
    value = { source: parts[0], destination: parts[1] };
  }
  if (!object(value) || Object.keys(value).some(k => !["source", "destination", "overwrite"].includes(k)) ||
      ("overwrite" in value && typeof value.overwrite !== "boolean")) broken("Invalid transfer arguments");
  const { source, destination, overwrite = false } = value;
  if (source === destination) broken("Source and destination must be different files");
  return { source, destination, overwrite, ...nativePath(destination), origin: nativePath(source) };
}

function input(value) {
  if (!object(value) || !object(value.file) || typeof value.file.download_url !== "string" || typeof value.file.file_id !== "string") {
    broken("File input was not expanded by the client. Select an existing file through the client's file input. Raw MCP calls require a platform-provided object with download_url and file_id.");
  }
  if (Object.keys(value).some(k => !["file", "destination", "expected_size", "expected_sha256", "overwrite"].includes(k)) ||
      Object.keys(value.file).some(k => !["download_url", "file_id", "mime_type", "file_name"].includes(k)) ||
      ["mime_type", "file_name"].some(k => k in value.file && typeof value.file[k] !== "string") || value.file.file_id.length > 4096 ||
      ("overwrite" in value && typeof value.overwrite !== "boolean")) broken("Invalid receive_file arguments");
  const { destination, expected_size, expected_sha256 } = value;
  if ((expected_size !== undefined && !whole(expected_size)) ||
      (expected_sha256 !== undefined && (typeof expected_sha256 !== "string" || !hex.test(expected_sha256.toLowerCase())))) {
    broken("Invalid expected_size or expected_sha256");
  }
  return { destination, ...nativePath(destination), overwrite: value.overwrite ?? false,
    url: sourceURL(value.file.download_url), source: "file:sha256:" + sha(value.file.file_id),
    expected_size: expected_size ?? null, expected_sha256: expected_sha256?.toLowerCase() ?? null };
}

// The URL stays in the private, expiring job row and never crosses the device tunnel.
// Cloudflare's global fetch uses public network routing. Do not use a service binding.
async function publicFetch(url, signal) {
  try {
    // Workerd's redirect="error" requires an additional compatibility flag.
    // Manual mode exposes redirects so consume() rejects every non-200 reply.
    return await fetch(sourceURL(url), { redirect: "manual", signal, cache: "no-store",
      headers: { "Accept-Encoding": "identity" } });
  } catch { broken("File source HTTPS fetch failed", true); }
}

// A malformed transfer binding must not disrupt shell sessions or prevent
// looking up and cancelling an existing transfer.
export function transferConfig(config = {}) {
  if (!object(config) || Object.keys(config).some(k => !["compression", "adaptive_segments", "segment_kib"].includes(k))) return null;
  const { compression = "auto", adaptive_segments = true, segment_kib = BLOCK_SIZE / 1024 } = config;
  if (!["auto", "off"].includes(compression) || typeof adaptive_segments !== "boolean" ||
      !Number.isInteger(segment_kib) || segment_kib < MIN_BLOCK_SIZE / 1024 || segment_kib > BLOCK_SIZE / 1024) return null;
  return { compression, adaptive_segments, segment_bytes: segment_kib * 1024 };
}

export class Transfers {
  running = new Map();

  constructor(sql, { config, fetchSource = publicFetch, clock = now, millis = () => performance.now(), inlineWaitMs = DEFAULT_INLINE_WAIT_MS } = {}) {
    this.config = transferConfig(config);
    this.millis = millis;
    this.inlineWaitMs = inlineWaitMs;
    this.sql = sql;
    this.fetchSource = fetchSource;
    this.clock = clock;
    sql.exec("CREATE TABLE IF NOT EXISTS file_jobs (id TEXT PRIMARY KEY, owner TEXT NOT NULL, expires INTEGER NOT NULL, data TEXT NOT NULL)");
    this.reap();
    for (const { data } of sql.exec("SELECT data FROM file_jobs").toArray()) {
      const job = JSON.parse(data);
      if (active.has(job.status)) {
        job.status = "paused";
        job.error = "Receiver restarted; use transfer resume to confirm the device offset and continue";
        this.save(job);
      }
    }
  }

  reap() { this.sql.exec("DELETE FROM file_jobs WHERE expires<=?", this.clock()); }
  save(job) {
    if (terminal.has(job.status)) delete job.url;
    this.sql.exec("INSERT OR REPLACE INTO file_jobs VALUES (?,?,?,?)", job.id, job.owner, job.expires, JSON.stringify(job));
  }
  view(job) {
    return { id: job.id, kind: job.origin ? "device_transfer" : "receive_file", source: job.source, destination: job.destination, status: job.status,
      size: job.size, sha256: job.sha256, offset: job.offset, overwrite: job.overwrite,
      received_bytes: job.received, transferred_bytes: job.offset, source_verified: job.verified,
      ...(job.origin && { lan_bytes: job.lanBytes,
        transport: !job.lanBytes ? "relay" : job.offset === job.lanBytes ? "lan" : "mixed" }),
      wire: job.wire ? { source: { ...(job.origin?.wire ?? emptyLeg()) }, destination: { ...job.wire } } : null,
      segment_bytes: job.lan ? LAN_SEGMENT : job.segment ?? BLOCK_SIZE,
      expires_in: Math.max(0, job.expires - this.clock()), error: job.error };
  }
  get(id, owner) {
    this.reap();
    const row = this.sql.exec("SELECT data FROM file_jobs WHERE id=? AND owner=?", id, owner).toArray()[0];
    if (!row) broken("Transfer unavailable or expired");
    return JSON.parse(row.data);
  }

  async receive(args, ctx) { return this.create(args, ctx, false); }

  async create(args, ctx, copy) {
    try {
      if (!ctx?.owner || ctx.restricted) broken("receive_file requires the authenticated account root MCP endpoint");
      if (!this.config) broken("Invalid SSMCP_TRANSFER configuration");
      const spec = copy ? copyInput(args) : input(args);
      this.reap();
      if (this.running.size) broken("A file receive job is active; finish or cancel it first");
      if (this.sql.exec("SELECT COUNT(*) AS n FROM file_jobs").one().n >= 64) broken("Transfer receipt capacity reached; allow old receipts to expire");
      const peers = ctx.peers();
      const peer = peers.find(p => p.name === spec.device);
      if (!peer) broken("Destination device is offline or unavailable");
      if (copy) {
        const source = peers.find(p => p.name === spec.origin.device);
        if (!source) broken("Source device is offline or unavailable");
        Object.assign(spec.origin, { session: source.session, wire: emptyLeg() });
        spec.lanBytes = 0;
      }
      const job = { ...spec, id: crypto.randomUUID().replaceAll("-", ""), owner: ctx.owner, session: peer.session,
        expires: this.clock() + TTL, status: "preparing", size: spec.expected_size ?? null, sha256: spec.expected_sha256 ?? null,
        offset: 0, received: 0, verified: false, error: null, upload: null,
        segment: this.config.segment_bytes, wire: emptyLeg() };
      this.save(job);
      const run = this.start(job, ctx);
      await this.waitInline(run);
      return output(this.view(job));
    } catch (error) { return fail(error instanceof TransferError ? error.message : "Could not create file receive job"); }
  }

  async command(command, ctx, file) {
    if (typeof command !== "string") return file === undefined ? null : fail("A file input requires a receive_file JSON command");
    const match = /^\s*(receive_file|transfer)(?:\s+([\s\S]*))?$/.exec(command);
    if (!match) return file === undefined ? null : fail("A file input requires a receive_file JSON command");
    if (!ctx?.owner || ctx.restricted) return fail("File transfers require the authenticated account root MCP endpoint");
    if (match[1] === "receive_file") {
      let args;
      try { args = JSON.parse(match[2] ?? ""); } catch { return fail("receive_file requires a JSON object with file and destination"); }
      if (file !== undefined) {
        if (!object(args) || "file" in args) return fail("Supply the file input once");
        args.file = file;
      }
      return this.receive(args, ctx);
    }
    if (file !== undefined) return fail("A file input requires a receive_file JSON command");
    try {
      const input = (match[2] ?? "").trim();
      if (input.startsWith("/") || input.startsWith("{")) return this.create(input, ctx, true);
      const args = input.split(/\s+/);
      if (args[0] === "list" && args.length === 1) {
        this.reap();
        return output({ transfers: this.sql.exec("SELECT data FROM file_jobs WHERE owner=?", ctx.owner).toArray().map(r => this.view(JSON.parse(r.data))) });
      }
      if (args.length !== 2 || !["status", "resume", "cancel"].includes(args[0]) || !idPattern.test(args[1])) {
        broken("Use transfer SOURCE DESTINATION, transfer list or transfer status/resume/cancel ID");
      }
      const job = this.get(args[1], ctx.owner);
      if (args[0] === "status" || terminal.has(job.status)) return output(this.view(job));
      if (job.cancel_requested && !this.running.has(job.id)) {
        await this.cancel(job, ctx);
        return output(this.view(job));
      }
      if (args[0] === "resume") {
        if (this.running.has(job.id)) return output(this.view(job));
        if (this.running.size) broken("Another file receive job is active");
        if (!job.origin && !job.url) broken("File reference expired; select the file again");
        if (!this.config) broken("Invalid SSMCP_TRANSFER configuration");
        if (!this.config.adaptive_segments || !job.segment) job.segment = this.config.segment_bytes;
        job.status = "preparing";
        job.error = null;
        this.save(job);
        const run = this.start(job, ctx);
        await this.waitInline(run);
        return output(this.view(job));
      }
      const run = this.running.get(job.id);
      if (run) {
        run.cancelled = true;
        run.source.abort();
        run.job.status = "cancelling";
        run.job.cancel_requested = true;
        this.save(run.job);
        await run.promise;
        return output(this.view(this.get(job.id, ctx.owner)));
      }
      await this.cancel(job, ctx);
      return output(this.view(job));
    } catch (error) { return fail(error instanceof TransferError ? error.message : "Transfer operation failed"); }
  }

  async cancel(job, ctx) {
    job.cancel_requested = true;
    job.status = "cancelling";
    this.save(job);
    const run = { job, cancelled: true, source: new AbortController() };
    this.running.set(job.id, run);
    run.promise = this.cancelUpload(job, ctx).finally(async () => {
      await this.releaseSource(job, ctx);
      this.save(job);
      this.running.delete(job.id);
    });
    ctx.waitUntil(run.promise);
    await run.promise;
  }

  start(job, ctx) {
    const run = { job, source: new AbortController(), cancelled: false };
    this.running.set(job.id, run);
    run.timer = setTimeout(() => { run.expired = true; run.source.abort(); }, Math.max(1, (job.expires - this.clock()) * 1000));
    run.promise = this.execute(job, ctx, run).finally(() => {
      clearTimeout(run.timer);
      this.running.delete(job.id);
    });
    ctx.waitUntil(run.promise);
    return run;
  }

  async waitInline(run) {
    if (!run?.promise || !(this.inlineWaitMs > 0)) return;
    let timer;
    try {
      await Promise.race([
        run.promise,
        new Promise(resolve => { timer = setTimeout(resolve, this.inlineWaitMs); }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  checkpoint(job, run) {
    if (run.cancelled || run.expired || this.clock() >= job.expires) broken("Transfer cancelled or expired");
  }

  async native(job, ctx, method, suffix = "", body, signal, range) {
    const peer = { name: job.device, session: job.session };
    let bytes = empty, headers = {};
    if (body instanceof Uint8Array) {
      bytes = body;
      headers = { "content-type": "application/octet-stream", "upload-offset": String(job.offset) };
    } else if (body !== undefined) {
      bytes = encoder.encode(JSON.stringify(body));
      headers["content-type"] = "application/json";
    }
    if (range) headers.range = range;
    let response;
    try { response = await ctx.send(peer, method, endpoint + suffix, bytes, headers, signal,
      method === "PUT" || method === "GET" ? job.wire : undefined); }
    catch { broken("Device transfer connection unavailable", true); }
    if (!response.ok) {
      const detail = await this.errorDetail(response);
      if (response.status === 409 && method === "HEAD") throw new BusyError("Transfer still writing; resume to check its offset", true);
      if (response.status === 409) broken(detail ? "File changed, transfer busy or overwrite not allowed: " + detail : "File changed, transfer busy or overwrite not allowed", method === "PUT");
      if ([404, 410].includes(response.status)) broken("Device transfer expired or publisher restarted");
      if ([401, 403].includes(response.status)) throw new PermissionError(detail ? "Transfer authorization or file permission denied: " + detail : "Transfer authorization or file permission denied");
      broken("Device transfer returned HTTP " + response.status + (detail ? ": " + detail : ""), response.status >= 500 || response.status === 429);
    }
    return response;
  }

  async errorDetail(response) {
    try {
      const bytes = await readLimited(response, 4096);
      if (!bytes?.length) return "";
      const parsed = JSON.parse(new TextDecoder().decode(bytes));
      const text = typeof parsed?.error === "string" ? parsed.error : parsed?.content?.[0]?.text;
      return typeof text === "string" ? text.trim().slice(0, 512) : "";
    } catch { return ""; }
  }

  async data(response) {
    const bytes = await readLimited(response, 8192);
    if (!bytes) broken("Invalid device transfer receipt");
    try { return JSON.parse(new TextDecoder().decode(bytes)); }
    catch { broken("Invalid device transfer receipt"); }
  }

  async inspect(job, ctx) {
    // On a lost pull response the upload may still hold its writer lock.
    // Give it a bounded window to settle before asking for manual resume.
    let response;
    for (let attempt = 0; ; attempt++) {
      try {
        response = await this.native(job, ctx, "HEAD", "/" + job.upload);
        break;
      } catch (error) {
        const retries = error instanceof BusyError ? 20 : 2;
        if (!job.origin || !error.retry || attempt >= retries || this.clock() >= job.expires) throw error;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    }
    const headers = response.headers;
    const offset = numberHeader(headers, "upload-offset");
    if (numberHeader(headers, "upload-length") !== job.size || headers.get("etag") !== '"' + job.sha256 + '"' || offset > job.size) {
      broken("Device upload metadata changed");
    }
    const status = headers.get("ssmcp-transfer-status");
    if (status === "failed") broken("Device rejected the staged file");
    if (job.lanEnd !== undefined) {
      if (offset < job.offset || offset > job.lanEnd) broken("Invalid direct transfer offset");
      job.lanBytes += offset - job.offset;
      delete job.lanEnd;
    }
    job.offset = offset;
    if (headers.get("upload-complete") === "true") {
      if (offset !== job.size || status !== "complete") broken("Invalid upload completion receipt");
      job.status = "complete";
      job.verified = true;
      job.error = null;
    } else if (headers.get("upload-complete") !== "false" || status !== "partial") {
      broken("Invalid partial upload receipt");
    }
    return job.status === "complete";
  }

  async cancelUpload(job, ctx) {
    if (job.upload) {
      try {
        if (await this.inspect(job, ctx)) return;
        const response = await this.native(job, ctx, "DELETE", "/" + job.upload);
        if (response.status !== 204) {
          const result = await this.data(response);
          if (result.status === "complete") { job.status = "complete"; job.verified = true; job.offset = job.size; job.error = null; return; }
          broken("Invalid cancellation receipt");
        }
      } catch {
        job.status = "paused";
        job.error = "Cancellation could not be confirmed; retry transfer cancel";
        return;
      }
    }
    job.status = "cancelled";
    job.error = null;
  }

  async uploadBlock(job, ctx, run, bytes) {
    this.checkpoint(job, run);
    const expectedOffset = job.offset + bytes.length;
    const started = this.millis();
    const response = await this.native(job, ctx, "PUT", "/" + job.upload, bytes);
    this.acknowledge(job, await this.data(response), expectedOffset, bytes.length, started);
  }

  acknowledge(job, receipt, expectedOffset, length, started) {
    if (!object(receipt) || !["partial", "complete"].includes(receipt.status) || receipt.offset !== expectedOffset || receipt.size !== job.size || receipt.sha256 !== job.sha256) {
      broken("Invalid device upload acknowledgement", true);
    }
    if (receipt.status === "complete" && receipt.offset !== job.size) broken("Incomplete upload completion receipt");
    job.offset = receipt.offset;
    // Adapt only after confirmed full blocks. Small tails and the final
    // commit are not representative; never queue more than one bounded PUT.
    if (job.lanEnd !== undefined) {
      job.lanBytes += length;
      delete job.lanEnd;
      job.lan = true;
    } else if (this.config.adaptive_segments && length === job.segment) {
      const elapsed = this.millis() - started;
      if (elapsed > 3000) job.segment = Math.max(MIN_BLOCK_SIZE, job.segment / 2);
      else if (elapsed < 750) job.segment = Math.min(job.readLimit ?? BLOCK_SIZE, job.segment * 2);
    }
    if (receipt.status === "complete") {
      job.status = "complete";
      job.verified = true;
    }
    this.save(job);
  }

  async consume(job, ctx, run, uploading) {
    this.checkpoint(job, run);
    let response;
    try { response = await this.fetchSource(job.url, run.source.signal); }
    catch (error) { if (error instanceof TransferError) throw error; broken("File source HTTPS fetch failed", true); }
    if (response.status !== 200) {
      await response.body?.cancel();
      broken("File source returned HTTP " + response.status, response.status === 429 || response.status >= 500);
    }
    if (response.headers.get("content-encoding") && response.headers.get("content-encoding") !== "identity") {
      await response.body?.cancel();
      broken("File source must return uncompressed bytes");
    }
    const declared = response.headers.get("content-length");
    const expected = uploading ? job.size : job.expected_size;
    if (declared !== null && (!/^\d+$/.test(declared) || !whole(Number(declared)) || (expected !== null && Number(declared) !== expected))) {
      await response.body?.cancel();
      broken("File source length differs from expected_size");
    }
    const reader = response.body?.getReader();
    const hash = createHash("sha256");
    let total = 0, used = 0, lastByte;
    // Keep at most one block in memory. A discovery pass that fits can
    // supply the actual upload without reopening a temporary source URL.
    const length = expected ?? (declared === null ? BLOCK_SIZE : Number(declared));
    const limit = this.config.adaptive_segments ? BLOCK_SIZE : job.segment;
    const block = new Uint8Array(uploading ? Math.min(limit, length - job.offset)
      : length <= BLOCK_SIZE ? length : 0);
    job.received = 0;
    try {
      for (;;) {
        this.checkpoint(job, run);
        let value, done;
        try { ({ value, done } = reader ? await reader.read() : { done: true }); }
        catch { broken("File source stream interrupted", true); }
        if (done) break;
        const begin = total;
        total += value.length;
        if (total > MAX_FILE_SIZE || (expected !== null && total > expected)) broken("File source exceeds expected_size or the 8 GiB limit");
        hash.update(value);
        job.received = total;
        if (!uploading) {
          if (total <= block.length) block.set(value, begin);
        } else {
          // Keep the last byte until EOF and digest verification. Even a valid
          // expected prefix must never publish if the source has trailing data.
          if (total === job.size && value.length) lastByte = value[value.length - 1];
          let start = Math.max(0, job.offset + used - begin);
          const end = Math.min(value.length, job.size - 1 - begin);
          while (start < end) {
            const count = Math.min(job.segment - used, end - start);
            block.set(value.subarray(start, start + count), used);
            used += count;
            start += count;
            if (used === job.segment) {
              await this.uploadBlock(job, ctx, run, block.subarray(0, used));
              used = 0;
            }
          }
        }
      }
      const digest = hash.digest("hex");
      if ((declared !== null && Number(declared) !== total) || (expected !== null && expected !== total)) broken("File source length differs from expected_size");
      const expectedHash = uploading ? job.sha256 : job.expected_sha256;
      if (expectedHash !== null && digest !== expectedHash) broken("File source SHA-256 differs from expected_sha256");
      if (!uploading) {
        job.size = total;
        job.sha256 = digest;
        this.save(job);
        return total <= block.length ? block.subarray(0, total) : null;
      }
      job.verified = true;
      // The tail has room for the withheld byte. Commit it in the same PUT
      // after validation, or send an empty PUT to finalize a full offset.
      if (job.offset < job.size) block[used++] = lastByte;
      await this.uploadBlock(job, ctx, run, block.subarray(0, used));
    } finally { if (reader) await reader.cancel().catch(() => {}); }
  }

  async prepareSource(job, ctx) {
    const peer = job.origin;
    if (peer.download) return;
    const spec = await this.data(await this.native(peer, ctx, "POST", "", { action: "download", path: peer.path }));
    if (!object(spec) || spec.status !== "ready" || typeof spec.id !== "string" || !idPattern.test(spec.id) ||
        spec.offset !== 0 || !whole(spec.size) || typeof spec.sha256 !== "string" || !hex.test(spec.sha256) ||
        spec.stream_sha256) broken("Invalid device download initialization");
    job.size = spec.size;
    job.sha256 = spec.sha256;
    peer.download = spec.id;
    job.lan = spec.lan_v1 === true && peer.device !== job.device;
    this.save(job);
  }

  async releaseSource(job, ctx) {
    if (!job.origin?.download || !terminal.has(job.status)) return;
    try { await (await this.native(job.origin, ctx, "DELETE", "/" + job.origin.download)).body?.cancel(); }
    catch { /* publisher expiry reaps unreachable tickets */ }
  }

  async directBlock(job, ctx, run) {
    const offset = job.offset, length = Math.min(LAN_SEGMENT, job.size - offset);
    // Persist only the attempted range. After interruption, HEAD reconciles
    // accepted bytes before any retry and the copy stays on the relay.
    job.lan = false;
    job.lanEnd = offset + length;
    this.save(job);
    try {
      const offer = await this.data(await this.native(job.origin, ctx, "POST", "/" + job.origin.download,
        { op: "offer", offset, length }));
      if (!object(offer) || !privateEndpoint(offer.addr) || typeof offer.cert !== "string" || !offer.cert ||
          typeof offer.key !== "string" || !hex.test(offer.key) ||
          (offer.additional !== undefined && (!Array.isArray(offer.additional) || offer.additional.length > 3 ||
            !offer.additional.every(privateEndpoint)))) broken("Invalid direct transfer offer");
      this.checkpoint(job, run);
      const receipt = await this.data(await this.native(job, ctx, "POST", "/" + job.upload,
        { op: "pull", offset, length, offer }));
      this.acknowledge(job, receipt, offset + length, length);
    } catch (error) {
      if (error instanceof PermissionError) throw error;
      this.checkpoint(job, run);
      await this.inspect(job, ctx);
      this.save(job);
    }
  }

  async readRange(job, ctx, run, length) {
    // A full but uncommitted stage still needs a final empty PUT. Recheck
    // the source snapshot with a one-byte probe (plain GET for empty files).
    const start = length ? job.offset : 0;
    const count = length || Math.min(job.size, 1);
    const span = count ? start + "-" + (start + count - 1) : null;
    const response = await this.native(job.origin, ctx, "GET", "/" + job.origin.download,
      undefined, run.source.signal, span ? "bytes=" + span : undefined);
    const headers = response.headers;
    if (response.status !== (span ? 206 : 200) || headers.get("etag") !== '"' + job.sha256 + '"' ||
        headers.get("content-range") !== (span ? "bytes " + span + "/" + job.size : null) ||
        (headers.has("content-length") && headers.get("content-length") !== String(count)) ||
        (headers.has("content-encoding") && headers.get("content-encoding") !== "identity")) {
      await response.body?.cancel();
      broken("Device source range or digest changed");
    }
    const bytes = await readLimited(response, count).catch(() => null);
    if (!bytes || bytes.length !== count) broken("Incomplete source block", true);
    return length ? bytes : empty;
  }

  async relayBlock(job, ctx, run) {
    // A one-shot publisher socket can close partway through a large GET.
    // Retry only the read. Never replay a PUT with an unknown write offset.
    let bytes;
    for (let attempt = 0; ; attempt++) {
      this.checkpoint(job, run);
      try {
        bytes = await this.readRange(job, ctx, run, Math.min(job.segment, job.size - job.offset));
        break;
      } catch (error) {
        if (!error.retry || attempt === 3) throw error;
        if (this.config.adaptive_segments) {
          job.readLimit = Math.max(MIN_BLOCK_SIZE, Math.floor(job.segment / 2));
          job.segment = job.readLimit;
        }
        await new Promise(resolve => setTimeout(resolve, 100 * (attempt + 1)));
      }
    }
    job.received += bytes.length;
    const start = job.offset, end = start + bytes.length;
    for (let attempt = 0; ; attempt++) {
      const previous = job.offset;
      try {
        await this.uploadBlock(job, ctx, run, bytes.subarray(previous - start));
        return;
      } catch (error) {
        this.checkpoint(job, run);
        if (error instanceof TransferError && !error.retry) throw error;
        // A dropped acknowledgement does not tell us which bytes reached disk.
        // Confirm the exact offset before retrying with the buffered suffix.
        const complete = await this.inspect(job, ctx);
        if (job.offset < previous || job.offset > end) broken("Unexpected destination offset after relay interruption");
        this.save(job);
        if (complete || (job.offset === end && end < job.size)) return;
        if (attempt === 2) throw error;
        await new Promise(resolve => setTimeout(resolve, 100 * (attempt + 1)));
      }
    }
  }

  async copyDevice(job, ctx, run) {
    do {
      this.checkpoint(job, run);
      const offset = job.offset;
      if (job.lan && offset < job.size) await this.directBlock(job, ctx, run);
      else {
        await this.relayBlock(job, ctx, run);
        if (offset === job.size && job.status !== "complete") broken("Missing completion receipt", true);
      }
    } while (job.status !== "complete");
  }

  async execute(job, ctx, run) {
    try {
      let buffered;
      if (job.upload) {
        if (await this.inspect(job, ctx)) { this.save(job); return; }
      } else {
        await (await this.native(job, ctx, "POST", "", { action: "check_upload", path: job.path, overwrite: job.overwrite })).body?.cancel();
        this.checkpoint(job, run);
        if (job.origin) await this.prepareSource(job, ctx);
        else if (job.size === null || job.sha256 === null) {
          job.status = "downloading";
          this.save(job);
          buffered = await this.consume(job, ctx, run, false);
        }
        this.checkpoint(job, run);
        const prepared = await this.data(await this.native(job, ctx, "POST", "", {
          action: "upload", path: job.path, size: job.size, sha256: job.sha256, overwrite: job.overwrite,
        }));
        if (!object(prepared) || typeof prepared.id !== "string" || !idPattern.test(prepared.id) ||
            prepared.status !== "ready" || prepared.stream_sha256 || prepared.size !== job.size ||
            prepared.sha256 !== job.sha256 || prepared.offset !== 0) broken("Invalid device upload initialization");
        if (job.origin) {
          job.lan &&= prepared.lan_v1 === true;
          if (this.config.adaptive_segments) {
            job.readLimit = BLOCK_SIZE / 2;
            job.segment = Math.min(job.segment, job.readLimit);
          }
        }
        job.upload = prepared.id;
      }
      job.status = "running";
      this.save(job);
      if (job.origin) await this.copyDevice(job, ctx, run);
      else if (buffered) {
        // EOF, length and digest have already been checked. Empty files
        // still require a PUT to commit the staged destination.
        job.verified = true;
        do {
          await this.uploadBlock(job, ctx, run, buffered.subarray(job.offset, job.offset + job.segment));
        } while (job.offset < job.size);
      } else {
        await this.consume(job, ctx, run, true);
      }
      if (job.status !== "complete") broken("Device did not confirm the completed upload", true);
      job.error = null;
      this.save(job);
    } catch (error) {
      if (job.status === "complete") { this.save(job); return; }
      if (run.cancelled || run.expired || this.clock() >= job.expires) {
        await this.cancelUpload(job, ctx).catch(() => { job.status = "paused"; job.error = "Cancellation could not be confirmed"; });
        if (run.expired && job.status === "cancelled") job.status = "expired";
      } else {
        job.status = error instanceof TransferError && !error.retry ? "failed" : "paused";
        job.error = error instanceof TransferError ? error.message : "Transfer interrupted; use transfer resume to reconcile the device offset";
        if (job.status === "failed" && job.upload) {
          // Removing a receipt also discards any incomplete staged file.
          // A completed receipt can be removed without deleting its file.
          try { await (await this.native(job, ctx, "DELETE", "/" + job.upload)).body?.cancel(); } catch { /* publisher expiry reaps it */ }
        }
      }
      this.save(job);
    } finally {
      await this.releaseSource(job, ctx);
    }
  }
}
