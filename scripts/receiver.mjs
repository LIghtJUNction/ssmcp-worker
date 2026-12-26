import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { revision as rev, routingRevision } from "../src/receiver-revision.js";

const dir = ".wrangler/receiver";
mkdirSync(dir, { recursive: true });
const sources = [
  ["src/shell_program.rs", rev],
  ["src/tunnel/server/hosts/routing.rs", routingRevision],
  ["src/tunnel/compression.rs", rev],
];
for (const [path, sha] of sources) {
  const dest = join(dir, sha + "-" + basename(path));
  if (!existsSync(dest)) {
    let source;
    try {
      source = execFileSync("git", ["-C", "../ssmcp", "show", sha + ":" + path], { stdio: ["ignore", "pipe", "ignore"] });
    } catch {
      const response = await fetch("https://raw.githubusercontent.com/LIghtJUNction/ssmcp/" + sha + "/" + path);
      if (!response.ok) throw Error(path + " HTTP " + response.status);
      source = new Uint8Array(await response.arrayBuffer());
    }
    writeFileSync(dest, source);
  }
  const target = join(dir, basename(path));
  if (path === "src/shell_program.rs") {
    const text = readFileSync(dest, "utf8")
      .replaceAll("/_hosts/light/bash", "/_users/me/light/bash")
      .replaceAll('path == "/_hosts"', 'path == "/_users"')
      .replaceAll('path.starts_with("/_hosts/")', 'path.starts_with("/_users/")');
    writeFileSync(target, text);
  } else {
    copyFileSync(dest, target);
  }
}
const build = execFileSync("cargo", ["build", "--release", "--locked", "--manifest-path", "receiver/Cargo.toml",
  "--target", "wasm32-unknown-unknown", "--message-format=json-render-diagnostics"],
  { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
const wasm = build.trim().split("\n").flatMap(line => JSON.parse(line).filenames ?? []).find(f => f.endsWith(".wasm"));
copyFileSync(wasm, join(dir, "ssmcpd.wasm"));
