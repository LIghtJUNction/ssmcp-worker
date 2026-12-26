import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { now } from "../src/auth.js";
import { Federation, peerPath } from "../src/federation.js";

const from = "inbox.example";
const to = "files.example:8443";
const origin = "https://" + from;
const user = "125@" + from;
const peerUser = "/_users/alice@" + to;
const docs = peerUser + "/~light/docs";
const inbox = "/_shared/" + to;
const digest = "e".repeat(64);
const shared = randomBytes(32).toString("hex");
const config = (self, other, owner, name, grants = {}) => ({
  SSMCP_USER: name, GITHUB_OWNER_ID: owner, SSMCP_SHARE_AUTHORITY: self, PAIR: shared,
  SSMCP_SHARE_PEERS: JSON.stringify({ [other]: "PAIR" }), SSMCP_SHARE_GRANTS: JSON.stringify(grants),
});
const grant = (path, permissions, extra) => ({ path: "/_users/me/light/" + path, user, permissions,
  expires_at: now() + 600, ...extra });
const sender = config(from, to, "125", "bob");
const receiver = config(to, from, "222", "alice", {
  notes: grant("docs", "r-x"), draft: grant("text", "rw-"), private: grant("bill", "r--"),
  check: grant("status", "--x", { sha256: digest }), old: grant("old", "r--", { expires_at: now() - 1 }),
  others: grant("other", "r--", { user: "126@" + from }),
});

function database(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  return { exec(statement, ...params) {
    const rows = db.prepare(statement).all(...params);
    return { toArray: () => rows, one: () => rows[0] };
  } };
}

// An independent implementation of Meter's signed JSON envelope.
function sign(request, extra = {}) {
  const payload = JSON.stringify({ iss: from, aud: to, sub: "125", name: "bob", issued: now(),
    nonce: randomBytes(16).toString("hex"), request, ...extra });
  const key = createHmac("sha256", shared).update("SSMCP share v1 POST /mcp/_shares/peer").digest();
  return { payload, mac: createHmac("sha256", key).update(payload).digest("hex") };
}

const inbound = envelope => new Request("https://" + to + peerPath, {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(envelope),
});

test("signed exact account resolution survives hibernation without reusing an approval", async t => {
  const sql = database(t);
  const site = new Federation(sql, receiver);
  const op = { op: "resolve", path: peerUser };
  const identity = sign(op);
  const reply = await site.incoming(inbound(identity));
  assert.equal(reply.status, 200);
  assert.deepEqual(await reply.json(), { id: "222@" + to });
  const restarted = new Federation(sql, receiver);
  for (const invalid of [identity, sign(op, { issued: now() - 60 }), sign(op, { aud: from }),
    sign({ op: "resolve", path: "/_users/unknown@" + to }), { ...sign(op), mac: "0".repeat(64) }]) {
    assert.equal((await restarted.incoming(inbound(invalid))).status, 403);
  }
});

test("two configured relays list and read only the granted native paths", async t => {
  const source = new Federation(database(t), receiver);
  const visitor = new Federation(database(t), sender);
  const calls = [];
  const requests = [];
  const publish = async (host, query) => {
    calls.push([host, query]);
    const data = query.op === "ls" ? { kind: "directory", entries: [{ name: "共享.txt", kind: "file" }] } :
      query.op === "stat" ? { kind: "file", mode: "0400" } : { text: "example" };
    return Response.json(data, { headers: { "x-ssmcp-export": "1" } });
  };
  t.mock.method(globalThis, "fetch", async (url, options) => {
    requests.push([url, options]);
    return source.incoming(new Request(url, options), publish);
  });
  const run = cmd => visitor.shell(cmd, origin);
  assert.equal((await run("ls /_shared")).structuredContent.entries[0].name, to);
  const entries = (await run("ls " + inbox)).structuredContent.entries;
  assert.deepEqual(entries.map(item => item.name), ["docs~notes", "text~draft", "bill~private", "status~check"]);
  assert.equal(entries[0].source, docs);
  const folder = entries[0].path;
  const child = (await run("ls " + folder)).structuredContent.entries[0].path;
  assert.equal(child, folder + "/共享.txt");
  const range = { path: child, offset: 7, limit: 8 };
  assert.equal((await run("read " + JSON.stringify(range))).structuredContent.text, "example");
  assert.deepEqual(calls[1], ["light", { op: "read", path: "/docs/共享.txt", offset: 7, limit: 8 }]);
  assert.equal((await run("stat " + docs + "/共享.txt")).structuredContent.kind, "file");
  assert.equal((await run("read " + docs + "/共享.txt")).structuredContent.text, "example");
  assert.equal(requests[0][0], "https://" + to + peerPath);
  assert.deepEqual(requests[0][1].headers, { "content-type": "application/json" });
  assert.equal(requests[0][1].redirect, "error");
  const count = calls.length;
  for (const command of ["read " + docs + "-other/file", "read " + inbox + "/bill~private/sibling",
    "read " + peerUser + "/~phone/docs/file", "read " + docs + "/.config", "read " + docs + "/../bill",
    "read " + peerUser + "/~light/old", "read " + peerUser + "/~light/other",
    "exec " + docs + "/child", "write " + JSON.stringify({ path: docs + "/child", text: "x" })]) {
    assert.equal((await run(command)).isError, true, command);
  }
  assert.equal(calls.length, count);
});

test("write and argument-free exec require exact grants and never forward a caller's digest", async t => {
  const source = new Federation(database(t), receiver);
  const visitor = new Federation(database(t), sender);
  const calls = [];
  const publish = async (host, query) => {
    calls.push(query);
    return Response.json({ status: "ok" }, { headers: { "x-ssmcp-export": "1" } });
  };
  t.mock.method(globalThis, "fetch", (url, options) => source.incoming(new Request(url, options), publish));
  const target = peerUser + "/~light/";
  const execute = inbox + "/status~check";
  const run = cmd => visitor.shell(cmd, origin);
  const write = fields => "write " + JSON.stringify({ path: target + "text", ...fields });
  assert.equal((await run(write({ text: "写入" }))).structuredContent.status, "ok");
  assert.equal((await run(write({ base64: "AQI=" }))).structuredContent.status, "ok");
  assert.equal((await run("exec " + execute + " {}")).structuredContent.status, "ok");
  assert.deepEqual(calls, [{ op: "write", path: "/text", text: "写入" },
    { op: "write", path: "/text", base64: "AQI=" }, { op: "exec", path: "/status", sha256: digest }]);
  for (const command of ["exec " + execute + ' {"args":["x"]}', "exec " + target + "text",
    "exec " + JSON.stringify({ path: execute, sha256: digest }), "read " + execute,
    write({ base64: "AQI=", text: "x" }), write({ base64: "invalid" }),
    write({ text: "x".repeat(262145) }), write({ path: target + "bill", text: "x" })]) {
    assert.equal((await run(command)).isError, true, command.slice(0, 90));
  }
  assert.equal(calls.length, 3);
  const active = sign({ op: "exec", path: execute, args: {} });
  const statuses = await Promise.all([1, 2].map(async () => (await source.incoming(inbound(active), publish)).status));
  assert.deepEqual(statuses.sort(), [200, 403]);
  assert.equal(calls.length, 4);
});

test("only paired authorities participate, and removal of a grant stops later reads", async t => {
  const sql = database(t);
  const site = new Federation(sql, sender);
  let sent = false;
  t.mock.method(globalThis, "fetch", () => { sent = true; });
  for (const config of [{}, { ...sender, SSMCP_SIGNING_KEY: shared }, { ...sender, PAIR: "short" },
    { ...sender, SSMCP_SHARE_PEERS: "not json" }]) {
    assert.equal((await new Federation(sql, config).shell("ls /_shared", origin)).isError, true);
  }
  assert.equal((await site.shell("read " + docs + "/a", "https://another.example")).isError, true);
  assert.equal((await site.shell("ls /_shared/unlisted.example", origin)).isError, true);
  assert.equal(sent, false);
  const ask = () => inbound(sign({ op: "read", path: docs + "/a" }));
  const publisher = async () => Response.json({ text: "file" }, { headers: { "x-ssmcp-export": "1" } });
  const active = new Federation(sql, receiver);
  assert.equal((await active.incoming(ask(), publisher)).status, 200);
  assert.equal((await active.incoming(ask(), () => Response.json({ text: "old publisher" }))).status, 403);
  const revoked = new Federation(sql, { ...receiver, SSMCP_SHARE_GRANTS: "{}" });
  assert.equal((await revoked.incoming(ask(), publisher)).status, 403);
});
