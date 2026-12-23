const encoder = new TextEncoder();
const decoder = new TextDecoder();

export const now = () => Math.floor(Date.now() / 1000);
export const namePattern = /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,63}$/;
export const secretPattern = /^[a-f0-9]{64}$/;
export const bearer = (request) => /^Bearer ([^\s,]+)$/i.exec(request.headers.get("Authorization") ?? "")?.[1];

function encode(bytes) {
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function decode(value) {
  return Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), (byte) => byte.charCodeAt(0));
}

export const nonce = (length = 24) => encode(crypto.getRandomValues(new Uint8Array(length)));

function key(secret) {
  return crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

export async function matches(value, secret) {
  if (!secretPattern.test(value ?? "")) return false;
  const signingKey = await key(secret);
  const signature = await crypto.subtle.sign("HMAC", signingKey, encoder.encode(secret));
  return crypto.subtle.verify("HMAC", signingKey, signature, encoder.encode(value));
}

// Match the native receiver's origin-local account identity contract. Unlike
// signing a token payload, return only the opaque HMAC, never its input.
export async function accountFingerprint(secret, resource, owner) {
  const data = "ssmcp-consumer-identity-v1\0" + resource + "\0github:github-" + owner;
  const signature = await crypto.subtle.sign("HMAC", await key(secret), encoder.encode(data));
  return encode(new Uint8Array(signature));
}

export async function sign(secret, purpose, payload) {
  const data = encode(encoder.encode(JSON.stringify(payload)));
  const signature = await crypto.subtle.sign("HMAC", await key(secret), encoder.encode(purpose + "." + data));
  return data + "." + encode(new Uint8Array(signature));
}

export async function verify(secret, purpose, token) {
  if (!token || token.length > 4096 || !/^[\w-]+\.[\w-]{43}$/.test(token)) return null;
  const [data, signature] = token.split(".");
  try {
    if (!await crypto.subtle.verify("HMAC", await key(secret), decode(signature), encoder.encode(purpose + "." + data))) return null;
    return JSON.parse(decoder.decode(decode(data)));
  } catch {
    return null;
  }
}

export function json(data, status = 200) {
  return Response.json(data, { status, headers: { "Cache-Control": "no-store" } });
}

export function deny() {
  return new Response(null, { status: 401, headers: { "WWW-Authenticate": "Bearer", "Cache-Control": "no-store" } });
}

export async function readLimited(request, limit) {
  if (Number(request.headers.get("Content-Length")) > limit) return null;
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const data = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    data.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return data;
}
