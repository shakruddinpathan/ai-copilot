// MCP encryption helper: AES-256-GCM round trips, random IVs, tamper/wrong-key/wrong-row detection, key parsing.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createMcpCipher, parseMcpKey, isMcpEncrypted, initMcpSecrets, encryptMcp, decryptMcp, mcpReady, McpSecretError } from "../lib/mcp/secrets.js";

const key = randomBytes(32);
const c = createMcpCipher(key);
const URL_WITH_KEY = "https://mcp.vendor.test/v1/sk_live_abcdef1234567890/mcp?token=xyz";

test("round trips strings and JSON", () => {
  const enc = c.encrypt(URL_WITH_KEY, "t1:c1:serverUrl");
  assert.ok(isMcpEncrypted(enc));
  assert.ok(!enc.includes("sk_live") && !enc.includes("vendor"));
  assert.equal(c.decrypt(enc, "t1:c1:serverUrl"), URL_WITH_KEY);
  const cfg = { token: "secret-token", headers: [{ name: "X-Key", value: "v" }] };
  assert.deepEqual(c.decryptJson(c.encryptJson(cfg, "a"), "a"), cfg);
  assert.equal(c.decrypt(c.encrypt("", "a"), "a"), "");
  assert.equal(c.encrypt(null), null);
  assert.deepEqual(c.decryptJson(null), {});
});

test("uses a fresh IV every time", () => {
  assert.notEqual(c.encrypt("same", "a"), c.encrypt("same", "a"));
});

test("rejects tampered data, the wrong key and the wrong row (AAD)", () => {
  const enc = c.encrypt("hello", "t1:c1:serverUrl");
  const raw = Buffer.from(enc.slice("mcp:v1:".length), "base64");
  raw[raw.length - 1] ^= 1;
  assert.throws(() => c.decrypt("mcp:v1:" + raw.toString("base64"), "t1:c1:serverUrl"), McpSecretError);
  assert.throws(() => createMcpCipher(randomBytes(32)).decrypt(enc, "t1:c1:serverUrl"), McpSecretError);
  assert.throws(() => c.decrypt(enc, "t2:c1:serverUrl"), McpSecretError, "ciphertext copied to another tenant must not decrypt");
  assert.throws(() => c.decrypt("mcp:v1:AAAA", "x"), McpSecretError);
  assert.throws(() => c.decrypt("plain text", "x"), McpSecretError);
});

test("error messages never contain the plaintext or key", () => {
  const enc = c.encrypt(URL_WITH_KEY, "a");
  try { c.decrypt(enc, "b"); assert.fail("should throw"); }
  catch (e) { assert.ok(!e.message.includes("sk_live") && !e.message.includes(key.toString("base64"))); }
});

test("parses hex and base64 keys and rejects bad ones", () => {
  assert.equal(parseMcpKey(key.toString("hex")).length, 32);
  assert.equal(parseMcpKey(key.toString("base64")).length, 32);
  assert.throws(() => parseMcpKey("too-short"), McpSecretError);
  assert.throws(() => parseMcpKey(""), McpSecretError);
  assert.throws(() => parseMcpKey(randomBytes(16).toString("hex")), McpSecretError);
});

test("init: env key, dev key file (0600), production without key fails only on use", async () => {
  initMcpSecrets({ key: key.toString("base64"), production: true });
  assert.equal(decryptMcp(encryptMcp("x", "a"), "a"), "x");

  const dir = await mkdtemp(path.join(tmpdir(), "mcp-key-"));
  initMcpSecrets({ dataDir: dir, key: "", production: false });
  const enc = encryptMcp("dev", "a");
  initMcpSecrets({ dataDir: dir, key: "", production: false }); // same file → same key
  assert.equal(decryptMcp(enc, "a"), "dev");
  assert.equal(parseMcpKey(await readFile(path.join(dir, "mcp.key"), "utf8")).length, 32);
  if (process.platform !== "win32") assert.equal((await stat(path.join(dir, "mcp.key"))).mode & 0o777, 0o600);

  initMcpSecrets({ key: "", production: true });
  assert.equal(mcpReady(), false);
  assert.throws(() => encryptMcp("x", "a"), (e) => e.status === 503 && /MCP_ENCRYPTION_KEY/.test(e.message));
});
