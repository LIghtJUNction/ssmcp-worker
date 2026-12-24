import { createHash, randomBytes } from "node:crypto";
import { now, sign, verify } from "./auth.js";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const TOKEN_TTL_SECONDS = 900;
const RESEND_COOLDOWN_SECONDS = 60;

export function normalizeEmail(raw) {
  if (typeof raw !== "string") return "";
  const email = raw.trim().toLowerCase();
  if (!email || email.length > 254 || !EMAIL_RE.test(email)) return "";
  return email;
}

export function hashToken(token) {
  return createHash("sha256").update(token).digest("hex");
}

export function ensureAuthTables(sql) {
  sql.exec(`CREATE TABLE IF NOT EXISTS email_magic_tokens (
    token_hash TEXT PRIMARY KEY,
    email TEXT NOT NULL,
    purpose TEXT NOT NULL,
    owner_id TEXT NOT NULL DEFAULT "",
    expires INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    consumed_at INTEGER
  )`);
  sql.exec("CREATE INDEX IF NOT EXISTS idx_magic_expires ON email_magic_tokens(expires)");
  sql.exec(`CREATE TABLE IF NOT EXISTS relay_bindings (
    provider TEXT NOT NULL,
    subject TEXT NOT NULL,
    owner_id TEXT NOT NULL,
    label TEXT NOT NULL DEFAULT "",
    verified_at INTEGER NOT NULL,
    PRIMARY KEY (provider, subject)
  )`);
  sql.exec("CREATE INDEX IF NOT EXISTS idx_bindings_owner ON relay_bindings(owner_id)");
}

export function listBindings(sql, ownerId) {
  ensureAuthTables(sql);
  return sql.exec(
    "SELECT provider, subject, label, verified_at FROM relay_bindings WHERE owner_id=? ORDER BY provider, subject",
    ownerId
  ).toArray();
}

export function upsertBinding(sql, { provider, subject, ownerId, label = "" }) {
  ensureAuthTables(sql);
  const existing = sql.exec(
    "SELECT owner_id FROM relay_bindings WHERE provider=? AND subject=?",
    provider,
    subject
  ).toArray()[0];
  if (existing && existing.owner_id !== ownerId) {
    return { ok: false, error: "binding_conflict" };
  }
  const ts = now();
  sql.exec(
    `INSERT INTO relay_bindings(provider, subject, owner_id, label, verified_at)
     VALUES (?,?,?,?,?)
     ON CONFLICT(provider, subject) DO UPDATE SET
       label=CASE WHEN excluded.label <> '' THEN excluded.label ELSE relay_bindings.label END,
       verified_at=excluded.verified_at`,
    provider,
    subject,
    ownerId,
    label,
    ts
  );
  return { ok: true };
}

export function removeBinding(sql, ownerId, provider, subject) {
  ensureAuthTables(sql);
  const bindings = listBindings(sql, ownerId);
  if (bindings.length <= 1) {
    return { ok: false, error: "last_login_method" };
  }
  const res = sql.exec(
    "DELETE FROM relay_bindings WHERE owner_id=? AND provider=? AND subject=? RETURNING subject",
    ownerId,
    provider,
    subject
  ).toArray();
  if (!res.length) return { ok: false, error: "not_found" };
  return { ok: true };
}

export function isMailerConfigured(env) {
  return Boolean(
    typeof env?.RESEND_API_KEY === "string" && env.RESEND_API_KEY.trim() &&
    typeof env?.EMAIL_FROM === "string" && env.EMAIL_FROM.trim()
  );
}

export async function sendMagicLinkEmail(env, { to, link, purpose, expiresInMinutes }) {
  const apiKey = typeof env?.RESEND_API_KEY === "string" ? env.RESEND_API_KEY.trim() : "";
  const from = typeof env?.EMAIL_FROM === "string" ? env.EMAIL_FROM.trim() : "";
  if (!apiKey || !from) {
    return { sent: false, reason: "mailer_unconfigured" };
  }
  const actionText = purpose === "bind" ? "绑定邮箱到 SSMCP 中继账号" : "登录 SSMCP 中继账号";
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        "Idempotency-Key": createHash("sha256").update(`${purpose}:${to}:${link}`).digest("hex"),
      },
      signal: controller.signal,
      body: JSON.stringify({
        from,
        to: [to],
        subject: `SSMCP — ${actionText}`,
        text: `点击以下一次性链接完成${actionText}（${expiresInMinutes} 分钟内有效，无需验证码）：\n\n${link}\n\n如非本人操作请忽略此邮件。`,
      }),
    });
    if (!response.ok) {
      return { sent: false, reason: `resend_${response.status}` };
    }
    return { sent: true, provider: "resend" };
  } catch (err) {
    return { sent: false, reason: err?.name === "AbortError" ? "resend_timeout" : "resend_network_error" };
  } finally {
    clearTimeout(timer);
  }
}

export async function issueMagicLink(env, sql, origin, { email, purpose = "login", ownerId = "" }) {
  ensureAuthTables(sql);
  const normalized = normalizeEmail(email);
  if (!normalized) return { ok: false, error: "invalid_email" };

  const current = now();
  sql.exec("DELETE FROM email_magic_tokens WHERE expires<=? OR consumed_at IS NOT NULL", current - 3600);

  const recent = sql.exec(
    "SELECT created_at FROM email_magic_tokens WHERE email=? AND purpose=? AND created_at>? ORDER BY created_at DESC LIMIT 1",
    normalized,
    purpose,
    current - RESEND_COOLDOWN_SECONDS
  ).toArray()[0];
  if (recent) {
    return { ok: false, error: "rate_limited", retryAfter: RESEND_COOLDOWN_SECONDS - (current - recent.created_at) };
  }

  const rawToken = randomBytes(32).toString("base64url");
  const tokenHash = hashToken(rawToken);
  const expires = current + TOKEN_TTL_SECONDS;

  sql.exec(
    `INSERT INTO email_magic_tokens(token_hash, email, purpose, owner_id, expires, created_at, consumed_at)
     VALUES (?,?,?,?,?,?,NULL)`,
    tokenHash,
    normalized,
    purpose,
    ownerId,
    expires,
    current
  );

  const link = `${origin}/auth/email/callback?token=${encodeURIComponent(rawToken)}`;
  const delivery = await sendMagicLinkEmail(env, { to: normalized, link, purpose, expiresInMinutes: 15 });
  return { ok: true, email: normalized, expires, link, delivery };
}

export function inspectMagicToken(sql, rawToken) {
  ensureAuthTables(sql);
  if (typeof rawToken !== "string" || rawToken.length < 16 || rawToken.length > 256) return null;
  const row = sql.exec(
    "SELECT email, purpose, owner_id, expires, consumed_at FROM email_magic_tokens WHERE token_hash=?",
    hashToken(rawToken)
  ).toArray()[0];
  if (!row || row.consumed_at !== null || row.expires <= now()) return null;
  return row;
}

export function consumeMagicToken(sql, rawToken, fallbackOwnerId) {
  ensureAuthTables(sql);
  if (typeof rawToken !== "string" || rawToken.length < 16 || rawToken.length > 256) {
    return { ok: false, error: "invalid_token" };
  }
  const tokenHash = hashToken(rawToken);
  const current = now();
  const row = sql.exec(
    `UPDATE email_magic_tokens
     SET consumed_at=?
     WHERE token_hash=? AND consumed_at IS NULL AND expires>?
     RETURNING email, purpose, owner_id`,
    current,
    tokenHash,
    current
  ).toArray()[0];
  if (!row) return { ok: false, error: "expired_or_used" };

  const ownerId = row.owner_id || fallbackOwnerId || "owner";
  const bound = upsertBinding(sql, {
    provider: "email",
    subject: row.email,
    ownerId,
    label: row.email,
  });
  if (!bound.ok) return { ok: false, error: bound.error };
  return { ok: true, email: row.email, purpose: row.purpose, ownerId };
}

export async function signMagicHandoff(key, purpose, payload) {
  return sign(key, purpose, payload);
}

export async function verifyMagicHandoff(key, purpose, token) {
  const data = await verify(key, purpose, token);
  if (!data || data.exp <= now()) return null;
  return data;
}
