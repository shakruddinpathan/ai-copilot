// End-user identity for the widget (Intercom-style): an HS256 JWT passed as window.CopilotSettings = { userToken }.
// Client tokens: signed by the company's backend with its widget secret; claims user_id (or sub), email, name, role,
// exp (at most 24 h ahead), optional company_id. Test tokens: signed by us for a logged-in admin (test page), with a
// key derived from the master key; company_id, role, test_user_id, is_test, exp 1 h. Role → permissions via the
// company's role map. Nothing from the browser is trusted without a valid signature.
import { createHmac, timingSafeEqual } from "node:crypto";
import { deriveKey } from "./secrets.js";
import { identitySecret } from "./widget.js";

export class IdentityError extends Error { constructor(message, status = 401, code = "invalid_token") { super(message); this.status = status; this.code = code; } }
const bad = (message, code, status = 401) => { throw new IdentityError(message, status, code); };

export const CLIENT_MAX_TTL_S = 24 * 3600;
export const TEST_TTL_S = 3600;
const TEST_ISSUER = "copilot-test";
const MAX_TOKEN = 4096;
const SKEW_S = 60;

const b64 = (v) => Buffer.from(typeof v === "string" ? v : JSON.stringify(v)).toString("base64url");
const sign = (data, secret) => createHmac("sha256", secret).update(data).digest();

export function signJwt(claims, secret) {
  const data = `${b64({ alg: "HS256", typ: "JWT" })}.${b64(claims)}`;
  return `${data}.${sign(data, secret).toString("base64url")}`;
}

// Header + payload without checking the signature (only to pick the key); never trusted as is
export function decodeJwt(token) {
  const t = String(token || "").trim();
  if (!t) bad("The sign-in token is empty.", "malformed", 400);
  if (t.length > MAX_TOKEN) bad("The sign-in token is too large.", "malformed", 400);
  const parts = t.split(".");
  if (parts.length !== 3 || parts.some((p) => !/^[A-Za-z0-9_-]+$/.test(p))) bad("The sign-in token isn't a valid JWT.", "malformed", 400);
  let header, payload;
  try { header = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8")); payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")); }
  catch { bad("The sign-in token isn't a valid JWT.", "malformed", 400); }
  if (!header || header.alg !== "HS256") bad("The sign-in token must be signed with HS256.", "wrong_algorithm");
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) bad("The sign-in token has no claims.", "malformed", 400);
  return { header, payload, data: `${parts[0]}.${parts[1]}`, signature: Buffer.from(parts[2], "base64url") };
}

function checkSignature(d, secret) {
  const expect = sign(d.data, secret);
  if (d.signature.length !== expect.length || !timingSafeEqual(d.signature, expect)) bad("The sign-in token's signature is invalid (it was changed, or signed with another secret).", "bad_signature");
}
function checkTimes(p, maxTtl, now) {
  if (typeof p.exp !== "number" || !Number.isFinite(p.exp)) bad("The sign-in token has no expiry (exp).", "no_expiry");
  if (p.exp <= now - SKEW_S) bad("The sign-in token has expired. Sign in again.", "expired");
  const from = typeof p.iat === "number" ? p.iat : now;
  if (p.exp - from > maxTtl + SKEW_S) bad(`The sign-in token is valid for too long (at most ${maxTtl / 3600} hours).`, "ttl_too_long");
  if (typeof p.nbf === "number" && p.nbf > now + SKEW_S) bad("The sign-in token isn't valid yet.", "not_yet_valid");
}
const str = (v, n) => (v === undefined || v === null || v === "" ? null : String(v).slice(0, n));

// Role → permissions from the company's role map (exact, then case-insensitive)
export function permissionsFor(roles = {}, role) {
  if (!role) return [];
  if (roles[role]) return [...roles[role]];
  const k = Object.keys(roles).find((r) => r.toLowerCase() === String(role).toLowerCase());
  return k ? [...roles[k]] : [];
}

// ---- Test page: short-lived identity for a logged-in admin ----
const testKey = () => deriveKey("test-identity");
export function issueTestToken({ tenantId, role, userName, userEmail, adminId }, now = Math.floor(Date.now() / 1000)) {
  const id = `test-${String(adminId || "admin").slice(0, 40)}`;
  return signJwt({ iss: TEST_ISSUER, company_id: tenantId, role: str(role, 80), test_user_id: id, name: str(userName, 120), email: str(userEmail, 200), is_test: true, iat: now, exp: now + TEST_TTL_S }, testKey());
}
export const isTestToken = (token) => { try { return decodeJwt(token).payload.iss === TEST_ISSUER; } catch { return false; } };
// The company a test token is for (signature + expiry checked), or throws
export function testTokenCompany(token, now = Math.floor(Date.now() / 1000)) {
  const d = decodeJwt(token);
  if (d.payload.iss !== TEST_ISSUER) bad("Not a test token.", "not_test");
  checkSignature(d, testKey());
  checkTimes(d.payload, TEST_TTL_S, now);
  if (!d.payload.company_id || d.payload.is_test !== true) bad("The test token is incomplete.", "malformed");
  return String(d.payload.company_id);
}

// Verify a token for this company (db = store.tenant(id)) → the end user, or throws IdentityError
export function verifyUserToken(db, token, roles = {}, now = Math.floor(Date.now() / 1000)) {
  const d = decodeJwt(token), p = d.payload;
  if (p.iss === TEST_ISSUER) {
    checkSignature(d, testKey());
    checkTimes(p, TEST_TTL_S, now);
    if (p.is_test !== true) bad("The test token is incomplete.", "malformed");
    if (String(p.company_id) !== db.tenantId) bad("This sign-in token is for a different company.", "wrong_company", 403);
    const role = str(p.role, 80);
    return { id: String(p.test_user_id), name: str(p.name, 120) || `Test ${role || "user"}`, email: str(p.email, 200), role: role || undefined, permissions: permissionsFor(roles, role), authenticated: true, verified: true, isTest: true };
  }
  const secret = identitySecret(db);
  if (!secret) bad("Identity verification isn't set up for this site: create a widget secret in the admin panel.", "not_configured");
  checkSignature(d, secret);
  checkTimes(p, CLIENT_MAX_TTL_S, now);
  const company = p.company_id ?? p.cid;
  if (company !== undefined && company !== null && String(company) !== db.tenantId) bad("This sign-in token is for a different company.", "wrong_company", 403);
  const id = str(p.user_id ?? p.sub, 200);
  if (!id) bad("The sign-in token has no user_id.", "no_user");
  const role = str(p.role, 80) || db.get("settings")?.identityDefaultRole || null;
  return { id, name: str(p.name, 120) || str(p.email, 200) || `User ${id}`, email: str(p.email, 200), role: role || undefined, permissions: permissionsFor(roles, role), authenticated: true, verified: true };
}
