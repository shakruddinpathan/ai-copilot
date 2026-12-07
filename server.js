// Demo host app (panel API + page) with the generic AI copilot mounted under /copilot.
// Local: node server.js (file store in .copilot/data). Vercel: api/index.js exports the same handler,
// and DATABASE_URL switches storage to Postgres (lib/saas/pg-store.js).

import dotenv from "dotenv";
import http from "node:http";
import path from "node:path";
import os from "node:os";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { logAiConfig } from "./lib/ai/provider.js";
import { handlePanelApi, getDb, USERS, exportPanelState, importPanelState } from "./lib/panel-api.js";
import { ensureManifest } from "./lib/copilot/discovery.js";
import { createHttp } from "./lib/copilot/records.js";
import { getCurrentUser, hostHeaders } from "./lib/copilot/permissions.js";
import { handleMessage, defaultModel } from "./lib/copilot/agent.js";
import { capabilitiesFor } from "./lib/copilot/tools.js";
import { createTenantAuditLog } from "./lib/copilot/audit.js";
import { createStore } from "./lib/saas/store.js";
import { resolveApiKey, resolveSession, readCookie, SESSION_COOKIE } from "./lib/saas/auth.js";
import * as inbox from "./lib/saas/inbox.js";
import { defaultTransport } from "./lib/saas/mailer.js";
import { DEFAULT_HANDOFF_MESSAGE } from "./lib/saas/ai-settings.js";
import { handleAdminApi, signupTenant, getSettings, getManifest } from "./lib/saas/admin-api.js";
import { initSecrets } from "./lib/saas/secrets.js";
import { encryptStoredSecrets, allowedDomains, authHeaders, getState as setupState } from "./lib/saas/onboarding.js";
import * as widgetId from "./lib/saas/widget.js";
import { createRateLimiter, DEFAULT_LIMITS, clientIp } from "./lib/saas/rate-limit.js";
import { hostAllowed, requestOrigin } from "./lib/saas/domains.js";
import { startScheduler, knowledgeFor, runDueSyncs } from "./lib/saas/knowledge.js";
import { createPgStore, connectPg } from "./lib/saas/pg-store.js";
import { background, onBackgroundDone } from "./lib/saas/background.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
// Load .env for local runs (Vercel injects env vars itself). Skipped under `node --test` so tests never touch your real database or keys.
if (!process.env.NODE_TEST_CONTEXT) dotenv.config({ quiet: true });

export const DEMO_KEY = process.env.DEMO_KEY || "pk_demo_local";
const MAX_BODY = 12 * 1024 * 1024; // room for an 8 MB knowledge file upload (base64)

// Demo tenant: the bundled ad panel, with its manifest discovered from this server's own project dir.
// Only the operator-seeded demo tenant may fall back to this server's own API.
async function seedDemoTenant(store, root) {
  let t = store.findTenantBySlug("demo");
  if (!t) t = signupTenant(store, { company: "Demo Ad Panel", name: "Demo Admin", email: process.env.DEMO_EMAIL || "demo@example.com", password: process.env.DEMO_PASSWORD || "demo-password" }, { demo: true, apiKey: DEMO_KEY, slug: "demo" }).tenant;
  const { manifest } = await ensureManifest({ root, outDir: HERE, log: console.log });
  store.tenant(t.id).upsert("manifests", {}, { manifest });
  return t;
}

// Agent history per chat session, kept in the store so any function instance can continue a conversation
// (including a pending "confirm?" step). Trimmed to recent turns, starting at a user message.
const MAX_HISTORY = 40;
function trimHistory(h) {
  if (h.length <= MAX_HISTORY) return h;
  const from = h.findIndex((m, i) => i >= h.length - MAX_HISTORY && m.role === "user");
  return from < 0 ? [] : h.slice(from);
}

export async function createApp({ port = Number(process.env.PORT || 3000), root = process.env.HOST_PROJECT_DIR || HERE, apiBaseUrl = process.env.API_BASE_URL, model = defaultModel, dataDir = process.env.DATA_DIR || (process.env.VERCEL ? path.join(os.tmpdir(), "copilot-data") : path.join(HERE, ".copilot", "data")), seedDemo = process.env.SEED_DEMO !== "0", rateLimits = {}, scheduler = false, mailer = defaultTransport(), publicUrl = process.env.PUBLIC_URL, databaseUrl = process.env.DATABASE_URL, pgClient } = {}) {
  // Serverless without a database: run on temporary per-instance storage instead of crashing.
  // Only /tmp is writable on Vercel, and data there resets whenever the instance is recycled.
  const noDb = !databaseUrl && !pgClient;
  if (noDb && process.env.VERCEL) console.warn(`[startup] WARNING: DATABASE_URL is not set. Using temporary storage in ${dataDir}: accounts, settings and chats reset when the instance restarts. Add DATABASE_URL in Vercel → Settings → Environment Variables.`);
  if (noDb && process.env.VERCEL && !process.env.COPILOT_ENCRYPTION_KEY) {
    console.warn("[startup] WARNING: COPILOT_ENCRYPTION_KEY is not set. Using a temporary key (fine for the demo, not for real data).");
    initSecrets({ dataDir, key: randomBytes(32).toString("hex") });
  } else initSecrets({ dataDir }); // with a database the key must be stable: a missing key fails with a clear message
  const store = databaseUrl || pgClient ? await createPgStore(pgClient || await connectPg(databaseUrl)) : createStore(path.join(dataDir, "db.json"));
  const serverless = !!store.flush;
  if (serverless) onBackgroundDone(() => store.flush());
  for (const id of store.tenantIds()) encryptStoredSecrets(store.tenant(id));
  const limits = { ...DEFAULT_LIMITS, ...rateLimits };
  const hit = createRateLimiter();
  const limit = (name, bucket) => hit(`${name}:${bucket}`, limits[name]);
  const demoTenant = seedDemo ? await seedDemoTenant(store, root) : null;
  await store.flush?.();
  const sessions = {
    get: (db, key) => { const { id: _i, tenantId: _t, createdAt: _c, key: _k, state } = db.get("chatSessions", { key }) || {}; return { history: [], pending: null, ...state }; },
    save: (db, key, s) => db.upsert("chatSessions", { key }, { state: structuredClone({ ...s, history: trimHistory(s.history), pending: s.pending || null }) }),
    delete: (db, key) => db.remove("chatSessions", { key }),
  };
  const stopScheduler = scheduler && !serverless ? startScheduler(store) : () => {};
  // One long-lived process: push events in memory. Serverless: each stream polls the database instead.
  const hub = serverless ? inbox.createPollingHub(store) : inbox.createHub();
  // Demo panel data lives in memory; on serverless it is kept in the demo tenant's store between instances
  const demoDb = () => (serverless && demoTenant ? store.tenant(demoTenant.id) : null);
  const loadPanel = () => { const row = demoDb()?.get("panelState"); if (row) importPanelState(row.state); };
  const savePanel = () => demoDb()?.upsert("panelState", {}, { state: exportPanelState() });

  const send = (res, status, data, type = "application/json", headers = {}) => {
    res.writeHead(status, { "Content-Type": type, ...headers });
    res.end(type === "application/json" ? JSON.stringify(data) : data);
  };
  const readBody = async (req) => {
    // Vercel's Node runtime has already read and parsed the body into req.body
    if (Object.getOwnPropertyDescriptor(req, "body")) {
      const b = req.body;
      if (b && typeof b === "object" && !Buffer.isBuffer(b)) return b;
      try { return b ? JSON.parse(Buffer.isBuffer(b) ? b.toString("utf8") : String(b)) : {}; } catch { return {}; }
    }
    let raw = "";
    for await (const chunk of req) { raw += chunk; if (raw.length > MAX_BODY) throw Object.assign(new Error("Request body too large"), { status: 413 }); }
    try { return raw ? JSON.parse(raw) : {}; } catch { return {}; }
  };

  // Per-request copilot context, scoped to the tenant that owns the widget key.
  // The end user's own credentials are forwarded to that tenant's host API.
  async function context(req, db, ownBaseUrl, auditMeta) {
    const tenant = db.info();
    const manifest = getManifest(db);
    const settings = getSettings(db);
    const baseUrl = settings.apiBaseUrl || setupState(db).connection?.baseUrl || (tenant.demo ? apiBaseUrl || ownBaseUrl : null);
    const noApi = async () => ({ ok: false, status: 503, data: { error: "Copilot API URL not configured" } });
    // Who is this visitor? 1) a signed identity (HMAC) → verified user, permissions from the role map;
    // 2) unless verification is enforced, the end user's own credentials checked by the host's /me;
    // 3) otherwise anonymous: knowledge answers only, never actions.
    const forwarded = hostHeaders(req.headers);
    const identity = widgetId.parseIdentity(req.headers["x-copilot-identity"]);
    let user = { ...widgetId.ANONYMOUS }, httpClient = noApi;
    if (identity) {
      user = widgetId.verifyIdentity(db, identity, manifest.auth?.roles || {});
      // Act with the user's own credentials when the site sends them, else the company's service credentials
      if (baseUrl) httpClient = createHttp(baseUrl, Object.keys(forwarded).length ? forwarded : await authHeaders(db));
    } else if (baseUrl && manifest.auth?.detected && Object.keys(forwarded).length && !settings.identityEnforced) {
      httpClient = createHttp(baseUrl, forwarded);
      const me = await getCurrentUser({ manifest, http: httpClient });
      if (me.authenticated) user = me; else httpClient = noApi;
    }
    return { tenant, db, manifest, user, baseUrl, http: httpClient, audit: createTenantAuditLog(db, auditMeta), model, cache: new Map(), knowledge: knowledgeFor(db), settings };
  }

  const handle = async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host}`);
    const proto = String(req.headers["x-forwarded-proto"] || "http").split(",")[0];
    // The demo tenant calls this same app's panel API: over loopback locally, via the public URL on Vercel
    const ownBaseUrl = server.listening ? `http://127.0.0.1:${server.address().port}` : publicUrl || `${proto}://${req.headers["x-forwarded-host"] || req.headers.host}`;
    try {
      if (req.method === "GET" && url.pathname === "/") return send(res, 200, await readFile(path.join(HERE, "public/index.html")), "text/html; charset=utf-8");
      // Demo Ad Panel (the host SaaS the copilot acts on) and the shared design system assets
      if (req.method === "GET" && (url.pathname === "/demo" || url.pathname === "/demo.html")) return send(res, 200, await readFile(path.join(HERE, "public/demo.html")), "text/html; charset=utf-8");
      if (req.method === "GET" && url.pathname === "/ui.css") return send(res, 200, await readFile(path.join(HERE, "public/ui.css")), "text/css; charset=utf-8");
      if (req.method === "GET" && url.pathname === "/ui.js") return send(res, 200, await readFile(path.join(HERE, "public/ui.js")), "text/javascript; charset=utf-8");
      if (req.method === "GET" && (url.pathname === "/admin" || (url.pathname.startsWith("/admin/") && !url.pathname.startsWith("/admin/api/")))) return send(res, 200, await readFile(path.join(HERE, "public/admin.html")), "text/html; charset=utf-8");
      // Fake customer website for testing the one-tag embed like a real install (a static file on Vercel)
      if (req.method === "GET" && url.pathname === "/test.html") return send(res, 200, await readFile(path.join(HERE, "public/test.html")), "text/html; charset=utf-8");
      // Vercel Cron: scheduled knowledge re-syncs (Authorization: Bearer $CRON_SECRET)
      if (req.method === "GET" && url.pathname === "/cron/knowledge") {
        if (!process.env.CRON_SECRET || req.headers.authorization !== `Bearer ${process.env.CRON_SECRET}`) return send(res, 401, { error: "Unauthorized" });
        await runDueSyncs(store);
        return send(res, 200, { ok: true });
      }
      if (req.method === "GET" && url.pathname === "/copilot-widget.js") return send(res, 200, await readFile(path.join(HERE, "public/copilot-widget.js")), "text/javascript; charset=utf-8");

      const body = ["POST", "PATCH", "PUT"].includes(req.method) ? await readBody(req) : {};

      // ---- Tenant admin API (signup, login, settings, keys, manifest, logs) ----
      const ip = clientIp(req);
      // Live Inbox updates for a logged-in teammate (Server-Sent Events)
      if (req.method === "GET" && url.pathname === "/admin/api/inbox/stream") {
        const s = resolveSession(store, readCookie(req.headers.cookie, SESSION_COOKIE));
        if (!s) return send(res, 401, { error: "Not logged in" });
        return hub.subscribe(inbox.tenantTopic(store.tenant(s.tenantId)), res);
      }
      const admin = await handleAdminApi(store, req, url.pathname, body, { model, limit, ip, hub });
      if (admin) return send(res, admin.status, admin.body, "application/json", admin.headers);

      // ---- Demo host app (stands in for a tenant's own backend) ----
      if (url.pathname.startsWith("/api/") || url.pathname === "/panel-data") loadPanel();
      const panel = handlePanelApi(req.method, url.pathname, body, req.headers, Object.fromEntries(url.searchParams));
      if (panel) { if (req.method !== "GET") savePanel(); return send(res, panel.status, panel.body); }
      if (req.method === "GET" && url.pathname === "/panel-data") return send(res, 200, getDb());
      if (req.method === "GET" && url.pathname === "/demo-users") return send(res, 200, USERS.map(({ name, role, token }) => ({ name, role, token })));

      // ---- Copilot (called cross-origin by the embedded widget; the site key is public) ----
      if (!url.pathname.startsWith("/copilot/")) return send(res, 404, { error: "Not found" });
      // CORS: reflect the caller's origin (never "*"); the real check is the site key's allowed domains below.
      // A preflight carries no site key, so it only advertises what the actual request may send.
      const origin = requestOrigin(req);
      if (req.headers.origin && origin) { res.setHeader("Access-Control-Allow-Origin", origin.origin); res.setHeader("Vary", "Origin"); }
      res.setHeader("Access-Control-Allow-Headers", "content-type, x-copilot-key, x-copilot-identity, authorization");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
      if (req.method === "OPTIONS") return send(res, 204, "", "text/plain");
      const rawKey = String(req.headers["x-copilot-key"] || url.searchParams.get("key") || "");
      const key = resolveApiKey(store, rawKey);
      if (!key) return send(res, 401, { error: "Missing or invalid copilot API key." });
      const db = store.tenant(key.tenantId);
      // The public site key only works from the company's allowed domains (the demo tenant also from this server itself)
      const domains = [...allowedDomains(db), ...(db.info().demo ? [String(req.headers.host || "").replace(/:\d+$/, "")] : [])];
      if (!origin || !hostAllowed(origin.hostname, domains)) return send(res, 403, { error: "This site key is not allowed on this domain." });
      for (const [name, bucket] of [["widgetPerKey", key.keyId], ["widgetPerClient", `${key.keyId}:${ip}`], ...(url.pathname === "/copilot/chat" ? [["chatPerClient", `${key.keyId}:${ip}`]] : [])]) {
        const r = limit(name, bucket);
        if (!r.ok) return send(res, 429, { error: "Too many requests. Please slow down." }, "application/json", { "Retry-After": String(r.retryAfter) });
      }
      if (req.method === "GET" && url.pathname === "/copilot/config") {
        const st = getSettings(db);
        return send(res, 200, { title: st.assistantName, brandColor: st.brandColor, welcome: st.welcomeMessage, avatarUrl: st.avatarUrl,
          position: st.position, launcherIcon: st.launcherIcon, launcherImageUrl: st.launcherImageUrl, logoUrl: st.logoUrl, showOn: st.showOn, pagePatterns: st.pagePatterns });
      }
      // After a handoff the widget follows its conversation with the token it was given (no end-user credentials needed)
      if (req.method === "GET" && (url.pathname === "/copilot/events" || url.pathname === "/copilot/messages")) {
        const conv = inbox.conversationByToken(db, url.searchParams.get("conversationId"), url.searchParams.get("token"));
        if (!conv) return send(res, 404, { error: "Conversation not found" });
        if (url.pathname === "/copilot/events") return hub.subscribe(inbox.convTopic(db, conv.id), res);
        const after = url.searchParams.get("after") || "";
        const agent = conv.assigneeId ? db.get("admins", { id: conv.assigneeId }) : null;
        const messages = db.all("messages", { conversationId: conv.id }).filter((m) => (m.role === "agent" || m.role === "system") && m.createdAt > after).map(inbox.visitorMessage);
        return send(res, 200, { ...inbox.visitorState(conv, agent), messages });
      }
      const ctx = await context(req, db, ownBaseUrl, { channel: "widget", ip, origin: origin.origin, keyId: key.keyId });
      const { manifest } = ctx;
      const sessionId = String(body.sessionId || url.searchParams.get("sessionId") || "default").slice(0, 100);
      const sessionKey = `${db.tenantId}:${ctx.user.id}:${sessionId}`;
      const session = sessions.get(db, sessionKey);

      if (req.method === "GET" && url.pathname === "/copilot/capabilities") return send(res, 200, { user: ctx.user, capabilities: capabilitiesFor(ctx) });
      if (req.method === "GET" && url.pathname === "/copilot/manifest") return send(res, 200, manifest);
      if (req.method === "POST" && url.pathname === "/copilot/chat") {
        const hasApi = ctx.baseUrl && Object.keys(manifest.entities).length;
        // A knowledge-only copilot (no API connected yet) answers guests from the knowledge base
        // End users get friendly text only; raw tool calls go to the server log, and to the widget only in debug mode
        const debug = ctx.settings.debugMode === "on" || (ctx.settings.debugMode === "url" && body.debug === true);
        const out = (status, data) => {
          sessions.save(db, sessionKey, session);
          for (const a of data.actions || []) console.log(`[copilot] tenant=${db.info().slug} user=${ctx.user.id} tool=${a.tool} ok=${a.ok} args=${JSON.stringify(a.args ?? {}).slice(0, 500)}${a.error ? ` error=${String(a.error).slice(0, 300)}` : ""}`);
          const pub = status >= 400 ? data : { ...data, actions: (data.actions || []).map((a) => ({ ok: a.ok })), pending: data.pending ? { summary: data.pending.summary, destructive: !!data.pending.destructive } : undefined,
            ...(debug && { debug: { actions: data.actions || [], pending: data.pending || null } }) };
          if (!res.headersSent) return send(res, status, pub);
          res.end(JSON.stringify(status >= 400 ? { error: pub.error } : { result: pub }) + "\n");
        };
        // stream: true → NDJSON: {"status":"Updating invoice…"} lines while tools run, then {"result":{…}}
        if (body.stream === true) ctx.onStatus = (text) => {
          if (!res.headersSent) res.writeHead(200, { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-cache", "X-Accel-Buffering": "no" });
          res.write(JSON.stringify({ status: text }) + "\n");
        };
        if (!hasApi && !ctx.knowledge.size()) return out(503, { error: "This copilot isn't set up yet." });
        const message = String(body.message || "").slice(0, 4000);
        const conv = inbox.ensureConversation(db, { sessionId, user: ctx.user });
        inbox.addMessage(db, hub, conv, { role: "user", text: message || (body.confirm ? "(confirmed)" : "") });
        // A teammate has (or will) take over: the AI stays out of it
        if (conv.status === "waiting" || conv.status === "human") {
          const agent = conv.assigneeId ? db.get("admins", { id: conv.assigneeId }) : null;
          return out(200, { reply: null, queued: true, actions: [], sources: [], handoff: inbox.visitorState(conv, agent) });
        }
        const st = ctx.settings, handoffOn = st.handoffEnabled !== false;
        const asked = handoffOn && message && !session.pending && inbox.wantsHuman(message);
        const result = asked ? { reply: "", actions: [], sources: [] } : await handleMessage({ session, message, confirm: body.confirm, ctx });
        const who = { sessionId, userId: String(ctx.user.id), userName: ctx.user.name };
        db.insert("chatLogs", { ...who, role: "user", text: message || (body.confirm ? "(confirmed)" : "") });
        db.insert("chatLogs", { ...who, role: "assistant", text: result.reply ?? "", conversationId: conv.id, unanswered: !asked && inbox.aiUnsure(result), actions: (result.actions || []).map((a) => ({ tool: a.tool, ok: a.ok })) });
        if (result.reply) inbox.addMessage(db, hub, conv, { role: "ai", text: result.reply, authorName: st.assistantName, sources: result.sources });
        const reason = asked ? "user_asked" : handoffOn && inbox.aiCannotHelp(result) ? ((result.actions || []).length >= 2 && !/not sure|can.?t help|unable/i.test(result.reply || "") ? "ai_failed" : "ai_unsure") : null;
        if (reason) {
          const h = await inbox.handoff(db, hub, conv, { reason, mailer, adminUrl: publicUrl || `${proto}://${req.headers.host}`, settings: st });
          if (h.email) background(h.email);
          const note = st.handoffMessage || DEFAULT_HANDOFF_MESSAGE;
          inbox.addMessage(db, hub, h.conversation, { role: "ai", text: note, authorName: st.assistantName });
          session.pending = null;
          return out(200, { ...result, pending: undefined, reply: result.reply ? `${result.reply}\n\n${note}` : note, handoff: { ...inbox.visitorState(h.conversation), token: h.token } });
        }
        if (inbox.saysSolved(message) && !(result.actions || []).length) db.update("conversations", { id: conv.id }, { status: "resolved", resolvedAt: new Date().toISOString() });
        return out(200, result);
      }
      if (req.method === "POST" && url.pathname === "/copilot/reset") { sessions.delete(db, sessionKey); inbox.endSession(db, { sessionId, userId: ctx.user.id }); return send(res, 200, { ok: true }); }
      send(res, 404, { error: "Not found" });
    } catch (err) {
      if (!err.aiError && (!err.status || err.status >= 500)) console.error(err);
      // Widget visitors never see internal errors; admins still get the detail
      const visitor = new URL(req.url, "http://x").pathname.startsWith("/copilot/");
      const error = err.aiError ? err.message : visitor && (!err.status || err.status >= 500) && err.status !== 504 ? "Sorry, something went wrong on our side. Please try again in a moment." : err.message;
      if (res.headersSent) return res.end(JSON.stringify({ error }) + "\n");
      send(res, err.status || 500, { error });
    }
  };

  // Postgres store: apply other instances' changes first; write this request's changes before the response ends
  const handler = async (req, res) => {
    if (serverless) {
      await store.pull();
      const end = res.end.bind(res);
      res.end = (...args) => { store.flush().catch((e) => console.error("[store] flush failed", e)).finally(() => end(...args)); return res; };
    }
    return handle(req, res);
  };
  const server = http.createServer(handler);
  // Open event streams would keep close() waiting forever: end them first
  const close = server.close.bind(server);
  server.close = (cb) => { stopScheduler(); hub.closeAll(); return close(cb); };
  return { server, handler, store, demoTenant, sessions, hub, listen: (p = port) => new Promise((r) => server.listen(p, () => r(server.address().port))) };
}

if (!process.env.VERCEL && process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  logAiConfig();
  const app = await createApp({ scheduler: true });
  const port = await app.listen();
  console.log(`Copilot running at http://localhost:${port}`);
}
