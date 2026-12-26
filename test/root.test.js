import { terminalResult } from "../src/terminal.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Root } from "../src/root.js";

const wasm = new WebAssembly.Module(readFileSync(new URL("../.wrangler/receiver/ssmcpd.wasm", import.meta.url)));

async function setup(t, env = {}) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const sql = { exec(q,...args) {
    const rows = db.prepare(q).all(...args);
    return { toArray: () => rows, one: () => rows[0] };
  }};
  const devices = [];
  const calls = [];
  const publisher = { version: "2025-11-25", ready: 202, messages: [] };
  const send = async (peer, rpc, id, method, version) => {
    publisher.messages.push([rpc?.method ?? method, version]);
    if (method === "DELETE") return new Response(null);
    if (rpc.method === "initialize") return Response.json({ id: 1, result: { protocolVersion: publisher.version } },
      { headers: { "mcp-session-id": "channel-" + peer.name } });
    if (version === "2026-07-28") {
      assert.equal(id, undefined);
      assert.equal(rpc.params._meta["io.modelcontextprotocol/protocolVersion"], version);
      assert.deepEqual(rpc.params._meta["io.modelcontextprotocol/clientCapabilities"], {});
      return Response.json({ id: rpc.id, result: { resultType: "complete", content: [{ type: "text", text: "ok" }] } });
    }
    assert.equal(id, "channel-" + peer.name);
    if (rpc.method === "notifications/initialized") return new Response(null, { status: publisher.ready });
    calls.push([peer.name, rpc.params.arguments.command]);
    if (rpc.params.arguments.command === 'read {"path":"/SKILLS.md"}') {
      return Response.json({ id: rpc.id, result: { content: [{ type: "text", text: "manual" }],
        structuredContent: { path: "/SKILLS.md", text: "manual" } } });
    }
    const data = { path: "/", entries: [{ path: "/bin" }, { path: "/SKILLS.md" }], device: peer.name };
    if (rpc.params.arguments.command.startsWith("cd ")) data.context = "a".repeat(32);
    return Response.json({ id: rpc.id, result: { content: [{ type: "text", text: peer.name }], structuredContent: data } });
  };
  const root = new Root(sql, wasm, env);
  const headers = { "content-type": "application/json" };
  const request = (method, params, id, epoch = "A") => root.handle(new Request("https://relay.test/mcp", {
    method: method ? "POST" : "DELETE", headers,
    body: method ? JSON.stringify({ jsonrpc: "2.0", id, method, params }) : undefined,
  }), epoch, () => devices, send);
  const open = async () => {
    delete headers["mcp-session-id"];
    const init = await request("initialize", { protocolVersion: "2025-11-25" }, 1);
    headers["mcp-session-id"] = init.headers.get("mcp-session-id");
    assert.equal((await request("notifications/initialized")).status, 202);
    const tools = await (await request("tools/list", {}, 9)).json();
    assert.deepEqual(tools.result.tools.map(t => t.name), ["shell"]);
  };
  const shell = async (command, extra = {}) => (await (await request("tools/call",
    { name: "shell", arguments: { command, ...extra } }, 2)).json()).result;
  const modern = (method, params = {}, overrides = {}) => {
    const http = new Headers({ ...headers, "mcp-protocol-version": "2026-07-28", "mcp-method": method });
    if (params.name) http.set("mcp-name", params.name);
    for (const [key, value] of Object.entries(overrides)) {
      if (value === null) http.delete(key);
      else http.set(key, value);
    }
    const _meta = { "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientCapabilities": {}, ...params._meta };
    return root.handle(new Request("https://relay.test/mcp", { method: "POST", headers: http,
      body: JSON.stringify({ jsonrpc: "2.0", id: "rpc", method, params: { ...params, _meta } }),
    }), "A", () => devices, send);
  };
  return { root, devices, calls, request, open, shell, modern, publisher };
}

function verifyBrand(info) {
  assert.equal(info.name, "ssmcpd");
  assert.equal(info.version, "0.27.0");
  assert.equal(info.title, "SSMCP Worker Relay");
  assert.equal(info.websiteUrl, "https://github.com/LIghtJUNction/ssmcp-worker");
  assert.equal(info.icons.length, 1);
  const {src, mimeType, sizes} = info.icons[0];
  assert.equal(mimeType, "image/png");
  assert.deepEqual(sizes, ["256x256"]);
  assert.ok(src.startsWith("data:image/png;base64,"));
  const bytes = Buffer.from(src.split(",")[1], "base64");
  assert.equal(createHash("sha256").update(bytes).digest("hex"), "59b4ddecefe95b234b6ba5d5a7b3dfa10b1843173abcc6bcd3688e6a06af5252");
  assert.deepEqual([...bytes.subarray(0, 8)], [137,80,78,71,13,10,26,10]);
  assert.equal(bytes.readUInt32BE(16), 256);
  assert.equal(bytes.readUInt32BE(20), 256);
}

test("legacy initialize retains original schema before icon support", async t => {
  const { request, modern } = await setup(t);
  for (const version of ["2025-11-25", "2025-06-18", "2025-03-26"]) {
    const response = await request("initialize", { protocolVersion: version }, 1);
    assert.equal(response.status, 200);
    const result = (await response.json()).result;
    assert.equal(result.protocolVersion, version);
    if (version === "2025-11-25") verifyBrand(result.serverInfo);
    else assert.deepEqual(result.serverInfo, { name: "ssmcpd", version: "0.27.0" });
  }
  const result = (await (await modern("tools/call", { name: "shell", arguments: { command: "help" } })).json()).result;
  assert.deepEqual(result._meta["io.modelcontextprotocol/serverInfo"], { name: "ssmcpd", version: "0.27.0" });
});

test("modern discovery and direct listing need no initialization or session", async t => {
  const { modern, publisher } = await setup(t);
  for (const method of ["tools/list", "server/discover"]) {
    const response = await modern(method);
    assert.equal(response.status, 200);
    assert.equal(response.headers.has("mcp-session-id"), false);
    const { id, result } = await response.json();
    assert.equal(id, "rpc");
    assert.equal(result.resultType, "complete");
    verifyBrand(result._meta["io.modelcontextprotocol/serverInfo"]);
    assert.equal(result.cacheScope, "private");
    assert.equal(result.ttlMs, 0);
    if (method === "tools/list") assert.deepEqual(result.tools.map(tool => tool.name), ["shell"]);
    else {
      assert.deepEqual(result.capabilities, { tools: {} });
      assert.deepEqual(result.supportedVersions, ["2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26"]);
    }
  }
  assert.deepEqual(publisher.messages, []);
});

test("modern protocol and header errors are rejected before dispatch", async t => {
  const { modern, devices, publisher } = await setup(t);
  devices.push({ name: "light", session: "l" });
  const tool = { name: "shell", arguments: { command: "ls /bin" } };
  for (const header of [{ "mcp-method": "tools/list" }, { "mcp-method": null }, { "mcp-name": null },
    { "mcp-name": "other" }, { "mcp-name": "=?base64?!!!?=" }, { "mcp-protocol-version": null },
    { "mcp-protocol-version": "2025-11-25" }]) {
    const response = await modern("tools/call", tool, header);
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error.code, -32020);
  }
  const missing = await modern("tools/call", { ...tool, _meta: { "io.modelcontextprotocol/clientCapabilities": undefined } });
  assert.equal(missing.status, 400);
  assert.equal((await missing.json()).error.code, -32602);
  const future = await modern("tools/call", { ...tool, _meta: { "io.modelcontextprotocol/protocolVersion": "future" } },
    { "mcp-protocol-version": "future" });
  assert.equal(future.status, 400);
  const { error } = await future.json();
  assert.equal(error.code, -32022);
  assert.equal(error.data.requested, "future");
  assert.equal(error.data.supported[0], "2026-07-28");
  const ping = await modern("ping");
  assert.equal(ping.status, 404);
  assert.equal((await ping.json()).error.code, -32601);
  assert.deepEqual(publisher.messages, []);
});

test("modern shell scopes publisher sessions to one program and honors the negotiated legacy version", async t => {
  const { modern, devices, calls, publisher, open, request } = await setup(t);
  devices.push({ name: "light", session: "l" }, { name: "phone", session: "p" });
  publisher.version = "2025-06-18";
  await open(); // A stale client session header must not select the stateful path.
  const call = async command => {
    const response = await modern("tools/call", { name: "shell", arguments: { command } },
      { "mcp-name": "=?base64?c2hlbGw=?=" });
    assert.equal(response.headers.has("mcp-session-id"), false);
    const { result } = await response.json();
    assert.equal(result.resultType, "complete");
    return result;
  };
  await call("chroot /bin");
  assert.deepEqual(publisher.messages, [["initialize", "2025-11-25"], ["notifications/initialized", "2025-06-18"],
    ["tools/call", "2025-06-18"], ["DELETE", "2025-06-18"]]);
  publisher.messages.length = 0;
  await call("ls /_users/me/phone/bin && stat /_users/me/phone/bin");
  assert.deepEqual(calls.slice(-2), [["phone", "ls /bin"], ["phone", "stat /bin"]]);
  assert.deepEqual(publisher.messages.map(([method]) => method),
    ["initialize", "notifications/initialized", "tools/call", "tools/call", "DELETE"]);
  assert.equal((await request("ping", {}, 3)).status, 200);
  publisher.messages.length = 0;
  publisher.ready = 503;
  assert.equal((await call("ls /bin")).isError, true);
  assert.deepEqual(publisher.messages.map(([method]) => method), ["initialize", "notifications/initialized", "DELETE"]);
});

test("single MCP session follows live device membership, deduplicates channels and preserves paths", async t => {
  const { devices, calls, request, open, shell } = await setup(t);
  await open();
  assert.deepEqual((await shell("ls /_users/me")).structuredContent.entries, []);
  devices.push({ name: "phone", session: "p" }, { name: "light", session: "l" }, { name: "light", session: "l" });
  assert.deepEqual((await shell("ls /_users/me/")).structuredContent.entries.map(e => e.name), ["light","phone"]);
  assert.equal((await shell("ls /_users/me/light")).structuredContent.entries[0].path, "/_users/me/light/bin");
  assert.equal((await shell('ls {"path":"/_users/me/phone"}')).structuredContent.path, "/_users/me/phone");
  const ctx = (await shell("cd /_users/me/phone/bin")).structuredContent.context;
  assert.equal(ctx, "phone:" + "a".repeat(32));
  await shell("resume " + ctx + " ls");
  assert.deepEqual(calls.at(-1), ["phone", "resume " + "a".repeat(32) + " ls"]);
  devices.shift();
  assert.equal((await shell("ls /_users/me/phone")).isError, true);
  assert.equal(calls.length, 4);
  assert.equal((await request("ping", {}, 5, "B")).status, 404);
  assert.equal((await request(null)).status, 200);
  assert.equal((await request("ping", {}, 5)).status, 404);
});

test("ssmcpd parser handles lists, interpreters and context changes on the selected device", async t => {
  const { devices, calls, open, shell } = await setup(t);
  devices.push({ name: "phone", session: "p" }, { name: "light", session: "l" });
  await open();
  assert.equal((await shell("ls /")).structuredContent.entries.at(-1).path, "/_users");
  await shell("ls /_users/me/light && stat /_users/me/phone/bin");
  assert.deepEqual(calls.slice(-2), [["light","ls /"],["phone","stat /bin"]]);
  const script = "echo 'hello; world' | cat\n";
  await shell(script, { interpreter: "/_users/me/phone/bin/sh" });
  assert.equal(calls.at(-1)[0], "phone");
  assert.deepEqual(JSON.parse(calls.at(-1)[1].slice(5)), { path:"/bin/sh", args:{ args:["-c",script] } });
  await shell("chroot /bin");
  await shell("ls /_users/me/phone");
  assert.deepEqual(calls.at(-1), ["light","ls /_users/me/phone"]);
});

test("server and private user guides are read-only and available without devices", async t => {
  const { calls, request, open, shell } = await setup(t, {
    SSMCP_AGENTS_TEXT: "A世界", SSMCP_USER_AGENTS_TEXT: "personal",
    SSMCP_SKILLS_JSON: JSON.stringify({ server: { notes: "server notes" }, user: { other: "my notes" } }),
  });
  await open();
  const tool = (await (await request("tools/list", {}, 7)).json()).result.tools[0];
  assert.match(tool.description, /\/AGENTS\.md/);
  assert.doesNotMatch(tool.description, /personal|my notes/);
  const root = (await shell("ls /")).structuredContent.entries;
  assert.deepEqual(root.map(node => node.path), ["/AGENTS.md", "/_skills", "/_users"]);
  assert.equal(root[0].size, 7);
  assert.equal((await shell("stat /AGENTS.md")).structuredContent.mode, "0444");
  assert.equal((await shell("read /SKILLS.md")).structuredContent.text, "A世界");
  assert.deepEqual((await shell('read {"path":"/AGENTS.md","limit":3}')).structuredContent,
    { path: "/AGENTS.md", text: "A", offset: 0, next_offset: 1, size: 7, eof: false });
  assert.equal((await shell('read {"path":"/AGENTS.md","offset":1,"encoding":"base64"}')).structuredContent.base64,
    Buffer.from("世界").toString("base64"));
  assert.equal((await shell("read /AGENTS.md && read /_users/me/AGENTS.md")).structuredContent.stdout, "A世界personal");
  assert.deepEqual((await shell("ls /_users")).structuredContent.entries.map(e => e.name), ["me"]);
  assert.equal((await shell("read /_users/other/AGENTS.md")).isError, true);
  assert.deepEqual((await shell("ls /_skills")).structuredContent.entries.map(e => e.name), ["notes"]);
  assert.equal((await shell("read /_skills/notes/SKILL.md")).structuredContent.text, "server notes");
  assert.equal((await shell("read /_users/me/_skills/other/SKILL.md")).structuredContent.text, "my notes");
  assert.equal((await shell("read /_skills/other/SKILL.md")).isError, true);
  assert.equal((await shell("read /_users/me/phone/AGENTS.md")).isError, true);
  assert.deepEqual(calls, []);
});

test("device guides preserve mounts and fetch the publisher manual only on demand", async t => {
  const { calls, devices, open, shell } = await setup(t, {
    SSMCP_DEVICE_AGENTS_JSON: '{"light":"host guide","offline":"not available"}',
    SSMCP_SKILLS_JSON: { devices: { light: { build: "use cargo" } } },
  });
  devices.push({ name: "light", session: "a" }, { name: "phone", session: "b" });
  await open();
  const ls = (await shell("ls /_users/me/light")).structuredContent.entries;
  assert.deepEqual(ls.map(e => e.path), ["/_users/me/light/bin", "/_users/me/light/AGENTS.md", "/_users/me/light/_skills"]);
  calls.length = 0;
  assert.equal((await shell("read /_users/me/light/AGENTS.md")).structuredContent.text, "host guide");
  assert.equal((await shell("read /_users/me/light/SKILLS.md")).structuredContent.text, "host guide");
  assert.equal((await shell("read /_users/me/phone/AGENTS.md")).structuredContent.text, "");
  assert.equal((await shell("read /_users/me/offline/AGENTS.md")).isError, true);
  assert.equal((await shell("stat /_users/me/light/_skills/build/SKILL.md")).structuredContent.mode, "0444");
  assert.deepEqual((await shell("ls /_users/me/light/_skills")).structuredContent.entries.map(e => e.name), ["build", "ssmcp"]);
  assert.equal((await shell("read /_users/me/light/_skills/build/SKILL.md")).structuredContent.text, "use cargo");
  assert.equal((await shell("read /_users/me/phone/_skills/build/SKILL.md")).isError, true);
  for (const command of ['write {"path":"/AGENTS.md","text":"none"}', "exec /_skills/build/SKILL.md",
    "create /_users/me/AGENTS.md", "edit /_users/me/light/SKILLS.md", "exec /_users/me/phone/_skills/ssmcp/SKILL.md"]) {
    assert.equal((await shell(command)).isError, true);
  }
  assert.deepEqual(calls, []);
  const manual = await shell("read /_users/me/light/_skills/ssmcp/SKILL.md");
  assert.equal(manual.structuredContent.path, "/_users/me/light/_skills/ssmcp/SKILL.md");
  assert.equal(manual.structuredContent.text, "manual");
  assert.deepEqual(calls, [["light", 'read {"path":"/SKILLS.md"}']]);
  await shell("chroot /_users/me/light/bin");
  await shell("read /_users/me/light/AGENTS.md");
  assert.deepEqual(calls.at(-1), ["light", "read /AGENTS.md"]);
  await shell("chroot /bin");
  await shell("read /_users/me/AGENTS.md");
  assert.deepEqual(calls.at(-1), ["light", "read /_users/me/AGENTS.md"]);
});

test("malformed guide settings do not prevent authorized mounted operations", async t => {
  const { calls, devices, open, shell } = await setup(t, { SSMCP_DEVICE_AGENTS_JSON: "invalid" });
  devices.push({ name: "light", session: "a" });
  await open();
  assert.match((await shell("read /AGENTS.md")).structuredContent.text, /settings are invalid/);
  await shell("ls /_users/me/light/bin");
  assert.deepEqual(calls, [["light", "ls /bin"]]);
});

test("root shell routes per stage to configured peers without a local publisher", async t => {
  const { devices, calls, open, shell, modern } = await setup(t, {
    SSMCP_SHARE_AUTHORITY: "relay.test", SSMCP_USER: "owner", GITHUB_OWNER_ID: "12",
    SSMCP_SHARE_PEERS: { "peer.example": "PAIR_KEY" }, PAIR_KEY: "c".repeat(64),
  });
  const sent = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const { request } = JSON.parse(JSON.parse(options.body).payload);
    sent.push(request);
    const { path } = request;
    return Response.json({ structuredContent: { path, text: "yes" }, content: [{ type: "text", text: "yes" }] });
  });
  await open();
  assert.ok((await shell("ls /")).structuredContent.entries.some(n => n.name === "_shared"));
  assert.equal((await shell("ls /_shared")).structuredContent.entries[0].name, "peer.example");
  const path = "/_users/alice@peer.example/~light/docs/item";
  const alias = "/_shared/peer.example/docs~notes/item";
  assert.equal((await shell("read " + path + " && read " + alias)).structuredContent.stdout, "yesyes");
  await shell("write " + JSON.stringify({ path, text: "draft" }));
  await shell("exec " + alias + " {}");
  assert.deepEqual(sent, [{ op: "read", path }, { op: "read", path: alias },
    { op: "write", path, text: "draft" }, { op: "exec", path: alias, args: {} }]);
  assert.deepEqual(calls, []);
  devices.push({ name: "light", session: "a" });
  await open();
  await shell("chroot /docs");
  await shell("ls /_shared");
  assert.deepEqual(calls.at(-1), ["light", "ls /_shared"]);
  assert.equal(sent.length, 4);
  const reply = await modern("tools/call", { name: "shell", arguments: { command: "read " + alias } });
  const { result } = await reply.json();
  assert.equal(result.resultType, "complete");
  assert.equal(result.structuredContent.text, "yes");
  assert.deepEqual(sent.at(-1), { op: "read", path: alias });
});

test("modern publishers can serve an ordinary call in a single exchange", async t => {
  const { modern, publisher, devices, calls } = await setup(t);
  devices.push({ name: "light", session: "l", stateless: true });
  const call = command => modern("tools/call", { name: "shell", arguments: { command } });
  const { result } = await (await call("stat /_users/me/light/bin")).json();
  assert.equal(result.content[0].text, "ok");
  assert.deepEqual(publisher.messages, [["tools/call", "2026-07-28"]]);
  publisher.messages.length = 0;
  await call("cd /bin && pwd");
  assert.deepEqual(calls.at(-1), ["light", "cd /bin && pwd"]);
  assert.deepEqual(publisher.messages.map(([name]) => name), [
    "initialize", "notifications/initialized", "tools/call", "DELETE"
  ]);
});

test("terminal requests get only lines, without changing subsequent listing calls", async t => {
  const { modern, devices, request, open, shell } = await setup(t);
  devices.push({ name: "light", session: "1" }, { name: "phone", session: "2" });
  const params = { name: "shell", arguments: { command: "ls /_users/me" }, _meta: { "ssmcp.dev/terminal": "text" } };
  const check = result => {
    assert.equal(result.structuredContent, undefined);
    assert.deepEqual(result.content, [{ type: "text", text: "light/\nphone/" }]);
  };
  const modernReply = await (await modern("tools/call", params)).json();
  assert.equal(modernReply.result.resultType, "complete");
  check(modernReply.result);
  await open();
  check((await (await request("tools/call", params, 3)).json()).result);
  assert.deepEqual((await shell("ls /_users/me")).structuredContent.entries.map(e => e.name), ["light", "phone"]);
});

test("terminal preserves raw streams, errors and arbitrary JSON", () => {
  const params = { name: "shell", arguments: { command: "ls" }, _meta: { "ssmcp.dev/terminal": "text" } };
  const render = (structuredContent, extra = {}) => terminalResult(params, { structuredContent, ...extra }).content[0].text;
  assert.equal(render({ entries: [] }), "");
  assert.equal(render({ entries: [{ name: "a\nb" }, { name: "文 档", kind: "directory" }] }), "a\\nb\n文 档/");
  const json = '{"entries":[]}';
  assert.equal(render({ exitCode: 0, stdout: json, stderr: "" }), json);
  assert.equal(render({ exitCode: 2, stdout: "out\n", stderr: "err\n" }, { isError: true }), "out\nerr\n[exit 2]");
  const error = { isError: true, structuredContent: { error_code: 1 }, content: [{ type: "text", text: "offline" }] };
  assert.equal(terminalResult(params, error), error);
  params.arguments = { command: "read /a" };
  assert.equal(render({ path: "/a", text: json }), json);
  params.arguments = { command: "pwd" };
  assert.equal(render({ root: "/", cwd: "/home" }), "/home");
  params.arguments = { command: "ls", interpreter: "/bin/bash" };
  const custom = { structuredContent: { entries: [] }, content: [{ type: "text", text: json }] };
  assert.equal(terminalResult(params, custom), custom);
});


test("file receiver discovery and dispatch work in both MCP versions and respect chroot", async t => {
  const { root, modern, devices, request, open, shell, calls } = await setup(t);
  const received = [];
  root.transfers = {
    async receive(args, ctx) {
      received.push({ args, restricted: ctx.restricted });
      return ctx.restricted ? { isError: true, content: [{ type: "text", text: "account root required" }] } :
        { content: [{ type: "text", text: "received" }] };
    },
    async command(command, ctx, file) {
      if (command.startsWith("receive_file ")) return this.receive({ ...JSON.parse(command.slice(13)), file }, ctx);
      return null;
    },
  };
  const catalog = (await (await modern("tools/list")).json()).result.tools;
  assert.deepEqual(catalog.map(t => t.name), ["shell", "receive_file"]);
  assert.deepEqual(catalog[1]._meta["openai/fileParams"], ["file"]);
  const args = { file: { download_url: "https://files.example/file?private=1", file_id: "file_test" },
    destination: "/_users/me/light/files/item.bin" };
  const direct = { name: "receive_file", arguments: args };
  const stateless = (await (await modern("tools/call", direct)).json()).result;
  assert.equal(stateless.resultType, "complete");
  assert.equal(stateless.content[0].text, "received");
  assert.equal((await modern("tools/call", direct, { "mcp-name": "shell" })).status, 400);
  root.transfers = null;
  devices.push({ name: "light", session: "a" });
  await open();
  root.transfers = { receive: async (a, c) => {
    received.push({ args: a, restricted: c.restricted });
    return c.restricted ? { isError: true, content: [] } : { content: [] };
  }, command: async () => null };
  assert.deepEqual((await (await request("tools/list", {}, 7)).json()).result.tools.map(t => t.name), ["shell", "receive_file"]);
  await request("tools/call", direct, 8);
  assert.deepEqual(received.at(-1), { args, restricted: false });
  assert.deepEqual(calls, []);
  await shell("chroot /files");
  assert.deepEqual((await (await request("tools/list", {}, 9)).json()).result.tools.map(t => t.name), ["shell"]);
  assert.equal((await (await request("tools/call", direct, 10)).json()).result.isError, true);
});

test("file expansion stays at the root and never reaches the filesystem router", async t => {
  const { root, open, shell, calls } = await setup(t);
  await open();
  const received = [];
  root.transfers = {
    async command(command, ctx, file) {
      received.push({ command, restricted: ctx.restricted, file });
      return { content: [{ type: "text", text: "queued" }] };
    },
  };
  const file = { download_url: "https://files.example/file?private=1", file_id: "file_test" };
  assert.equal((await shell('receive_file {"destination":"/_users/me/light/files/a"}', { file })).content[0].text, "queued");
  assert.deepEqual(received[0].file, file);
  assert.equal((await shell("echo hi", { file, interpreter: "/_users/me/light/bash" })).isError, true);
  assert.deepEqual(calls, []);
});

test("legacy agents register on ordinary calls and deliver only through their own next result", async t => {
  const { root, open, request, shell } = await setup(t);
  await open();
  await shell("ls /_users/me");
  await open();
  const first = (await shell("agent list")).structuredContent;
  assert.equal(first.agents.length, 2);
  const recipient = first.agents.find(a => a.address !== first.address).address;
  assert.match(recipient, /^ag-[0-9a-f]{32}$/);
  const name = (await shell('agent name {"name":"review"}')).structuredContent;
  assert.deepEqual(name, { address: first.address, name: "review" });
  const message = "编译完成\nagent list && echo hi";
  const sent = await shell("agent send " + JSON.stringify({ to: recipient, text: message }));
  assert.equal(sent.structuredContent.queued, true);
  assert.equal((await shell("agent inbox")).structuredContent.agent_inbox.messages.length, 0);
  assert.equal((await request("ping", {}, 4)).status, 200);
  const sid = root.sql.exec("SELECT id FROM root_sessions ORDER BY rowid LIMIT 1").one().id;
  const call = async (method, params = {}) => root.handle(new Request("https://relay.test/mcp", {
    method: method ? "POST" : "DELETE", headers: { "content-type": "application/json", "mcp-session-id": sid },
    body: method ? JSON.stringify({ jsonrpc: "2.0", method, id: 6, params }) : undefined,
  }), "A", () => [], () => assert.fail("unexpected publisher call"));
  const tools = (await (await call("tools/list")).json()).result.tools;
  assert.match(tools[0].description, /agent list/);
  assert.equal(tools[0].inputSchema.properties.agent_id.type, "string");
  const failed = (await (await call("tools/call", { name: "shell", arguments: { command: "read /offline" } })).json()).result;
  assert.equal(failed.isError, true);
  assert.equal(failed.content.length, 2);
  assert.ok(!JSON.stringify(failed).includes(sid));
  const inbox = JSON.parse(failed.content[1].text).agent_inbox;
  assert.equal(inbox.address, recipient);
  assert.equal(inbox.untrusted, true);
  assert.equal(inbox.remaining, 0);
  assert.equal(inbox.messages.length, 1);
  assert.equal(inbox.messages[0].text, message);
  assert.equal(inbox.messages[0].id, sent.structuredContent.id);
  assert.equal(inbox.messages[0].from, first.address);
  assert.ok(Number.isSafeInteger(inbox.messages[0].sent_at));
  const again = (await (await call("tools/call", { name: "shell", arguments: { command: "agent inbox" } })).json()).result;
  assert.deepEqual(again.structuredContent.agent_inbox.messages, []);
  assert.equal(again.content.length, 1);
  assert.equal((await call(null)).status, 200);
  assert.deepEqual((await shell("agent list")).structuredContent.agents, [name]);
});

test("stateless inbox identities are private, account scoped and distinct from conversation IDs", async t => {
  const { root, modern, calls, devices } = await setup(t);
  devices.push({ name: "light", session: "a" });
  const id = "private-session-abcdefghijkl";
  const invoke = async (command, { meta, agent_id, principal = "client1", epoch = "A" } = {}) => {
    const params = { name: "shell", arguments: { command, agent_id }, _meta: {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {}, ...meta,
    } };
    const response = await root.handle(new Request("https://relay.test/mcp", {
      method: "POST", headers: { "content-type": "application/json", "mcp-method": "tools/call",
        "mcp-protocol-version": "2026-07-28", "mcp-name": "shell" },
      body: JSON.stringify({ jsonrpc: "2.0", method: "tools/call", id: 42, params }),
    }), epoch, () => [], () => assert.fail("unexpected publisher call"), "aud", { owner: principal });
    return (await response.json()).result;
  };
  assert.equal((await invoke("agent whoami")).isError, true);
  for (const agent_id of ["short", "ag-" + "1".repeat(32), " " + id, id + " ", id + "\nctrl", "界".repeat(43)]) {
    assert.equal((await invoke("agent whoami", { agent_id })).isError, true);
  }
  assert.equal((await invoke("agent whoami", { agent_id: id, meta: { "ssmcp/agentId": id + "x" } })).isError, true);
  const me = (await invoke("agent whoami", { agent_id: id })).structuredContent;
  const metadata = (await invoke("agent whoami", { meta: { "ssmcp/agentId": id, "openai/session": id } })).structuredContent;
  assert.deepEqual(metadata, me);
  const conversation = (await invoke("agent whoami", { meta: { "openai/session": id } })).structuredContent;
  assert.notEqual(conversation.address, me.address);
  const other = (await invoke("agent list", { principal: "client2", agent_id: id })).structuredContent;
  assert.equal(other.agents.length, 3);
  assert.notEqual(other.address, me.address);
  assert.ok(!JSON.stringify(other).includes(id));
  const unrelated = (await invoke("agent list", { epoch: "B", agent_id: id })).structuredContent;
  assert.equal(unrelated.agents.length, 1);
  assert.notEqual(unrelated.address, me.address);
  const send = "agent send " + JSON.stringify({ to: me.address, text: "pass" });
  assert.equal((await invoke(send, { epoch: "B", agent_id: id })).isError, true);
  assert.equal((await invoke(send, { principal: "client2", agent_id: id })).structuredContent.queued, true);
  assert.equal((await invoke("agent inbox", { meta: { "openai/session": id } })).structuredContent.agent_inbox.messages.length, 0);
  const project = () => invoke("ls /_users/me", { agent_id: id, meta: { "ssmcp.dev/terminal": "text" } });
  const replies = await Promise.all([project(), project()]);
  assert.deepEqual(replies.map(r => r.content.length).sort(), [1, 2]);
  const reply = replies.find(r => r.content.length === 2);
  assert.equal(reply.resultType, "complete");
  assert.equal(reply.structuredContent, undefined);
  assert.equal(reply.content[0].text, "");
  assert.equal(JSON.parse(reply.content[1].text).agent_inbox.messages[0].from, other.address);
  await modern("tools/call", { name: "shell", arguments: { command: "ls /bin", agent_id: id } });
  assert.deepEqual(calls, [["light", "ls /bin"]]);
});

test("bounded FIFO batches, self-send, malformed messages and expiry", async t => {
  const { open, root, shell } = await setup(t);
  await open();
  const { address: to } = (await shell("agent whoami")).structuredContent;
  const send = (text, extra) => shell("agent send " + JSON.stringify({ to, text, ...extra }));
  assert.equal((await send("self")).content.length, 1);
  assert.equal((await shell("agent inbox")).structuredContent.agent_inbox.messages[0].text, "self");
  for (const body of ["", "  ", "汉".repeat(1366), "\0", 42]) assert.equal((await send(body)).isError, true);
  assert.equal((await send("valid", { from: to })).isError, true);
  assert.equal((await shell("agent list && ls /_users/me")).isError, true);
  assert.equal((await shell("agent name " + JSON.stringify({ name: "alice\nadmin" }))).isError, true);
  assert.equal((await shell('agent name {"name":"' + "汉".repeat(22) + '"}')).isError, true);
  const sender = "private-sender-abcdefghijkl";
  const sendOther = text => shell("agent send " + JSON.stringify({ to, text }), { agent_id: sender });
  for (let i = 0; i < 64; i++) assert.equal((await sendOther(String(i))).structuredContent.queued, true);
  assert.equal((await sendOther("overflow")).isError, true);
  const batch = (await shell("agent inbox")).structuredContent.agent_inbox;
  assert.deepEqual(batch.messages.map(m => m.text), ["0","1","2","3","4","5","6","7"]);
  assert.equal(batch.remaining, 56);
  const normal = await shell("ls /_users/me");
  assert.deepEqual(normal.structuredContent.entries, []);
  assert.equal(JSON.parse(normal.content[1].text).agent_inbox.messages[0].text, "8");
  root.sql.exec("UPDATE agent_mailboxes SET expires=0 WHERE address=?", to);
  assert.equal((await sendOther("expired")).isError, true);
  assert.equal(root.sql.exec("SELECT count(*) AS n FROM agent_messages").one().n, 0);
  assert.notEqual((await shell("agent whoami")).structuredContent.address, to);
});

test("receive_file drains the same inbox and chroot disables agent commands and delivery", async t => {
  const { open, root, shell, request, devices } = await setup(t);
  devices.push({ name: "light", session: "a" });
  await open();
  const agent_id = "private-file-abcdefghijkl";
  const { address: to } = (await shell("agent whoami", { agent_id })).structuredContent;
  const send = () => shell("agent send " + JSON.stringify({ to, text: "done" }));
  await send();
  root.transfers = {
    command: async () => null,
    receive: async args => {
      assert.deepEqual(args, { destination: "dst" });
      return { content: [{ type: "text", text: "received" }] };
    },
  };
  const result = (await (await request("tools/call", { name: "receive_file", arguments: { destination: "dst", agent_id } }, 3)).json()).result;
  assert.equal(result.content[0].text, "received");
  assert.equal(JSON.parse(result.content[1].text).agent_inbox.messages[0].text, "done");
  await send();
  assert.equal((await shell("chroot /files", { agent_id })).content.length, 1);
  assert.equal((await shell("agent list", { agent_id })).isError, true);
  assert.equal((await shell("ls /", { agent_id })).content.length, 1);
  assert.equal(root.sql.exec("SELECT count(*) AS n FROM agent_messages").one().n, 1);
});
