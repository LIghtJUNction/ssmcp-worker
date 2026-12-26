import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { allowMcp, ClientOAuth, denyMcp, metadata } from "../src/client-oauth.js";
import { Devices, discovery, publisherPurpose } from "../src/device.js";
import { verify } from "../src/auth.js";

const origin = "https://ssmcp.example.com";
const resource = origin + "/mcp/_users/me/light";
const redirect = "https://chatgpt.com/connector_platform_oauth_redirect";
const env = {
  SSMCP_SIGNING_KEY: "b".repeat(64), SSMCP_USER: "owner",
  GITHUB_OWNER_ID: "42", GITHUB_CLIENT_ID: "public-client-id",
};

test("MCP discovery is scoped to the route and publisher discovery stays separate", async () => {
  const target = new URL(resource);
  const header = denyMcp(target).headers.get("WWW-Authenticate");
  assert.match(header, /oauth-protected-resource\/mcp\/_users\/me\/light/);
  const hints = await metadata(new URL(header.match(/"([^"]+)"/)[1])).json();
  assert.equal(hints.resource, resource);
  const client = await metadata(new URL("/.well-known/oauth-authorization-server/client-oauth", origin)).json();
  assert.equal(client.issuer, hints.authorization_servers[0]);
  assert.deepEqual(client.code_challenge_methods_supported, ["S256"]);
  assert.equal(client.authorization_response_iss_parameter_supported, true);
  const publisher = await discovery(new URL("/.well-known/oauth-authorization-server", origin), "owner").json();
  assert.equal(publisher.issuer, origin + "/");
  assert.ok(publisher.device_authorization_endpoint.endsWith("/oauth/device"));
  assert.equal(metadata(new URL("/.well-known/oauth-protected-resource/tunnel/owner", origin)), null);
});

test("browser OAuth requires GitHub owner approval, exact callback, S256, and single-use, path-bound grants", async (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const sql = { exec(stmt, ...params) {
    const rows = db.prepare(stmt).all(...params);
    return { toArray: () => rows, one: () => rows[0] };
  } };
  let owner = 7;
  t.mock.method(globalThis, "fetch", async (endpoint) => {
    if (endpoint.endsWith("/device/code")) return Response.json({ device_code: "z".repeat(40), user_code: "ABCD-EFGH", expires_in: 600, interval: 5 });
    if (endpoint.endsWith("/oauth/access_token")) return Response.json({ access_token: "github-synthetic", token_type: "bearer" });
    if (endpoint === "https://api.github.com/user") return Response.json({ id: owner });
    throw Error("Unexpected URL");
  });
  const oauth = new ClientOAuth(sql, env, new Devices(sql, env));
  const call = (path, options) => {
    const url = new URL("/client-oauth/" + path, origin);
    return oauth.handle(new Request(url, options), url);
  };
  const post = (path, data, headers) => call(path, { method: "POST", body: new URLSearchParams(data), headers });
  const register = (url) => call("register", { method: "POST", body: JSON.stringify({ redirect_uris: [url] }) });
  assert.equal((await register("http://evil.example/cb")).status, 400);
  assert.equal((await register("javascript:alert(1)")).status, 400);
  assert.equal((await register("https://oauth-redirect.googleusercontent.com/r/gemini")).status, 201);
  const { client_id } = await (await register(redirect)).json();
  const code_verifier = "v".repeat(44);
  const params = { client_id, response_type: "code", state: "state-test", redirect_uri: redirect,
    code_challenge_method: "S256", code_challenge: createHash("sha256").update(code_verifier).digest("base64url"), resource, scope: "mcp" };
  const auth = (change) => call("authorize?" + new URLSearchParams({ ...params, ...change }));
  assert.equal((await auth({ code_challenge_method: "plain" })).status, 400);
  assert.equal((await auth({ resource: "https://evil.example/mcp" })).status, 400);
  assert.equal((await auth({ redirect_uri: redirect + "/other" })).status, 400);

  async function browserFlow() {
    const get = await auth();
    assert.equal(get.status, 200);
    const headers = { Origin: origin, Cookie: get.headers.get("Set-Cookie").split(";")[0] };
    const ticketOf = (body) => body.match(/name="ticket" value="([^"]+)"/)[1];
    const ticket = ticketOf(await get.text());
    assert.equal((await post("start", { ticket }, { ...headers, Origin: "https://evil.example" })).status, 403);
    assert.equal((await post("start", { ticket }, { Origin: origin })).status, 400);
    const start = await post("start", { ticket }, headers);
    assert.equal(start.status, 200);
    assert.equal((await post("start", { ticket }, headers)).status, 400);
    const raw = await start.text();
    assert.ok(raw.includes('href="https://github.com/login/device?user_code=ABCD-EFGH"'));
    assert.match(raw, /action="\/client-oauth\/finish"/);
    assert.doesNotMatch(raw, /github-synthetic/);
    const next = ticketOf(raw);
    const pending = await post("finish", { ticket: next }, headers);
    assert.equal(pending.status, 200);
    assert.match(await pending.text(), /尚未收到 GitHub 的确认/);
    sql.exec("UPDATE github_devices SET next_poll=0");
    return post("finish", { ticket: next }, headers);
  }
  assert.equal((await browserFlow()).status, 403);
  owner = 42;
  const finish = await browserFlow();
  assert.equal(finish.status, 303);
  const location = new URL(finish.headers.get("Location"));
  assert.equal(location.origin + location.pathname, redirect);
  assert.equal(location.searchParams.get("state"), params.state);
  assert.equal(location.searchParams.get("iss"), origin + "/client-oauth");
  const code = location.searchParams.get("code");
  const fields = { client_id, resource, code, code_verifier, redirect_uri: redirect, grant_type: "authorization_code" };
  assert.equal((await post("token", { ...fields, code_verifier: "x".repeat(64) })).status, 400);
  assert.equal((await post("token", { ...fields, resource: origin + "/mcp" })).status, 400);
  const token = await (await post("token", fields)).json();
  assert.equal(token.scope, "mcp");
  assert.equal((await post("token", fields)).status, 400);
  assert.equal(await allowMcp(env, new URL(resource), token.access_token), true);
  assert.equal(await allowMcp(env, new URL(origin + "/mcp"), token.access_token), false);
  assert.equal(await allowMcp(env, new URL(resource), token.refresh_token), false);
  assert.equal(await verify(env.SSMCP_SIGNING_KEY, publisherPurpose(env), token.access_token), null);
  const refresh = { client_id, resource, refresh_token: token.refresh_token, grant_type: "refresh_token" };
  assert.equal((await post("token", { ...refresh, resource: origin + "/mcp" })).status, 400);
  assert.equal((await post("token", { client_id, refresh_token: token.refresh_token, grant_type: "refresh_token" })).status, 200);
  assert.equal((await post("token", refresh)).status, 400);
});
