import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Exchange, FRAME_SIZE, evictStaleIdlePeers, requestBytes, retryable, selectNewestIdlePeer, transferCodec } from "../src/http-tunnel.js";

const encode = (text) => new TextEncoder().encode(text);
const frame = (text) => encode(text).buffer;

test("only MCP headers cross the tunnel; transport headers are rebuilt", () => {
  const request = new Request("https://worker.example/mcp", {
    method: "POST",
    headers: {
      Authorization: "Bearer private", Cookie: "secret=value", Origin: "https://worker.example",
      Host: "worker.example", "Content-Type": "application/json", "Mcp-Session-Id": "external",
    },
  });
  const [head] = requestBytes(request, "/folder?foo=bar", encode("{}"), "upstream");
  const text = new TextDecoder().decode(head);
  assert.match(text, /^POST \/folder\?foo=bar HTTP\/1\.1\r\n/);
  assert.match(text, /\r\ncontent-length: 2\r\n/);
  assert.match(text, /\r\nhost: ssmcp\.internal\r\n/);
  assert.match(text, /\r\norigin: http:\/\/ssmcp\.internal\r\n/);
  assert.match(text, /\r\nmcp-session-id: upstream\r\n/);
  assert.doesNotMatch(text, /private|cookie|secret|external|worker\.example/i);
});

test("fragmented chunked replies stream and upstream cookies are dropped", async () => {
  const sent = [];
  const closes = [];
  const socket = { send: (part) => sent.push(part), close: (code) => closes.push(code) };
  const exchange = new Exchange(socket, new Request("https://worker.example/mcp"), () => {});
  const response = exchange.send([encode("request")]);
  assert.equal(sent[0], "ssmcp-connect-v1");
  assert.equal(sent.at(-1).byteLength, 0);
  exchange.receive(frame("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nSet-Cookie: private\r\nTransfer-Encoding: chu"));
  exchange.receive(frame("nked\r\n\r\n3\r\nabc\r\n"));
  const reply = await response;
  assert.equal(reply.status, 200);
  assert.equal(reply.headers.get("set-cookie"), null);
  const body = new Response(reply.body).text();
  exchange.receive(frame("2\r\nde\r\n0\r\n\r\n"));
  assert.equal(await body, "abcde");
  assert.deepEqual(closes, [1000]);
});

test("a truncated upstream response errors the consumer stream", async () => {
  const socket = { send: () => {}, close: () => {} };
  const exchange = new Exchange(socket, new Request("https://worker.example/mcp"), () => {});
  const response = exchange.send([]);
  exchange.receive(frame("HTTP/1.1 200 OK\r\nContent-Length: 4\r\n\r\nab"));
  const reply = await response;
  const body = new Response(reply.body).text();
  exchange.receive(frame(""));
  await assert.rejects(body, /invalid publisher response/);
});

test("session messages and simple filesystem queries can retry on a disconnected channel", () => {
  const query = (command, extra = {}, path = "/") => retryable("POST", path, encode(JSON.stringify({
    method: "tools/call", params: { name: "shell", arguments: { command, ...extra } },
  })));
  assert.ok(retryable("DELETE", "/", new Uint8Array()));
  assert.ok(!retryable("DELETE", "/app", new Uint8Array()));
  assert.ok(retryable("POST", "/_/fs", encode('{"method":"initialize"}')));
  assert.ok(query("ls /"));
  assert.ok(query("stat /SKILLS.md", {}, "/_/fs"));
  for (const command of ["ls /; exec /bin/sh", "ls / && ls /bin", "write /file", "exec /bash", "cd /"]) {
    assert.equal(query(command), false);
  }
  assert.equal(query("ls /", { interpreter: "/bin/sh" }), false);
  assert.equal(query("ls /", {}, "/app"), false);
});

test("stateless tool routing headers reach the publisher without a session", () => {
  const request = new Request("https://worker.example/mcp", {
    method: "POST", headers: { "Mcp-Method": "tools/call", "Mcp-Name": "shell",
      "MCP-Protocol-Version": "2026-07-28", "Mcp-Session-Id": "stale" }
  });
  const [head] = requestBytes(request, "/_/fs", encode("{}"));
  const text = new TextDecoder().decode(head);
  assert.match(text, /\r\nmcp-method: tools\/call\r\n/);
  assert.match(text, /\r\nmcp-name: shell\r\n/);
  assert.match(text, /\r\nmcp-protocol-version: 2026-07-28\r\n/);
  assert.doesNotMatch(text, /stale|mcp-session-id/i);
});


test("staged binary upload offsets and receipts cross the tunnel", async () => {
  const request = new Request("https://worker.example/mcp", {
    method: "PUT", headers: { "upload-offset": "1048576", "content-type": "application/octet-stream",
      Authorization: "Bearer hidden", Cookie: "secret" },
  });
  const [header, body] = requestBytes(request, "/_/transfer/abc", Uint8Array.of(0, 255, 1));
  assert.match(new TextDecoder().decode(header), /upload-offset: 1048576/);
  assert.match(new TextDecoder().decode(header), /content-length: 3/);
  assert.doesNotMatch(new TextDecoder().decode(header), /hidden|cookie|secret/);
  assert.deepEqual([...body], [0, 255, 1]);
  assert.equal(retryable("PUT", "/_/transfer/abc", body), false);

  const socket = { send() {}, close() {} };
  const exchange = new Exchange(socket, new Request("https://worker.example/mcp", { method: "HEAD" }), () => {});
  const pending = exchange.send([]);
  exchange.receive(frame('HTTP/1.1 200 OK\r\nContent-Length: 12\r\nUpload-Offset: 12\r\nUpload-Length: 12\r\nUpload-Complete: true\r\nSsmcp-Transfer-Status: complete\r\nEtag: "hash"\r\nSet-Cookie: private\r\n\r\n'));
  const response = await pending;
  assert.equal(response.status, 200);
  assert.equal(response.body, null);
  assert.equal(response.headers.get("upload-offset"), "12");
  assert.equal(response.headers.get("upload-length"), "12");
  assert.equal(response.headers.get("upload-complete"), "true");
  assert.equal(response.headers.get("ssmcp-transfer-status"), "complete");
  assert.equal(response.headers.get("etag"), '"hash"');
  assert.equal(response.headers.get("set-cookie"), null);
  assert.equal(exchange.done, true);
});

const wasm = new WebAssembly.Module(readFileSync(new URL("../.wrangler/receiver/ssmcpd.wasm", import.meta.url)));
const upload = "/_/transfer/" + "1".repeat(32);
const codec = () => transferCodec(wasm, true, "PUT", upload);

test("file transport needs a publisher offer and an internal upload", () => {
  assert.equal(transferCodec(wasm, true, "PUT", upload, "off"), null);
  assert.equal(typeof transferCodec(wasm, true, "PUT", upload, "auto"), "function");
  for (const offered of [false, undefined]) assert.equal(transferCodec(wasm, offered, "PUT", upload), null);
  for (const method of ["POST", "HEAD", "DELETE"]) assert.equal(transferCodec(wasm, true, method, upload), null);
  for (const path of ["/", "/_/fs", "/_/transfer", upload + "?other"]) {
    assert.equal(transferCodec(wasm, true, "PUT", path), null);
  }
});

test("negotiated PUT preserves headers, payload and receipt across native LZ4 frames", async () => {
  const request = new Request("https://worker.example/mcp", { method: "PUT", headers: { "upload-offset": "23" } });
  const payload = encode("line of log data\n".repeat(32768));
  const sent = [];
  const socket = { send: part => sent.push(part), close() {} };
  const exchange = new Exchange(socket, request, () => {}, codec());
  const counters = { payload_bytes: 0, uncompressed_bytes: 0, compressed_blocks: 0 };
  const parts = requestBytes(request, upload, payload);
  const reply = exchange.send(parts, counters);
  assert.equal(sent.shift(), "ssmcp-connect-lz4-v1");
  assert.equal(sent.pop().byteLength, 0);
  assert.deepEqual(counters, {
    payload_bytes: sent.reduce((n, frame) => n + frame.byteLength, 0),
    uncompressed_bytes: parts[0].byteLength + payload.byteLength,
    compressed_blocks: sent.filter(frame => frame[0] === 1).length,
  });
  assert.ok(counters.compressed_blocks > 0);
  const publisher = codec();
  assert.equal(sent[0][0], 0);
  const head = new TextDecoder().decode(publisher(sent.shift(), false));
  assert.ok(head.includes("content-length: " + payload.length + "\r\n"));
  assert.ok(head.includes("upload-offset: 23\r\n"));
  assert.equal(sent[0][0], 1);
  assert.deepEqual([...sent[0].subarray(1, 3)], [63, 255]);
  assert.ok(sent.every(part => part.byteLength <= FRAME_SIZE));
  assert.ok(sent.reduce((sum, part) => sum + part.length, 0) < payload.length / 10);
  assert.deepEqual(Buffer.concat(sent.map(part => publisher(part, false))), Buffer.from(payload));

  const body = "verified".repeat(512);
  const response = publisher(encode("HTTP/1.1 200 OK\r\nContent-Length: " + body.length + "\r\n\r\n" + body), true);
  assert.equal(response[0], 1);
  exchange.receive(response.buffer);
  const accepted = await reply;
  assert.equal(accepted.status, 200);
  assert.equal(await new Response(accepted.body).text(), body);
});

test("literal blocks back off, resample, and reject malformed input", async () => {
  const sender = codec();
  const data = randomBytes(FRAME_SIZE - 1);
  const raw = sender(data, true);
  assert.equal(raw.length, FRAME_SIZE);
  assert.equal(raw[0], 0);
  assert.deepEqual(Buffer.from(sender(raw, false)), data);
  const zeros = new Uint8Array(4096);
  for (let i = 0; i < 7; i++) assert.equal(sender(zeros, true)[0], 0);
  assert.equal(sender(zeros, true)[0], 1);
  for (const invalid of [[0], [2, 1], [1, 64, 0, 1], [1, 4, 0, 0]]) {
    const exchange = new Exchange({ send() {}, close() {} }, new Request("https://worker.example"), () => {}, codec());
    const pending = exchange.send([]);
    exchange.receive(Uint8Array.from(invalid).buffer);
    assert.equal((await pending).status, 502);
  }
});

test("raw file statistics exclude failed frames and accumulate resumed sends", async () => {
  const request = new Request("https://worker.example/mcp", { method: "PUT" });
  const counters = { payload_bytes: 0, uncompressed_bytes: 0, compressed_blocks: 0 };
  const socket = {
    send(frame) { if (frame.byteLength === 11) throw new Error("disconnected"); },
    close() {},
  };
  const exchange = new Exchange(socket, request, () => {});
  const failed = await exchange.send([new Uint8Array(FRAME_SIZE + 11)], counters);
  assert.equal(failed.status, 502);
  assert.deepEqual(counters, { payload_bytes: FRAME_SIZE, uncompressed_bytes: FRAME_SIZE, compressed_blocks: 0 });
  const resumed = new Exchange(socket, request, () => {});
  const pending = resumed.send([new Uint8Array(42)], counters);
  resumed.receive(frame("HTTP/1.1 204 No Content\r\n\r\n"));
  assert.equal((await pending).status, 204);
  assert.deepEqual(counters, { payload_bytes: FRAME_SIZE + 42, uncompressed_bytes: FRAME_SIZE + 42, compressed_blocks: 0 });
});

test("only internal transfer GET forwards Range and records response frames", async () => {
  const request = new Request("https://worker.example/mcp", { headers: { Range: "bytes=7-9" } });
  const head = path => new TextDecoder().decode(requestBytes(request, path, new Uint8Array())[0]);
  assert.match(head(upload), /\r\nrange: bytes=7-9\r\n/);
  for (const path of ["/", "/_/fs", upload + "?x"]) assert.doesNotMatch(head(path), /\r\nrange:/);
  const wire = { payload_bytes: 0, uncompressed_bytes: 0, compressed_blocks: 0 };
  const sent = [], closed = [];
  const socket = { send(frame) { sent.push(frame); }, close(code) { closed.push(code); } };
  const exchange = new Exchange(socket, request, () => {}, transferCodec(wasm, true, "GET", upload));
  const response = exchange.send(requestBytes(request, upload, new Uint8Array()), wire);
  assert.equal(sent.some(frame => frame.byteLength === 0), false);
  assert.deepEqual(closed, []);
  const raw = encode("HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 7-9/10\r\nContent-Length: 3\r\n\r\nabc");
  const encoded = codec()(raw, true);
  exchange.receive(encoded.buffer);
  const reply = await response;
  assert.equal(reply.status, 206);
  assert.equal(reply.headers.get("content-range"), "bytes 7-9/10");
  assert.equal(await new Response(reply.body).text(), "abc");
  assert.deepEqual(closed, [1000]);
  assert.equal(wire.payload_bytes, encoded.byteLength);
  assert.equal(wire.uncompressed_bytes, raw.byteLength);
});

test("evictStaleIdlePeers closes oldest idle same-session sockets at limit without evicting busy or other publishers", () => {
  const closed = [];
  const makePeer = (id, name, busy, connectedAt) => ({
    name,
    session: "s1",
    busy,
    connectedAt,
    ws: { id, close(code, reason) { closed.push([id, code, reason]); } },
  });
  const other = makePeer("other-1", "light", false, 1);
  const sameName = [
    makePeer("old-legacy", "phk110", false, undefined),
    makePeer("busy-old", "phk110", true, 10),
    makePeer("idle-2", "phk110", false, 20),
    makePeer("idle-3", "phk110", false, 30),
  ];
  const all = [other, ...sameName];
  const result = evictStaleIdlePeers(all, sameName, 4);
  assert.deepEqual(closed, [["old-legacy", 1001, "stale"]]);
  assert.equal(result.sameName.length, 3);
  assert.equal(result.peers.length, 4);
  assert.equal(result.peers.some((p) => p.ws.id === "other-1"), true);

  // When all same-name sockets are busy, nothing is evicted so 503 backpressure applies.
  const allBusy = [makePeer("b1", "phk110", true, 1), makePeer("b2", "phk110", true, 2)];
  const busyResult = evictStaleIdlePeers(allBusy, allBusy, 2);
  assert.equal(busyResult.evicted.length, 0);
  assert.equal(busyResult.sameName.length, 2);
});

test("selectNewestIdlePeer prefers freshest idle socket for the target publisher and session", () => {
  const peers = [
    { name: "phk110", session: "s1", busy: false, connectedAt: 100, id: "stale" },
    { name: "phk110", session: "s1", busy: false, connectedAt: 300, id: "fresh" },
    { name: "phk110", session: "s1", busy: true, connectedAt: 400, id: "busy-newest" },
    { name: "light", session: "s2", busy: false, connectedAt: 500, id: "other" },
  ];
  assert.equal(selectNewestIdlePeer(peers, "phk110", "s1")?.id, "fresh");
  assert.equal(selectNewestIdlePeer(peers, "phk110", undefined)?.id, "fresh");
  assert.equal(selectNewestIdlePeer(peers, "phk110", "s2"), undefined);
});

test("Exchange records sent only after the start frame succeeds", async () => {
  const failingSocket = {
    send() { throw new Error("socket already closed"); },
    close() {},
  };
  const failed = new Exchange(failingSocket, new Request("https://worker.example/mcp", { method: "POST" }), () => {});
  const failedReply = await failed.send([encode("POST /_/fs HTTP/1.1\r\n\r\n")]);
  assert.equal(failedReply.status, 502);
  assert.equal(failed.sent, undefined);

  let sentFrames = 0;
  const partialSocket = {
    send() {
      sentFrames++;
      if (sentFrames === 2) throw new Error("mid-send reset");
    },
    close() {},
  };
  const partial = new Exchange(partialSocket, new Request("https://worker.example/mcp", { method: "POST" }), () => {});
  const partialReply = await partial.send([encode("POST /_/fs HTTP/1.1\r\n\r\n")]);
  assert.equal(partialReply.status, 502);
  assert.equal(partial.sent, true);
});
