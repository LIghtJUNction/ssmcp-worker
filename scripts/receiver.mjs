import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { revision as rev } from "../src/receiver-revision.js";

const dir = ".wrangler/receiver";
mkdirSync(dir, { recursive: true });
for (const path of ["src/shell_program.rs", "src/tunnel/server/hosts/routing.rs", "src/tunnel/compression.rs"]) {
  const dest = join(dir, rev + "-" + basename(path));
  if (!existsSync(dest)) {
    let source;
    try {
      source = execFileSync("git", ["-C", "../ssmcp", "show", rev + ":" + path], { stdio: ["ignore", "pipe", "ignore"] });
    } catch {
      const response = await fetch("https://raw.githubusercontent.com/LIghtJUNction/ssmcp/" + rev + "/" + path);
      if (!response.ok) throw Error(path + " HTTP " + response.status);
      source = new Uint8Array(await response.arrayBuffer());
    }
    writeFileSync(dest, source);
  }
  copyFileSync(dest, join(dir, basename(path)));
}
const build = execFileSync("cargo", ["build", "--release", "--locked", "--manifest-path", "receiver/Cargo.toml",
  "--target", "wasm32-unknown-unknown", "--message-format=json-render-diagnostics"],
  { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
const wasm = build.trim().split("\n").flatMap(line => JSON.parse(line).filenames ?? []).find(f => f.endsWith(".wasm"));
copyFileSync(wasm, join(dir, "ssmcpd.wasm"));
