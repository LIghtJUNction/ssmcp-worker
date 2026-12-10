import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { now, sign, verify } from "../src/auth.js";
import { Devices, publisherPurpose } from "../src/device.js";

const grant = "urn:ietf:params:oauth:grant-type:device_code";
const origin = "https://ssmcp.example.com";
const resource = origin + "/tunnel/owner";
const env = { SSMCP_SIGNING_KEY: "b".repeat(64), SSMCP_USER: "owner", GITHUB_OWNER_ID: "42", GITHUB_CLIENT_ID: "public-client-id" };

test("GitHub OAuth permits only the configured user and consumes the device code once", async (t) => {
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
  async function pair() {
    const { client_id } = await (await post("/oauth/register", {})).json();
    const start = await (await post("/oauth/device", { client_id, resource, scope: "publish" })).json();
    assert.equal(start.verification_uri, origin + "/oauth/verify");
    assert.equal(start.expires_in, 600);
    assert.notEqual(start.device_code, "a".repeat(40));
    return { client_id, resource, device_code: start.device_code, grant_type: grant };
  }

  const denied = await pair();
  assert.equal((await (await post("/oauth/token", denied)).json()).error, "slow_down");
  doSql.exec("UPDATE github_devices SET next_poll=0");
  assert.equal((await (await post("/oauth/token", denied)).json()).error, "access_denied");
  assert.equal((await (await post("/oauth/token", denied)).json()).error, "expired_token");

  githubId = 42;
  const approved = await pair();
  doSql.exec("UPDATE github_devices SET next_poll=0");
  const tokens = await (await post("/oauth/token", approved)).json();
  assert.equal((await verify(env.SSMCP_SIGNING_KEY, publisherPurpose(env), tokens.access_token)).client, approved.client_id);
  assert.equal(await verify(env.SSMCP_SIGNING_KEY, "publisher", tokens.access_token), null);
  assert.equal((await (await post("/oauth/token", approved)).json()).error, "expired_token");

  const refresh = { ...approved, grant_type: "refresh_token" };
  assert.equal((await post("/oauth/token", { ...refresh, refresh_token: tokens.refresh_token })).status, 200);
  assert.equal((await post("/oauth/token", { ...refresh, refresh_token: tokens.refresh_token, client_id: denied.client_id })).status, 400);
  const previous = await sign(env.SSMCP_SIGNING_KEY, "refresh", { client: approved.client_id, exp: now() + 3600 });
  assert.equal((await post("/oauth/token", { ...refresh, refresh_token: previous })).status, 400);
});
