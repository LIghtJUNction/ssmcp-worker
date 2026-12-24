import test from "node:test";
import assert from "node:assert/strict";
import { ToolRegistry } from "../src/tools.js";

const baseTools = {
  shell: { name: "shell", description: "Default shell", inputSchema: { type: "object" } },
  receive_file: { name: "receive_file", description: "Default receive", inputSchema: { type: "object" } },
};

test("defaults expose shell everywhere and receive_file at root only", () => {
  const reg = new ToolRegistry({}, baseTools);
  assert.deepEqual(reg.list(false).map(t => t.name), ["shell", "receive_file"]);
  assert.deepEqual(reg.list(true).map(t => t.name), ["shell"]);
  assert.equal(reg.resolve("shell"), "shell");
  assert.equal(reg.resolve("receive_file"), "receive_file");
  assert.equal(reg.resolve("missing"), null);
  assert.equal(reg.isRootOnly("shell"), false);
  assert.equal(reg.isRootOnly("receive_file"), true);
});

test("SSMCP_TOOLS overrides rename, disable, description, and root_only", () => {
  const reg = new ToolRegistry({
    SSMCP_TOOLS: JSON.stringify({
      shell: { name: "fs_shell", description: "Custom shell", root_only: true },
      receive_file: { enabled: false },
    }),
  }, baseTools);
  assert.equal(reg.resolve("shell"), null);
  assert.equal(reg.resolve("fs_shell"), "shell");
  assert.equal(reg.resolve("receive_file"), null);
  assert.equal(reg.list(false).length, 1);
  assert.equal(reg.list(false)[0].name, "fs_shell");
  assert.equal(reg.list(false)[0].description, "Custom shell");
  assert.deepEqual(reg.list(true), []);
});

test("SSMCP_TOOLS rejects invalid names, unknown keys, and duplicate enabled names", () => {
  assert.throws(() => new ToolRegistry({ SSMCP_TOOLS: { shell: { name: "bad name" } } }, baseTools));
  assert.throws(() => new ToolRegistry({ SSMCP_TOOLS: { shell: { unknown: true } } }, baseTools));
  assert.throws(() => new ToolRegistry({ SSMCP_TOOLS: { extra: { enabled: true } } }, baseTools));
  assert.throws(() => new ToolRegistry({
    SSMCP_TOOLS: { shell: { name: "same" }, receive_file: { name: "same" } },
  }, baseTools));
  // Duplicate name is allowed if one of the tools is disabled.
  assert.doesNotThrow(() => new ToolRegistry({
    SSMCP_TOOLS: { shell: { name: "same" }, receive_file: { enabled: false, name: "same" } },
  }, baseTools));
});
