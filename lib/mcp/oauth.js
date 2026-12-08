// OAuth for MCP connections with the SDK's providers; all state is kept encrypted on the connection (authConfig).
// - authorization code (auth_type "oauth"): protected resource metadata discovery, PKCE, Client ID Metadata Document
//   when PUBLIC_URL is https (clientMetadataUrl), dynamic client registration as fallback, or a pre-registered client.
//   Tokens are refreshed by the SDK; when refresh fails the connection is flagged for "Reconnect".
// - client credentials (auth_type "client_credentials"): the SDK's ClientCredentialsProvider, with its token persisted.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { ClientCredentialsProvider } from "@modelcontextprotocol/client";

export const CALLBACK_PATH = "/auth/mcp/callback";
export const CLIENT_METADATA_PATH = "/mcp/client-metadata.json";
const STATE_TTL_MS = 10 * 60_000;
const CLIENT_NAME = "AI Copilot";

export const callbackUrl = (publicUrl) => new URL(CALLBACK_PATH, publicUrl).toString();
// CIMD needs a public https URL the authorization server can fetch; otherwise fall back to DCR
export const clientMetadataUrl = (publicUrl) => (publicUrl && new URL(publicUrl).protocol === "https:" ? new URL(CLIENT_METADATA_PATH, publicUrl).toString() : undefined);

// The Client ID Metadata Document served at CLIENT_METADATA_PATH (its URL is the client_id)
export function clientMetadataDocument(publicUrl) {
  return {
    client_id: clientMetadataUrl(publicUrl) || new URL(CLIENT_METADATA_PATH, publicUrl).toString(),
    client_name: CLIENT_NAME, client_uri: new URL("/", publicUrl).toString(),
    redirect_uris: [callbackUrl(publicUrl)], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"],
    token_endpoint_auth_method: "none", application_type: "web",
  };
}

// A logger that never prints secrets (the SDK logs to console by default)
export const quietLogger = (redactFn) => ({
  debug() {}, info() {},
  warn: (...a) => console.warn("[mcp]", redactFn(a.map(String).join(" ").slice(0, 500))),
  error: (...a) => console.error("[mcp]", redactFn(a.map(String).join(" ").slice(0, 500))),
});

// OAuthClientProvider over auth.oauth = { client, tokens, codeVerifier, discovery, state, stateExpiresAt, redirectUrl }.
// persist(auth) is called after every change. interactive=false (chat/background) records the authorization URL
// instead of redirecting, and flags the connection for Reconnect.
export class StoredOAuthProvider {
  constructor({ connection, auth, publicUrl, persist, logger, interactive = false }) {
    this.connection = connection;
    this.auth = auth;
    this.auth.oauth ||= {};
    this.publicUrl = publicUrl;
    this.persist = persist;
    this.sdkLogger = logger;
    this.interactive = interactive;
    this.authorizationUrl = null;
    this.clientMetadataUrl = auth.clientId ? undefined : clientMetadataUrl(publicUrl);
  }
  get o() { return this.auth.oauth; }
  save() { this.persist(this.auth); }

  get redirectUrl() { return this.o.redirectUrl || callbackUrl(this.publicUrl); }
  get clientMetadata() {
    return {
      client_name: CLIENT_NAME, redirect_uris: [this.redirectUrl], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"],
      token_endpoint_auth_method: this.auth.clientSecret ? "client_secret_post" : "none",
      ...(this.auth.scope ? { scope: this.auth.scope } : {}),
    };
  }
  // A pre-registered client (admin entered a client ID) skips CIMD and DCR
  clientInformation() {
    if (this.auth.clientId) return { client_id: this.auth.clientId, ...(this.auth.clientSecret ? { client_secret: this.auth.clientSecret } : {}) };
    return this.o.client;
  }
  saveClientInformation(info) { this.o.client = info; this.save(); }
  tokens() { return this.o.tokens; }
  saveTokens(tokens) { this.o.tokens = { ...tokens, savedAt: new Date().toISOString() }; this.o.reauthRequired = false; this.save(); }
  state() {
    const nonce = randomBytes(24).toString("base64url");
    this.o.state = nonce;
    this.o.stateExpiresAt = new Date(Date.now() + STATE_TTL_MS).toISOString();
    this.save();
    return `${this.connection.tenantId}.${this.connection.id}.${nonce}`;
  }
  redirectToAuthorization(url) {
    this.authorizationUrl = url.toString();
    if (!this.interactive) { this.o.reauthRequired = true; this.save(); }
  }
  saveCodeVerifier(v) { this.o.codeVerifier = v; this.save(); }
  codeVerifier() {
    if (!this.o.codeVerifier) throw new Error("No PKCE verifier saved");
    return this.o.codeVerifier;
  }
  saveDiscoveryState(s) { this.o.discovery = s; this.save(); }
  discoveryState() { return this.o.discovery; }
  invalidateCredentials(scope) {
    if (scope === "all" || scope === "client") delete this.o.client;
    if (scope === "all" || scope === "tokens") delete this.o.tokens;
    if (scope === "all" || scope === "verifier") delete this.o.codeVerifier;
    if (scope === "all" || scope === "discovery") delete this.o.discovery;
    this.save();
  }
}

// state = tenantId.connectionId.nonce → parts (null if malformed)
export function parseState(state) {
  const m = /^([\w-]{1,100})\.([\w-]{1,100})\.([A-Za-z0-9_-]{20,100})$/.exec(String(state || ""));
  return m ? { tenantId: m[1], connectionId: m[2], nonce: m[3] } : null;
}
// Single-use, time-limited, constant-time compare
export function checkState(auth, nonce) {
  const o = auth.oauth || {};
  if (!o.state || !nonce || Date.parse(o.stateExpiresAt || 0) < Date.now()) return false;
  const a = Buffer.from(o.state), b = Buffer.from(nonce);
  return a.length === b.length && timingSafeEqual(a, b);
}

// The SDK's ClientCredentialsProvider with its token kept on the connection (serverless: no process memory)
export function storedClientCredentials({ auth, persist, logger }) {
  const p = new ClientCredentialsProvider({ clientId: auth.clientId, clientSecret: auth.clientSecret, ...(auth.issuer ? { expectedIssuer: auth.issuer } : {}), logger });
  p.tokens = () => auth.tokens;
  p.saveTokens = (tokens) => { auth.tokens = { ...tokens, savedAt: new Date().toISOString() }; persist(auth); };
  return p;
}
