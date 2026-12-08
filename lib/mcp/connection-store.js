// Read / write one MCP connection row with its encrypted fields (server URL, auth config). Used by the onboarding
// routes (lib/saas/mcp.js) and the MCP service. Ciphertexts are bound to tenant + connection + field (AAD).
import { encryptMcp, decryptMcp, encryptMcpJson, decryptMcpJson } from "./secrets.js";

export const DEFAULT_LIST_TIMEOUT_MS = 15_000;
export const DEFAULT_TOOL_TIMEOUT_MS = 25_000;
export const MAX_TOOL_TIMEOUT_MS = 120_000;

export const aad = (db, id, field) => `mcp:${db.tenantId}:${id}:${field}`;
export const encryptUrl = (db, id, url) => encryptMcp(url, aad(db, id, "serverUrl"));
export const encryptAuth = (db, id, auth) => encryptMcpJson(auth, aad(db, id, "authConfig"));
export const readUrl = (db, row) => decryptMcp(row.serverUrl, aad(db, row.id, "serverUrl"));
export const readAuth = (db, row) => decryptMcpJson(row.authConfig, aad(db, row.id, "authConfig"));

export function getConnection(db, id) {
  return db.get("mcpConnections", { id: String(id) });
}
export function saveAuth(db, id, auth) {
  db.update("mcpConnections", { id }, { authConfig: encryptAuth(db, id, auth), updatedAt: new Date().toISOString() });
}
export function patchConnection(db, id, patch) {
  db.update("mcpConnections", { id }, { ...patch, updatedAt: new Date().toISOString() });
}

// Every secret value of a connection, for redact(): URL, tokens, client secrets, header values
export function secretsOf(url, auth = {}) {
  const out = [url, auth.token, auth.clientSecret];
  for (const h of auth.headers || []) out.push(h.value);
  for (const t of [auth.tokens, auth.oauth?.tokens]) if (t) out.push(t.access_token, t.refresh_token, t.id_token);
  if (auth.oauth?.client?.client_secret) out.push(auth.oauth.client.client_secret);
  if (auth.oauth?.codeVerifier) out.push(auth.oauth.codeVerifier);
  return out.filter(Boolean);
}

export const timeoutsOf = (row) => ({
  listMs: DEFAULT_LIST_TIMEOUT_MS,
  toolMs: Math.min(Math.max(Number(row?.toolTimeoutMs) || DEFAULT_TOOL_TIMEOUT_MS, 1000), MAX_TOOL_TIMEOUT_MS),
});
