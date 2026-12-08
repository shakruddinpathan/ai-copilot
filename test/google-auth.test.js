// "Sign in with Google": state check, code exchange, ID token verification, link existing user or create a new tenant.
import { PGlite } from "@electric-sql/pglite";
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, createSign } from "node:crypto";
import { createPgStore } from "../lib/saas/pg-store.js";
import { handleGoogleAuth } from "../lib/saas/google-auth.js";
import { signupTenant } from "../lib/saas/admin-api.js";
import { resolveSession, readCookie, SESSION_COOKIE } from "../lib/saas/auth.js";

process.env.GOOGLE_CLIENT_ID = "test-client.apps.googleusercontent.com";
process.env.GOOGLE_CLIENT_SECRET = "test-secret";
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "k1", alg: "RS256", use: "sig" };
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
const idToken = (claims, key = privateKey) => {
  const h = b64({ alg: "RS256", kid: "k1", typ: "JWT" }), p = b64({ iss: "https://accounts.google.com", aud: process.env.GOOGLE_CLIENT_ID, exp: Math.floor(Date.now() / 1000) + 600, email_verified: true, ...claims });
  return `${h}.${p}.${createSign("RSA-SHA256").update(`${h}.${p}`).sign(key).toString("base64url")}`;
};
const fakeGoogle = (token, seen = {}) => async (url, init) => {
  if (url.includes("/certs")) return new Response(JSON.stringify({ keys: [jwk] }), { headers: { "cache-control": "max-age=60" } });
  seen.body = new URLSearchParams(init.body);
  return new Response(JSON.stringify({ id_token: token }));
};
const req = (path, cookie = "", host = "localhost:3000", extra = {}) => ({ method: "GET", headers: { host, cookie, ...extra }, url: path });
const cookies = (r) => [].concat(r.headers["Set-Cookie"] || []);
const silent = { error() {} };

let store;
before(async () => { store = await createPgStore(new PGlite()); });

async function signIn(claims, { token } = {}) {
  const start = await handleGoogleAuth(store, req("/auth/google"), new URL("http://localhost:3000/auth/google"));
  const loc = new URL(start.headers.Location), state = loc.searchParams.get("state");
  const seen = {};
  const cb = new URL(`http://localhost:3000/auth/google/callback?code=abc&state=${state}`);
  const res = await handleGoogleAuth(store, req(cb.pathname + cb.search, `cp_g_state=${state}`), cb, { fetchImpl: fakeGoogle(token || idToken(claims), seen), log: silent });
  const session = cookies(res).find((c) => c.startsWith(`${SESSION_COOKIE}=`));
  return { start, loc, res, seen, session: session && resolveSession(store, readCookie(session.split(";")[0], SESSION_COOKIE)) };
}

test("GET /auth/google redirects to Google with scopes, state and a host-based callback", async () => {
  const r = await handleGoogleAuth(store, req("/auth/google", "", "ai-copilot-v1bd.vercel.app", { "x-forwarded-proto": "https" }), new URL("https://x/auth/google"));
  const loc = new URL(r.headers.Location);
  assert.equal(r.status, 302);
  assert.equal(loc.origin + loc.pathname, "https://accounts.google.com/o/oauth2/v2/auth");
  assert.equal(loc.searchParams.get("scope"), "openid email profile");
  assert.equal(loc.searchParams.get("redirect_uri"), "https://ai-copilot-v1bd.vercel.app/auth/google/callback");
  assert.ok(loc.searchParams.get("state").length >= 32);
  assert.match(cookies(r)[0], /cp_g_state=.+; HttpOnly; SameSite=Lax/);
});

test("new Google user gets a new company and is sent to onboarding", async () => {
  const { res, seen, session } = await signIn({ sub: "g-new", email: "Nina@NewCo.io", name: "Nina Park" });
  assert.equal(res.status, 302);
  assert.equal(res.headers.Location, "/admin#/setup");
  assert.equal(seen.body.get("redirect_uri"), "http://localhost:3000/auth/google/callback");
  assert.match(cookies(res).find((c) => c.startsWith("cp_admin=")), /HttpOnly; SameSite=Strict; Path=\/admin/);
  const admin = store.findAdminByEmail("nina@newco.io");
  assert.equal(admin.googleSub, "g-new");
  assert.equal(admin.role, "owner");
  assert.equal(session.adminId, admin.id);
  assert.equal(store.tenant(admin.tenantId).info().name, "Newco");
});

test("existing email/password user is logged in and the Google account is linked", async () => {
  const { admin } = signupTenant(store, { company: "Acme", name: "Al", email: "al@acme.com", password: "password123" });
  const { res, session } = await signIn({ sub: "g-al", email: "al@acme.com", name: "Al" });
  assert.equal(res.headers.Location, "/admin");
  assert.equal(session.adminId, admin.id);
  assert.equal(store.findAdminByEmail("al@acme.com").googleSub, "g-al");
  assert.equal(store.findAdminByEmail("al@acme.com").passwordHash, admin.passwordHash, "password login keeps working");
  // A different Google account for the same email is refused
  const other = await signIn({ sub: "g-someone-else", email: "al@acme.com" });
  assert.equal(other.res.headers.Location, "/admin?auth_error=account_mismatch");
  assert.equal(other.session, undefined);
});

test("bad state, bad signature, wrong audience and unverified email all fail with a friendly error", async () => {
  const cb = new URL("http://localhost:3000/auth/google/callback?code=abc&state=forged");
  const forged = await handleGoogleAuth(store, req(cb.pathname + cb.search, "cp_g_state=real"), cb, { fetchImpl: fakeGoogle("x"), log: silent });
  assert.equal(forged.headers.Location, "/admin?auth_error=state");
  const otherKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
  for (const token of [idToken({ sub: "s", email: "x@y.com" }, otherKey), idToken({ sub: "s", email: "x@y.com", aud: "someone-else" }), idToken({ sub: "s", email: "x@y.com", email_verified: false })]) {
    const { res, session } = await signIn(null, { token });
    assert.equal(res.headers.Location, "/admin?auth_error=google_failed");
    assert.equal(session, undefined);
  }
  assert.equal(store.findAdminByEmail("x@y.com"), null);
  const cancelled = new URL("http://localhost:3000/auth/google/callback?error=access_denied");
  assert.equal((await handleGoogleAuth(store, req(cancelled.pathname + cancelled.search), cancelled)).headers.Location, "/admin?auth_error=cancelled");
});
