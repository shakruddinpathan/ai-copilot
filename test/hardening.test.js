// Security hardening: Postgres-backed rate limits, password reset, security headers, body limits, error hiding.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { createApp } from "../server.js";
import { createPgRateLimiter } from "../lib/saas/rate-limit.js";

let app, base, pg, siteKey, cookie = "";
const sent = [];
const ORIGIN = "https://shop.example.com";

const admin = async (method, p, body, headers = {}) => {
  const r = await fetch(base + "/admin/api" + p, { method, headers: { "content-type": "application/json", ...(cookie && { cookie }), ...headers }, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) });
  if (r.headers.get("set-cookie")) cookie = r.headers.get("set-cookie").split(";")[0];
  return { status: r.status, headers: r.headers, body: await r.json().catch(() => null) };
};
const chat = (body) => fetch(base + "/copilot/chat", { method: "POST", headers: { "content-type": "application/json", "x-copilot-key": siteKey, origin: ORIGIN }, body: JSON.stringify(body) });

before(async () => {
  const mailer = { send: async (m) => { sent.push(m); } };
  app = await createApp({ pgClient: (pg = new PGlite()), model: async () => { throw new Error("db password=hunter2 at /srv/app/x.js:1"); }, mailer, publicUrl: "https://app.test",
    dataDir: await mkdtemp(path.join(tmpdir(), "hardening-")), seedDemo: false });
  base = `http://127.0.0.1:${await app.listen(0, "127.0.0.1")}`;
  siteKey = (await admin("POST", "/signup", { company: "Shop", email: "owner@shop.test", password: "password-1" })).body.apiKey;
  await admin("PATCH", "/settings", { allowedDomains: "shop.example.com" });
});
after(() => app.server.close());

test("rate limit counters live in Postgres and are shared by instances", async () => {
  const a = createPgRateLimiter(pg), b = createPgRateLimiter(pg); // two "instances", one database
  const check = [{ key: "t:shared", limit: 2, windowMs: 60_000 }];
  assert.ok((await a(check)).ok);
  assert.ok((await b(check)).ok);
  const third = await a(check);
  assert.equal(third.ok, false);
  assert.ok(third.retryAfter > 0 && third.retryAfter <= 60);
  const row = (await pg.query("SELECT count FROM rate_limits WHERE key = 't:shared'")).rows[0];
  assert.equal(Number(row.count), 3);
  // An expired window starts over
  await pg.query("UPDATE rate_limits SET window_start = now() - interval '2 minutes' WHERE key = 't:shared'");
  assert.ok((await b(check)).ok);
});

test("chat messages are validated and limited to 2000 characters", async () => {
  assert.equal((await chat({ message: "x".repeat(2001) })).status, 422);
  assert.equal((await chat({ message: { $gt: "" } })).status, 400);
});

test("widget chat: 20 messages a minute per visitor, then a friendly 429", async () => {
  await pg.query("DELETE FROM rate_limits");
  const statuses = [];
  for (let i = 0; i < 21; i++) statuses.push((await chat({ message: "hi" })).status);
  assert.ok(statuses.slice(0, 20).every((s) => s !== 429), String(statuses));
  const r = await chat({ message: "hi" });
  assert.equal(r.status, 429);
  assert.equal((await r.json()).error, "You're sending messages too fast. Please wait a moment.");
  assert.ok(Number(r.headers.get("retry-after")) > 0);
});

test("login: 5 attempts per 15 minutes per email", async () => {
  await pg.query("DELETE FROM rate_limits");
  const tries = [];
  for (let i = 0; i < 6; i++) tries.push((await admin("POST", "/login", { email: "Victim@shop.test", password: "nope-nope" })).status);
  assert.deepEqual(tries, [401, 401, 401, 401, 401, 429]);
  await pg.query("DELETE FROM rate_limits");
});

test("request bodies: 1 MB max, JSON objects only", async () => {
  assert.equal((await admin("PATCH", "/settings", { brandColor: "#000000", pad: "x".repeat(1024 * 1024) })).status, 413);
  assert.equal((await admin("PATCH", "/settings", "{not json")).status, 400);
  assert.equal((await admin("PATCH", "/settings", "[1,2]")).status, 400);
  assert.equal((await admin("POST", "/signup", { company: "X", email: "a@b.co", password: "p".repeat(201) })).status, 422);
});

test("security headers: admin panel can't be framed; the widget can be embedded", async () => {
  const page = await fetch(base + "/admin");
  assert.equal(page.headers.get("x-frame-options"), "DENY");
  assert.match(page.headers.get("content-security-policy"), /frame-ancestors 'none'/);
  assert.equal(page.headers.get("x-content-type-options"), "nosniff");
  assert.equal(page.headers.get("referrer-policy"), "strict-origin-when-cross-origin");
  for (const p of ["/copilot-widget.js", "/copilot/config"]) {
    const r = await fetch(base + p, { headers: { "x-copilot-key": siteKey, origin: ORIGIN } });
    assert.equal(r.headers.get("x-frame-options"), null, p);
    assert.equal(r.headers.get("content-security-policy"), null, p);
    assert.equal(r.headers.get("x-content-type-options"), "nosniff", p);
  }
});

test("password reset: emailed single-use token, hash stored, 30 minute expiry, old sessions ended", async () => {
  const before = cookie;
  // Same answer for unknown emails (no account probing)
  const unknown = await admin("POST", "/password/forgot", { email: "nobody@shop.test" });
  const known = await admin("POST", "/password/forgot", { email: "owner@shop.test" });
  assert.equal(unknown.status, 200);
  assert.deepEqual(unknown.body, known.body);
  assert.equal(sent.length, 1);
  const token = /reset-password#token=([\w-]+)/.exec(sent[0].text)[1];
  assert.match(sent[0].text, /^https:\/\/app\.test\/admin\/reset-password#token=/m);
  const rows = (await pg.query("SELECT token_hash, expires_at - created_at AS ttl FROM password_resets")).rows;
  assert.equal(rows.length, 1);
  assert.notEqual(rows[0].token_hash, token, "only the hash is stored");
  assert.ok(!JSON.stringify((await pg.query("SELECT data FROM emails UNION ALL SELECT data FROM audit_log")).rows).includes(token), "token not kept anywhere");

  assert.equal((await admin("POST", "/password/reset", { token, password: "short" })).status, 422);
  assert.equal((await admin("POST", "/password/reset", { token: "wrong", password: "new-password-1" })).status, 400);
  assert.equal((await admin("POST", "/password/reset", { token, password: "new-password-1" })).status, 200);
  assert.equal((await admin("POST", "/password/reset", { token, password: "new-password-2" })).status, 400, "single use");
  cookie = before;
  assert.equal((await admin("GET", "/me")).status, 401, "existing sessions are signed out");
  assert.equal((await admin("POST", "/login", { email: "owner@shop.test", password: "password-1" })).status, 401);
  assert.equal((await admin("POST", "/login", { email: "owner@shop.test", password: "new-password-1" })).status, 200);

  // Expired tokens don't work
  await admin("POST", "/password/forgot", { email: "owner@shop.test" });
  const t2 = /token=([\w-]+)/.exec(sent[1].text)[1];
  await pg.query("UPDATE password_resets SET expires_at = now() - interval '1 second' WHERE used_at IS NULL");
  assert.equal((await admin("POST", "/password/reset", { token: t2, password: "new-password-3" })).status, 400);
});

test("production: internal errors never reach the browser", async () => {
  const prev = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  const log = console.error; console.error = () => {};
  try {
    const r = await admin("POST", "/ai-settings/preview", { message: "hello" });
    assert.ok(r.status >= 500, String(r.status));
    assert.ok(!/hunter2|\/srv\/app|at /.test(JSON.stringify(r.body)), JSON.stringify(r.body));
  } finally { process.env.NODE_ENV = prev; console.error = log; }
});
