import assert from "node:assert/strict";
import test from "node:test";
import { deviceForm, githubCode, page, site } from "../src/site.js";

function visit(path, method = "GET", webOwner = null) {
  const url = new URL(path, "https://relay.example.org");
  return site(new Request(url, { method }), url, "alice", webOwner);
}

test("personal relay uses the current host and root MCP endpoint", async () => {
  const page = visit("/");
  assert.equal(page.status, 200);
  assert.match(page.headers.get("Content-Security-Policy"), /form-action 'self';/);
  const home = await page.text();
  assert.match(home, /https:\/\/relay\.example\.org\/mcp<\/code>/);
  assert.match(home, /action="\/oauth\/verify" method="get"/);
  assert.match(home, /name="user_code"/);
  assert.match(home, /ssmcp rescue relay\.example\.org<\/code>/);
  const guide = await visit("/guide").text();
  assert.match(guide, /ssmcp rescue relay\.example\.org<\/code>/);
  assert.match(guide, /ssmcp rescue relay\.example\.org --init<\/code>/);
  assert.match(guide, /ssmcp --device-code relay\.example\.org<\/code>/);
  assert.match(guide, /ls \/_users\/me<\/code>/);
  assert.match(guide, /ls \/_users\/me\/DEVICE/);
});

test("home links carry only the publisher user code to the verification page", () => {
  const response = visit("/?user_code=ACDE-FG23&extra=ignored");
  assert.equal(response.status, 302);
  assert.equal(response.headers.get("Location"), "https://relay.example.org/oauth/verify?user_code=ACDE-FG23");
  assert.equal(response.headers.get("Cache-Control"), "no-store");
});

test("GitHub link keeps a visible code and a working no-script fallback", () => {
  const html = githubCode("1234-ABCD");
  assert.match(html, /<strong>1234-ABCD<\/strong>/);
  assert.ok(html.includes('href="https://github.com/login/device?user_code=1234-ABCD"'));
  assert.match(html, /rel="noopener noreferrer"/);
  assert.ok(githubCode("A&B").includes("?user_code=A%26B"));
});

test("site assets are local and unrelated requests pass through", () => {
  assert.match(visit("/site.css").headers.get("Content-Type"), /^text\/css/);
  assert.match(visit("/copy.js").headers.get("Content-Type"), /^text\/javascript/);
  assert.equal(visit("/", "POST"), null);
  for (const path of ["/oauth/verify", "/mcp", "/healthz", "/tunnel/alice"]) assert.equal(visit(path), null);
});

test("home offers account sign-in and shows only a verified, escaped web owner", async () => {
  const anonymous = await visit("/").text();
  assert.match(anonymous, /网页未登录/);
  assert.match(anonymous, /登录账号/);
  assert.match(anonymous, /account\/admin#passkeys/);
  assert.doesNotMatch(anonymous, /已登录：/);
  const page = visit("/", "GET", "<owner>");
  assert.equal(page.headers.get("Cache-Control"), "no-store");
  const signedIn = await page.text();
  assert.match(signedIn, /已登录：<strong>&lt;owner&gt;<\/strong>/);
  assert.match(signedIn, /管理通行密钥/);
  assert.doesNotMatch(signedIn, /网页未登录|<owner>/);
});

test("only current static asset URLs get a long cache lifetime", async () => {
  const home = await visit("/").text();
  const guide = await visit("/guide").text();
  const links = home.match(/\/(?:site\.css|copy\.js)\?v=[a-f0-9]{16}/g);
  assert.equal(links.length, 2);
  for (const href of links) {
    const [path] = href.split("?");
    assert.ok(guide.includes(href));
    const asset = visit(href);
    assert.equal(asset.headers.get("Cache-Control"), "public, max-age=31536000, immutable");
    assert.equal(await asset.text(), await visit(path).text());
    assert.equal(visit(href, "HEAD").body, null);
    assert.equal(visit(path).headers.get("Cache-Control"), "no-cache");
    assert.equal(visit(path + "?v=old").headers.get("Cache-Control"), "no-cache");
  }
  assert.equal(visit("/").headers.get("Cache-Control"), "no-store");
  assert.equal(visit("/guide").headers.get("Cache-Control"), "no-store");
});

test("device entry needs no script and verification retains copy and return handling", async () => {
  assert.doesNotMatch(await page("连接新设备", deviceForm).text(), /<script/);
  assert.match(await page("验证", githubCode("1234-ABCD")).text(), /src="\/copy\.js\?v=/);
  const home = await visit("/").text();
  assert.equal(home.match(/name="user_code"/g).length, 1);
  assert.equal(home.match(/href="\/account\/admin"/g).length, 2);
});

test("home is an editorial single column with stable account and device navigation", async () => {
  const home = await visit("/").text();
  const css = await visit("/site.css").text();
  assert.match(home, /SSMCP<br>跨设备 MCP 网关/);
  assert.match(home, /<nav[^>]*>[\s\S]*href="\/oauth\/verify"[\s\S]*href="\/account\/admin"[\s\S]*<\/nav>/);
  assert.doesNotMatch(home, /class="diagram"|class="hero"|<svg/);
  assert.match(css, /--page: #faf9f6/);
  assert.match(css, /--page: #191917/);
  assert.match(css, /main \{ max-width: 40rem/);
});
