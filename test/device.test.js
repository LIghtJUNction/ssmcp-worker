import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { now, sign, verify } from "../src/auth.js";
import { Devices, publisherPurpose } from "../src/device.js";

const grant = "urn:ietf:params:oauth:grant-type:device_code";
const origin = "https://ssmcp.example.com";
const resource = origin + "/tunnel/owner";
const env = { SSMCP_SIGNING_KEY: "b".repeat(64), SSMCP_USER: "owner", GITHUB_OWNER_ID: "42", GITHUB_CLIENT_ID: "public-client-id" };

test("Worker verifies the owner separately, binds each decision to its device and consumes grants once", async (t) => {
  const database = new DatabaseSync(":memory:");
  t.after(() => database.close());
  const sql = { exec(statement, ...params) {
    const prepared = database.prepare(statement);
    return { toArray: () => prepared.all(...params), one: () => prepared.get(...params) };
  } };
  // Cloudflare executes SQL immediately, including writes that return no rows.
  const doSql = { exec(statement, ...params) {
    const rows = sql.exec(statement, ...params).toArray();
    return { toArray: () => rows, one: () => rows[0] };
  } };
  let githubId = 7;
  t.mock.method(globalThis, "fetch", async (endpoint, { body, headers }) => {
    switch (endpoint) {
      case "https://github.com/login/device/code":
        assert.equal(body.get("client_id"), env.GITHUB_CLIENT_ID);
        assert.equal(body.has("scope"), false);
        return Response.json({ device_code: "a".repeat(40), user_code: "ABCD-EFGH", expires_in: 900, interval: 5 });
      case "https://github.com/login/oauth/access_token":
        assert.equal(body.get("device_code"), "a".repeat(40));
        return Response.json({ access_token: "github-test-token", token_type: "bearer" });
      case "https://api.github.com/user":
        assert.equal(headers.Authorization, "Bearer github-test-token");
        return Response.json({ id: githubId });
      default:
        throw new Error("unexpected outbound request");
    }
  });
  const devices = new Devices(doSql, env);
  const post = (path, data) => {
    const url = new URL(path, origin);
    return devices.handle(new Request(url, { method: "POST", body: new URLSearchParams(data) }), url);
  };
  const get = (path, Cookie = "") => {
    const url = new URL(path, origin);
    return devices.handle(new Request(url, { headers: { Cookie } }), url);
  };
  const submit = (action, page, Cookie = page.cookie, Origin = origin) => {
    const url = new URL("/oauth/verify", origin);
    return devices.handle(new Request(url, { method: "POST", headers: { Origin, Cookie },
      body: new URLSearchParams({ action, ticket: page.ticket, user_code: page.code }) }), url);
  };
  const pageOf = async (response, previous = "") => {
    const html = await response.text();
    assert.equal(response.status, 200, html);
    assert.match(response.headers.get("Cache-Control"), /no-store/);
    assert.match(response.headers.get("Content-Security-Policy"), /frame-ancestors 'none'/);
    const set = response.headers.get("Set-Cookie");
    if (set) assert.match(set, /Path=\/; Secure; HttpOnly; SameSite=Lax/);
    assert.doesNotMatch(html, /github-test-token|a{40}/);
    return { html, cookie: set?.split(";")[0] ?? previous, ticket: html.match(/name="ticket" value="([^"]+)"/)[1],
      code: html.match(/name="user_code" value="([^"]+)"/)[1] };
  };
  async function pair(name = "my-phone") {
    const { client_id } = await (await post("/oauth/register", {})).json();
    const start = await (await post("/oauth/device", { client_id, resource, scope: "publish", device_name: name })).json();
    assert.equal(start.verification_uri, origin + "/oauth/verify");
    assert.equal(start.verification_uri_complete, origin + "/oauth/verify?user_code=" + start.user_code);
    assert.match(start.user_code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    assert.equal(start.expires_in, 600);
    return { token: { client_id, resource, device_code: start.device_code, grant_type: grant }, url: start.verification_uri_complete };
  }
  const poll = async token => {
    doSql.exec("UPDATE publisher_requests SET next_poll=0");
    return (await post("/oauth/token", token)).json();
  };
  const first = await pair("<laptop>");
  const second = await pair();
  const denied = second.token;
  const approved = first.token;
  assert.equal(globalThis.fetch.mock.callCount(), 0);
  assert.equal((await (await post("/oauth/token", denied)).json()).error, "slow_down");
  assert.equal((await poll(denied)).error, "authorization_pending");
  assert.match(await (await get("/oauth/verify")).text(), /name="user_code"/);
  async function login() {
    const start = await pageOf(await get(first.url));
    assert.ok(!start.html.includes(approved.device_code));
    assert.doesNotMatch(start.html, /laptop/);
    assert.equal((await submit("login", start, "", origin)).status, 403);
    assert.equal((await submit("login", start, start.cookie, "https://other.example")).status, 403);
    const ticket = await pageOf(await submit("login", start), start.cookie);
    assert.ok(ticket.html.includes('href="https://github.com/login/device?user_code=ABCD-EFGH"'));
    assert.equal(ticket.code, start.code);
    assert.ok(!ticket.html.includes(approved.device_code));
    assert.match(ticket.html, /value="finish"/);
    assert.doesNotMatch(ticket.html, /value="approve"/);
    assert.equal((await submit("login", start)).status, 429);
    assert.equal((await submit("finish", ticket)).status, 200);
    doSql.exec("UPDATE github_devices SET next_poll=0");
    return submit("finish", ticket);
  }
  assert.equal((await login()).status, 403);
  githubId = 42;
  const review = await pageOf(await login());
  assert.match(review.cookie, /^__Host-ssmcp-owner=/);
  assert.match(review.html, /&lt;laptop&gt;/);
  assert.match(review.html, /owner/);
  assert.match(review.html, /ssmcp.example.com/);
  assert.equal((await poll(approved)).error, "authorization_pending");
  const calls = globalThis.fetch.mock.callCount();
  const other = await pageOf(await get(second.url, review.cookie), review.cookie);
  assert.match(other.html, /my-phone/);
  assert.equal(globalThis.fetch.mock.callCount(), calls);
  assert.equal((await submit("approve", review, "")).status, 403);
  assert.equal((await submit("approve", review, review.cookie, "https://other.example")).status, 403);
  assert.equal((await submit("approve", { ...review, code: other.code })).status, 400);
  assert.equal((await submit("deny", other)).status, 200);
  assert.equal((await submit("approve", other)).status, 400);
  assert.equal((await poll(denied)).error, "access_denied");
  assert.equal((await poll(denied)).error, "expired_token");
  assert.equal((await submit("approve", review)).status, 200);
  assert.equal((await submit("approve", review)).status, 400);
  assert.equal((await poll({ ...approved, client_id: denied.client_id })).error, "expired_token");
  const tokens = await poll(approved);
  const late = await pair();
  const stale = await pageOf(await get(late.url, review.cookie), review.cookie);
  doSql.exec("UPDATE publisher_requests SET expires=0");
  assert.equal((await submit("approve", stale)).status, 400);
  assert.equal((await poll(late.token)).error, "expired_token");
  assert.equal((await verify(env.SSMCP_SIGNING_KEY, publisherPurpose(env), tokens.access_token)).client, approved.client_id);
  assert.equal(await verify(env.SSMCP_SIGNING_KEY, "publisher", tokens.access_token), null);
  assert.equal((await (await post("/oauth/token", approved)).json()).error, "expired_token");

  const refresh = { ...approved, grant_type: "refresh_token" };
  assert.equal((await post("/oauth/token", { ...refresh, refresh_token: tokens.refresh_token })).status, 200);
  assert.equal((await post("/oauth/token", { ...refresh, refresh_token: tokens.refresh_token, client_id: denied.client_id })).status, 400);
  const previous = await sign(env.SSMCP_SIGNING_KEY, "refresh", { client: approved.client_id, exp: now() + 3600 });
  assert.equal((await post("/oauth/token", { ...refresh, refresh_token: previous })).status, 400);
});

test("username-less /tunnel discovery returns /tunnel protected resource metadata", async () => {
  const { discovery } = await import("../src/device.js");
  const url = new URL("https://relay.example.org/.well-known/oauth-protected-resource/tunnel");
  const res = discovery(url, null);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.resource, "https://relay.example.org/tunnel");
  assert.deepEqual(body.scopes_supported, ["publish"]);
});
