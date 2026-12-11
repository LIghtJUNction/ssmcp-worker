// Only project the final response, after shell routing, pipelines and guide decoration.
// Ordinary tools/call clients and file browser calls still receive the full result.
const escapeName = s => s.replaceAll("\\", "\\\\").replaceAll("\n", "\\n").replaceAll("\r", "\\r")
  .replaceAll("\t", "\\t").replaceAll("\u2028", "\\u2028").replaceAll("\u2029", "\\u2029");

function name(entry) {
  const value = entry?.name || (typeof entry?.path === "string" && entry.path.split("/").at(-1));
  if (typeof value !== "string" || !value) return null;
  return escapeName(value) + (entry.kind === "directory" ? "/" : "");
}

function render(data, args, failed) {
  if (typeof data.stdout === "string" && Number.isSafeInteger(data.exitCode)) {
    let text = data.stdout;
    if (typeof data.stderr === "string" && data.stderr)
      text += (text && !text.endsWith("\n") ? "\n" : "") + data.stderr;
    if (data.exitCode !== 0) text += (text && !text.endsWith("\n") ? "\n" : "") + "[exit " + data.exitCode + "]";
    return text;
  }
  if (failed || args?.interpreter || typeof args?.command !== "string") return null;
  switch (args.command.trim().split(/\s+/, 1)[0]) {
    case "ls": {
      if (!Array.isArray(data.entries)) return data.kind === "file" ? name(data) : null;
      const names = data.entries.map(name);
      return names.includes(null) ? null : names.join("\n");
    }
    case "pwd": case "cd": case "chroot":
      return typeof data.cwd === "string" ? escapeName(data.cwd) : null;
    case "read":
      return data.text ?? data.base64;
    case "stat":
      if (typeof data.path === "string" && data.kind) {
        return [data.mode ?? "-", data.kind, data.size ?? "-", escapeName(data.path)].join("  ");
      }
      break;
    case "write": case "create": case "append": case "edit":
      if (typeof data.path === "string" && ["written", "created", "appended", "edited"].includes(data.status))
        return data.status + " " + escapeName(data.path);
  }
  return null;
}

export function terminalResult(params, result) {
  if (params?._meta?.["ssmcp.dev/terminal"] !== "text" || !result?.structuredContent) return result;
  const { structuredContent, ...rest } = result;
  const text = render(structuredContent, params.arguments, result.isError);
  if (typeof text !== "string") return result;
  return { ...rest, content: [{ type: "text", text }] };
}
