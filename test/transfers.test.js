import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { BLOCK_SIZE, Transfers, receiveTool, transferConfig } from "../src/transfers.js";

const sourceURL = "https://files.example.test/object?capability=private-url-token";
const uploadID = "a".repeat(32);
const digest = value => createHash("sha256").update(value).digest("hex");
const fixture = length => Uint8Array.from({ length }, (_, i) => (i * 67 + 31) % 256);
const json = (value, status = 200) => Response.json(value, { status });

function stream(parts, headers = {}) {
  return new Response(new ReadableStream({ start(controller) {
    for (const part of parts) controller.enqueue(Uint8Array.from(part));
    controller.close();
  } }), { headers });
}

function setup(t, bytes = fixture(BLOCK_SIZE + 73), options = {}) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const sql = { exec(query, ...args) {
    const rows = db.prepare(query).all(...args);
    return { toArray: () => rows, one: () => rows[0] };
  } };
  let clock = 1000;
  const pending = [];
  const native = { target: options.target, stage: null, calls: [], puts: [],
    prepares: 0, checks: 0, deletes: 0, fetches: 0, beforePut: null, afterPut: null,
    peers: [{ name: "phone", session: "publisher-session" }] };

  function append(body, commit = true) {
    const stage = native.stage;
    assert.ok(stage && !stage.cancelled && !stage.complete);
    assert.ok(stage.offset + body.length <= stage.size);
    stage.data.set(body, stage.offset);
    stage.offset += body.length;
    if (commit && stage.offset === stage.size) {
      if (digest(stage.data) !== stage.sha256) {
        stage.failed = true;
        return json({ error: "SHA-256 mismatch" }, 422);
      }
      stage.complete = true;
      native.target = Uint8Array.from(stage.data);
    }
    return json({ status: stage.complete ? "complete" : "partial", offset: stage.offset,
      size: stage.size, sha256: stage.sha256 });
  }

  const ctx = {
    owner: "client-one", peers: () => native.peers, waitUntil: promise => pending.push(promise),
    async send(peer, method, path, body, headers) {
      assert.deepEqual(peer, { name: "phone", session: "publisher-session" });
      native.calls.push([method, path]);
      if (!native.peers.some(p => p.name === peer.name && p.session === peer.session)) return json({ error: "offline" }, 503);
      if (method === "POST") {
        assert.equal(path, "/_/transfer");
        const spec = JSON.parse(new TextDecoder().decode(body));
        assert.equal(spec.path, "/transfers/file.bin");
        if (native.target && !spec.overwrite) return json({ error: "target exists" }, 409);
        if (spec.action === "check_upload") {
          native.checks++;
          assert.equal(spec.size, undefined);
          assert.equal(spec.sha256, undefined);
          return json({ status: "writable", path: spec.path });
        }
        assert.equal(spec.action, "upload");
        native.prepares++;
        native.stage = { id: uploadID, size: spec.size, sha256: spec.sha256,
          data: new Uint8Array(spec.size), offset: 0, complete: false, cancelled: false };
        return json({ id: uploadID, size: spec.size, sha256: spec.sha256, offset: 0, status: "ready" });
      }
      assert.equal(path, "/_/transfer/" + uploadID);
      const stage = native.stage;
      if (!stage || stage.cancelled) return json({ error: "upload missing" }, 404);
      if (method === "HEAD") return new Response(null, { headers: {
        "upload-offset": String(stage.offset), "upload-length": String(stage.size),
        "upload-complete": String(stage.complete), "etag": '"' + stage.sha256 + '"',
        "ssmcp-transfer-status": stage.failed ? "failed" : stage.complete ? "complete" : "partial",
      } });
      if (method === "DELETE") {
        native.deletes++;
        if (stage.complete) return json({ status: "complete", receipt_removed: true, cancelled: false });
        stage.cancelled = true;
        return new Response(null, { status: 204 });
      }
      assert.equal(method, "PUT");
      assert.equal(headers["content-type"], "application/octet-stream");
      assert.equal(headers["upload-offset"], String(stage.offset));
      const copy = Uint8Array.from(body);
      native.puts.push(copy.length);
      const before = await native.beforePut?.(copy, append);
      if (before) return before;
      const response = append(copy);
      await native.afterPut?.(copy, append);
      return response;
    },
  };
  const fetchSource = options.useDefaultFetch ? undefined : async (url, signal) => {
    assert.equal(url, sourceURL);
    assert.equal(signal.aborted, false);
    native.fetches++;
    return options.source ? options.source(native.fetches, signal) : stream([bytes]);
  };
  const create = (config = options.config) => new Transfers(sql, { config, fetchSource, clock: () => clock, millis: () => clock * 1000 });
  let transfers = create();
  const args = (extra = {}) => ({ file: { download_url: sourceURL, file_id: "opaque/path?private-id" },
    destination: "/_users/me/phone/transfers/file.bin", expected_size: bytes.length,
    expected_sha256: digest(bytes), ...extra });
  const status = async (id, context = ctx) => {
    const value = await transfers.command("transfer status " + id, context);
    assert.equal(value.isError, undefined, JSON.stringify(value));
    return value.structuredContent;
  };
  return {
    bytes, native, ctx, sql, args, append, status,
    get transfers() { return transfers; },
    async start(extra) {
      const result = await transfers.receive(args(extra), ctx);
      assert.equal(result.isError, undefined, JSON.stringify(result));
      return result.structuredContent;
    },
    async drain() { while (pending.length) await pending.shift(); },
    advance(seconds) { clock += seconds; },
    recover(config) { transfers = create(config); },
    privateJob(id) { return JSON.parse(sql.exec("SELECT data FROM file_jobs WHERE id=?", id).one().data); },
  };
}

test("dedicated descriptor declares client file expansion", () => {
  assert.equal(receiveTool.name, "receive_file");
  assert.deepEqual(receiveTool._meta["openai/fileParams"], ["file"]);
  assert.deepEqual(receiveTool.inputSchema.required, ["file", "destination"]);
});

test("production source fetch uses a workerd-supported redirect mode", async t => {
  const f = setup(t, fixture(37), { useDefaultFetch: true });
  const fetch = t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url, sourceURL);
    assert.equal(options.redirect, "manual");
    assert.equal(options.signal.aborted, false);
    return stream([f.bytes]);
  });
  const first = await f.start();
  await f.drain();
  assert.equal((await f.status(first.id)).status, "complete");
  assert.equal(fetch.mock.callCount(), 1);
  assert.deepEqual(f.native.target, f.bytes);
});

test("production source fetch rejects redirects without following or publishing", async t => {
  const f = setup(t, fixture(37), { useDefaultFetch: true });
  const fetch = t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url, sourceURL);
    assert.equal(options.redirect, "manual");
    return new Response(null, { status: 302, headers: { location: "https://other.example.test/object" } });
  });
  const first = await f.start();
  await f.drain();
  const status = await f.status(first.id);
  assert.equal(status.status, "failed");
  assert.match(status.error, /HTTP 302/);
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(f.native.target, undefined);
  assert.equal(f.native.stage.cancelled, true);
});

test("multi-segment binary publishes exact bytes and never exposes source secrets", async t => {
  const f = setup(t, fixture(2 * BLOCK_SIZE + 53));
  const first = await f.start();
  await f.drain();
  const result = await f.status(first.id);
  assert.equal(result.status, "complete");
  assert.equal(result.offset, f.bytes.length);
  assert.equal(result.sha256, digest(f.bytes));
  assert.deepEqual(f.native.target, f.bytes);
  assert.deepEqual(f.native.puts, [BLOCK_SIZE, BLOCK_SIZE, 53]);
  assert.equal(f.native.fetches, 1);
  assert.doesNotMatch(JSON.stringify([first, result]), /private-url-token|private-id|files\.example/);
  assert.equal(f.privateJob(first.id).url, undefined);
});

test("a verified tail needs one PUT, including exact segment boundaries", async t => {
  for (const size of [1, 15, BLOCK_SIZE, BLOCK_SIZE + 1, BLOCK_SIZE + 2]) {
    const bytes = fixture(size);
    const f = setup(t, bytes, { source: () => stream([bytes.subarray(0, size - 1), bytes.subarray(size - 1)]) });
    const first = await f.start();
    await f.drain();
    assert.equal((await f.status(first.id)).status, "complete");
    assert.deepEqual(f.native.puts, size <= BLOCK_SIZE ? [size] : [BLOCK_SIZE, size - BLOCK_SIZE]);
    assert.deepEqual(f.native.target, bytes);
  }
});

test("metadata discovery reuses a verified block, including empty and boundary inputs", async t => {
  for (const size of [0, 1, 513, BLOCK_SIZE, BLOCK_SIZE + 1]) {
    const bytes = fixture(size);
    const f = setup(t, bytes, { source: () => stream([bytes.subarray(0, 37), bytes.subarray(37)]) });
    const first = await f.start({ expected_size: undefined, expected_sha256: undefined });
    await f.drain();
    const result = await f.status(first.id);
    assert.equal(result.status, "complete");
    assert.equal(result.sha256, digest(bytes));
    assert.equal(result.source_verified, true);
    assert.equal(f.native.fetches, size <= BLOCK_SIZE ? 1 : 2);
    if (size <= BLOCK_SIZE) assert.deepEqual(f.native.puts, [size]);
    assert.deepEqual(f.native.target, bytes);
  }
});

test("verified in-memory uploads respect fixed segments and resume without persisting file contents", async t => {
  const bytes = fixture(300000);
  const f = setup(t, bytes, {
    config: { adaptive_segments: false, segment_kib: 128 },
    source: () => stream([bytes], { "content-length": String(bytes.length) }),
  });
  f.native.beforePut = () => {
    if (f.native.puts.length === 2) throw Error("connection interrupted");
  };
  const first = await f.start({ expected_size: undefined });
  await f.drain();
  assert.equal((await f.status(first.id)).status, "paused");
  assert.deepEqual(f.native.puts, [131072, 131072]);
  assert.equal(f.native.fetches, 1);
  assert.ok(JSON.stringify(f.privateJob(first.id)).length < 4096);
  f.recover();
  await f.transfers.command("transfer resume " + first.id, f.ctx);
  await f.drain();
  assert.equal((await f.status(first.id)).status, "complete");
  assert.equal(f.native.fetches, 2);
  assert.deepEqual(f.native.target, bytes);
});

test("one-use sources with only a known length need no replay", async t => {
  const bytes = fixture(4095);
  const f = setup(t, bytes, { source: n => n === 1 ? stream([bytes]) : new Response(null, { status: 410 }) });
  const first = await f.start({ expected_sha256: undefined });
  await f.drain();
  assert.equal((await f.status(first.id)).status, "complete");
  assert.equal(f.native.fetches, 1);
  assert.deepEqual(f.native.target, bytes);
});

test("larger files with unknown metadata use bounded two-pass streaming", async t => {
  const f = setup(t);
  const first = await f.start({ expected_size: undefined, expected_sha256: undefined });
  await f.drain();
  assert.equal((await f.status(first.id)).status, "complete");
  assert.equal(f.native.fetches, 2);
  assert.deepEqual(f.native.target, f.bytes);
});

test("partially supplied expected metadata remains an enforced constraint", async t => {
  for (const extra of [
    { expected_size: 6, expected_sha256: undefined },
    { expected_size: undefined, expected_sha256: "0".repeat(64) },
  ]) {
    const f = setup(t, fixture(5));
    const first = await f.start(extra);
    await f.drain();
    assert.equal((await f.status(first.id)).status, "failed");
    assert.equal(f.native.prepares, 0);
    assert.equal(f.native.target, undefined);
  }
});

test("source mutation between metadata and delivery passes never publishes", async t => {
  const body = fixture(BLOCK_SIZE + 7), changed = Uint8Array.from(body);
  changed[changed.length - 1] ^= 0xff;
  const f = setup(t, body, { source: number => stream([number === 1 ? body : changed]) });
  const first = await f.start({ expected_size: undefined, expected_sha256: undefined });
  await f.drain();
  assert.equal((await f.status(first.id)).status, "failed");
  assert.equal(f.native.target, undefined);
  assert.equal(f.native.stage.cancelled, true);
});

test("a matching advertised prefix followed by extra bytes cannot commit", async t => {
  const body = fixture(BLOCK_SIZE + 19);
  const f = setup(t, body, { source: () => stream([body, Uint8Array.of(90)]) });
  const first = await f.start();
  await f.drain();
  assert.equal((await f.status(first.id)).status, "failed");
  assert.equal(f.native.target, undefined);
  assert.equal(f.native.stage.cancelled, true);
  assert.ok(f.native.stage.offset < body.length);
});

test("short source and wrong digest discard staged uploads", async t => {
  for (const kind of ["short", "hash"]) {
    const body = fixture(BLOCK_SIZE + 7);
    const actual = kind === "short" ? body.subarray(0, body.length - 1) : Uint8Array.from(body);
    if (kind === "hash") actual[0] ^= 0xff;
    const f = setup(t, body, { source: () => stream([actual]) });
    const first = await f.start();
    await f.drain();
    assert.equal((await f.status(first.id)).status, "failed");
    assert.equal(f.native.target, undefined);
    assert.equal(f.native.stage.cancelled, true);
  }
});

test("empty source commits only after EOF and matching empty digest", async t => {
  const f = setup(t, new Uint8Array());
  const first = await f.start();
  await f.drain();
  assert.equal((await f.status(first.id)).status, "complete");
  assert.deepEqual(f.native.target, new Uint8Array());
  assert.deepEqual(f.native.puts, [0]);
});

test("default no-overwrite preserves target and avoids source download", async t => {
  const existing = fixture(17);
  const f = setup(t, fixture(31), { target: existing });
  const first = await f.start();
  await f.drain();
  assert.equal((await f.status(first.id)).status, "failed");
  assert.equal(f.native.fetches, 0);
  assert.deepEqual(f.native.target, existing);
  const next = await f.start({ overwrite: true });
  await f.drain();
  assert.equal((await f.status(next.id)).status, "complete");
  assert.deepEqual(f.native.target, f.bytes);
});

test("lost final acknowledgement resumes via HEAD without re-downloading or overwriting", async t => {
  const f = setup(t, fixture(31));
  let lost = false;
  f.native.afterPut = () => {
    if (f.native.stage.complete && !lost) { lost = true; throw Error("connection lost"); }
  };
  const first = await f.start();
  await f.drain();
  assert.equal((await f.status(first.id)).status, "paused");
  assert.deepEqual(f.native.target, f.bytes);
  const fetches = f.native.fetches;
  f.recover();
  await f.transfers.command("transfer resume " + first.id, f.ctx);
  await f.drain();
  assert.equal((await f.status(first.id)).status, "complete");
  assert.equal(f.native.fetches, fetches);
  assert.equal(f.native.checks, 1);
  assert.equal(f.native.prepares, 1);
});

test("partial segment acknowledgement loss resumes at the publisher's actual offset", async t => {
  const f = setup(t, fixture(2 * BLOCK_SIZE + 37));
  let lost = false;
  f.native.beforePut = (body, append) => {
    if (!lost) {
      lost = true;
      append(body.subarray(0, 12345), false);
      throw Error("connection interrupted after partial write");
    }
  };
  const first = await f.start();
  await f.drain();
  assert.equal((await f.status(first.id)).status, "paused");
  assert.equal(f.native.stage.offset, 12345);
  assert.equal((await f.status(first.id)).offset, 0);
  await f.transfers.command("transfer resume " + first.id, f.ctx);
  await f.drain();
  assert.equal((await f.status(first.id)).status, "complete");
  assert.deepEqual(f.native.target, f.bytes);
  assert.equal(f.native.prepares, 1);
});

test("an incomplete publisher receipt with offset equal to length is finalized by empty PUT", async t => {
  const f = setup(t, fixture(31));
  let lost = false;
  f.native.beforePut = (body, append) => {
    if (!lost && f.native.stage.offset + body.length === f.native.stage.size) {
      lost = true;
      append(body, false);
      throw Error("body transport failed before publisher commit");
    }
  };
  const first = await f.start();
  await f.drain();
  assert.equal((await f.status(first.id)).status, "paused");
  assert.equal(f.native.stage.offset, f.bytes.length);
  assert.equal(f.native.stage.complete, false);
  await f.transfers.command("transfer resume " + first.id, f.ctx);
  await f.drain();
  assert.equal((await f.status(first.id)).status, "complete");
  assert.equal(f.native.puts.at(-1), 0);
  assert.deepEqual(f.native.target, f.bytes);
});

test("completed publication wins cancellation racing the final PUT", async t => {
  const f = setup(t, fixture(31));
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  f.native.beforePut = async body => {
    if (f.native.stage.offset + body.length === f.native.stage.size) {
      entered.resolve();
      await release.promise;
    }
  };
  const first = await f.start();
  await entered.promise;
  const cancelled = f.transfers.command("transfer cancel " + first.id, f.ctx);
  release.resolve();
  const result = await cancelled;
  await f.drain();
  assert.equal(result.structuredContent.status, "complete");
  assert.deepEqual(f.native.target, f.bytes);
  assert.equal(f.native.deletes, 0);
});

test("cancellation before final PUT discards only the incomplete stage", async t => {
  const f = setup(t, fixture(BLOCK_SIZE + 31));
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  f.native.beforePut = async () => { entered.resolve(); await release.promise; };
  const first = await f.start();
  await entered.promise;
  const cancelled = f.transfers.command("transfer cancel " + first.id, f.ctx);
  release.resolve();
  const result = await cancelled;
  await f.drain();
  assert.equal(result.structuredContent.status, "cancelled");
  assert.equal(f.native.target, undefined);
  assert.equal(f.native.stage.cancelled, true);
  assert.equal(f.privateJob(first.id).url, undefined);
});

test("receipts, resume, and cancellation are isolated by client identity", async t => {
  const f = setup(t, fixture(31));
  const first = await f.start();
  await f.drain();
  const other = { ...f.ctx, owner: "client-two" };
  for (const action of ["status", "resume", "cancel"]) {
    const result = await f.transfers.command("transfer " + action + " " + first.id, other);
    assert.equal(result.isError, true);
    assert.doesNotMatch(JSON.stringify(result), /private-url-token|file\.bin/);
  }
  assert.deepEqual((await f.transfers.command("transfer list", other)).structuredContent.transfers, []);
  assert.deepEqual(f.native.target, f.bytes);
});

test("restricted roots, unexpanded file inputs, and missing peers create no jobs", async t => {
  const f = setup(t, fixture(7));
  assert.equal((await f.transfers.receive(f.args(), { ...f.ctx, restricted: true })).isError, true);
  assert.equal((await f.transfers.receive({ ...f.args(), file: "file_id" }, f.ctx)).isError, true);
  f.native.peers = [];
  assert.equal((await f.transfers.receive(f.args(), f.ctx)).isError, true);
  assert.equal(f.sql.exec("SELECT COUNT(*) AS n FROM file_jobs").one().n, 0);
  assert.equal(f.native.fetches, 0);
});

test("a concurrent receive cannot reserve a second active slot", async t => {
  const hold = Promise.withResolvers();
  const f = setup(t, fixture(9), { source: async () => { await hold.promise; return stream([fixture(9)]); } });
  const first = await f.start();
  const result = await f.transfers.receive(f.args(), f.ctx);
  assert.equal(result.isError, true);
  hold.resolve();
  await f.drain();
  assert.equal((await f.status(first.id)).status, "complete");
  assert.equal(f.native.prepares, 1);
});

test("resuming a replacement publisher session cannot send file data", async t => {
  const f = setup(t, fixture(BLOCK_SIZE + 13));
  let once = false;
  f.native.beforePut = () => { if (!once) { once = true; throw Error("offline"); } };
  const first = await f.start();
  await f.drain();
  assert.equal((await f.status(first.id)).status, "paused");
  f.native.peers = [{ name: "phone", session: "replacement-session" }];
  const fetches = f.native.fetches;
  await f.transfers.command("transfer resume " + first.id, f.ctx);
  await f.drain();
  assert.equal((await f.status(first.id)).status, "paused");
  assert.equal(f.native.fetches, fetches);
  assert.equal(f.native.target, undefined);
});

test("cancellation cannot be confirmed after access to the publisher is denied", async t => {
  const f = setup(t, fixture(31));
  f.native.beforePut = () => { throw Error("lost connection"); };
  const first = await f.start();
  await f.drain();
  assert.equal((await f.status(first.id)).status, "paused");
  const result = await f.transfers.command("transfer cancel " + first.id, {
    ...f.ctx, send: async () => json({ error: "access revoked" }, 403),
  });
  assert.equal(result.structuredContent.status, "paused");
  assert.match(result.structuredContent.error, /could not be confirmed/);
  assert.equal(f.native.stage.cancelled, false);
});

test("an invalid cancellation acknowledgement does not claim staged data was removed", async t => {
  const f = setup(t, fixture(31));
  f.native.beforePut = () => { throw Error("lost connection"); };
  const first = await f.start();
  await f.drain();
  const result = await f.transfers.command("transfer cancel " + first.id, {
    ...f.ctx, send: (peer, method, ...rest) => method === "DELETE"
      ? json({ status: "unexpected" }) : f.ctx.send(peer, method, ...rest),
  });
  assert.equal(result.structuredContent.status, "paused");
  assert.equal(f.native.stage.cancelled, false);
});

test("concurrent resume and repeated cancel share a paused job's cancellation", async t => {
  const f = setup(t, fixture(31));
  f.native.beforePut = () => { throw Error("lost connection"); };
  const first = await f.start();
  await f.drain();
  assert.equal((await f.status(first.id)).status, "paused");
  f.native.beforePut = null;
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const fetches = f.native.fetches, puts = f.native.puts.length;
  let inspections = 0;
  const cancelContext = { ...f.ctx, send: async (peer, method, ...rest) => {
    if (method === "HEAD") {
      inspections++;
      entered.resolve();
      await release.promise;
    }
    return f.ctx.send(peer, method, ...rest);
  } };
  const cancellation = f.transfers.command("transfer cancel " + first.id, cancelContext);
  await entered.promise;
  try {
    const resumed = await f.transfers.command("transfer resume " + first.id, f.ctx);
    assert.equal(resumed.structuredContent.status, "cancelling");
    assert.equal(f.privateJob(first.id).cancel_requested, true);
    const repeated = f.transfers.command("transfer cancel " + first.id, f.ctx);
    const newJob = await f.transfers.receive(f.args(), f.ctx);
    assert.equal(newJob.isError, true);
    release.resolve();
    const results = await Promise.all([cancellation, repeated]);
    await f.drain();
    assert.deepEqual(results.map(result => result.structuredContent.status), ["cancelled", "cancelled"]);
    assert.equal((await f.status(first.id)).status, "cancelled");
    assert.equal(inspections, 1);
    assert.equal(f.native.deletes, 1);
    assert.equal(f.native.fetches, fetches);
    assert.equal(f.native.puts.length, puts);
    assert.equal(f.native.target, undefined);
  } finally {
    release.resolve();
    await cancellation;
    await f.drain();
  }
});

test("slow acknowledgements shrink PUTs, fast acknowledgements recover within bounds", async t => {
  const f = setup(t, fixture(4 * BLOCK_SIZE + 1));
  f.native.afterPut = () => { if (f.native.puts.length <= 4) f.advance(4); };
  const first = await f.start();
  await f.drain();
  const result = await f.status(first.id);
  assert.equal(result.status, "complete");
  assert.equal(result.segment_bytes, BLOCK_SIZE);
  assert.deepEqual(f.native.puts, [BLOCK_SIZE, BLOCK_SIZE / 2, BLOCK_SIZE / 4, BLOCK_SIZE / 8,
    BLOCK_SIZE / 8, BLOCK_SIZE / 4, BLOCK_SIZE / 2, BLOCK_SIZE, BLOCK_SIZE / 4 + 1]);
  assert.deepEqual(f.native.target, f.bytes);
});

test("only file PUTs update tunnel counters, including an interrupted attempt across resume", async t => {
  const f = setup(t, fixture(97));
  const send = f.ctx.send;
  f.ctx.send = (...args) => {
    const [, method, , bytes, , , wire] = args;
    if (method === "PUT") {
      wire.payload_bytes += bytes.length + 10;
      wire.uncompressed_bytes += bytes.length + 10;
    } else assert.equal(wire, undefined);
    return send(...args);
  };
  f.native.beforePut = () => { throw Error("lost reply"); };
  const first = await f.start();
  await f.drain();
  const paused = await f.status(first.id);
  assert.equal(paused.status, "paused");
  const zero = { payload_bytes: 0, uncompressed_bytes: 0, compressed_blocks: 0 };
  assert.equal(first.status, "paused");
  assert.deepEqual(first.wire.source, zero);
  assert.equal(first.wire.destination.payload_bytes, 107);
  assert.deepEqual(paused.wire.source, zero);
  assert.deepEqual(f.native.puts, [97]);
  assert.equal(paused.wire.destination.payload_bytes, 107);
  f.native.beforePut = null;
  f.recover();
  await f.transfers.command("transfer resume " + first.id, f.ctx);
  await f.drain();
  const resumed = await f.status(first.id);
  assert.equal(resumed.status, "complete");
  assert.deepEqual(resumed.wire.destination, { payload_bytes: 214, uncompressed_bytes: 214, compressed_blocks: 0 });
  assert.equal(resumed.offset, 97);
});

test("receipts from previous Worker releases do not invent historical traffic", async t => {
  const f = setup(t, fixture(97));
  const first = await f.start();
  await f.drain();
  const legacy = f.privateJob(first.id);
  delete legacy.wire;
  delete legacy.segment;
  f.transfers.save(legacy);
  f.recover();
  const restored = await f.status(first.id);
  assert.equal(restored.wire, null);
  assert.equal(restored.segment_bytes, BLOCK_SIZE);
  assert.equal(restored.status, "complete");
});

test("Worker transfer settings default to auto and reject invalid values without reserving a slot", async t => {
  assert.deepEqual(transferConfig(), { compression: "auto", adaptive_segments: true, segment_bytes: BLOCK_SIZE });
  for (const config of [null, [], "bad", { compression: "zstd" }, { adaptive_segments: "false" },
    { segment_kib: 127 }, { segment_kib: 1025 }, { segment_kib: 200.5 }, { segment_mib: 8 }]) {
    assert.equal(transferConfig(config), null);
  }
  const f = setup(t, fixture(17), { config: { segment_kib: 0 } });
  const failed = await f.transfers.receive(f.args(), f.ctx);
  assert.equal(failed.isError, true);
  assert.match(failed.content[0].text, /SSMCP_TRANSFER/);
  assert.equal(f.native.calls.length, 0);
  assert.equal(f.sql.exec("SELECT COUNT(*) AS n FROM file_jobs").one().n, 0);
});

test("fixed Worker segment size applies to new jobs and a resumed job without changing its offset", async t => {
  const f = setup(t, fixture(BLOCK_SIZE + 1), { config: { adaptive_segments: false, segment_kib: 256, compression: "off" } });
  f.native.beforePut = () => { if (f.native.puts.length === 2) throw Error("interrupted"); };
  const first = await f.start();
  await f.drain();
  assert.equal(first.segment_bytes, BLOCK_SIZE / 4);
  assert.equal((await f.status(first.id)).offset, BLOCK_SIZE / 4);
  f.recover({ compression: "invalid" });
  assert.equal((await f.status(first.id)).status, "paused");
  assert.equal((await f.transfers.command("transfer resume " + first.id, f.ctx)).isError, true);
  f.recover({ adaptive_segments: false, segment_kib: 128 });
  await f.transfers.command("transfer resume " + first.id, f.ctx);
  await f.drain();
  const result = await f.status(first.id);
  assert.equal(result.status, "complete");
  assert.equal(result.segment_bytes, BLOCK_SIZE / 8);
  assert.deepEqual(f.native.puts, [BLOCK_SIZE / 4, BLOCK_SIZE / 4, ...Array(6).fill(BLOCK_SIZE / 8), 1]);
  assert.deepEqual(f.native.target, f.bytes);
});

const from = "/_users/me/pc/files/source.bin";
const to = "/_users/me/phone/transfers/file.bin";
const secretOffer = { addr: "192.168.1.4:52221", cert: "Y2VydA==", key: "e".repeat(64),
  additional: ["10.0.0.7:52222"] };

function devicePair(t, bytes, options = {}) {
  const f = setup(t, bytes);
  const { ctx, native } = f;
  native.peers.push({ name: "pc", session: "source-session" });
  const send = ctx.send, id = "d".repeat(32), sha256 = digest(bytes);
  const ranges = [], pulls = [];
  let released = false;
  ctx.send = async (peer, method, path, body, headers, signal, wire) => {
    if (!native.peers.some(p => p.name === peer.name && p.session === peer.session)) return json({}, 503);
    const spec = method === "POST" && JSON.parse(new TextDecoder().decode(body));
    if (peer.name === "pc") {
      if (method === "POST" && path === "/_/transfer") {
        assert.deepEqual(spec, { action: "download", path: options.path ?? "/files/source.bin" });
        return json({ id, status: "ready", sha256, size: bytes.length, offset: 0, lan_v1: !options.oldSource });
      }
      assert.equal(path, "/_/transfer/" + id);
      if (method === "DELETE") { released = true; return new Response(null, { status: 204 }); }
      if (method === "POST") {
        assert.equal(spec.op, "offer");
        assert.equal(spec.offset, native.stage.offset);
        return json(secretOffer);
      }
      assert.equal(method, "GET");
      const [start, end] = bytes.length ? headers.range.slice(6).split("-").map(Number) : [0, -1];
      assert.ok(end - start + 1 <= BLOCK_SIZE);
      ranges.push([start, end]);
      const chunk = bytes.slice(start, end + 1);
      const metadata = { etag: '"' + sha256 + '"', "content-length": String(chunk.length) };
      if (bytes.length) metadata["content-range"] = "bytes " + start + "-" + end + "/" + bytes.length;
      if (options.corruptRange) metadata["content-range"] = "bytes 0-9/10";
      wire.uncompressed_bytes += chunk.length;
      wire.payload_bytes += chunk.length;
      return new Response(chunk, { status: bytes.length ? 206 : 200, headers: metadata });
    }
    if (spec.op === "pull") {
      assert.equal(path, "/_/transfer/" + uploadID);
      assert.deepEqual(spec.offer, secretOffer);
      assert.equal(spec.offset, native.stage.offset);
      const chunk = bytes.slice(spec.offset, spec.offset + spec.length);
      pulls.push(chunk.length);
      if (options.pull) return options.pull(chunk, f.append);
      return f.append(chunk);
    }
    const result = await send(peer, method, path, body, headers);
    if (spec.action === "upload" && result.ok) return json({ ...await result.json(), lan_v1: !options.oldTarget });
    return result;
  };
  return Object.assign(f, { ranges, pulls, released: () => released,
    async copy(command = "transfer " + from + " " + to) {
      const result = await f.transfers.command(command, ctx);
      assert.equal(result.isError, undefined, JSON.stringify(result));
      await f.drain();
      return f.status(result.structuredContent.id);
    },
  });
}

test("device job uses LAN segments without persisting offers or sending file bytes via Worker", async t => {
  const f = devicePair(t, new Uint8Array(8 * BLOCK_SIZE + 37).fill(59), { path: "/files/猫 猫" });
  const result = await f.copy("transfer " + JSON.stringify({ source: "/_users/me/pc/files/猫 猫", destination: to }));
  assert.equal(result.kind, "device_transfer");
  assert.equal(result.status, "complete");
  assert.equal(result.transport, "lan");
  assert.equal(result.lan_bytes, f.bytes.length);
  assert.equal(result.sha256, digest(f.bytes));
  assert.deepEqual(f.native.target, f.bytes);
  assert.deepEqual(f.pulls, [8 * BLOCK_SIZE, 37]);
  assert.deepEqual(f.ranges, []);
  assert.deepEqual(f.native.puts, []);
  assert.equal(f.released(), true);
  assert.equal(result.wire.source.payload_bytes + result.wire.destination.payload_bytes, 0);
  assert.ok(!JSON.stringify([result, f.privateJob(result.id)]).includes(secretOffer.key));
  assert.equal((await f.transfers.command("transfer status " + result.id, { ...f.ctx, owner: "other" })).isError, true);
});

test("interrupted LAN pull rechecks the offset and relays only the remaining bounded ranges", async t => {
  const f = devicePair(t, fixture(BLOCK_SIZE + 41), { pull(chunk, append) {
    append(chunk.subarray(0, 19), false);
    return json({}, 503);
  } });
  const result = await f.copy();
  assert.equal(result.status, "complete");
  assert.equal(result.transport, "mixed");
  assert.equal(result.lan_bytes, 19);
  assert.equal(result.wire.source.payload_bytes, f.bytes.length - 19);
  assert.deepEqual(f.pulls, [f.bytes.length]);
  assert.deepEqual(f.ranges, [[19, BLOCK_SIZE / 2 + 18], [BLOCK_SIZE / 2 + 19, BLOCK_SIZE + 18], [BLOCK_SIZE + 19, BLOCK_SIZE + 40]]);
  assert.deepEqual(f.native.target, f.bytes);
});

test("lost LAN commit reply resolves with HEAD, no duplicate PUT", async t => {
  const f = devicePair(t, fixture(37), { pull(chunk, append) { append(chunk); throw Error("reply lost"); } });
  const result = await f.copy();
  assert.equal(result.status, "complete");
  assert.equal(result.lan_bytes, f.bytes.length);
  assert.deepEqual(f.ranges, []);
  assert.deepEqual(f.native.target, f.bytes);
});

test("old peers, empty files and inaccessible LAN use normal relay transfers", async t => {
  for (const options of [{ oldTarget: true }, { oldSource: true }, { pull: () => json({}, 503) }, { empty: true }]) {
    const f = devicePair(t, fixture(options.empty ? 0 : 53), options);
    const result = await f.copy();
    assert.equal(result.status, "complete");
    assert.equal(result.transport, "relay");
    assert.equal(result.lan_bytes, 0);
    assert.equal(f.pulls.length, options.pull ? 1 : 0);
    assert.deepEqual(f.native.target, f.bytes);
  }
});

test("device job rejects restricted roots, unsafe paths, unexpected ranges and unrecognized fields", async t => {
  const f = devicePair(t, fixture(33), { oldSource: true, corruptRange: true });
  for (const args of [from + " " + from, "/_users/me/pc/../x " + to, from + " /_users/me/x",
    JSON.stringify({ source: from, destination: to, addr: secretOffer.addr })]) {
    assert.equal((await f.transfers.command("transfer " + args, f.ctx)).isError, true);
  }
  assert.equal((await f.transfers.command("transfer " + from + " " + to, { ...f.ctx, restricted: true })).isError, true);
  assert.equal(f.native.calls.length, 0);
  assert.equal((await f.copy()).status, "failed");
  assert.equal(f.native.target, undefined);
  assert.equal(f.native.stage.cancelled, true);
  assert.ok(f.released());
});

test("lost LAN pull briefly retries a busy HEAD before relaying only the missing suffix", async t => {
  const f = devicePair(t, fixture(61), { pull(chunk, append) {
    append(chunk.subarray(0, 23), false);
    throw Error("lost reply");
  } });
  const send = f.ctx.send;
  let checks = 0;
  f.ctx.send = (...args) => args[1] === "HEAD" && ++checks === 1 ? json({}, 409) : send(...args);
  const result = await f.copy();
  assert.equal(result.status, "complete");
  assert.equal(result.lan_bytes, 23);
  assert.equal(checks, 2);
  assert.deepEqual(f.ranges, [[23, 60]]);
  assert.deepEqual(f.native.target, f.bytes);
});

test("device copy cancellation during an offer discards both tickets before pulling", async t => {
  const f = devicePair(t, fixture(65));
  const send = f.ctx.send, started = Promise.withResolvers(), release = Promise.withResolvers();
  f.ctx.send = async (...args) => {
    if (args[0].name === "pc" && args[1] === "POST" && args[2] !== "/_/transfer") {
      started.resolve();
      await release.promise;
    }
    return send(...args);
  };
  const reply = await f.transfers.command("transfer " + from + " " + to, f.ctx);
  await started.promise;
  const cancelled = f.transfers.command("transfer cancel " + reply.structuredContent.id, f.ctx);
  release.resolve();
  await f.drain();
  assert.equal((await cancelled).structuredContent.status, "cancelled");
  assert.equal(f.native.stage.cancelled, true);
  assert.equal(f.released(), true);
  assert.deepEqual(f.pulls, []);
  assert.equal(f.native.target, undefined);
});

test("device copy resume stays tied to its original source session across restart", async t => {
  const f = devicePair(t, fixture(44), { oldTarget: true });
  f.native.beforePut = () => { throw Error("offline"); };
  const first = await f.copy();
  assert.equal(first.status, "paused");
  f.native.beforePut = null;
  f.native.peers[1].session = "another-session";
  f.recover();
  await f.transfers.command("transfer resume " + first.id, f.ctx);
  await f.drain();
  assert.equal((await f.status(first.id)).status, "paused");
  assert.equal(f.native.target, undefined);
  f.native.peers[1].session = "source-session";
  await f.transfers.command("transfer resume " + first.id, f.ctx);
  await f.drain();
  assert.equal((await f.status(first.id)).status, "complete");
  assert.deepEqual(f.native.target, f.bytes);
});

test("truncated publisher GET shrinks the range before any destination write", async t => {
  const f = devicePair(t, fixture(BLOCK_SIZE + 11), { oldSource: true });
  const send = f.ctx.send;
  let failed = false;
  f.ctx.send = async (...args) => {
    const reply = await send(...args);
    if (args[1] !== "GET" || failed) return reply;
    failed = true;
    const stream = new ReadableStream({ start(controller) { controller.error(Error("disconnected")); } });
    return new Response(stream, { status: 206, headers: reply.headers });
  };
  const done = await f.copy();
  assert.equal(done.status, "complete");
  assert.deepEqual(f.ranges.slice(0, 2), [[0, BLOCK_SIZE / 2 - 1], [0, BLOCK_SIZE / 4 - 1]]);
  assert.equal(done.received_bytes, f.bytes.length);
  assert.deepEqual(f.native.target, f.bytes);
});

test("device relay resolves a lost PUT receipt before sending only its suffix", async t => {
  const f = devicePair(t, fixture(777), { oldSource: true });
  let partial = false;
  f.native.beforePut = (body, append) => {
    if (partial) return;
    partial = true;
    append(body.subarray(0, 275), false);
    throw Error("lost reply");
  };
  f.native.afterPut = () => { throw Error("final reply lost"); };
  const result = await f.copy();
  assert.equal(result.status, "complete");
  assert.deepEqual(f.ranges, [[0, 776]]);
  assert.equal(result.lan_bytes, 0);
  assert.deepEqual(f.native.target, f.bytes);
});

test("device transfer completes inline in a single call for fast files", async t => {
  const f = devicePair(t, fixture(4096));
  const reply = await f.transfers.command("transfer " + from + " " + to, f.ctx);
  assert.equal(reply.isError, undefined, JSON.stringify(reply));
  const result = reply.structuredContent;
  assert.equal(result.status, "complete");
  assert.equal(result.offset, 4096);
  assert.equal(result.sha256, digest(f.bytes));
  assert.deepEqual(f.native.target, f.bytes);
});

test("device transfer surfaces JSON error detail from HTTP 400 responses", async t => {
  const f = devicePair(t, fixture(128));
  const origSend = f.ctx.send;
  f.ctx.send = async (peer, method, path, body, headers, signal, wire) => {
    if (peer.name === "phone" && method === "POST") {
      return json({ error: "destination mount is read-only" }, 400);
    }
    return origSend(peer, method, path, body, headers, signal, wire);
  };
  const reply = await f.transfers.command("transfer " + from + " " + to, f.ctx);
  assert.equal(reply.isError, undefined, JSON.stringify(reply));
  const result = reply.structuredContent;
  assert.equal(result.status, "failed");
  assert.match(result.error, /Device transfer returned HTTP 400: destination mount is read-only/);
});
