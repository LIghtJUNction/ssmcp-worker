import { namePattern, nonce } from "./auth.js";

export const instructions = "Read /AGENTS.md and /_users/me/AGENTS.md first. Use ls /_users/me to list devices. Read /_users/me/NAME/AGENTS.md before working on a device. Load relevant _skills/NAME/SKILL.md files only as needed.";
const defaults = "Read the current user's /_users/me/AGENTS.md and the selected device's /_users/me/NAME/AGENTS.md. " +
  "Use only authorized mounts. Look under _skills at each level for task-specific guides.\n";
const encoder = new TextEncoder();
const file = (path, size) => ({ path, name: path.split("/").at(-1), kind: "file", mode: "0444", size });
const dir = path => ({ path, name: path.split("/").at(-1), kind: "directory", mode: "0555" });
const output = data => ({ structuredContent: data, content: [{ type: "text", text: JSON.stringify(data) }] });
const error = text => ({ isError: true, content: [{ type: "text", text }] });

function mapping(value = {}) {
  if (typeof value === "string") value = JSON.parse(value);
  if (!value || Array.isArray(value) || typeof value !== "object") throw Error("Invalid relay guide map");
  return value;
}

function document(value) {
  if (typeof value !== "string" || value.includes("\0") || encoder.encode(value).length > 65536) {
    throw Error("Invalid relay guide text");
  }
  return value;
}

function scope(text, skills) {
  const files = new Map();
  for (const [name, body] of Object.entries(mapping(skills))) {
    if (!namePattern.test(name)) throw Error("Invalid relay skill name");
    files.set(name, document(body));
  }
  return { text: document(text), files };
}

function read(path, body, args) {
  const { offset = 0, limit = 262144, encoding = "text" } = args;
  const bytes = encoder.encode(body);
  if (Object.keys(args).some(key => !["path","offset","limit","encoding"].includes(key)) ||
      !Number.isSafeInteger(offset) || offset < 0 || offset > bytes.length ||
      !Number.isSafeInteger(limit) || limit < 1 || limit > 262144 || !["text", "base64"].includes(encoding)) {
    return error("Invalid guide read options.");
  }
  let end = Math.min(offset + limit, bytes.length);
  if (encoding === "text") {
    if ((bytes[offset] & 192) === 128) return error("Offset is inside a UTF-8 character.");
    while ((bytes[end] & 192) === 128) end--;
    if (end === offset && offset < bytes.length) return error("Increase limit to include a full UTF-8 character.");
  }
  const chunk = bytes.subarray(offset, end);
  const text = encoding === "base64" ? btoa(Array.from(chunk, b => String.fromCharCode(b)).join("")) :
    new TextDecoder("utf-8", { ignoreBOM: true }).decode(chunk);
  const data = { path, [encoding]: text };
  if ("offset" in args || "limit" in args) Object.assign(data, { offset, next_offset: end, size: bytes.length, eof: end === bytes.length });
  return { structuredContent: data, content: [{ type: "text", text }] };
}

// These files only exist inside an authorized root MCP session. The Worker has one owner.
export class AgentFiles {
  constructor(env, sql) {
    const skills = mapping(env.SSMCP_SKILLS_JSON);
    this.server = scope(env.SSMCP_AGENTS_TEXT ?? defaults, skills.server);
    this.user = scope(env.SSMCP_USER_AGENTS_TEXT ?? "", skills.user);
    const texts = mapping(env.SSMCP_DEVICE_AGENTS_JSON);
    const devices = mapping(skills.devices);
    this.devices = new Map();
    for (const name of new Set([...Object.keys(texts), ...Object.keys(devices)])) {
      if (!namePattern.test(name)) throw Error("Invalid device guide name");
      this.devices.set(name, scope(Object.hasOwn(texts, name) ? texts[name] : "",
        Object.hasOwn(devices, name) ? devices[name] : undefined));
    }
    this.fallback = scope("");
    this.sql = sql;
    sql.exec(`CREATE TABLE IF NOT EXISTS relay_guides (
      audience TEXT NOT NULL, scope TEXT NOT NULL, skill TEXT NOT NULL,
      body TEXT NOT NULL, revision TEXT NOT NULL, PRIMARY KEY(audience, scope, skill)
    )`);
  }

  layer(scope) {
    if (!scope) return this.server;
    if (scope === "/_users/me") return this.user;
    return this.devices.get(scope.slice("/_users/me/".length)) ?? this.fallback;
  }

  devicesFor(audience) {
    const names = new Set(this.devices.keys());
    for (const row of this.sql.exec("SELECT DISTINCT scope FROM relay_guides WHERE audience=?", audience).toArray()) {
      if (row.scope.startsWith("/_users/me/")) names.add(row.scope.slice("/_users/me/".length));
    }
    return names;
  }

  skills(audience, scope) {
    const names = new Set(this.layer(scope).files.keys());
    if (scope.startsWith("/_users/me/")) names.add("ssmcp");
    for (const row of this.sql.exec(
      "SELECT skill FROM relay_guides WHERE audience=? AND scope=? AND skill!=''", audience, scope).toArray()) {
      names.add(row.skill);
    }
    return names;
  }

  get(audience, scope, skill = "") {
    const row = this.sql.exec("SELECT body,revision FROM relay_guides WHERE audience=? AND scope=? AND skill=?",
      audience, scope, skill).toArray()[0];
    if (row) return row;
    const base = this.layer(scope);
    return { body: skill ? base.files.get(skill) : base.text, revision: "default" };
  }

  // The revision comparison and write are a single SQLite operation.
  save(audience, scope, skill, expected, body) {
    const key = [audience, scope, skill];
    let result;
    if (body === null) {
      result = this.sql.exec("DELETE FROM relay_guides WHERE audience=? AND scope=? AND skill=? AND revision=? RETURNING revision",
        ...key, expected);
    } else if (expected === "default") {
      result = this.sql.exec(`INSERT OR IGNORE INTO relay_guides
        SELECT ?,?,?,?,? WHERE (SELECT COUNT(*) FROM relay_guides WHERE audience=?)<128 RETURNING revision`,
        ...key, document(body), nonce(), audience);
    } else {
      result = this.sql.exec(`UPDATE relay_guides SET body=?,revision=?
        WHERE audience=? AND scope=? AND skill=? AND revision=? RETURNING revision`, document(body), nonce(), ...key, expected);
    }
    if (result.toArray().length) return 303;
    return this.get(...key).revision === expected && body !== null ? 507 : 409;
  }

  entries(audience, scope, prefix) {
    const text = this.get(audience, scope).body;
    return [file(prefix + "/AGENTS.md", encoder.encode(text).length), dir(prefix + "/_skills")];
  }

  decorate(result, host, audience, federation = false) {
    const data = result.structuredContent;
    if (result.isError || data?.path !== "/" || !Array.isArray(data.entries)) return result;
    const additions = this.entries(audience, host ? "/_users/me/" + host : "", "");
    if (!host) additions.push(dir("/_users"));
    if (!host && federation) additions.push(dir("/_shared"));
    const reserved = new Set(["/SKILLS.md", ...additions.map(node => node.path)]);
    return output({ ...data, entries: data.entries.filter(node => !reserved.has(node.path)).concat(additions) });
  }

  async handle(command, host, mounted, audience) {
    const match = /^(\S+)\s+([\s\S]+)$/.exec(command.trim());
    if (!match) return null;
    const [, verb, raw] = match;
    let args;
    try { args = raw.startsWith("{") ? JSON.parse(raw) : { path: raw.split(/\s/, 1)[0] }; }
    catch { return null; }
    if (typeof args?.path !== "string") return null;
    const path = args.path.replace(/\/+$/, "");
    const users = !host && (path === "/_users" || path.startsWith("/_users/"));
    if (!users && !/^\/(AGENTS\.md|SKILLS\.md|_skills)(\/|$)/.test(path)) return null;
    if (!["read", "stat", "ls"].includes(verb)) return error("Relay guides are read-only.");
    const folder = entries => verb === "read" ? error("Use ls to list a directory.") :
      output(verb === "stat" ? dir(path) : { ...dir(path), entries });
    if (users && path === "/_users") return folder([dir("/_users/me")]);
    const prefix = users ? "/_users/me" : "";
    if (users && path === prefix) return folder(this.entries(audience, prefix, prefix));
    if (users && !path.startsWith(prefix + "/")) return error("Unknown relay guide.");
    const scope = host ? "/_users/me/" + host : prefix;
    const local = path.slice(prefix.length);
    const content = body => {
      if (verb === "read") return read(path, body, args);
      const node = file(path, encoder.encode(body).length);
      return output(verb === "stat" ? node : { ...node, entries: [node] });
    };
    if (local === "/AGENTS.md" || local === "/SKILLS.md") return content(this.get(audience, scope).body);
    const names = this.skills(audience, scope);
    if (local === "/_skills") return folder([...names].sort().map(name => dir(path + "/" + name)));
    const skill = /^\/_skills\/([^/]+)(\/SKILL\.md)?$/.exec(local);
    if (!skill || !names.has(skill[1])) return error("Unknown relay guide.");
    const { body } = this.get(audience, scope, skill[1]);
    if (!skill[2]) return folder([file(path + "/SKILL.md", body === undefined ? undefined : encoder.encode(body).length)]);
    if (body !== undefined) return content(body);

    // Both current and legacy publishers serve the built-in manual at this alias.
    const result = await mounted(verb === "read" ? "read " + JSON.stringify({ ...args, path: "/SKILLS.md" }) : "stat /SKILLS.md");
    if (result.isError) return result;
    const data = result.structuredContent;
    if (verb === "read") return { ...result, structuredContent: { ...data, path } };
    const node = file(path, data?.size);
    return output(verb === "stat" ? node : { ...node, entries: [node] });
  }
}
