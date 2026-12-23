import test from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { accountIdentityHeader, ClientOAuth } from "../src/client-oauth.js";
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

test("verified consumer account identity is stable across grants and refresh but scoped to this relay", async t => {
  const f = setup(t);
  const first = await f.authorize();
  const second = await f.authorize();
  const identity = await f.oauth.accountIdentity(f.request(first.access_token));
  assert.match(identity, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(identity, createHmac("sha256", f.env.SSMCP_SIGNING_KEY)
    .update("ssmcp-consumer-identity-v1\0" + resource + "\0github:github-" + f.env.GITHUB_OWNER_ID)
    .digest("base64url"));
  assert.equal(identity, await f.oauth.accountIdentity(f.request(second.access_token)));
  assert.notEqual(await f.principal(first.access_token), await f.principal(second.access_token));
  f.advance(1);
  const refreshed = await (await f.refresh(first)).json();
  assert.notEqual(refreshed.access_token, first.access_token);
  assert.equal(identity, await f.oauth.accountIdentity(f.request(refreshed.access_token)));
  const grant = await f.oauth.verify("access", refreshed.access_token);
  const foreign = "https://other-relay.example/mcp";
  const other = await f.oauth.sign("access", { ...grant, resource: foreign });
  const foreignRequest = new Request(foreign, { headers: { Authorization: "Bearer " + other } });
  assert.notEqual(identity, await f.oauth.accountIdentity(foreignRequest));
  assert.equal(await f.oauth.accountIdentity(f.request(other)), null);
});

test("HEAD identity and pin require active root OAuth, reject wrong scope, audience, owner and revoked session", async t => {
  const f = setup(t);
  const first = await f.authorize();
  const other = await f.authorize();
  const grant = await f.oauth.verify("access", first.access_token);
  const gate = (token, method = "HEAD", path = "/mcp", pin, requestOrigin) => {
    const headers = {};
    if (token) headers.Authorization = "Bearer " + token;
    if (pin !== undefined) headers[accountIdentityHeader] = pin;
    if (requestOrigin) headers.Origin = requestOrigin;
    return f.oauth.accountIdentityGate(new Request(origin + path, { method, headers }));
  };
  const ok = await gate(first.access_token);
  assert.equal(ok.status, 204);
  assert.equal(ok.headers.get("Cache-Control"), "no-store");
  assert.equal(await ok.text(), "");
  const identity = ok.headers.get(accountIdentityHeader);
  assert.match(identity, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(identity, f.env.GITHUB_OWNER_ID);
  assert.ok(!JSON.stringify([...ok.headers]).includes(first.access_token));
  assert.equal(await gate(first.access_token, "POST", "/mcp", identity), null);
  assert.equal((await gate(first.access_token, "POST", "/mcp", "x".repeat(43))).status, 403);
  assert.equal((await gate(first.access_token, "POST", "/mcp", identity + ", " + identity)).status, 403);
  assert.equal((await gate(first.access_token, "HEAD", "/mcp", identity, "https://hostile.example")).status, 403);
  assert.equal((await gate(first.access_token, "HEAD", "/mcp?query=1")).status, 405);
  assert.equal((await gate(first.access_token, "HEAD", "/mcp/other")).status, 405);
  assert.equal((await gate(first.access_token, "GET", "/mcp/other", identity)).status, 403);
  const legacy = await f.oauth.sign("access", { resource, scope: "mcp", exp: now() + 900 });
  const wrongOwner = new ClientOAuth(f.sql,{...f.env,GITHUB_OWNER_ID:"4243"},f.devices);
  const wrongKey = new ClientOAuth(f.sql,{...f.env,SSMCP_SIGNING_KEY:"c".repeat(64)},f.devices);
  assert.equal(await wrongOwner.accountIdentity(f.request(first.access_token)), null);
  assert.equal(await wrongKey.accountIdentity(f.request(first.access_token)), null);
  for (const token of [undefined, "invalid", f.env.SSMCP_MCP_TOKEN, legacy,
      first.refresh_token, await f.oauth.sign("access", {...grant, exp:now()}),
      await f.oauth.sign("access", {...grant, scope:"ssmcp.manage"}),
      await f.oauth.sign("access", {...grant, resource:origin+"/other"}),
      await f.oauth.sign("access", {...grant, sid:"missing"})]) {
    const denied=await gate(token);
    assert.equal(denied.status, 403);
    assert.equal(denied.headers.get(accountIdentityHeader), null);
    assert.equal(denied.headers.get("Cache-Control"), "no-store");
  }
  // Legacy/static consumers may still use ordinary calls without a pin.
  assert.equal(await gate(f.env.SSMCP_MCP_TOKEN,"POST"),null);
  assert.equal(await gate(legacy,"POST"),null);
  f.sql.exec("DELETE FROM relay_sessions WHERE id=?", grant.sid);
  assert.equal((await gate(first.access_token)).status,403);
  assert.equal((await gate(first.access_token,"POST","/mcp",identity)).status,403);
  assert.equal((await gate(other.access_token)).headers.get(accountIdentityHeader),identity);
});
