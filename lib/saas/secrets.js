// Encryption at rest for company credentials (AES-256-GCM).
// Key: COPILOT_ENCRYPTION_KEY (32 bytes, base64 or hex). Required in production; in development a
// random key is created once in the data directory (master.key, mode 0600) so restarts keep working.
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";

const PREFIX = "enc:v1:";
let KEY = null;

function parseKey(raw) {
  const s = String(raw).trim();
  const buf = /^[0-9a-f]{64}$/i.test(s) ? Buffer.from(s, "hex") : Buffer.from(s, "base64");
  if (buf.length !== 32) throw new Error("COPILOT_ENCRYPTION_KEY must be 32 bytes (64 hex chars or base64)");
  return buf;
}

export function initSecrets({ dataDir, key = process.env.COPILOT_ENCRYPTION_KEY } = {}) {
  if (key) return (KEY = parseKey(key));
  if (process.env.NODE_ENV === "production") throw new Error("COPILOT_ENCRYPTION_KEY is required in production. Generate one with: openssl rand -base64 32");
  const file = path.join(dataDir, "master.key");
  try { KEY = parseKey(readFileSync(file, "utf8")); }
  catch {
    mkdirSync(dataDir, { recursive: true });
    KEY = randomBytes(32);
    writeFileSync(file, KEY.toString("base64"), { mode: 0o600, flag: "wx" });
  }
  return KEY;
}

const key = () => { if (!KEY) throw new Error("Secrets not initialised (call initSecrets)"); return KEY; };
// A purpose-bound key derived from the master key (e.g. signing test-page identities); never stored or sent
export const deriveKey = (label) => createHmac("sha256", key()).update(`copilot-derived:${label}`).digest();
export const isEncrypted = (v) => typeof v === "string" && v.startsWith(PREFIX);

export function encrypt(plain) {
  if (plain == null || plain === "" || isEncrypted(plain)) return plain;
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key(), iv);
  const data = Buffer.concat([c.update(String(plain), "utf8"), c.final()]);
  return PREFIX + Buffer.concat([iv, c.getAuthTag(), data]).toString("base64");
}

// Legacy plaintext values pass through unchanged (they are re-encrypted by migrateSecrets)
export function decrypt(value) {
  if (!isEncrypted(value)) return value;
  const raw = Buffer.from(value.slice(PREFIX.length), "base64");
  const d = createDecipheriv("aes-256-gcm", key(), raw.subarray(0, 12));
  d.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString("utf8");
}
