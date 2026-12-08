// Tenant admin auth: password hashing, admin sessions and API keys.
import { scryptSync, randomBytes, timingSafeEqual, createHash } from "node:crypto";

const SESSION_TTL_MS = 7 * 24 * 3600 * 1000;
export const SESSION_COOKIE = "cp_admin";

export const sha256 = (s) => createHash("sha256").update(String(s)).digest("hex");

export function hashPassword(password) {
  const salt = randomBytes(16).toString("hex");
  return `scrypt:${salt}:${scryptSync(password, salt, 64).toString("hex")}`;
}

export function verifyPassword(password, stored) {
  const [, salt, hash] = String(stored || "").split(":");
  if (!salt || !hash) return false;
  const a = Buffer.from(hash, "hex"), b = scryptSync(String(password), salt, 64);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function createSession(db, adminId) {
  const token = randomBytes(32).toString("base64url");
  db.insert("adminSessions", { adminId, tokenHash: sha256(token), expiresAt: Date.now() + SESSION_TTL_MS });
  return token;
}

// Resolve a session token to { tenantId, adminId }, or null
export function resolveSession(store, token) {
  if (!token) return null;
  const s = store.findSession(sha256(token));
  if (!s || s.expiresAt < Date.now()) return null;
  return { tenantId: s.tenantId, adminId: s.adminId, tokenHash: s.tokenHash };
}

// Widget/API keys: the full key is shown once; only its hash is stored
export function createApiKey(db, name = "Widget key", fixedKey) {
  const key = fixedKey || `pk_${randomBytes(24).toString("base64url")}`;
  const row = db.insert("apiKeys", { name, prefix: key.slice(0, 10), hash: sha256(key), lastUsedAt: null, revokedAt: null });
  return { key, row: publicKey(row) };
}

export function resolveApiKey(store, key) {
  if (!key) return null;
  const k = store.findApiKey(sha256(key));
  return k ? { tenantId: k.tenantId, keyId: k.id } : null;
}

export const publicKey = ({ id, name, prefix, createdAt, lastUsedAt, revokedAt }) => ({ id, name, prefix, createdAt, lastUsedAt, revokedAt });

export function readCookie(header = "", name) {
  for (const part of header.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return decodeURIComponent(v.join("="));
  }
  return null;
}

export const sessionCookie = (token, maxAgeSec = SESSION_TTL_MS / 1000) =>
  `${SESSION_COOKIE}=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/admin; Max-Age=${maxAgeSec}${process.env.NODE_ENV === "production" || process.env.VERCEL ? "; Secure" : ""}`;
