// The AI copilot SaaS: landing and admin pages, the widget API under /copilot, the admin API, cron.
// Local: node server.js (file store in .copilot/data). Vercel: api/index.js exports the same handler,
// and DATABASE_URL switches storage to Postgres (lib/saas/pg-store.js).

import "./lib/load-env.js"; // must stay the first import: .env is loaded before any other module runs
import http from "node:http";
import path from "node:path";
import os from "node:os";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { logAiConfig } from "./lib/ai/provider.js";
import { createHttp } from "./lib/copilot/records.js";
import { getCurrentUser, hostHeaders, allowedCapabilities } from "./lib/copilot/permissions.js";
import { actionPhrase } from "./lib/copilot/intent.js";
import { handleMessage, defaultModel, handoffSummary } from "./lib/copilot/agent.js";
import { capabilitiesFor } from "./lib/copilot/tools.js";
import { createTenantAuditLog } from "./lib/copilot/audit.js";
import { resolveApiKey, resolveSession, readCookie, SESSION_COOKIE } from "./lib/saas/auth.js";
import * as inbox from "./lib/saas/inbox.js";
import { defaultTransport } from "./lib/saas/mailer.js";
import { handleAdminApi, getSettings, getManifest } from "./lib/saas/admin-api.js";
import { initSecrets } from "./lib/saas/secrets.js";
import { initMcpSecrets } from "./lib/mcp/secrets.js";
import { finishOAuth as finishMcpOAuth, resyncDue as resyncMcp } from "./lib/saas/mcp.js";
import { CALLBACK_PATH as MCP_CALLBACK_PATH, CLIENT_METADATA_PATH as MCP_CLIENT_METADATA_PATH, clientMetadataDocument } from "./lib/mcp/oauth.js";
import { handleGoogleAuth } from "./lib/saas/google-auth.js";
import { encryptStoredSecrets, allowedDomains, authHeaders, getState as setupState } from "./lib/saas/onboarding.js";
import * as widgetId from "./lib/saas/widget.js";
import { createPgRateLimiter, DEFAULT_LIMITS, clientIp } from "./lib/saas/rate-limit.js";
import { securityHeaders } from "./lib/saas/security-headers.js";
import { hostAllowed, requestOrigin } from "./lib/saas/domains.js";
import { startScheduler, knowledgeFor, runDueSyncs, setKnowledgeFlush, markReindex } from "./lib/saas/knowledge.js";
import { createPgStore, connectPg } from "./lib/saas/pg-store.js";
import { assertNotProduction } from "./lib/saas/db-guard.js";
import { background, onBackgroundDone } from "./lib/saas/background.js";
import * as training from "./lib/saas/training.js";
import { applyAiActions } from "./lib/saas/ai-actions.js";
import { markMilestone } from "./lib/saas/onboarding-timing.js";
import { verifyUserToken, testTokenCompany, isTestToken, IdentityError } from "./lib/saas/identity-token.js";
import { createMcpRuntime } from "./lib/copilot/mcp-runtime.js";
import { createMcpService } from "./lib/mcp/service.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));

const MAX_BODY = 1024 * 1024; // 1 MB for every JSON body…
const MAX_UPLOAD_BODY = 12 * 1024 * 1024; // …except file uploads: knowledge files (8 MB, base64) and API specs / Postman collections
export const MAX_MESSAGE = 2000; // characters per chat message
const isProd = () => process.env.NODE_ENV === "production" || !!process.env.VERCEL;
const httpError = (status, message) => Object.assign(new Error(message), { status });

// Agent history per chat session, kept in the store so any function instance can continue a conversation
// (including a pending "confirm?" step). Trimmed to recent turns, starting at a user message.
const MAX_HISTORY = 40;
function trimHistory(h) {
  if (h.length <= MAX_HISTORY) return h;
  const from = h.findIndex((m, i) => i >= h.length - MAX_HISTORY && m.role === "user");
  return from < 0 ? [] : h.slice(from);
}

// API actions this signed-in user may not run (role limits in AI Actions, or missing permissions): for the intent check
function apiDeniedFor(manifest, allowed, db, user) {
  const all = applyAiActions(manifest, db, user, { ignoreRoles: true }), mine = allowedCapabilities(allowed, user), out = [];
  for (const [key, e] of Object.entries(all.entities || {})) {
    for (const [name, a] of Object.entries(e.actions || {})) {
      if (allowed.entities?.[key]?.actions?.[name] && !mine[key]?.denied.includes(name)) continue;
      out.push({ entity: key, action: name, phrase: actionPhrase(key, name, a, e), description: a.description || "" });
    }
  }
  return out;
}

export async function createApp({ webDir = path.join(HERE, "public/app"), port = Number(process.env.PORT || 3000), model = defaultModel, dataDir = process.env.DATA_DIR || (process.env.VERCEL ? path.join(os.tmpdir(), "copilot-data") : path.join(HERE, ".copilot", "data")), rateLimits = {}, scheduler = false, mailer = defaultTransport(), publicUrl = process.env.PUBLIC_URL, databaseUrl = process.env.DATABASE_URL, pgClient, multiInstance = !!process.env.VERCEL, intentModel } = {}) {
  // Intent check before tool calling (agent.js): the real model by default; injected fake models opt in explicitly
  if (intentModel === undefined) intentModel = model === defaultModel ? model : null;
  initSecrets({ dataDir }); // production needs COPILOT_ENCRYPTION_KEY; a missing key fails with a clear message
  initMcpSecrets({ dataDir }); // MCP_ENCRYPTION_KEY; when missing in production only MCP actions fail (503)
  // All data lives in Postgres (DATABASE_URL, or an injected client in tests). Migrations run on startup.
  // Never migrate the production database by accident (PRODUCTION_DATABASE_URL, override ALLOW_PROD_MIGRATIONS=true)
  if (!pgClient) assertNotProduction(databaseUrl, "run migrations");
  const sql = pgClient || await connectPg(databaseUrl);
  const store = await createPgStore(sql, { databaseUrl: pgClient ? undefined : databaseUrl });
  // Several Vercel instances share the database: push events by polling, and no in-process scheduler (Vercel Cron instead)
  const serverless = multiInstance;
  onBackgroundDone(() => store.flush());
  // Indexing flushes chunk rows before another instance may continue it; sources indexed by another embedder → re-index
  setKnowledgeFlush(() => store.flush());
  for (const id of store.tenantIds()) markReindex(store.tenant(id));
  for (const id of store.tenantIds()) encryptStoredSecrets(store.tenant(id));
  const limits = { ...DEFAULT_LIMITS, ...rateLimits };
  // Shared across instances (Postgres). checks: [[limitName, bucket], …] → { ok, retryAfter, key }
  const hit = createPgRateLimiter(sql);
  const limit = (checks) => hit(checks.map(([name, bucket]) => ({ key: `${name}:${bucket}`, ...limits[name] })));
  await store.flush();
  const sessions = {
    get: (db, key) => { const { id: _i, tenantId: _t, createdAt: _c, key: _k, state } = db.get("chatSessions", { key }) || {}; return { history: [], pending: null, ...state }; },
    save: (db, key, s) => db.upsert("chatSessions", { key }, { state: structuredClone({ ...s, history: trimHistory(s.history), pending: s.pending || null }) }),
    delete: (db, key) => db.remove("chatSessions", { key }),
  };
  const stopScheduler = scheduler && !serverless ? startScheduler(store) : () => {};
  // One long-lived process: push events in memory. Serverless: each stream polls the database instead.
  const hub = serverless ? inbox.createPollingHub(store) : inbox.createHub();

  const send = (res, status, data, type = "application/json", headers = {}) => {
    res.writeHead(status, { "Content-Type": type, ...headers });
    res.end(type === "application/json" ? JSON.stringify(data) : data);
  };
  // JSON object bodies only, size-limited (413), malformed JSON refused (400)
  const readBody = async (req, max = MAX_BODY) => {
    const tooLarge = () => httpError(413, "Request body too large");
    if (Number(req.headers["content-length"]) > max) throw tooLarge();
    // Only JSON is parsed; any other body is ignored (the admin API then answers 415)
    const json = /json/i.test(String(req.headers["content-type"] || ""));
    const parse = (text) => {
      if (!json || !text.trim()) return {};
      let v;
      try { v = JSON.parse(text); } catch { throw httpError(400, "Request body must be valid JSON"); }
      if (!v || typeof v !== "object" || Array.isArray(v)) throw httpError(400, "Request body must be a JSON object");
      return v;
    };
    // Vercel's Node runtime has already read and parsed the body into req.body
    if (Object.getOwnPropertyDescriptor(req, "body")) {
      const b = req.body;
      if (b == null) return {};
      if (typeof b === "object" && !Buffer.isBuffer(b)) {
        if (Array.isArray(b)) throw httpError(400, "Request body must be a JSON object");
        if (JSON.stringify(b).length > max) throw tooLarge();
        return b;
      }
      const text = Buffer.isBuffer(b) ? b.toString("utf8") : String(b);
      if (text.length > max) throw tooLarge();
      return parse(text);
    }
    let raw = "", size = 0;
    for await (const chunk of req) { size += chunk.length; if (size > max) throw tooLarge(); raw += chunk; }
    return parse(raw);
  };

  // Per-request copilot context, scoped to the tenant that owns the widget key.
  // The end user's own credentials are forwarded to that tenant's host API.
  async function context(req, db, ownBaseUrl, auditMeta) {
    const tenant = db.info();
    // Company Training: allowed actions are enforced by removing the rest from the manifest
    const trained = training.trainingFor(db);
    const manifest = training.restrictManifest(getManifest(db), trained);
    const settings = getSettings(db);
    const baseUrl = settings.apiBaseUrl || setupState(db).connection?.baseUrl || null;
    const noApi = async () => ({ ok: false, status: 503, data: { error: "Copilot API URL not configured" } });
    // Who is this visitor? 1) a signed identity (HMAC) → verified user, permissions from the role map;
    // 2) unless verification is enforced, the end user's own credentials checked by the host's /me;
    // 3) otherwise anonymous: knowledge answers only, never actions.
    const forwarded = hostHeaders(req.headers);
    const userToken = String(req.headers["x-copilot-user-token"] || "").trim();
    const identity = userToken ? null : widgetId.parseIdentity(req.headers["x-copilot-identity"]);
    let user = { ...widgetId.ANONYMOUS }, httpClient = noApi;
    if (userToken) {
      // Signed end-user token (client backend, or our test page): signature, expiry and company checked; role → permissions
      try { user = verifyUserToken(db, userToken, manifest.auth?.roles || {}); }
      catch (e) {
        if (!(e instanceof IdentityError)) throw e;
        const rl = await limit([["identityFailPerIp", auditMeta.ip || "unknown"]]);
        if (!rl.ok) throw Object.assign(new Error("Too many rejected sign-in tokens from this address. Please wait and try again."), { status: 429 });
        throw e;
      }
      if (user.isTest) auditMeta.channel = "test";
      if (baseUrl) httpClient = createHttp(baseUrl, Object.keys(forwarded).length ? forwarded : await authHeaders(db));
    } else if (identity) {
      user = widgetId.verifyIdentity(db, identity, manifest.auth?.roles || {});
      // Act with the user's own credentials when the site sends them, else the company's service credentials
      if (baseUrl) httpClient = createHttp(baseUrl, Object.keys(forwarded).length ? forwarded : await authHeaders(db));
    } else if (baseUrl && manifest.auth?.detected && Object.keys(forwarded).length && !settings.identityEnforced) {
      httpClient = createHttp(baseUrl, forwarded);
      const me = await getCurrentUser({ manifest, http: httpClient });
      if (me.authenticated) user = me; else httpClient = noApi;
    }
    // AI Actions: disabled actions and actions limited to other roles are removed for this user.
    // MCP tools (signed-in users only); an API action duplicated by an MCP tool this user can use is hidden (MCP preferred).
    const mcp = user.authenticated && db.all("mcpConnections").length ? createMcpRuntime({ db, tenant, user, service: createMcpService(db, { publicUrl: publicUrl || ownBaseUrl }), meta: { channel: auditMeta.channel, sessionId: auditMeta.sessionId } }) : null;
    const allowed = applyAiActions(manifest, db, user);
    // Anonymous visitors: only the read actions the admin opened to them, with the company's own API credentials
    if (!user.authenticated && baseUrl && Object.keys(allowed.entities || {}).length) httpClient = createHttp(baseUrl, await authHeaders(db));
    // The generic API tools are sent only when the company has an API source (a manifest with entities)
    const apiSource = Object.keys(manifest.entities || {}).length > 0;
    return { tenant, db, manifest: mcp ? mcp.hideDuplicates(allowed) : allowed, mcp, apiSource, user, baseUrl, http: httpClient, audit: createTenantAuditLog(db, auditMeta), model, intentModel, apiDenied: user.authenticated ? apiDeniedFor(manifest, allowed, db, user) : [], cache: new Map(), knowledge: knowledgeFor(db), settings, training: trained,
      // Anonymous intent calls: the visitor's limit first, then the company's daily cap (only calls made count there)
      anonIntentAllowed: user.authenticated ? null : async () => (await limit([["anonIntentPerVisitor", `${tenant.id}:${auditMeta.ip || "unknown"}`]])).ok && (await limit([["anonIntentPerCompanyDay", tenant.id]])).ok };
  }

  const handle = async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host}`);
    const proto = String(req.headers["x-forwarded-proto"] || "http").split(",")[0];
    for (const [k, v] of Object.entries(securityHeaders(url.pathname))) res.setHeader(k, v);
    // This app's own URL (MCP OAuth redirects, CIMD): over loopback locally, via the public URL on Vercel
    const ownBaseUrl = server.listening ? `http://127.0.0.1:${server.address().port}` : publicUrl || `${proto}://${req.headers["x-forwarded-host"] || req.headers.host}`;
    try {
      if (req.method === "GET" && url.pathname === "/") return send(res, 200, await readFile(path.join(HERE, "public/index.html")), "text/html; charset=utf-8");
      // Public demo: connect your own MCP server or upload your own OpenAPI spec (both lead into the setup wizard)
      if (req.method === "GET" && (url.pathname === "/demo" || url.pathname === "/demo.html")) return send(res, 200, await readFile(path.join(HERE, "public/demo.html")), "text/html; charset=utf-8");
      // The shared design system assets
      if (req.method === "GET" && url.pathname === "/ui.css") return send(res, 200, await readFile(path.join(HERE, "public/ui.css")), "text/css; charset=utf-8");
      if (req.method === "GET" && url.pathname === "/shadcn.css") return send(res, 200, await readFile(path.join(HERE, "public/shadcn.css")), "text/css; charset=utf-8");
      if (req.method === "GET" && url.pathname === "/ui.js") return send(res, 200, await readFile(path.join(HERE, "public/ui.js")), "text/javascript; charset=utf-8");
      if (req.method === "GET" && (url.pathname === "/admin" || (url.pathname.startsWith("/admin/") && !url.pathname.startsWith("/admin/api/")))) return send(res, 200, await readFile(path.join(HERE, "public/admin.html")), "text/html; charset=utf-8");
      // React admin panel (built from web/ by `npm run build`; static files on Vercel)
      if (req.method === "GET" && (url.pathname === "/admin-next" || url.pathname.startsWith("/admin-next/"))) {
        const page = await readFile(path.join(webDir, "admin.html")).catch(() => null);
        return page ? send(res, 200, page, "text/html; charset=utf-8") : send(res, 503, "The new admin panel isn't built yet. Run: npm run build", "text/plain; charset=utf-8");
      }
      const asset = req.method === "GET" && /^\/app\/assets\/([\w-]+(?:\.[\w-]+)*\.(js|css))$/.exec(url.pathname);
      if (asset) {
        const file = await readFile(path.join(webDir, "assets", asset[1])).catch(() => null);
        return file ? send(res, 200, file, asset[2] === "js" ? "text/javascript; charset=utf-8" : "text/css; charset=utf-8", { "Cache-Control": "public, max-age=31536000, immutable" }) : send(res, 404, { error: "Not found" });
      }
      // Fake customer website for testing the one-tag embed like a real install (a static file on Vercel)
      if (req.method === "GET" && url.pathname === "/test.html") return send(res, 200, await readFile(path.join(HERE, "public/test.html")), "text/html; charset=utf-8");
      // Vercel Cron: scheduled knowledge re-syncs (Authorization: Bearer $CRON_SECRET)
      if (req.method === "GET" && url.pathname === "/cron/knowledge") {
        if (!process.env.CRON_SECRET || req.headers.authorization !== `Bearer ${process.env.CRON_SECRET}`) return send(res, 401, { error: "Unauthorized" });
        await runDueSyncs(store);
        // MCP servers: re-sync the ones a chat flagged (tool gone) or not synced for a day
        const mcpResynced = await resyncMcp(store, { publicUrl: publicUrl || ownBaseUrl, model }).catch((e) => { console.warn("[cron] mcp re-sync:", e.message); return 0; });
        return send(res, 200, { ok: true, mcpResynced });
      }
      if (req.method === "GET" && url.pathname === "/copilot-widget.js") return send(res, 200, await readFile(path.join(HERE, "public/copilot-widget.js")), "text/javascript; charset=utf-8");

      // "Sign in with Google" for the admin panel
      const google = await handleGoogleAuth(store, req, url);
      if (google) return send(res, google.status, "", "text/plain", google.headers);

      // MCP OAuth: the vendor sends the admin's browser back here (no session cookie: the single-use state identifies the connection)
      const ownUrl = publicUrl || `${proto}://${req.headers["x-forwarded-host"] || req.headers.host}`;
      if (req.method === "GET" && url.pathname === MCP_CALLBACK_PATH) {
        const r = await finishMcpOAuth(store, url.searchParams, { publicUrl: ownUrl, model });
        return send(res, 302, "", "text/plain", { Location: `/admin?mcp=${r.ok ? "connected" : "error"}#/setup`, "Cache-Control": "no-store" });
      }
      // Client ID Metadata Document for MCP OAuth (its URL is our client_id when PUBLIC_URL is https)
      if (req.method === "GET" && url.pathname === MCP_CLIENT_METADATA_PATH) return send(res, 200, clientMetadataDocument(ownUrl), "application/json", { "Cache-Control": "public, max-age=3600" });

      const body = ["POST", "PATCH", "PUT"].includes(req.method) ? await readBody(req, url.pathname.startsWith("/admin/api/knowledge/sources") || url.pathname === "/admin/api/onboarding/connection" ? MAX_UPLOAD_BODY : MAX_BODY) : {};

      // ---- Tenant admin API (signup, login, settings, keys, manifest, logs) ----
      const ip = clientIp(req);
      // Live Inbox updates for a logged-in teammate (Server-Sent Events)
      if (req.method === "GET" && url.pathname === "/admin/api/inbox/stream") {
        const s = resolveSession(store, readCookie(req.headers.cookie, SESSION_COOKIE));
        if (!s) return send(res, 401, { error: "Not logged in" });
        return hub.subscribe(inbox.tenantTopic(store.tenant(s.tenantId)), res);
      }
      const admin = await handleAdminApi(store, req, url.pathname, body, { model, intentModel, limit, ip, hub, sql, mailer, baseUrl: publicUrl || `${proto}://${req.headers["x-forwarded-host"] || req.headers.host}` });
      if (admin) return send(res, admin.status, admin.body, "application/json", admin.headers);

      // ---- Copilot (called cross-origin by the embedded widget; the site key is public) ----
      if (!url.pathname.startsWith("/copilot/")) return send(res, 404, { error: "Not found" });
      // CORS: reflect the caller's origin (never "*"); the real check is the site key's allowed domains below.
      // A preflight carries no site key, so it only advertises what the actual request may send.
      const origin = requestOrigin(req);
      if (req.headers.origin && origin) { res.setHeader("Access-Control-Allow-Origin", origin.origin); res.setHeader("Vary", "Origin"); }
      res.setHeader("Access-Control-Allow-Headers", "content-type, x-copilot-key, x-copilot-identity, x-copilot-user-token, authorization");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
      if (req.method === "OPTIONS") return send(res, 204, "", "text/plain");
      const rawKey = String(req.headers["x-copilot-key"] || url.searchParams.get("key") || "");
      const rawToken = String(req.headers["x-copilot-user-token"] || "").trim();
      const ownHost = String(req.headers.host || "").replace(/:\d+$/, "");
      let key = resolveApiKey(store, rawKey);
      // Our own test page: no site key, the signed test token names the company (only from this server's own origin)
      if (!key && !rawKey && rawToken && isTestToken(rawToken)) {
        if (!origin || origin.hostname !== ownHost) return send(res, 403, { error: "Test identities only work on the test page." });
        let tenantId;
        try { tenantId = testTokenCompany(rawToken); }
        catch (e) {
          if (!(e instanceof IdentityError)) throw e;
          await limit([["identityFailPerIp", ip]]);
          return send(res, e.status, { error: e.message, code: e.code });
        }
        if (!store.tenantIds().includes(tenantId)) return send(res, 401, { error: "That company no longer exists." });
        key = { tenantId, keyId: `test:${tenantId}`, test: true };
      }
      if (!key) return send(res, 401, { error: "Missing or invalid copilot API key." });
      const db = store.tenant(key.tenantId);
      // The public site key only works from the company's allowed domains (a test-page token also from this server itself)
      const domains = [...allowedDomains(db), ...(key.test ? [ownHost] : [])];
      if (!origin || !hostAllowed(origin.hostname, domains)) return send(res, 403, { error: "This site key is not allowed on this domain." });
      // Chat: 20 messages a minute per visitor (site key + IP) and 200 a day per site key
      const isChat = req.method === "POST" && url.pathname === "/copilot/chat";
      const rl = await limit([["widgetPerKey", key.keyId], ["widgetPerClient", `${key.keyId}:${ip}`], ...(isChat ? [["chatPerClient", `${key.keyId}:${ip}`], ["chatPerKeyDay", key.keyId]] : [])]);
      if (!rl.ok) return send(res, 429, { error: isChat ? "You're sending messages too fast. Please wait a moment." : "Too many requests. Please wait a moment." }, "application/json", { "Retry-After": String(rl.retryAfter) });
      if (isChat) {
        if (body.message !== undefined && typeof body.message !== "string") return send(res, 400, { error: "message must be text" });
        if ((body.message || "").length > MAX_MESSAGE) return send(res, 422, { error: `Your message is too long. Please keep it under ${MAX_MESSAGE} characters.` });
        if (body.sessionId !== undefined && typeof body.sessionId !== "string") return send(res, 400, { error: "sessionId must be text" });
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
      const sessionId = String(body.sessionId || url.searchParams.get("sessionId") || "default").slice(0, 100);
      const ctx = await context(req, db, ownBaseUrl, { channel: "widget", ip, origin: origin.origin, keyId: key.keyId, sessionId });
      const { manifest } = ctx;
      const sessionKey = `${db.tenantId}:${ctx.user.id}:${sessionId}`;
      const session = sessions.get(db, sessionKey);

      if (req.method === "GET" && url.pathname === "/copilot/capabilities") return send(res, 200, { user: ctx.user, capabilities: capabilitiesFor(ctx) });
      if (req.method === "GET" && url.pathname === "/copilot/manifest") return send(res, 200, manifest);
      if (req.method === "POST" && url.pathname === "/copilot/chat") {
        // Set up = the company has an API with entities or an MCP server (whatever this user may use of it)
        const hasApi = (ctx.baseUrl && Object.keys(getManifest(db).entities || {}).length) || db.all("mcpConnections").length > 0;
        // A knowledge-only copilot (no API connected yet) answers guests from the knowledge base
        // End users get friendly text only; raw tool calls go to the server log, and to the widget only in debug mode
        const debug = ctx.settings.debugMode === "on" || (ctx.settings.debugMode === "url" && body.debug === true);
        const out = (status, data) => {
          sessions.save(db, sessionKey, session);
          for (const a of data.actions || []) console.log(`[copilot] tenant=${db.info().slug} user=${ctx.user.id} tool=${a.tool} ok=${a.ok} args=${JSON.stringify(a.args ?? {}).slice(0, 500)}${a.error ? ` error=${String(a.error).slice(0, 300)}` : ""}`);
          const pub = status >= 400 ? data : { ...data, actions: (data.actions || []).map((a) => ({ ok: a.ok })), pending: data.pending ? { summary: data.pending.summary, destructive: !!data.pending.destructive, ...(data.pending.details && { details: data.pending.details, requireButton: true }) } : undefined,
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
        const message = String(body.message || "");
        const conv = inbox.ensureConversation(db, { sessionId, user: ctx.user, isTest: !!ctx.user.isTest });
        inbox.addMessage(db, hub, conv, { role: "user", text: message || (body.confirm ? "(confirmed)" : "") });
        // A teammate has (or will) take over: the AI stays out of it
        if (conv.status === "waiting" || conv.status === "human") {
          const agent = conv.assigneeId ? db.get("admins", { id: conv.assigneeId }) : null;
          return out(200, { reply: null, queued: true, actions: [], sources: [], handoff: inbox.visitorState(conv, agent) });
        }
        const st = ctx.settings, handoffOn = st.handoffEnabled !== false;
        // A human is asked for, or (once handoff is trained) the user is upset: straight to the team
        const upset = handoffOn && message && !session.pending && !!ctx.training?.handoff && training.isUpset(message);
        const asked = handoffOn && message && !session.pending && (inbox.wantsHuman(message) || upset);
        const result = asked ? { reply: "", actions: [], sources: [] } : await handleMessage({ session, message, confirm: body.confirm, ctx });
        const who = { sessionId, userId: String(ctx.user.id), userName: ctx.user.name, ...(ctx.user.isTest && { isTest: true }) };
        db.insert("chatLogs", { ...who, role: "user", text: message || (body.confirm ? "(confirmed)" : "") });
        db.insert("chatLogs", { ...who, role: "assistant", text: result.reply ?? "", conversationId: conv.id, unanswered: !asked && !result.checkFailed && (!!result.notFound || inbox.aiUnsure(result)), ...(result.notFound && { reason: result.notFound.reason }), ...(result.checkFailed && { reason: "check_failed", error: String(result.checkFailed.why).slice(0, 80) }), actions: (result.actions || []).map((a) => ({ tool: a.tool, ok: a.ok })) });
        if (result.reply) inbox.addMessage(db, hub, conv, { role: "ai", text: result.reply, authorName: st.assistantName, sources: result.sources });
        // A not-found docs reply only OFFERS a handoff (result.handoffOffered → the widget's button); the user chooses
        const reason = asked ? (upset && !inbox.wantsHuman(message) ? "user_upset" : "user_asked") : result.notFound || result.checkFailed || result.checked ? null : handoffOn && result.cannotDo ? "ai_cannot_do" : handoffOn && inbox.aiCannotHelp(result) ? ((result.actions || []).length >= 2 && !/not sure|can.?t help|unable/i.test(result.reply || "") ? "ai_failed" : "ai_unsure") : null;
        // Setup timing: the first real visitor who got an answer from the company's content or a successful action
        if (!ctx.user.isTest && !reason && ((result.actions || []).some((a) => a.ok) || result.sources?.length)) markMilestone(db, "workingAt");
        if (reason) {
          const h = await inbox.handoff(db, hub, conv, { reason, mailer, adminUrl: publicUrl || `${proto}://${req.headers.host}`, settings: st, summary: result.cannotDo?.summary || null });
          if (h.email) background(h.email);
          const note = training.handoffNote(ctx.training, st);
          inbox.addMessage(db, hub, h.conversation, { role: "ai", text: note, authorName: st.assistantName });
          session.pending = null;
          return out(200, { ...result, cannotDo: undefined, pending: undefined, reply: result.reply ? `${result.reply}\n\n${note}` : note, handoff: { ...inbox.visitorState(h.conversation), token: h.token } });
        }
        if (inbox.saysSolved(message) && !(result.actions || []).length) db.update("conversations", { id: conv.id }, { status: "resolved", resolvedAt: new Date().toISOString() });
        return out(200, { ...result, cannotDo: undefined, notFound: undefined, checked: undefined, checkFailed: undefined });
      }
      // Talk to a person (the widget's button under an offer): the reason and summary come from the offer the server
      // stored on the session (≤ 30 min old), never from the client; no offer → a normal user_asked handoff.
      // Anonymous visitors: capped per visitor and per company, since every handoff emails the team
      if (req.method === "POST" && url.pathname === "/copilot/handoff") {
        const st = ctx.settings;
        if (st.handoffEnabled === false) return send(res, 409, { error: "Talking to a person isn't available here." });
        const conv = inbox.ensureConversation(db, { sessionId, user: ctx.user, isTest: !!ctx.user.isTest });
        const agentOf = (c) => (c.assigneeId ? db.get("admins", { id: c.assigneeId }) : null);
        if (conv.status === "waiting" || conv.status === "human") return send(res, 200, { reply: null, handoff: inbox.visitorState(conv, agentOf(conv)) });
        if (!ctx.user.authenticated) {
          const ok = (await limit([["anonHandoffPerVisitor", `${db.tenantId}:${ip}`]])).ok && (await limit([["anonHandoffPerCompanyDay", db.tenantId]])).ok;
          if (!ok) return send(res, 429, { error: "Our team has been notified recently. Please try again later." });
        }
        const offer = session.handoffOffer && Date.now() - session.handoffOffer.at < 30 * 60_000 ? session.handoffOffer : null;
        session.handoffOffer = null; session.pending = null;
        sessions.save(db, sessionKey, session);
        inbox.addMessage(db, hub, conv, { role: "user", text: "I'd like to talk to a person" });
        const h = await inbox.handoff(db, hub, conv, { reason: offer?.reason || "user_asked", mailer, adminUrl: publicUrl || `${proto}://${req.headers.host}`, settings: st, summary: offer ? handoffSummary(offer) : null });
        if (h.email) background(h.email);
        const note = training.handoffNote(ctx.training, st);
        inbox.addMessage(db, hub, h.conversation, { role: "ai", text: note, authorName: st.assistantName });
        return send(res, 200, { reply: note, handoff: { ...inbox.visitorState(h.conversation), ...(h.token && { token: h.token }) } });
      }
      if (req.method === "POST" && url.pathname === "/copilot/reset") { sessions.delete(db, sessionKey); inbox.endSession(db, { sessionId, userId: ctx.user.id }); return send(res, 200, { ok: true }); }
      send(res, 404, { error: "Not found" });
    } catch (err) {
      if (!err.aiError && (!err.status || err.status >= 500)) console.error(err);
      // Widget visitors never see internal errors; admins still get the detail
      const visitor = new URL(req.url, "http://x").pathname.startsWith("/copilot/");
      // In production nobody sees internal error details (stack traces, SQL, file paths): only deliberate 4xx messages
      const internal = !err.status || err.status >= 500;
      const error = err.aiError ? err.message : visitor && internal && err.status !== 504 ? "Sorry, something went wrong on our side. Please try again in a moment."
        : isProd() && internal ? "Something went wrong on our side. Please try again." : err.message;
      if (res.headersSent) return res.end(JSON.stringify({ error }) + "\n");
      send(res, err.status || 500, { error });
    }
  };

  // Apply other instances' changes first; write this request's changes before the response ends
  // A database error here (timeout, lost connection) answers this request with 503; it must never reach the
  // process as an unhandled rejection (that would take every other request down with it)
  const handler = async (req, res) => {
    try { await store.pull(); }
    catch (e) {
      console.error("[store] pull failed at request start:", e.kind || e.code || "", e.message);
      if (!res.headersSent) send(res, 503, { error: "Sorry, something went wrong on our side. Please try again in a moment." });
      return;
    }
    const end = res.end.bind(res);
    res.end = (...args) => { store.flush().catch((e) => console.error("[store] flush failed", e)).finally(() => end(...args)); return res; };
    return handle(req, res);
  };
  const server = http.createServer(handler);
  // Open event streams would keep close() waiting forever: end them first
  const close = server.close.bind(server);
  server.close = (cb) => { stopScheduler(); hub.closeAll(); return close(cb); };
  return { server, handler, store, sessions, hub, listen: (p = port, host) => new Promise((r) => server.listen(p, host, () => r(server.address().port))) };
}

if (!process.env.VERCEL && process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  logAiConfig();
  const app = await createApp({ scheduler: true });
  const port = await app.listen();
  console.log(`Copilot running at http://localhost:${port}`);
}
