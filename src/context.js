import { namePattern, now, readLimited } from "./auth.js";
import { escape, page } from "./site.js";

export const contextPath = "/account/context";
const editor = path => contextPath + "?path=" + encodeURIComponent(path);
const back = `<p><a href="${contextPath}">返回指引与技能</a></p>`;
const redirect = target => new Response(null, { status: 303, headers: { Location: target, "Cache-Control": "no-store" } });
const failure = (message, status = 400) => page("未保存", `<p>${message}</p>${back}`, status);

function index(guides, audience, hosts) {
  const section = (title, scope) => {
    const links = [...guides.skills(audience, scope)].sort().map(skill =>
      `<a href="${editor(scope + "/_skills/" + skill + "/SKILL.md")}">${escape(skill)}</a>`);
    return `<section><h2>${escape(title)}</h2>
<p><a href="${editor(scope + "/AGENTS.md")}">AGENTS.md</a>${links.length ? " · " + links.join(" · ") : ""}</p>
<form action="${contextPath}" method="get"><input type="hidden" name="scope" value="${escape(scope)}">
<input name="skill" placeholder="技能名称" aria-label="技能名称" maxlength="64" required>
<button>打开或新建技能</button></form></section>`;
  };
  return page("指引与技能", `<p><a href="/account/admin">返回中继管理</a></p>
<p>连接后先读各层的 AGENTS.md。技能按需读取。此中继的所有已授权 MCP 客户端共用这些内容，请勿写入密钥。</p>
${section("服务器", "")}${section("当前用户", "/_users/me")}
${[...hosts].sort().map(host => section("设备 · " + host, "/_users/me/" + host)).join("")}`);
}

function edit(path, skill, current) {
  const custom = current.revision !== "default";
  const note = custom ? "已保存自定义内容" : current.body !== undefined ? "正在使用默认内容" :
    skill === "ssmcp" && path.startsWith("/_users/me/") ? "正在使用设备内置手册" : "新技能";
  return page(skill || "AGENTS.md", `${back}<p><code>${escape(path)}</code></p>
<p>${note} · 最多 64 KiB</p>
<form action="${editor(path)}" method="post">
<input type="hidden" name="revision" value="${escape(current.revision)}">
<textarea name="body" aria-label="Markdown" rows="16" spellcheck="false" maxlength="65536">
${escape(current.body ?? "")}</textarea>
<button name="action" value="save">保存</button>
${custom ? '<details><summary>清除自定义内容</summary><p>有默认内容时恢复默认值。没有默认内容时移除此技能。</p><button name="action" value="reset">确认清除</button></details>' : ""}
</form>`);
}

function parse(path, hosts) {
  const match = /^(\/_users\/me(?:\/([^/]+))?)?\/(AGENTS\.md|_skills\/([^/]+)\/SKILL\.md)$/.exec(path);
  if (!match || (match[2] && !hosts.has(match[2])) || (match[4] && !namePattern.test(match[4]))) return null;
  return { scope: match[1] ?? "", skill: match[4] ?? "" };
}

export async function context(request, url, audience, guides, peers, expiration) {
  if (!["GET", "POST"].includes(request.method)) return new Response(null, { status: 405, headers: { Allow: "GET, POST" } });
  const post = request.method === "POST";
  if (post && request.headers.get("Origin") !== url.origin) return failure("请从本站管理页提交。", 403);
  const hosts = guides.devicesFor(audience);
  for (const peer of await peers()) hosts.add(peer.name);
  const query = url.searchParams;
  if (!post && !query.has("path")) {
    if (!query.has("skill")) return index(guides, audience, hosts);
    const name = query.get("skill");
    const path = (query.get("scope") ?? "") + "/_skills/" + name + "/SKILL.md";
    if (!namePattern.test(name) || !parse(path, hosts)) return failure("请用字母、数字或下划线开头，名称也可以包含点和短横线。");
    return redirect(editor(path));
  }
  const path = query.get("path");
  const target = parse(path, hosts);
  if (!target) return failure("找不到该文件。", 404);
  const { scope, skill } = target;
  if (!post) return edit(path, skill, guides.get(audience, scope, skill));

  const data = await readLimited(request, 400 * 1024);
  if (!data) return failure("内容过长。", 413);
  const form = new URLSearchParams(new TextDecoder().decode(data));
  const action = form.get("action");
  const revision = form.get("revision");
  const body = form.get("body")?.replace(/\r\n?/g, "\n");
  if (!revision || !["save", "reset"].includes(action)) return failure("请刷新页面后重试。");
  if (action === "save") {
    if (body === undefined || body.includes("\0") || (skill && !body.trim())) return failure("请检查内容，技能正文不能为空。");
    if (new TextEncoder().encode(body).length > 65536) return failure("文档不能超过 64 KiB。", 413);
  }
  if (expiration <= now()) return failure("登录已过期。", 401);
  const result = guides.save(audience, scope, skill, revision, action === "reset" ? null : body);
  if (result === 507) return failure("最多保留 128 份自定义内容。请先清除不再使用的内容。", 507);
  if (result === 409) {
    return page("文件已更新", `<p>这份文件已在别处更改。请先复制草稿，再<a href="${editor(path)}">查看最新内容</a>。</p>
<textarea rows="16" aria-label="未保存的草稿" readonly>
${escape(body ?? "")}</textarea>`, 409);
  }
  return redirect(action === "reset" ? contextPath : editor(path));
}
