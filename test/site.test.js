import assert from "node:assert/strict";
import test from "node:test";
import { site } from "../src/site.js";

function visit(path, method = "GET") {
  const url = new URL(path, "https://relay.example.org");
  return site(new Request(url, { method }), url, "alice");
}

test("personal relay uses the current host and root MCP endpoint", async () => {
  const page = visit("/");
  assert.equal(page.status, 200);
  assert.match(page.headers.get("Content-Security-Policy"), /form-action 'self';/);
  const home = await page.text();
  assert.match(home, /https:\/\/relay\.example\.org\/mcp<\/code>/);
  assert.match(home, /action="\/oauth\/verify" method="get"/);
  assert.match(home, /name="user_code"/);
  const guide = await visit("/guide").text();
  assert.match(guide, /ssmcp --device-code alice@relay\.example\.org/);
  assert.match(guide, /ls \/_hosts<\/code>/);
  assert.match(guide, /ls \/_hosts\/light/);
});

test("site assets are local and unrelated requests pass through", () => {
  assert.match(visit("/site.css").headers.get("Content-Type"), /^text\/css/);
  assert.match(visit("/copy.js").headers.get("Content-Type"), /^text\/javascript/);
  assert.equal(visit("/", "POST"), null);
  for (const path of ["/oauth/verify", "/mcp", "/healthz", "/tunnel/alice"]) assert.equal(visit(path), null);
});
