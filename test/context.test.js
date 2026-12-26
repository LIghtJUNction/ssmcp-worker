import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { admin, adminPath } from "../src/admin.js";
import { contextPath } from "../src/context.js";
import { Devices } from "../src/device.js";
import { Root } from "../src/root.js";

const wasm = new WebAssembly.Module(readFileSync(new URL("../.wrangler/receiver/ssmcpd.wasm", import.meta.url)));
const origin = "https://relay.example.org";
const env = { SSMCP_SIGNING_KEY: "b".repeat(64), SSMCP_USER: "owner", GITHUB_OWNER_ID: "42",
  GITHUB_CLIENT_ID: "testclientid", SSMCP_USER_AGENTS_TEXT: "personal default",
  SSMCP_SKILLS_JSON: { server: { basic: "built-in" } } };

function setup(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const sql = { exec(statement, ...params) {
    const rows = db.prepare(statement).all(...params);
    return { toArray: () => rows, one: () => rows[0] };
  } };
  const devices = new Devices(sql, { ...env });
  const root = new Root(sql, wasm, env);
  const peers = () => [{ name: "light", session: "session" }];
  const audience = () => devices.publisher.audience(new URL(origin));
  const shell = (command, relay = root) => relay.shell({ links: [] }, { command }, peers,
    () => assert.fail("unexpected device call"), audience());
  const visit = (path, Cookie = "", form, Origin = origin) => {
    const url = new URL(path, origin);
    return admin(new Request(url, { method: form ? "POST" : "GET", headers: { Cookie, Origin },
      body: form && new URLSearchParams(form) }), url, devices, peers, root.guides);
  };
  const cookie = response => response.headers.get("Set-Cookie").split(";")[0];
  const login = async () => {
    devices.start = async () => Response.json({ device_code: "fixture", user_code: "TEST-CODE", expires_in: 300 });
    devices.poll = async (code, client, time, onOwner) => onOwner();
    const pending = cookie(await visit(adminPath, "", { action: "login" }));
    assert.equal((await visit(contextPath, pending)).status, 401);
    return cookie(await visit(adminPath, pending, { action: "finish" }));
  };
  return { shell, visit, login, devices, root, audience, sql };
}

const path = value => contextPath + "?path=" + encodeURIComponent(value);
const revision = async response => (await response.text()).match(/name="revision" value="([^"]+)"/)[1];

test("only the local owner can edit, reset and add three layers of MCP context", async t => {
  const { visit, login, shell, devices, sql } = setup(t);
  const owner = await login();
  assert.equal((await visit(contextPath)).status, 401);
  const index = await (await visit(contextPath, owner)).text();
  assert.match(index, /服务器/);
  assert.match(index, /当前用户/);
  assert.match(index, /设备 · light/);
  const form = { action: "save", body: "new", revision: "default" };
  assert.equal((await visit(path("/AGENTS.md"), "", form)).status, 403);
  assert.equal((await visit(path("/AGENTS.md"), owner, form, "https://other.example")).status, 403);
  assert.equal((await visit(path("/_users/me/unknown/AGENTS.md"), owner, form)).status, 404);
  assert.equal((await visit(path("/_users/other/AGENTS.md"), owner, form)).status, 404);
  assert.equal((await visit(path("/_users/me/AGENTS.md"), owner, { ...form, body: "汉".repeat(22000) })).status, 413);
  const create = await visit(contextPath + "?scope=/_users/me&skill=demo", owner);
  assert.equal(create.headers.get("Location"), path("/_users/me/_skills/demo/SKILL.md"));
  for (const scope of ["", "/_users/me", "/_users/me/light"]) {
    for (const file of ["/AGENTS.md", "/_skills/demo/SKILL.md"]) {
      const target = scope + file;
      const body = "guide " + target;
      assert.equal((await visit(path(target), owner, { ...form, body })).status, 303);
      assert.equal((await shell("read " + target)).structuredContent.text, body);
      assert.equal((await shell("write " + JSON.stringify({ path: target, text: "no" }))).isError, true);
      assert.equal((await shell("read " + target, new Root(sql, wasm, env))).structuredContent.text, body);
    }
  }
  devices.env.GITHUB_OWNER_ID = "73";
  assert.equal((await visit(contextPath, owner)).status, 401);
  assert.equal((await shell("read /_users/me/AGENTS.md")).structuredContent.text, "personal default");
  assert.equal((await shell("read /_users/me/light/_skills/demo/SKILL.md")).isError, true);
});

test("stale edits preserve drafts, clearing overrides restores defaults or removes custom skills", async t => {
  const { visit, login, shell } = setup(t);
  const owner = await login();
  for (const [target, original] of [["/_users/me/AGENTS.md", "personal default"],
    ["/_skills/basic/SKILL.md", "built-in"], ["/_skills/new/SKILL.md", null]]) {
    const route = path(target);
    const save = async (action, version, body = "new text") => visit(route, owner, { action, revision: version, body });
    assert.equal((await save("save", "default")).status, 303);
    const first = await revision(await visit(route, owner));
    assert.equal((await save("save", first, "updated")).status, 303);
    const conflict = await save("save", first, "<draft>");
    assert.equal(conflict.status, 409);
    assert.match(await conflict.text(), /&lt;draft&gt;/);
    assert.equal((await save("reset", first)).status, 409);
    assert.equal((await shell("read " + target)).structuredContent.text, "updated");
    const current = await revision(await visit(route, owner));
    assert.equal((await save("reset", current)).status, 303);
    const restored = await shell("read " + target);
    if (original === null) assert.equal(restored.isError, true);
    else assert.equal(restored.structuredContent.text, original);
  }
});

test("a full guide store still allows existing edits, resets and other owners", t => {
  const { root, audience } = setup(t);
  const db = root.guides;
  for (let i = 0; i < 128; i++) assert.equal(db.save(audience(), "", "s" + i, "default", "data"), 303);
  assert.equal(db.save(audience(), "", "next", "default", "data"), 507);
  assert.equal(db.save("other", "", "next", "default", "data"), 303);
  assert.equal(db.save(audience(), "", "s0", db.get(audience(), "", "s0").revision, "update"), 303);
  assert.equal(db.save(audience(), "", "s0", db.get(audience(), "", "s0").revision, null), 303);
  assert.equal(db.save(audience(), "", "next", "default", "data"), 303);
});
