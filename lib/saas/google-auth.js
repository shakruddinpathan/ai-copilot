// "Sign in with Google" for tenant admins (OAuth 2.0 authorization code flow + OpenID Connect ID token).
import { randomBytes, createPublicKey, createVerify, timingSafeEqual } from "node:crypto";
import { createSession, readCookie, sessionCookie } from "./auth.js";
import { signupTenant } from "./admin-api.js";

const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const CERTS_URL = "https://www.googleapis.com/oauth2/v3/certs";
const STATE_COOKIE = "cp_g_state";
const secure = () => (process.env.NODE_ENV === "production" || process.env.VERCEL ? "; Secure" : "");
// Lax (not Strict): the callback is a top-level navigation coming back from accounts.google.com
const stateCookie = (v, maxAge) => `${STATE_COOKIE}=${v}; HttpOnly; SameSite=Lax; Path=/auth/google; Max-Age=${maxAge}${secure()}`;

class GoogleAuthError extends Error {}

const baseUrl = (req) => {
  const proto = String(req.headers["x-forwarded-proto"] || (process.env.VERCEL ? "https" : "http")).split(",")[0].trim();
  return `${proto}://${String(req.headers["x-forwarded-host"] || req.headers.host).split(",")[0].trim()}`;
};
export const callbackUrl = (req) => `${baseUrl(req)}/auth/google/callback`;

const redirect = (location, cookies = []) => ({ status: 302, headers: { Location: location, "Cache-Control": "no-store", "Set-Cookie": cookies } });
const fail = (code) => redirect(`/admin?auth_error=${code}`, [stateCookie("", 0)]);

// Google's signing keys (cached for the Cache-Control max-age they come with)
let certs = { keys: [], until: 0 };
async function googleKey(kid, fetchImpl) {
  if (Date.now() > certs.until || !certs.keys.some((k) => k.kid === kid)) {
    const r = await fetchImpl(CERTS_URL);
    if (!r.ok) throw new GoogleAuthError("certs");
    const maxAge = Number(/max-age=(\d+)/.exec(r.headers.get("cache-control") || "")?.[1] || 3600);
    certs = { keys: (await r.json()).keys || [], until: Date.now() + maxAge * 1000 };
  }
  const jwk = certs.keys.find((k) => k.kid === kid);
  if (!jwk) throw new GoogleAuthError("unknown signing key");
  return createPublicKey({ key: jwk, format: "jwk" });
}

// Verify an RS256 ID token from Google: signature, issuer, audience, expiry, verified email
export async function verifyIdToken(idToken, clientId, fetchImpl = fetch) {
  const [h, p, s] = String(idToken || "").split(".");
  if (!h || !p || !s) throw new GoogleAuthError("malformed id token");
  const header = JSON.parse(Buffer.from(h, "base64url"));
  const claims = JSON.parse(Buffer.from(p, "base64url"));
  if (header.alg !== "RS256") throw new GoogleAuthError("bad alg");
  const ok = createVerify("RSA-SHA256").update(`${h}.${p}`).verify(await googleKey(header.kid, fetchImpl), Buffer.from(s, "base64url"));
  if (!ok) throw new GoogleAuthError("bad signature");
  if (!["accounts.google.com", "https://accounts.google.com"].includes(claims.iss)) throw new GoogleAuthError("bad issuer");
  if (claims.aud !== clientId) throw new GoogleAuthError("bad audience");
  if (!(claims.exp * 1000 > Date.now() - 60_000)) throw new GoogleAuthError("expired");
  if (!claims.email || claims.email_verified === false || claims.email_verified === "false") throw new GoogleAuthError("email not verified");
  return claims;
}

const companyFrom = (name, email) => {
  const domain = email.split("@")[1] || "";
  const generic = /^(gmail|googlemail|outlook|hotmail|yahoo|icloud|proton|live|aol)\./i.test(domain);
  return generic ? `${(name || email.split("@")[0]).split(" ")[0]}'s company` : domain.split(".")[0].replace(/^./, (c) => c.toUpperCase());
};

// GET /auth/google and GET /auth/google/callback. Returns { status, headers } or null for other paths.
export async function handleGoogleAuth(store, req, url, { fetchImpl = fetch, log = console } = {}) {
  if (url.pathname !== "/auth/google" && url.pathname !== "/auth/google/callback") return null;
  if (req.method !== "GET") return { status: 405, headers: { Allow: "GET" } };
  const clientId = process.env.GOOGLE_CLIENT_ID, clientSecret = process.env.GOOGLE_CLIENT_SECRET;
  if (!clientId || !clientSecret) { log.error?.("[auth] Google sign-in is not configured: set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET"); return fail("not_configured"); }

  if (url.pathname === "/auth/google") {
    const state = randomBytes(24).toString("base64url");
    const q = new URLSearchParams({ client_id: clientId, redirect_uri: callbackUrl(req), response_type: "code", scope: "openid email profile", state, prompt: "select_account" });
    return redirect(`${AUTH_URL}?${q}`, [stateCookie(state, 600)]);
  }

  // Callback: check state (CSRF), exchange the code, verify the ID token
  if (url.searchParams.get("error")) return fail(url.searchParams.get("error") === "access_denied" ? "cancelled" : "google_failed");
  const state = url.searchParams.get("state") || "", saved = readCookie(req.headers.cookie, STATE_COOKIE) || "";
  if (!state || state.length !== saved.length || !timingSafeEqual(Buffer.from(state), Buffer.from(saved))) return fail("state");
  let claims;
  try {
    const r = await fetchImpl(TOKEN_URL, {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ code: url.searchParams.get("code") || "", client_id: clientId, client_secret: clientSecret, redirect_uri: callbackUrl(req), grant_type: "authorization_code" }),
    });
    const tok = await r.json().catch(() => ({}));
    if (!r.ok || !tok.id_token) throw new GoogleAuthError(`token exchange failed: ${tok.error || r.status}`);
    claims = await verifyIdToken(tok.id_token, clientId, fetchImpl);
  } catch (err) {
    log.error?.(`[auth] Google sign-in failed: ${err.message}`);
    return fail("google_failed");
  }

  const email = String(claims.email).trim().toLowerCase(), name = String(claims.name || "").trim();
  let admin = store.findAdminByEmail(email), db, isNew = false;
  if (admin) {
    db = store.tenant(admin.tenantId);
    if (admin.googleSub && admin.googleSub !== claims.sub) return fail("account_mismatch");
    if (!admin.googleSub) db.update("admins", { id: admin.id }, { googleSub: claims.sub });
  } else {
    // New user: new company (tenant) + owner account; the random password is never shown (they sign in with Google)
    ({ db, admin } = signupTenant(store, { company: companyFrom(name, email), name, email, password: randomBytes(32).toString("base64url") }));
    db.update("admins", { id: admin.id }, { googleSub: claims.sub });
    isNew = true;
  }
  db.insert("auditLog", { time: new Date().toISOString(), kind: "setup", action: isNew ? "GOOGLE /signup" : "GOOGLE /login", actor: admin.id, actorEmail: email, status: "success", httpStatus: 302, fields: [] });
  return redirect(isNew ? "/admin#/setup" : "/admin", [stateCookie("", 0), sessionCookie(createSession(db, admin.id))]);
}
