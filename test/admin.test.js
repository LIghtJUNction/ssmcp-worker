import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { admin, adminPath, relayInfo, signedInWebOwner } from "../src/admin.js";
import { revision } from "../src/receiver-revision.js";
import { Devices } from "../src/device.js";

const url = new URL("https://relay.example.org/account/admin");
const env = { SSMCP_SIGNING_KEY: "b".repeat(64), SSMCP_USER: "owner", GITHUB_OWNER_ID: "42", GITHUB_CLIENT_ID: "testclientid" };

test("public capabilities identify the Worker and its exact shared receiver source", async () => {
  assert.match(revision, /^[a-f0-9]{40}$/);
  const info = relayInfo(new URL("/oauth/relay/v1", url));
  assert.equal(info.headers.get("Cache-Control"), "no-store");
  assert.deepEqual(await info.json(), { schema_version: 1, runtime: "worker",
    resource: url.origin + "/mcp", billing_mode: "free", admin_path: "/account/admin",
    context_path: "/account/context", capabilities: ["devices", "agents", "skills", "receive_file"], receiver_revision: revision });
});

test("only a GitHub owner login opens the short-lived device view", async t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const sql = { exec(statement, ...params) {
    const rows = db.prepare(statement).all(...params);
    return { toArray: () => rows, one: () => rows[0] };
  } };
  const devices = new Devices(sql, { ...env });
  const token = "mock-github-account";
  let owner = false;
  t.mock.method(globalThis, "fetch", async endpoint => {
    switch (endpoint) {
      case "https://github.com/login/device/code":
        return Response.json({ device_code: "d".repeat(40), user_code: "TEST-CODE", interval: 5, expires_in: 600 });
      case "https://github.com/login/oauth/access_token":
        return Response.json({ access_token: token, token_type: "bearer" });
      case "https://api.github.com/user": return Response.json({ id: owner ? 42 : 99 });
      default: throw Error("unexpected request");
    }
  });
  let reads = 0;
  const peers = () => {
    reads++;
    return [{ name: "phone", busy: true, session: "hidden-session" },
      { name: "phone", busy: false }, { name: "light", busy: false }];
  };
  const visit = (Cookie = "", action, Origin = url.origin) => admin(new Request(url, {
    method: action ? "POST" : "GET", headers: { Cookie, Origin },
    body: action && new URLSearchParams({ action }),
  }), url, devices, peers);
  const cookie = response => response.headers.get("Set-Cookie").split(";")[0];
  const start = async () => {
    const response = await visit("", "login");
    assert.equal(response.status, 200);
    assert.match(await response.text(), /TEST-CODE/);
    assert.match(response.headers.get("Set-Cookie"), /^__Host-ssmcp-admin=.*; Path=\/; Secure; HttpOnly; SameSite=Lax;/);
    return cookie(response);
  };

  assert.equal((await visit()).status, 401);
  assert.equal((await visit("", "login", "https://other.example.org")).status, 403);
  const pending = await start();
  assert.match(await (await visit(pending, "finish")).text(), /尚未收到/);
  db.exec("UPDATE github_devices SET next_poll=0");
  const refused = await visit(pending, "finish");
  assert.equal(refused.status, 403);
  assert.match(refused.headers.get("Set-Cookie"), /Max-Age=0/);

  owner = true;
  const approval = await start();
  db.exec("UPDATE github_devices SET next_poll=0");
  const accepted = await visit(approval, "finish");
  assert.equal(accepted.status, 303);
  assert.equal(accepted.headers.get("Location"), adminPath);
  assert.match(accepted.headers.get("Set-Cookie"), /Max-Age=600$/);
  assert.equal((await visit(approval, "finish")).status, 403);
  assert.equal(reads, 0);
  const session = cookie(accepted);
  const home = new URL("/", url);
  const who = (value, target=home) => signedInWebOwner(new Request(target, {headers: {Cookie: value}}), target, devices.env);
  assert.equal(await who(session), "owner");
  assert.equal(await who(""), null);
  assert.equal(await who(approval), null);
  assert.equal(await who(session + "x"), null);
  assert.equal(await who(session + "; " + session), null);
  assert.equal(await who(session, new URL("https://elsewhere.example.org/")), null);
  const view = await visit(session);
  assert.equal(view.status, 200);
  assert.equal(view.headers.get("Cache-Control"), "no-store");
  const html = await view.text();
  assert.match(html, /已登录：<strong>owner/);
  assert.match(html, /id="passkeys"/);
  assert.match(html, /在线设备 · 2/);
  assert.match(html, /phone<\/dt><dd>1 \/ 2 个通道使用中/);
  assert.match(html, /light<\/dt><dd>0 \/ 1 个通道使用中/);
  assert.doesNotMatch(html, /hidden-session|mock-github-account/);
  assert.match((await visit(session, "logout")).headers.get("Set-Cookie"), /Max-Age=0/);
  devices.env.GITHUB_OWNER_ID = "7";
  assert.equal((await visit(session)).status, 401);
  devices.env.GITHUB_OWNER_ID = env.GITHUB_OWNER_ID;
  const future = Date.now() + 601000;
  t.mock.method(Date, "now", () => future);
  assert.equal((await visit(session)).status, 401);
  assert.equal(await who(session), null);
  assert.equal(reads, 1);
});
