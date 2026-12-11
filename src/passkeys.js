import {
  generateRegistrationOptions, generateAuthenticationOptions,
  verifyRegistrationResponse, verifyAuthenticationResponse,
} from "@simplewebauthn/server";
import { escape } from "./site.js";
import { now, nonce, sign, verify } from "./auth.js";

function store(devices, url) {
  const sql = devices.sql;
  sql.exec("CREATE TABLE IF NOT EXISTS relay_key_nonces (id TEXT PRIMARY KEY, expires INTEGER)");
  sql.exec(`CREATE TABLE IF NOT EXISTS relay_passkeys (
    owner TEXT, id TEXT, key BLOB NOT NULL, counter INTEGER NOT NULL, PRIMARY KEY(owner,id)
  )`);
  const owner = devices.publisher.audience(url);
  return { owner, sql, rows: sql.exec("SELECT id FROM relay_passkeys WHERE owner=? LIMIT 12", owner).toArray() };
}

// Passkeys are scoped to the configured owner, RP domain and relay audience.
// Only a recently GitHub-verified administrator can enroll or clear them.
export async function controls(devices, url, registration, binding, consent = "") {
  const { owner, rows } = store(devices, url);
  if (!registration && !rows.length) return "";
  const summary = registration ? "<h2>通行密钥 · " + rows.length + "</h2>" : "";
  if (registration && rows.length >= 12) return summary;
  const rpID = url.hostname;
  const keys = rows.map(({ id }) => ({ id }));
  const options = registration
    ? await generateRegistrationOptions({
      rpName: "SSMCP", rpID,
      userName: devices.env.SSMCP_USER,
      userID: new TextEncoder().encode("github:" + devices.env.GITHUB_OWNER_ID),
      excludeCredentials: keys, attestationType: "none",
      authenticatorSelection: { residentKey: "preferred", userVerification: "required" },
    })
    : await generateAuthenticationOptions({ rpID, allowCredentials: keys, userVerification: "required" });
  const ticket = await sign(devices.env.SSMCP_SIGNING_KEY, "webauthn-v1/" + owner, {
    binding, registration, challenge: options.challenge, id: nonce(), exp: now() + 180,
  });
  const action = registration ? "/account/admin" : "/client-oauth/passkey";
  return summary + '<form method="post" data-security-key="' + (registration ? "create" : "get") +
    '" action="' + action + '"><input type="hidden" name="action" value="passkey">' +
    '<input type="hidden" name="ticket" value="' + escape(consent) + '">' +
    '<input type="hidden" name="proof" value="' + escape(ticket) + '">' +
    '<input type="hidden" name="assertion"><button type="button" data-options="' +
    escape(JSON.stringify(options)) + '">' + (registration ? "添加通行密钥" : "同意并使用通行密钥") +
    '</button><p role="status"></p></form><script defer src="/client-oauth/keys.js"></script>';
}

export function clientScript() {
  const run = async form => {
    const button = form.querySelector("button"), status = form.querySelector("p");
    button.onclick = async () => {
      try {
        button.disabled = true;
        const register = form.dataset.securityKey === "create";
        const parse = register ? "parseCreationOptionsFromJSON" : "parseRequestOptionsFromJSON";
        const publicKey = PublicKeyCredential[parse](JSON.parse(button.dataset.options));
        const credential = await navigator.credentials[register ? "create" : "get"]({ publicKey });
        form.elements.assertion.value = JSON.stringify(credential.toJSON());
        form.submit();
      } catch (e) {
        status.textContent = e.name === "NotAllowedError" ? "已取消或超时，请重试。" : "请更新浏览器或使用 GitHub 验证。";
        button.disabled = false;
      }
    };
  };
  return new Response('document.querySelectorAll("form[data-security-key]").forEach(' + run.toString() + ');', {
    headers: { "Content-Type":"text/javascript; charset=utf-8", "X-Content-Type-Options":"nosniff" },
  });
}

export async function finishKey(devices, url, registration, binding, form) {
  try {
    const { sql, owner, rows } = store(devices, url);
    const proof = await verify(devices.env.SSMCP_SIGNING_KEY, "webauthn-v1/" + owner, form.get("proof"));
    if (!proof || !binding || proof.binding !== binding || proof.registration !== registration || proof.exp <= now()) return false;
    const response = JSON.parse(form.get("assertion"));
    const input = { response, expectedChallenge: proof.challenge, expectedOrigin: url.origin, expectedRPID: url.hostname, requireUserVerification: true };
    // Consume before verification and fail closed on concurrent requests.
    sql.exec("DELETE FROM relay_key_nonces WHERE expires<=?", now());
    if (!sql.exec("INSERT OR IGNORE INTO relay_key_nonces VALUES (?,?) RETURNING id", proof.id, proof.exp).toArray().length) return false;
    if (registration) {
      if (rows.length >= 12) return false;
      const result = await verifyRegistrationResponse(input);
      if (!result.verified || !result.registrationInfo?.userVerified || proof.exp <= now()) return false;
      const { id, publicKey, counter } = result.registrationInfo.credential;
      if (id !== response.id || store(devices,url).rows.length >= 12) return false;
      return sql.exec("INSERT OR IGNORE INTO relay_passkeys VALUES (?,?,?,?) RETURNING id",
        owner, id, publicKey.slice().buffer, counter).toArray().length === 1;
    }
    const row = sql.exec("SELECT key,counter FROM relay_passkeys WHERE owner=? AND id=?", owner, response.id).toArray()[0];
    if (!row) return false;
    const result = await verifyAuthenticationResponse({ ...input, credential: {
      id: response.id, publicKey: new Uint8Array(row.key), counter: row.counter,
    } });
    if (!result.verified || !result.authenticationInfo.userVerified || proof.exp <= now()) return false;
    return sql.exec("UPDATE relay_passkeys SET counter=? WHERE owner=? AND id=? AND counter=? RETURNING id",
      result.authenticationInfo.newCounter, owner, response.id, row.counter).toArray().length === 1;
  } catch { return false; }
}
export function clearKeys(devices, url) {
  const { sql, owner } = store(devices, url);
  sql.exec("DELETE FROM relay_passkeys WHERE owner=?", owner);
}
