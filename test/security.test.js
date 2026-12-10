// Security hardening: credentials encrypted at rest, site key bound to allowed domains,
// rate limits, and audit log for setup changes and copilot actions (with secrets redacted).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { createApp } from "../server.js";
import { encrypt, decrypt, initSecrets } from "../lib/saas/secrets.js";
import { normalizeDomains, hostAllowed } from "../lib/saas/domains.js";

const SECRET = "sk_live_super_secret_value_123";
let app, base, dataDir, admin, siteKey, pg;

before(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), "security-"));
  app = await createApp({ pgClient: (pg = new PGlite()), model: async () => ({ content: "ok" }), dataDir, seedDemo: false, rateLimits: {
    widgetPerClient: { limit: 5, windowMs: 60_000 }, authPerEmail: { limit: 3, windowMs: 60_000 } } });
  base = `http://127.0.0.1:${await app.listen(0, "127.0.0.1")}`;
  let cookie = "";
  admin = async (method, p, body) => {
    const r = await fetch(base + "/admin/api" + p, { method, headers: { "content-type": "application/json", ...(cookie && { cookie }) }, body: body && JSON.stringify(body) });
    if (r.headers.get("set-cookie")) cookie = r.headers.get("set-cookie").split(";")[0];
    return { status: r.status, body: await r.json() };
  };
  siteKey = (await admin("POST", "/signup", { company: "Shop", email: "owner@shop.test", password: "password-1" })).body.apiKey;
});
after(() => app.server.close());

const widget = (origin, p = "/config") => fetch(base + "/copilot" + p, { headers: { "x-copilot-key": siteKey, ...(origin && { origin }) } });

test("secrets round-trip and use authenticated encryption", () => {
  const c = encrypt("hello");
  assert.match(c, /^enc:v1:/);
  assert.notEqual(c, encrypt("hello"), "random IV");
  assert.equal(decrypt(c), "hello");
  assert.throws(() => decrypt(c.slice(0, -4) + "AAAA"));
  assert.equal(decrypt("legacy-plain"), "legacy-plain");
  assert.throws(() => initSecrets({ key: "too-short" }), /32 bytes/);
});

test("company API credentials are encrypted at rest and never returned", async () => {
  const r = await admin("PATCH", "/onboarding/connection", { baseUrl: "https://api.shop.test", authType: "apiKey", credentials: { headerName: "X-Key", apiKey: SECRET } });
  assert.equal(r.status, 200);
  await app.store.flush();
  // Everything stored in the database, as raw text
  const raw = JSON.stringify((await pg.query("SELECT data FROM onboarding UNION ALL SELECT data FROM audit_log")).rows);
  assert.ok(!raw.includes(SECRET), "plaintext secret must not be on disk");
  assert.match(raw, /enc:v1:/);
  const state = JSON.stringify((await admin("GET", "/onboarding")).body);
  assert.ok(!state.includes(SECRET) && !state.includes("enc:v1:"));
  assert.match(state, /••••_123/);
});

test("site key only works from allowed domains", async () => {
  assert.equal((await widget("https://shop.example.com")).status, 403, "no domains configured yet");
  assert.equal((await admin("PATCH", "/settings", { allowedDomains: "not a domain!" })).status, 422);
  assert.deepEqual((await admin("PATCH", "/settings", { allowedDomains: "shop.example.com, *.cdn.example.com" })).body.allowedDomains, ["shop.example.com", "*.cdn.example.com"]);
  const ok = await widget("https://shop.example.com");
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("access-control-allow-origin"), "https://shop.example.com");
  assert.equal((await widget("https://a.cdn.example.com")).status, 200);
  assert.equal((await widget("https://evil.test")).status, 403);
  assert.equal((await widget("https://shop.example.com.evil.test")).status, 403);
  assert.equal((await widget(null)).status, 403, "no Origin/Referer is refused");
  assert.equal((await fetch(base + "/copilot/config", { headers: { "x-copilot-key": siteKey, referer: "https://shop.example.com/page" } })).status, 200);
});

test("domain helpers", () => {
  assert.deepEqual(normalizeDomains(["https://Example.com/x", "example.com"]).domains, ["example.com"]);
  assert.ok(hostAllowed("a.b.example.com", ["*.example.com"]));
  assert.ok(!hostAllowed("example.com", ["*.example.com"]));
  assert.ok(!hostAllowed("badexample.com", ["*.example.com"]));
});

test("widget endpoints are rate limited per site key and client", async () => {
  let last;
  for (let i = 0; i < 8; i++) last = await widget("https://shop.example.com");
  assert.equal(last.status, 429);
  assert.ok(Number(last.headers.get("retry-after")) > 0);
});

test("login is rate limited per email", async () => {
  const tries = [];
  for (let i = 0; i < 5; i++) tries.push((await fetch(base + "/admin/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "victim@shop.test", password: "x" }) })).status);
  assert.deepEqual(tries, [401, 401, 401, 429, 429]);
});

test("setup changes are audited without secret values", async () => {
  const log = (await admin("GET", "/audit")).body;
  const conn = log.find((e) => e.action === "PATCH /onboarding/connection");
  assert.equal(conn.kind, "setup");
  assert.equal(conn.actorEmail, "owner@shop.test");
  assert.ok(conn.fields.includes("credentials (redacted)"));
  assert.ok(log.some((e) => e.action === "PATCH /settings" && e.status === "failed"));
  assert.ok(log.some((e) => e.action === "POST /signup" && e.status === "success"));
  assert.ok(!JSON.stringify(log).includes(SECRET));
});
