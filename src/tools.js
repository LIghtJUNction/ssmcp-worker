// Configurable top-level MCP tool registry for ssmcp-worker.
// Mirrors the receiver's tools.rs contract so top-level tools (`shell`,
// `receive_file`) can be enabled/disabled, renamed, described, and gated by
// root scope via `SSMCP_TOOLS` without editing routing code.

const NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
const ALLOWED_KEYS = new Set(["enabled", "name", "description", "root_only"]);
const TOOL_IDS = ["shell", "receive_file"];

function parseConfig(raw) {
  if (raw === undefined || raw === null || raw === "") return {};
  if (typeof raw === "string") {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("SSMCP_TOOLS must be a JSON object");
    }
    return parsed;
  }
  if (typeof raw === "object" && !Array.isArray(raw)) return raw;
  throw new Error("SSMCP_TOOLS must be an object or JSON string");
}

function validateOverride(id, value) {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`SSMCP_TOOLS.${id} must be an object`);
  }
  for (const key of Object.keys(value)) {
    if (!ALLOWED_KEYS.has(key)) {
      throw new Error(`Unknown key SSMCP_TOOLS.${id}.${key}`);
    }
  }
  if (value.enabled !== undefined && typeof value.enabled !== "boolean") {
    throw new Error(`SSMCP_TOOLS.${id}.enabled must be a boolean`);
  }
  if (value.root_only !== undefined && typeof value.root_only !== "boolean") {
    throw new Error(`SSMCP_TOOLS.${id}.root_only must be a boolean`);
  }
  if (value.name !== undefined) {
    if (typeof value.name !== "string" || !NAME_RE.test(value.name)) {
      throw new Error(`SSMCP_TOOLS.${id}.name must match ${NAME_RE}`);
    }
  }
  if (value.description !== undefined) {
    if (typeof value.description !== "string" || !value.description.trim()) {
      throw new Error(`SSMCP_TOOLS.${id}.description must be a non-empty string`);
    }
  }
  return value;
}

export class ToolRegistry {
  constructor(env = {}, baseTools = {}, isAvailable = () => true) {
    const config = parseConfig(env.SSMCP_TOOLS);
    for (const key of Object.keys(config)) {
      if (!TOOL_IDS.includes(key)) {
        throw new Error(`Unknown top-level tool in SSMCP_TOOLS: ${key}`);
      }
    }

    this.entries = [];
    const seen = new Set();

    for (const id of TOOL_IDS) {
      const base = baseTools[id];
      const ov = validateOverride(id, config[id]);
      const enabled = Boolean(base) && (ov.enabled ?? true);
      const name = ov.name ?? id;
      const rootOnly = ov.root_only ?? (id === "receive_file");
      if (enabled) {
        if (seen.has(name)) {
          throw new Error(`Duplicate enabled tool name in SSMCP_TOOLS: ${name}`);
        }
        seen.add(name);
      }
      const descriptor = base ? {
        ...base,
        name,
        description: ov.description ?? base.description,
      } : null;
      this.entries.push({ id, enabled, name, rootOnly, descriptor });
    }
    this.isAvailable = isAvailable;
  }

  active(entry) {
    return entry.enabled && Boolean(this.isAvailable(entry.id));
  }

  resolve(exposedName) {
    const entry = this.entries.find(e => this.active(e) && e.name === exposedName);
    return entry ? entry.id : null;
  }

  isAllowed(exposedName) {
    return this.resolve(exposedName) !== null;
  }

  isRootOnly(id) {
    return this.entries.find(e => e.id === id)?.rootOnly ?? false;
  }

  list(restricted = false) {
    return this.entries
      .filter(e => this.active(e) && (!restricted || !e.rootOnly))
      .map(e => e.descriptor);
  }
}
