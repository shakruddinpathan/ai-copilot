// Encryption at rest for MCP connection secrets (server URL, auth config) with AES-256-GCM.
// Key: MCP_ENCRYPTION_KEY (32 bytes, base64 or hex), required in production. Each value is bound to its row with
// AAD (tenant + connection + field), so a ciphertext copied into another row or company does not decrypt.
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";

const PREFIX = "mcp:v1:";
const IV_BYTES = 12, TAG_BYTES = 16;

export class McpSecretError extends Error { constructor(message, status = 500) { super(message); this.status = status; } }

export function parseMcpKey(raw) {
  const s = String(raw ?? "").trim();
  const buf = /^[0-9a-f]{64}$/i.test(s) ? Buffer.from(s, "hex") : Buffer.from(s, "base64");
  if (buf.length !== 32) throw new McpSecretError("MCP_ENCRYPTION_KEY must be 32 bytes (64 hex chars or base64)");
  return buf;
}

const aadOf = (aad) => Buffer.from(typeof aad === "string" ? aad : JSON.stringify(aad ?? ""), "utf8");

// Pure helpers with an explicit key (used by the module-level functions below and by tests)
export function createMcpCipher(key) {
  const k = Buffer.isBuffer(key) ? key : parseMcpKey(key);
  if (k.length !== 32) throw new McpSecretError("MCP encryption key must be 32 bytes");
  const encrypt = (plain, aad) => {
    if (plain == null) return null;
    const iv = randomBytes(IV_BYTES);
    const c = createCipheriv("aes-256-gcm", k, iv);
    c.setAAD(aadOf(aad));
    const data = Buffer.concat([c.update(String(plain), "utf8"), c.final()]);
    return PREFIX + Buffer.concat([iv, c.getAuthTag(), data]).toString("base64");
  };
  const decrypt = (value, aad) => {
    if (value == null) return null;
    if (!isMcpEncrypted(value)) throw new McpSecretError("Stored MCP secret is not encrypted");
    const raw = Buffer.from(value.slice(PREFIX.length), "base64");
    if (raw.length < IV_BYTES + TAG_BYTES) throw new McpSecretError("Stored MCP secret is corrupt");
    try {
      const d = createDecipheriv("aes-256-gcm", k, raw.subarray(0, IV_BYTES));
      d.setAAD(aadOf(aad));
      d.setAuthTag(raw.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
      return Buffer.concat([d.update(raw.subarray(IV_BYTES + TAG_BYTES)), d.final()]).toString("utf8");
    } catch { throw new McpSecretError("Stored MCP secret could not be decrypted (wrong key or tampered data)"); }
  };
  return {
    encrypt, decrypt,
    encryptJson: (obj, aad) => encrypt(JSON.stringify(obj ?? {}), aad),
    decryptJson: (value, aad) => (value == null ? {} : JSON.parse(decrypt(value, aad))),
  };
}

export const isMcpEncrypted = (v) => typeof v === "string" && v.startsWith(PREFIX);

// ---- Module-level key (set once at startup) ----
let CIPHER = null;
let INIT = null;

// Production: MCP_ENCRYPTION_KEY is required. Development: a random key is kept in the data directory (mcp.key, 0600).
// Startup never fails because of this: a missing production key only fails MCP actions, with a clear message.
export function initMcpSecrets({ dataDir, key = process.env.MCP_ENCRYPTION_KEY, production = process.env.NODE_ENV === "production" || !!process.env.VERCEL } = {}) {
  CIPHER = null; INIT = null;
  try {
    if (key) CIPHER = createMcpCipher(parseMcpKey(key));
    else if (production) throw new McpSecretError("MCP_ENCRYPTION_KEY is not set. Generate one with: openssl rand -base64 32", 503);
    else {
      const file = path.join(dataDir, "mcp.key");
      let k;
      try { k = parseMcpKey(readFileSync(file, "utf8")); }
      catch {
        mkdirSync(dataDir, { recursive: true });
        k = randomBytes(32);
        writeFileSync(file, k.toString("base64"), { mode: 0o600, flag: "wx" });
      }
      CIPHER = createMcpCipher(k);
    }
  } catch (e) { INIT = e instanceof McpSecretError ? e : new McpSecretError("MCP encryption key could not be loaded", 503); }
}

function cipher() {
  if (CIPHER) return CIPHER;
  throw INIT ? new McpSecretError(INIT.message, 503) : new McpSecretError("MCP secrets not initialised (call initMcpSecrets)", 503);
}
export const mcpReady = () => !!CIPHER;
export const encryptMcp = (plain, aad) => cipher().encrypt(plain, aad);
export const decryptMcp = (value, aad) => cipher().decrypt(value, aad);
export const encryptMcpJson = (obj, aad) => cipher().encryptJson(obj, aad);
export const decryptMcpJson = (value, aad) => cipher().decryptJson(value, aad);
