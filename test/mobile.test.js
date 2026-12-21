import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { allowMcp, ClientOAuth, metadata } from "../src/client-oauth.js";
import { Devices } from "../src/device.js";

const origin = "https://ssmcp.example.com";
const resource = origin + "/mcp";
const redirect = "http://127.0.0.1:45931/callback";
const scope = "mcp ssmcp.manage";
const env = { SSMCP_USER: "owner", GITHUB_CLIENT_ID: "public-client-id", GITHUB_OWNER_ID: "42", SSMCP_SIGNING_KEY: "a".repeat(64) };

function fixture(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const sql = { exec(statement, ...values) {
    // Durable Object SQL accepts ArrayBuffer blobs. Node 22 SQLite accepts
    // typed-array views instead, so emulate Cloudflare's input boundary here.
    const args = values.map(value => value instanceof ArrayBuffer ? new Uint8Array(value) : value);
    const rows = db.prepare(statement).all(...args);
    return { toArray: () => rows, one: () => rows[0] };
  } };
  t.mock.method(globalThis, "fetch", async (url) => {
    if (url === "https://github.com/login/device/code") {
      return Response.json({ device_code: "z".repeat(40), user_code: "ABCD-EFGH", interval: 5, expires_in: 600 });
    }
    if (url === "https://github.com/login/oauth/access_token") {
      return Response.json({ access_token: "synthetic", token_type: "bearer" });
    }
    if (url === "https://api.github.com/user") return Response.json({ id: 42 });
    throw Error("Unexpected network request");
  });
  const devices = new Devices(sql, env);
  const oauth = new ClientOAuth(sql, env, devices);
  function call(path, options, base = origin) {
    const url = new URL("/client-oauth/" + path, base);
    return oauth.handle(new Request(url, options), url);
  }
  const post = (path, data, headers) => call(path, { method: "POST", body: new URLSearchParams(data), headers });
  const register = (...redirect_uris) => call("register", { method: "POST", body: JSON.stringify({ redirect_uris, token_endpoint_auth_method: "none" }) });
  const code_verifier = "v".repeat(43);
  const authorize = changes => call("authorize?" + new URLSearchParams({
    redirect_uri: redirect, response_type: "code", state: "state-test", code_challenge_method: "S256",
    code_challenge: createHash("sha256").update(code_verifier).digest("base64url"), resource, scope, ...changes,
  }));
  async function login(requested = scope, account = false) {
    const { client_id } = await (await register(redirect)).json();
    const consent = await authorize({ client_id, scope: requested, ...(account ? {ssmcp_account:"1"} : {}) });
    assert.equal(consent.status, 200);
    const headers = { Origin: origin, Cookie: consent.headers.get("Set-Cookie").split(";")[0] };
    const ticket = html => html.match(/name="ticket" value="([^"]+)"/)[1];
    const notice = await consent.text();
    assert.equal(notice.includes("同意管理设备"), requested === scope);
    const github = await post("start", { ticket: ticket(notice) }, headers);
    assert.ok(github.headers.get("Content-Security-Policy").includes(redirect));
    sql.exec("UPDATE github_devices SET next_poll=0");
    const finish = await post("finish", { ticket: ticket(await github.text()) }, headers);
    assert.equal(finish.status, 303);
    const callback = new URL(finish.headers.get("Location"));
    assert.equal(callback.origin + callback.pathname, redirect);
    assert.equal(callback.searchParams.get("state"), "state-test");
    assert.equal(callback.searchParams.get("iss"), origin + "/client-oauth");
    const data = { client_id, code_verifier, resource, grant_type: "authorization_code", redirect_uri: redirect,
      code: callback.searchParams.get("code") };
    assert.equal((await post("token", { ...data, redirect_uri: redirect.replace("45931", "45932") })).status, 400);
    assert.equal((await post("token", { ...data, code_verifier: "x".repeat(43) })).status, 400);
    const result = await post("token", data);
    assert.equal(result.status, 200);
    assert.equal((await post("token", data)).status, 400);
    return { client_id, ...await result.json() };
  }
  const mobile = (token, body, base, extra) => call("mobile", {
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", ...extra },
    method: body ? "POST" : "GET", body: JSON.stringify(body),
  }, base);
  return { sql, devices, oauth, register, authorize, login, mobile, post };
}

test("management needs separate native consent, exact loopback callback and a distinct, expiring token", async t => {
  const { oauth, register, authorize, login, mobile, post } = fixture(t);
  const discovery = await metadata(new URL("/.well-known/oauth-authorization-server/client-oauth", origin)).json();
  assert.equal(discovery.ssmcp_management_endpoint, origin + "/client-oauth/mobile");
  assert.ok(discovery.scopes_supported.includes("ssmcp.manage"));
  for (const invalid of [redirect + "?x", redirect + "#x", redirect + "/", redirect.replace("45931", "65536"),
      redirect.replace("127.0.0.1", "example.org"), redirect.replace("45931", "0"), redirect.replace("callback", "cb")]) {
    assert.equal((await register(invalid)).status, 400);
  }
  assert.equal((await register(redirect, redirect)).status, 400);
  const chat = "https://chatgpt.com/connector_platform_oauth_redirect";
  const old = await (await register(chat)).json();
  assert.equal((await authorize({ client_id: old.client_id, redirect_uri: chat })).status, 400);
  const { client_id } = await (await register(redirect)).json();
  for (const invalid of [{ redirect_uri: chat }, { redirect_uri: redirect.replace("45931", "12345") },
      { code_challenge_method: "plain" }, { resource: resource + "/folder" }, { state: "" }]) {
    assert.equal((await authorize({ client_id, ...invalid })).status, 400);
  }
  const plain = await login("mcp");
  assert.equal(plain.management_token, undefined);
  const refresh = ({ client_id, refresh_token }) => ({ client_id, refresh_token, grant_type: "refresh_token" });
  assert.equal((await post("token", { ...refresh(plain), scope })).status, 400);
  const token = await login();
  assert.equal(token.scope, scope);
  assert.equal(await allowMcp(env, new URL(resource), token.access_token), true);
  assert.equal(await allowMcp(env, new URL(resource), token.management_token), false);
  for (const bad of [plain.access_token, token.access_token, token.refresh_token, "unknown"]) {
    assert.equal((await mobile(bad)).status, 401);
  }
  const admin = await oauth.verify("management", token.management_token);
  assert.equal(admin.exp, (await oauth.verify("access", token.access_token)).exp);
  assert.equal((await mobile(await oauth.sign("management", { ...admin, exp: 1 }))).status, 401);
  assert.equal((await mobile(token.management_token, undefined, "https://other.example")).status, 401);
  assert.equal((await mobile(token.management_token, undefined, origin, { Origin: "https://other.example" })).status, 403);
  const next = await (await post("token", refresh(token))).json();
  assert.notEqual(next.management_token, token.management_token);
  assert.equal((await mobile(next.management_token)).status, 200);
  assert.equal((await post("token", refresh(token))).status, 400);
});

test("pending devices require number matching, honor expiry and share one decision with browser and publisher", async t => {
  const { sql, devices, login, mobile } = fixture(t);
  const { management_token } = await login();
  const api = body => mobile(management_token, body);
  const url = new URL("/oauth/device", origin);
  const pair = name => devices.publisher.create(name, url, name).json();
  const first = await pair("laptop");
  const other = await pair("desktop");
  assert.match(first.user_code, /^[A-Z2-9]{4}-[2-9]{4}$/);
  assert.notEqual(first.user_code.slice(-4), other.user_code.slice(-4));
  await pair("legacy");
  await pair("stale");
  await pair("other tenant");
  sql.exec("UPDATE publisher_requests SET code='ABCD-EFGH' WHERE name='legacy'");
  sql.exec("UPDATE publisher_requests SET expires=0 WHERE name='stale'");
  sql.exec("UPDATE publisher_requests SET audience='unrelated' WHERE name='other tenant'");
  const inbox = await (await api()).json();
  assert.equal(inbox.account, "owner");
  assert.equal(inbox.requests.length, 2);
  const row = inbox.requests.find(r => r.detail.includes("laptop"));
  assert.equal(row.mode, "number");
  assert.equal(row.digits, 4);
  assert.ok(row.expires_at > Date.now() / 1000);
  for (const secret of [first.device_code, other.device_code, first.user_code, other.user_code]) {
    assert.equal(JSON.stringify(inbox).includes(secret), false);
  }
  const approve = { id: row.id, decision: "approve" };
  assert.equal((await api(approve)).status, 400);
  assert.equal((await api({ ...approve, number: other.user_code.slice(-4) })).status, 400);
  const number = first.user_code.slice(-4);
  const responses = await Promise.all([api({ ...approve, number }), api({ ...approve, number })]);
  assert.deepEqual(responses.map(r => r.status).sort(), [200, 410]);
  assert.deepEqual(await responses.find(r => r.ok).json(), { ok: true });
  const verifyUrl = new URL(first.verification_uri_complete);
  assert.equal((await devices.handle(new Request(verifyUrl), verifyUrl)).status, 400);
  const second = inbox.requests.find(r => r.detail.includes("desktop"));
  for (let i = 1; i <= 5; i++) {
    assert.equal((await api({ id: second.id, decision: "approve", number: "0000" })).status, i < 5 ? 400 : 429);
  }
  assert.equal((await api({ id: second.id, decision: "approve", number: other.user_code.slice(-4) })).status, 429);
  assert.equal((await api({ id: second.id, decision: "deny" })).status, 200);
  assert.deepEqual((await (await api()).json()).requests, []);
  sql.exec("UPDATE publisher_requests SET next_poll=0");
  const poll = (name, record) => devices.publisher.poll(name, record.device_code, url, () => Response.json({ issued: true })).json();
  assert.deepEqual(await poll("laptop", first), { issued: true });
  assert.equal((await poll("laptop", first)).error, "expired_token");
  assert.equal((await poll("desktop", other)).error, "access_denied");
  await pair("will expire");
  const pending = (await (await api()).json()).requests[0];
  sql.exec("UPDATE publisher_requests SET expires=0");
  assert.equal((await api({ id: pending.id, decision: "deny" })).status, 410);
});

async function beginLoopback(t) {
  const f = fixture(t);
  const metadataUrl = new URL("/.well-known/oauth-authorization-server/client-oauth", origin);
  assert.equal((await metadata(metadataUrl).json()).ssmcp_completion_endpoint, origin + "/client-oauth/complete");
  const { client_id } = await (await f.register(redirect)).json();
  const consent = await f.authorize({ client_id, ssmcp_completion: "loopback" });
  const headers = { Origin: origin, Cookie: consent.headers.get("Set-Cookie").split(";")[0] };
  const html = await consent.text();
  assert.match(html, /同意管理设备/);
  const ticket = html.match(/name="ticket" value="([^"]+)"/)[1];
  assert.equal((await f.post("start", { ticket }, { Origin: origin })).status, 400);
  const page = await (await f.post("start", { ticket }, headers)).text();
  assert.doesNotMatch(page, /client-oauth\/finish|name="ticket"/);
  assert.match(page, /直接返回 SSMCP/);
  const link = new URL(page.match(/id="github-device" href="([^"]+)"/)[1].replaceAll("&amp;", "&"));
  assert.equal(link.origin + link.pathname, redirect);
  assert.equal(link.searchParams.get("state"), "state-test");
  assert.equal(link.searchParams.get("iss"), origin + "/client-oauth");
  assert.equal(link.searchParams.get("user_code"), "ABCD-EFGH");
  const receipt = link.searchParams.get("ssmcp_pending");
  assert.match(receipt, /^[\w-]{43}$/);
  const data = { client_id, redirect_uri: redirect, resource, code_verifier: "v".repeat(43), receipt };
  const check = (changes, extra) => f.post("complete", { ...data, ...changes }, extra);
  return { ...f, data, check };
}

test("mobile device approval is a tap notification and releases the publisher", async t => {
  const { sql, devices, login, mobile } = fixture(t);
  const { management_token } = await login();
  const url = new URL("/oauth/device", origin);
  const started = await devices.publisher.create("laptop", url, "laptop", "mobile").json();
  const inbox = await (await mobile(management_token)).json();
  assert.equal(inbox.requests.length, 1);
  assert.equal(inbox.requests[0].mode, "tap");
  assert.equal(inbox.requests[0].digits, undefined);
  assert.equal(JSON.stringify(inbox).includes(started.device_code), false);
  assert.equal(JSON.stringify(inbox).includes(started.user_code), false);
  assert.deepEqual(await (await mobile(management_token, {
    id: inbox.requests[0].id, decision: "approve",
  })).json(), { ok: true });
  sql.exec("UPDATE publisher_requests SET next_poll=0");
  const poll = () => devices.publisher.poll("laptop", started.device_code, url, () => Response.json({ issued: true })).json();
  assert.deepEqual(await poll(), { issued: true });
});

test("Android completes after closing GitHub without returning to the relay page", async t => {
  const { sql, check, data, post } = await beginLoopback(t);
  for (const bad of [{ client_id: "other" }, { redirect_uri: redirect + "/" }, { resource: origin + "/mcp/x" },
      { code_verifier: "x".repeat(43) }, { receipt: "no" }]) assert.equal((await check(bad)).status, 400);
  assert.equal((await check({}, { Origin: origin })).status, 403);
  assert.equal((await check({ receipt: "q".repeat(43) })).status, 410);
  const pending = await check();
  assert.equal(pending.status, 202);
  const hint = await pending.json();
  assert.equal(hint.status, "pending");
  assert.ok(hint.interval > 0 && hint.interval <= 5);
  sql.exec("UPDATE github_devices SET next_poll=0");
  const done = await (await check()).json();
  assert.equal(done.status, "approved");
  assert.equal(done.state, "state-test");
  assert.equal(done.iss, origin + "/client-oauth");
  assert.deepEqual(await (await check()).json(), done);
  const grant = { ...data, code: done.code, grant_type: "authorization_code" };
  delete grant.receipt;
  const token = await (await post("token", grant)).json();
  assert.equal(token.scope, scope);
  assert.ok(token.management_token);
  assert.ok(await allowMcp(env, new URL(resource), token.access_token));
  assert.equal((await post("token", grant)).status, 400);
  sql.exec("UPDATE mcp_loopback SET expires=0");
  assert.equal((await check()).status, 410);
});

test("no approval on a different GitHub owner, slow_down or device expiry", async t => {
  const { sql, check } = await beginLoopback(t);
  sql.exec("UPDATE github_devices SET next_poll=0");
  globalThis.fetch.mock.mockImplementationOnce(async () => Response.json({ error: "slow_down", interval: 12 }));
  const wait = await (await check()).json();
  assert.equal(wait.status, "pending");
  assert.ok(wait.interval >= 11);
  sql.exec("UPDATE github_devices SET next_poll=0");
  globalThis.fetch.mock.mockImplementation(async url => url.includes("oauth/access_token")
    ? Response.json({ access_token: "synthetic", token_type: "bearer" }) : Response.json({ id: 12345 }));
  assert.equal((await check()).status, 403);
  assert.equal((await check()).status, 410);
});

test("separate consent for account, relay notice, name and session controls", async t => {
  const { oauth, login, post, mobile } = fixture(t);
  const fetchAccount = (grant, body) => {
    const url = new URL("/client-oauth/mobile?view=account", origin);
    const headers = { Authorization: "Bearer " + grant.management_token, "Content-Type": "application/json" };
    return oauth.handle(new Request(url,{headers,method:body?"POST":"GET",body:JSON.stringify(body)}),url,
      async () => [{name:"pc"},{name:"pc"},{name:"phone"}]);
  };
  const old = await login();
  assert.equal((await fetchAccount(old)).status,403);
  const admin = await login(scope,true);
  const panel = await (await fetchAccount(admin)).json();
  assert.equal(panel.account,env.SSMCP_USER);
  assert.equal(panel.devices.length,2);
  assert.equal(panel.sessions.length,2);
  assert.equal((await fetchAccount(admin,{action:"announcement",text:"Relay notice"})).status,200);
  assert.equal((await fetchAccount(admin,{action:"rename",username:"root"})).status,400);
  assert.equal((await fetchAccount(admin,{action:"rename",username:"new-name"})).status,200);
  assert.equal(oauth.account.accepts("new-name"),true);
  assert.equal(oauth.account.accepts("owner"),true);
  const inbox = await (await mobile(admin.management_token)).json();
  assert.equal(inbox.account,"new-name");
  assert.equal(inbox.announcement,"Relay notice");
  assert.equal((await fetchAccount(admin,{action:"revoke",id:panel.sessions.find(s=>s.current).id})).status,400);
  assert.equal((await fetchAccount(admin,{action:"revoke",id:panel.sessions.find(s=>!s.current).id})).status,200);
  assert.equal((await mobile(old.management_token)).status,401);
  assert.equal(await oauth.activeAccess(new Request(origin,{headers:{Authorization:"Bearer "+old.access_token}})),false);
  assert.equal((await post("token",{client_id:old.client_id,refresh_token:old.refresh_token,grant_type:"refresh_token"})).status,400);
  const updated=await (await post("token",{client_id:admin.client_id,refresh_token:admin.refresh_token,grant_type:"refresh_token"})).json();
  assert.equal((await fetchAccount(updated)).status,200);
  assert.equal((await fetchAccount(updated,{action:"ban",subject:"42"})).status,403);
});

test("passkey enrollment requests user verification and binds the challenge to the owner session",async t=>{
  const {devices,oauth}=fixture(t);
  const { controls, finishKey, clientScript }=await import("../src/passkeys.js");
  const url=new URL("/account/admin", origin);
  const html=await controls(devices,url,true,"unit-test-admin");
  assert.match(html,/userVerification&quot;:&quot;required/);
  assert.match(html,/ssmcp\.example\.com/);
  assert.equal(await controls(devices,url,false,"unit-test-browser"),"");
  const proof=html.match(/name="proof" value="([^"]+)"/)[1];
  const data=new URLSearchParams({proof,assertion:"{}"});
  assert.equal(await finishKey(devices,url,true,"other",data),false);
  assert.equal(await finishKey(devices,url,true,"unit-test-admin",data),false);
  const script=await clientScript().text();
  assert.match(script,/PublicKeyCredential/);
  assert.equal((await oauth.handle(new Request(url),url)).status,405);
});

test("a test authenticator enrolls with user verification and signs in through the native callback",async t=>{
  const { devices,register,authorize,post }=fixture(t);
  const { controls,finishKey,clearKeys }=await import("../src/passkeys.js");
  const { isoCBOR }=await import("@simplewebauthn/server/helpers");
  const { randomBytes,generateKeyPairSync,sign }=await import("node:crypto");
  const url=new URL("/account/admin",origin);
  const b64=bytes=>Buffer.from(bytes).toString("base64url");
  const hash=data=>createHash("sha256").update(data).digest();
  const rp=hash(url.hostname);
  const get=(html,field)=>html.match(new RegExp('name="'+field+'" value="([^"]*)"'))[1];
  const data=(html,type)=>Buffer.from(JSON.stringify({type,origin,challenge:JSON.parse(
    html.match(/data-options="([^"]+)"/)[1].replaceAll("&quot;",'"')).challenge}));
  const { publicKey,privateKey }=generateKeyPairSync("ec",{namedCurve:"prime256v1"});
  const jwk=publicKey.export({format:"jwk"});
  const key=isoCBOR.encode(new Map([[1,2],[3,-7],[-1,1],[-2,Uint8Array.from(Buffer.from(jwk.x,"base64url"))],[-3,Uint8Array.from(Buffer.from(jwk.y,"base64url"))]]));
  const id=randomBytes(32),header={id:b64(id),rawId:b64(id),type:"public-key",clientExtensionResults:{}};
  const page=await controls(devices,url,true,"enrollment");
  const authData=Buffer.concat([rp,Buffer.from([69,0,0,0,0]),Buffer.alloc(16),Buffer.from([0,32]),id,key]);
  const attestationObject=isoCBOR.encode(new Map([["fmt","none"],["attStmt",new Map()],["authData",Uint8Array.from(authData)]]));
  const create={...header,response:{clientDataJSON:b64(data(page,"webauthn.create")),attestationObject:b64(attestationObject),transports:["internal"]}};
  const req=new URLSearchParams({proof:get(page,"proof"),assertion:JSON.stringify(create)});
  assert.equal(await finishKey(devices,url,true,"enrollment",req),true);
  const {client_id}=await (await register(redirect)).json();
  const response=await authorize({client_id,ssmcp_passkey:"1",ssmcp_account:"1"});
  const html=await response.text();
  const clientData=data(html,"webauthn.get");
  const flags=Buffer.concat([rp,Buffer.from([5,0,0,0,1])]);
  const signature=sign("sha256",Buffer.concat([flags,hash(clientData)]),privateKey);
  const proof={...header,response:{clientDataJSON:b64(clientData),authenticatorData:b64(flags),signature:b64(signature)}};
  const login=await post("passkey",{ticket:get(html,"ticket"),proof:get(html,"proof"),assertion:JSON.stringify(proof)},
    {Origin:origin,Cookie:response.headers.get("Set-Cookie").split(";")[0]});
  assert.equal(login.status,303);
  const cb=new URL(login.headers.get("Location"));
  assert.equal(cb.origin+cb.pathname,redirect);
  assert.ok(cb.searchParams.get("code"));
  clearKeys(devices,url);
  assert.equal(await controls(devices,url,false,"no-key"),"");
});
