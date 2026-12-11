import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { ClientOAuth } from "../src/client-oauth.js";
import { nonce, now } from "../src/auth.js";

const origin = "https://relay.example.test";
const resource = origin + "/mcp";
const redirect = "https://chatgpt.com/connector_platform_oauth_redirect";
const verifier = "v".repeat(43);
const challenge = createHash("sha256").update(verifier).digest("base64url");

function setup(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  let clock = Math.floor(Date.now() / 1000);
  t.mock.method(Date, "now", () => clock * 1000);
  const sql = { exec(query, ...args) {
    const rows = db.prepare(query).all(...args);
    return { toArray: () => rows, one: () => rows[0] };
  } };
  const env = {
    SSMCP_USER: "fixture", GITHUB_OWNER_ID: "4242",
    SSMCP_SIGNING_KEY: "b".repeat(64), SSMCP_MCP_TOKEN: "a".repeat(64),
  };
  const devices = { publisher: { audience: url => url.origin + "/tunnel/fixture" } };
  const oauth = new ClientOAuth(sql, env, devices);
  const request = (token, path = "/mcp") => new Request(origin + path, {
    headers: token === undefined ? {} : { Authorization: "Bearer " + token },
  });
  const principal = (token, path) => oauth.filePrincipal(request(token, path));
  const token = form => oauth.token(new URL(origin + "/client-oauth/token"), new URLSearchParams(form));
  async function authorize(client) {
    client ??= await oauth.sign("registration", { id: nonce(), issuer: origin, redirect });
    const code = await oauth.sign("code", {
      id: nonce(), client, challenge, resource, redirect, exp: now() + 90,
    });
    const response = await token({
      grant_type: "authorization_code", client_id: client, code,
      code_verifier: verifier, redirect_uri: redirect, resource,
    });
    assert.equal(response.status, 200);
    return { ...await response.json(), client };
  }
  const refresh = grant => token({
    grant_type: "refresh_token", client_id: grant.client, refresh_token: grant.refresh_token, resource,
  });
  return { db, sql, env, devices, oauth, request, principal, authorize, refresh,
    advance: seconds => { clock += seconds; } };
}

test("real OAuth refresh changes bearer but preserves the file principal", async t => {
  const f = setup(t);
  const first = await f.authorize();
  const before = await f.oauth.verify("access", first.access_token);
  const owner = await f.principal(first.access_token);
  assert.equal(typeof before.sid, "string");
  assert.ok(before.sid.length > 0);
  assert.equal(owner, "oauth:" + before.sid);

  // Access tokens are deterministic for the same payload; advance exp so this
  // test cannot pass just because both requests happen in the same second.
  f.advance(1);
  const response = await f.refresh(first);
  assert.equal(response.status, 200);
  const second = await response.json();
  const after = await f.oauth.verify("access", second.access_token);
  assert.notEqual(second.access_token, first.access_token);
  assert.notEqual(after.exp, before.exp);
  assert.equal(after.sid, before.sid);
  assert.equal(await f.principal(second.access_token), owner);
});

test("independent authorizations and OAuth clients have separate file principals", async t => {
  const f = setup(t);
  const first = await f.authorize();
  const sameClientNewConsent = await f.authorize(first.client);
  const otherClient = await f.authorize();
  const principals = await Promise.all([first, sameClientNewConsent, otherClient]
    .map(grant => f.principal(grant.access_token)));
  assert.ok(principals.every(value => typeof value === "string" && value.startsWith("oauth:")));
  assert.equal(new Set(principals).size, 3);
});

test("file principal requires valid expiry, resource, scope, signature, and account", async t => {
  const f = setup(t);
  const first = await f.authorize();
  const grant = await f.oauth.verify("access", first.access_token);
  assert.notEqual(await f.principal(first.access_token), null);
  assert.equal(await f.principal(undefined), null);
  assert.equal(await f.principal("invalid-token"), null);
  assert.equal(await f.principal(first.access_token, "/mcp/other"), null);
  assert.equal(await f.principal(await f.oauth.sign("access", { ...grant, exp: now() })), null);
  assert.equal(await f.principal(await f.oauth.sign("access", { ...grant, scope: "ssmcp.manage" })), null);

  const wrongKey = new ClientOAuth(f.sql, { ...f.env, SSMCP_SIGNING_KEY: "c".repeat(64) }, f.devices);
  const wrongAccount = new ClientOAuth(f.sql, { ...f.env, GITHUB_OWNER_ID: "4243" }, f.devices);
  assert.equal(await wrongKey.filePrincipal(f.request(first.access_token)), null);
  assert.equal(await wrongAccount.filePrincipal(f.request(first.access_token)), null);
});

test("revoked or expired sessions cannot own files or refresh revoked access", async t => {
  const f = setup(t);
  const first = await f.authorize();
  const grant = await f.oauth.verify("access", first.access_token);
  f.sql.exec("DELETE FROM relay_sessions WHERE id=?", grant.sid);
  assert.equal(await f.principal(first.access_token), null);
  const revokedRefresh = await f.refresh(first);
  assert.equal(revokedRefresh.status, 400);
  assert.equal((await revokedRefresh.json()).error, "invalid_grant");

  const second = await f.authorize();
  const active = await f.oauth.verify("access", second.access_token);
  f.sql.exec("UPDATE relay_sessions SET expires=? WHERE id=?", now(), active.sid);
  assert.ok(active.exp > now());
  assert.equal(await f.principal(second.access_token), null);
});

test("static and legacy access use separate namespaces without grouping missing sids", async t => {
  const f = setup(t);
  const legacy = await f.oauth.sign("access", { resource, scope: "mcp", exp: now() + 900 });
  const otherLegacy = await f.oauth.sign("access", { resource, scope: "mcp", exp: now() + 899 });
  const current = await f.authorize();
  const principals = await Promise.all([
    f.principal(f.env.SSMCP_MCP_TOKEN), f.principal(legacy), f.principal(otherLegacy), f.principal(current.access_token),
  ]);
  assert.equal(principals[0], "static:" + f.env.SSMCP_MCP_TOKEN);
  assert.equal(principals[1], "legacy:" + legacy);
  assert.equal(principals[2], "legacy:" + otherLegacy);
  assert.equal(new Set(principals).size, 4);
  assert.equal(await f.principal("d".repeat(64)), null);
  assert.equal(await f.principal(legacy, "/mcp/other"), null);
  f.advance(900);
  assert.equal(await f.principal(legacy), null);
});
