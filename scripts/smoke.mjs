import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const [, , endpoint, secretsFile, fingerprint, user = "owner"] = process.argv;
if (!endpoint || !secretsFile || !fingerprint) {
  throw new Error("Usage: node scripts/smoke.mjs HTTPS_ORIGIN SECRETS_FILE TLS_FINGERPRINT [SSMCP_USER]");
}
const url = new URL(endpoint);
assert.equal(url.protocol, "https:");
assert.equal(url.href, url.origin + "/");
const secrets = Object.fromEntries(readFileSync(secretsFile, "utf8").trim().split("\n").map((line) => line.split("=")));
const secret = secrets.SSMCP_MCP_TOKEN;
const admin = secrets.SSMCP_ADMIN_TOKEN;
assert.match(secret, /^[a-f0-9]{64}$/);
assert.match(admin, /^[a-f0-9]{64}$/);
const mcp = { Authorization: "Bearer " + secret };
const origin = url.origin;
const port = url.port || "443";
const publisherName = "smoke-" + randomBytes(5).toString("hex");
const destination = user + "@" + url.hostname;
const scratch = mkdtempSync(join(tmpdir(), "ssmcp-worker-smoke-"));
const env = { ...process.env, XDG_STATE_HOME: join(scratch, "state"), SSMCP_SMOKE_TOKEN: secret };
const binary = process.env.SSMCP_BIN || "ssmcp";
const config = join(scratch, "config.toml");
const fixture = "cloudflare-ssmcp-" + randomBytes(12).toString("hex");
const qualified = "/mcp/_hosts/" + publisherName;
let publisher;

const request = (path, options) => fetch(origin + path, { ...options, signal: AbortSignal.timeout(8000) });

try {
  writeFileSync(join(scratch, "fixture.txt"), fixture + "\n");
  const ca = process.env.NODE_EXTRA_CA_CERTS;
  writeFileSync(config, [
    "[mounts]",
    '"/fixture.txt" = { source = "fixture.txt", mode = "0400" }',
    '[hosts.' + JSON.stringify(destination) + ']',
    "server_port = " + port,
    "publisher_name = " + JSON.stringify(publisherName),
    ...(ca ? ["ca_file = " + JSON.stringify(ca)] : []),
  ].join("\n") + "\n");

  assert.equal((await request("/healthz")).status, 200);
  assert.equal((await request("/mcp")).status, 401);
  assert.equal((await request("/tunnel/" + user)).status, 401);
  assert.equal((await request("/mcp", { headers: { Authorization: "Bearer " + admin } })).status, 401);
  assert.equal((await request("/oauth/approve", { method: "POST", headers: mcp })).status, 401);
  assert.equal((await request("/mcp", { headers: { ...mcp, Origin: "https://other.invalid" } })).status, 403);
  assert.equal((await request(qualified, { headers: mcp })).status, 503);
  assert.equal((await request(qualified + "/%5f/meta", { headers: mcp })).status, 404);
  console.log("PASS health, credential separation, origin and internal route checks");

  execFileSync(binary, ["trust", "add", url.hostname + ":" + port, fingerprint], { env });
  publisher = spawn(binary, ["-F", config, "--device-code", destination], { env, stdio: ["ignore", "pipe", "pipe"] });
  let log = "";
  for (const stream of [publisher.stdout, publisher.stderr]) stream.on("data", (chunk) => { log += chunk; });
  let code;
  for (let i = 0; i < 80; i++) {
    code = /Device code: ([A-F0-9]{6}-[A-F0-9]{6})/.exec(log)?.[1];
    if (code || publisher.exitCode !== null) break;
    await sleep(250);
  }
  assert.ok(code, "SSMCP device login did not return a code: " + log);
  const approval = execFileSync(fileURLToPath(new URL("./approve.sh", import.meta.url)),
    [origin, code, secretsFile], {
      env: { ...env, SSMCP_CA_FILE: ca || "" }, encoding: "utf8", timeout: 20_000,
    });
  assert.deepEqual(JSON.parse(approval), { approved: true });
  const repeated = await request("/oauth/approve", {
    method: "POST",
    headers: { Authorization: "Bearer " + admin },
    body: new URLSearchParams({ user_code: code }),
  });
  assert.equal(repeated.status, 404);
  console.log("PASS native device-code approval and one-time use");

  const headers = { ...mcp, "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
  const rpc = (method, params, id) => request(qualified, {
    method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", method, id, params }),
  });
  async function payload(response) {
    const body = await response.text();
    const data = response.headers.get("content-type")?.includes("text/event-stream")
      ? body.split("\n").find((line) => line.startsWith("data:"))?.slice(5)
      : body;
    assert.ok(data, body);
    return JSON.parse(data);
  }
  let initial;
  for (let i = 0; i < 40; i++) {
    initial = await rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "smoke", version: "1" } }, 1);
    if (initial.status !== 503 || publisher.exitCode !== null) break;
    await initial.text();
    await sleep(250);
  }
  if (initial.status !== 200) throw new Error("Initialize HTTP " + initial.status + ": " + (await initial.text()).slice(0, 1000) + "\n" + log);
  const initialized = await payload(initial);
  assert.ok(initialized.result, JSON.stringify(initialized));
  headers["Mcp-Session-Id"] = initial.headers.get("mcp-session-id");
  assert.ok(headers["Mcp-Session-Id"]);
  headers["MCP-Protocol-Version"] = initialized.result.protocolVersion;
  assert.equal((await rpc("notifications/initialized")).status, 202);
  const list = await payload(await rpc("tools/list", {}, 2));
  assert.ok(list.result.tools.some((tool) => tool.name === "shell"));
  const file = await payload(await rpc("tools/call", { name: "shell", arguments: { command: "read /fixture.txt" } }, 3));
  assert.ok(JSON.stringify(file.result).includes(fixture), JSON.stringify(file));
  assert.equal((await request("/mcp", { headers })).status, 404);
  const closed = await request(qualified, { method: "DELETE", headers });
  assert.ok(closed.ok, "MCP session close returned " + closed.status);
  console.log("PASS MCP initialize, tools/list, file read, session isolation and close");

  if (!process.env.NODE_EXTRA_CA_CERTS) {
    const output = execFileSync(binary, ["-F", config, "shell", "--remote", origin + qualified,
      "--token-env", "SSMCP_SMOKE_TOKEN", "read /fixture.txt"], { env, encoding: "utf8", timeout: 20_000 });
    assert.ok(output.includes(fixture), output);
    console.log("PASS native remote shell read a real file from the native publisher");
  }
} finally {
  if (publisher && publisher.exitCode === null) {
    publisher.kill();
    await new Promise((resolve) => publisher.once("close", resolve));
  }
  rmSync(scratch, { recursive: true, force: true });
}
