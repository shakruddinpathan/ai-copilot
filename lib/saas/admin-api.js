// Tenant admin API under /admin/api/*. Every handler after login works on store.tenant(session.tenantId).
import { createHash } from "node:crypto";
import { verifyUserToken, decodeJwt, issueTestToken, IdentityError, TEST_TTL_S } from "./identity-token.js";
import { buildManifest } from "../copilot/discovery.js";
import * as setup from "./onboarding.js";
import * as mcp from "./mcp.js";
import * as assistant from "./assistant.js";
import * as knowledge from "./knowledge.js";
import { checkQuestion, runTestQuestion } from "./knowledge-test.js";
import { personalDataIn, PERSONAL_LABELS } from "./personal-data.js";
import * as training from "./training.js";
import { capabilityList, workflowsOf } from "./mcp-learning.js";
import { AI_DEFAULTS, validateAiSettings, SettingsError } from "./ai-settings.js";
import { handleMessage } from "../copilot/agent.js";
import * as inbox from "./inbox.js";
import * as analytics from "./analytics.js";
import { background } from "./background.js";
import * as widget from "./widget.js";
import { createTenantAuditLog } from "../copilot/audit.js";
import { normalizeDomains } from "./domains.js";
import { hashPassword, verifyPassword, createSession, resolveSession, createApiKey, publicKey, readCookie, sessionCookie, SESSION_COOKIE } from "./auth.js";
import { requestReset, resetPassword } from "./password-reset.js";
import * as aiActions from "./ai-actions.js";
import { markMilestone, timingFor } from "./onboarding-timing.js";

export const DEFAULT_SETTINGS = { assistantName: "Copilot", welcomeMessage: "", brandColor: "#5b5bd6", apiBaseUrl: "", ...AI_DEFAULTS, ...widget.WIDGET_DEFAULTS };
const SETTING_KEYS = ["brandColor", "apiBaseUrl"];
// Owner only: every route that changes the company's API connection, or which actions and tools are on and for whom
const ACTION_ROUTES = new Set(["PATCH /onboarding/connection", "PUT /manifest", "PUT /onboarding/permissions", "PUT /onboarding/review", "PATCH /ai-actions", "POST /ai-actions/bulk"]);
function changesActions(route, body, db) {
  if (ACTION_ROUTES.has(route) || /^PATCH \/onboarding\/mcp\/[\w-]+\/tools\/[\w-]+$/.test(route) || /^POST \/onboarding\/mcp\/[\w-]+\/tools\/bulk$/.test(route)) return true;
  if (route === "PATCH /settings") return body?.apiBaseUrl !== undefined && String(body.apiBaseUrl) !== getSettings(db).apiBaseUrl;
  // What the copilot may do, and who may use a tool. The route decodes the id, so it is decoded here too
  const answer = route.match(/^PUT \/training\/answers\/([^/]+)$/)?.[1];
  if (!answer) return false;
  try { return /^(actions$|tool:)/.test(decodeURIComponent(answer)); } catch { return true; }
}
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_EMAIL = 254, MAX_PASSWORD = 200;
const cleanEmail = (v) => (typeof v === "string" ? v.trim().toLowerCase().slice(0, MAX_EMAIL + 1) : "");
// Password rules for new passwords (signup, teammates, reset); null when fine
const passwordProblem = (p) => (typeof p !== "string" || p.length < 8 ? "Password must be at least 8 characters" : p.length > MAX_PASSWORD ? `Password must be at most ${MAX_PASSWORD} characters` : null);
// Login, signup and password reset: limited per IP and per email, separately for each action
const AUTH_ROUTES = { "POST /login": "login", "POST /signup": "signup", "POST /password/forgot": "forgot", "POST /password/reset": "reset" };

export const emptyManifest = (name) => ({ app: { name }, auth: { detected: false, roles: {}, permissionFields: [] }, entities: {} });
export const getSettings = (db) => ({ ...DEFAULT_SETTINGS, ...(db.get("settings") || {}), allowedDomains: setup.allowedDomains(db), id: undefined, tenantId: undefined, createdAt: undefined, identitySecret: undefined });
export const getRawManifest = (db) => db.get("manifests")?.manifest || emptyManifest(db.info().name);
// The manifest the copilot uses: discovered manifest + the admin's setup-wizard edits
export const getManifest = (db) => setup.applyOverrides(getRawManifest(db), setup.getState(db));

const slugify = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "company";

export function signupTenant(store, { company, name, email, password }, { apiKey, slug: fixedSlug } = {}) {
  let slug = fixedSlug || slugify(company), n = 1;
  while (store.findTenantBySlug(slug)) slug = `${slugify(company)}-${++n}`;
  const t = store.createTenant({ name: company, slug });
  const db = store.tenant(t.id);
  const admin = db.insert("admins", { email, name: name || email, role: "owner", passwordHash: hashPassword(password) });
  db.insert("settings", { ...DEFAULT_SETTINGS, assistantName: `${company} Copilot` });
  db.insert("manifests", { manifest: emptyManifest(company) });
  const key = createApiKey(db, "Default widget key", apiKey);
  return { tenant: t, admin, db, key };
}

const ok = (body, status = 200, headers) => ({ status, body, headers });
const fail = (status, error) => ({ status, body: { error } });
const me = (db, adminId) => {
  const a = db.get("admins", { id: adminId });
  return { admin: a && { id: a.id, name: a.name, email: a.email, role: a.role }, tenant: db.info() };
};

// Fields whose values must never reach the audit log
const SECRET_FIELD = /pass|secret|token|key|credential|spec|contentBase64|serverUrl|headers/i;
const auditFields = (body) => Object.keys(body || {}).filter((k) => typeof k === "string").map((k) => (SECRET_FIELD.test(k) ? `${k} (redacted)` : k));
const safeValues = (body) => Object.fromEntries(Object.entries(body || {}).filter(([k, v]) => !SECRET_FIELD.test(k) && v !== null && typeof v !== "object").map(([k, v]) => [k, String(v).slice(0, 200)]));

// Rate limits, then the route; every change (non-GET), login and logout is written to the tenant's audit log
export async function handleAdminApi(store, req, pathname, body, { model, intentModel = null, limit, ip = "unknown", hub, sql, mailer, baseUrl } = {}) {
  if (!pathname.startsWith("/admin/api/")) return null;
  const route = `${req.method} ${pathname.slice("/admin/api".length)}`;
  if (limit) {
    const checks = [["adminPerIp", `admin:${ip}`]], action = AUTH_ROUTES[route];
    if (action) {
      checks.push(["authPerIp", `${action}:ip:${ip}`]);
      if (cleanEmail(body.email)) checks.push(["authPerEmail", `${action}:email:${cleanEmail(body.email)}`]);
    }
    const r = await limit(checks);
    if (!r.ok) return { status: 429, body: { error: action ? "Too many attempts. Please wait a few minutes and try again." : "Too many requests. Please try again later." }, headers: { "Retry-After": String(r.retryAfter) } };
  }
  const meta = {};
  const res = await routeAdminApi(store, req, pathname, body, { model, intentModel, limit, hub, sql, mailer, baseUrl }, meta, route);
  if (meta.db && (req.method !== "GET")) {
    const id = pathname.match(/\/(?:api-keys|knowledge\/sources|onboarding\/mcp)\/([\w-]+)(?:\/sync|\/flagged|\/test|\/oauth|\/ping|\/crawl|\/discover|\/recheck|\/features|\/tools\/bulk|\/tools\/[\w-]+(?:\/try)?)?$/)?.[1];
    meta.db.insert("auditLog", {
      time: new Date().toISOString(), kind: "setup", action: route, actor: meta.adminId || null, actorEmail: meta.email || null, ip,
      status: res.status < 400 ? "success" : "failed", httpStatus: res.status, fields: auditFields(body),
      ...(route.startsWith("PATCH /settings") || route === "PATCH /onboarding/company" ? { changes: safeValues(body) } : {}),
      ...(Array.isArray(body.allowedDomains) || typeof body.allowedDomains === "string" ? { allowedDomains: body.allowedDomains } : {}),
      ...(id ? { target: id } : {}), ...(res.status < 400 && res.body?.id ? { target: res.body.id } : {}),
    });
  }
  return res;
}

async function routeAdminApi(store, req, pathname, body, { model, intentModel, limit, hub, sql, mailer, baseUrl }, meta, route) {
  // CSRF: the session cookie is SameSite=Strict and every write must be JSON
  if (req.method !== "GET" && !String(req.headers["content-type"] || "").includes("application/json")) return fail(415, "Use application/json");

  if (route === "POST /signup") {
    const email = cleanEmail(body.email), company = typeof body.company === "string" ? body.company.trim() : "";
    if (!company) return fail(422, "Company name is required");
    if (company.length > 120) return fail(422, "Company name must be at most 120 characters");
    if (email.length > MAX_EMAIL || !EMAIL.test(email)) return fail(422, "A valid email is required");
    const bad = passwordProblem(body.password);
    if (bad) return fail(422, bad);
    if (store.findAdminByEmail(email)) return fail(409, "An account with this email already exists");
    const { db, admin, key } = signupTenant(store, { company, name: String(body.name || "").trim().slice(0, 80), email, password: body.password });
    const token = createSession(db, admin.id);
    Object.assign(meta, { db, adminId: admin.id, email });
    return ok({ ...me(db, admin.id), apiKey: key.key }, 201, { "Set-Cookie": sessionCookie(token) });
  }
  if (route === "POST /login") {
    const admin = store.findAdminByEmail(cleanEmail(body.email));
    if (admin) Object.assign(meta, { db: store.tenant(admin.tenantId), adminId: admin.id, email: admin.email });
    const password = typeof body.password === "string" && body.password.length <= MAX_PASSWORD ? body.password : "";
    if (!admin || !password || !verifyPassword(password, admin.passwordHash)) return fail(401, "Wrong email or password");
    const db = store.tenant(admin.tenantId);
    return ok(me(db, admin.id), 200, { "Set-Cookie": sessionCookie(createSession(db, admin.id)) });
  }

  // ---- Password reset (same answer whether or not the account exists) ----
  if (route === "POST /password/forgot") {
    const email = cleanEmail(body.email);
    if (email.length > MAX_EMAIL || !EMAIL.test(email)) return fail(422, "A valid email is required");
    if (!sql) return fail(503, "Password reset is not available right now");
    await requestReset({ sql, store, email, baseUrl, mailer });
    return ok({ ok: true, message: "If an account exists for that email, we've sent a link to reset the password. It expires in 30 minutes." });
  }
  if (route === "POST /password/reset") {
    const bad = passwordProblem(body.password);
    if (bad) return fail(422, bad);
    if (!sql) return fail(503, "Password reset is not available right now");
    const r = await resetPassword({ sql, store, token: body.token, password: body.password });
    if (!r) return fail(400, "This reset link is invalid or has expired. Please request a new one.");
    Object.assign(meta, { db: r.db, adminId: r.admin.id, email: r.admin.email });
    return ok({ ok: true });
  }

  // ---- Everything below requires a tenant session ----
  const session = resolveSession(store, readCookie(req.headers.cookie, SESSION_COOKIE));
  if (!session) return fail(401, "Not logged in");
  const db = store.tenant(session.tenantId);
  Object.assign(meta, { db, adminId: session.adminId, email: db.get("admins", { id: session.adminId })?.email });
  const m = pathname.match(/^\/admin\/api\/api-keys\/([\w-]+)$/);

  if (route === "POST /logout") { db.remove("adminSessions", { tokenHash: session.tokenHash }); return ok({ ok: true }, 200, { "Set-Cookie": sessionCookie("", 0) }); }
  if (route === "GET /me") return ok(me(db, session.adminId));

  // ---- Team (teammates can log in, be assigned conversations and get handoff emails) ----
  const self = db.get("admins", { id: session.adminId });
  if (self?.role !== "owner" && changesActions(route, body, db)) return fail(403, "Only the account owner can change the API connection or which actions are on");
  if (route === "GET /team") return ok(db.all("admins").map(({ id, name, email, role }) => ({ id, name, email, role })));
  if (route === "POST /team") {
    if (self.role !== "owner") return fail(403, "Only the account owner can add teammates");
    const email = cleanEmail(body.email);
    if (email.length > MAX_EMAIL || !EMAIL.test(email)) return fail(422, "A valid email is required");
    const bad = passwordProblem(body.password);
    if (bad) return fail(422, bad);
    if (store.findAdminByEmail(email)) return fail(409, "An account with this email already exists");
    const a = db.insert("admins", { email, name: String(body.name || "").trim().slice(0, 80) || email, role: "agent", passwordHash: hashPassword(body.password) });
    return ok({ id: a.id, name: a.name, email: a.email, role: a.role }, 201);
  }

  // ---- Inbox ----
  const ib = pathname.match(/^\/admin\/api\/inbox\/([\w-]+)(?:\/(reply|note))?$/);
  if (route === "GET /inbox" || ib) {
    try {
      const q = new URL(req.url, "http://x").searchParams;
      if (route === "GET /inbox") return ok(inbox.list(db, { status: q.get("status") || "all", assignee: q.get("assignee") === "me" ? session.adminId : q.get("assignee") || undefined, q: q.get("q") }));
      if (req.method === "GET" && !ib[2]) return ok(inbox.detail(db, hub, ib[1]));
      if (req.method === "POST" && ib[2] === "reply") return ok(inbox.reply(db, hub, ib[1], self, body.text), 201);
      if (req.method === "POST" && ib[2] === "note") return ok(inbox.note(db, hub, ib[1], self, body.text), 201);
      if (req.method === "PATCH" && !ib[2]) return ok(inbox.update(db, hub, ib[1], self, body));
    } catch (err) {
      if (err instanceof inbox.InboxError) return fail(err.status, err.message);
      throw err;
    }
  }

  if (route === "GET /settings") return ok(getSettings(db));
  if (route === "PATCH /settings") {
    const patch = {};
    for (const k of SETTING_KEYS) if (body[k] !== undefined) patch[k] = String(body[k]).slice(0, 2000);
    try { Object.assign(patch, validateAiSettings(body), widget.validateWidgetSettings(body, Object.keys(getManifest(db).auth?.roles || {}))); }
    catch (e) { if (e instanceof SettingsError || e instanceof widget.WidgetError) return fail(e.status || 422, e.message); throw e; }
    if (patch.brandColor && !/^#[0-9a-f]{6}$/i.test(patch.brandColor)) return fail(422, "brandColor must be a hex color like #5b5bd6");
    if (patch.apiBaseUrl && !/^https?:\/\/[^\s]+$/i.test(patch.apiBaseUrl)) return fail(422, "apiBaseUrl must be an http(s) URL");
    if (body.allowedDomains !== undefined) {
      const { domains, error } = normalizeDomains(body.allowedDomains);
      if (error) return fail(422, error);
      patch.allowedDomains = domains;
    }
    db.upsert("settings", {}, patch);
    return ok(getSettings(db));
  }

  // Live preview: one chat turn with the unsaved draft settings (answers from knowledge; no API calls are made)
  if (route === "POST /ai-settings/preview") {
    let draft;
    try { draft = { ...getSettings(db), ...validateAiSettings(body.settings || {}) }; } catch (e) { if (e instanceof SettingsError) return fail(422, e.message); throw e; }
    const history = (Array.isArray(body.history) ? body.history : []).slice(-12)
      .filter((m) => (m?.role === "user" || m?.role === "assistant") && typeof m.content === "string").map((m) => ({ role: m.role, content: m.content.slice(0, 2000) }));
    const message = String(body.message || "").slice(0, 2000);
    if (!message.trim()) return fail(422, "Type a message to preview");
    const trained = training.trainingFor(db);
    const ctx = { tenant: db.info(), db, manifest: aiActions.applyAiActions(training.restrictManifest(getManifest(db), trained), db, null, { ignoreRoles: true }), training: trained, settings: draft, user: { id: `preview:${session.adminId}`, name: "Preview user", permissions: ["*"], authenticated: true },
      http: async () => ({ ok: false, status: 503, data: { error: "Actions are not run in the preview." } }), audit: createTenantAuditLog(db, { channel: "preview", actor: session.adminId }), model, cache: new Map(), knowledge: knowledge.knowledgeFor(db) };
    const r = await handleMessage({ session: { history, pending: null }, message, ctx });
    return ok({ reply: r.reply, sources: r.sources || [], declined: r.declined || null });
  }

  // ---- Widget identity (signed end-user tokens) ----
  if (route === "GET /widget/identity") {
    const st = db.get("settings") || {};
    const secret = widget.hasIdentitySecret(db) ? widget.identitySecret(db) : null;
    return ok({ configured: !!secret, masked: secret ? `${secret.slice(0, 4)}${"•".repeat(16)}${secret.slice(-4)}` : null, createdAt: st.identitySecretAt || null, companyId: db.tenantId,
      enforced: !!st.identityEnforced, defaultRole: st.identityDefaultRole || "", roles: Object.keys(getManifest(db).auth?.roles || {}) });
  }
  if (route === "POST /widget/identity/secret") {
    // Create (first time) or rotate. Owner only. The secret is returned once, here, and never again (GET shows it masked).
    if (db.get("admins", { id: session.adminId })?.role !== "owner") return fail(403, "Only the account owner can create or rotate the widget secret");
    if (widget.hasIdentitySecret(db) && !body.rotate) return fail(409, "The widget secret already exists. Rotate it to get a new one (the old one stops working).");
    return ok({ secret: widget.rotateIdentitySecret(db), rotated: !!body.rotate });
  }
  if (route === "POST /widget/identity/verify") {
    // "Verify my token": the same checks as the widget, with the reason when it fails
    try {
      const u = verifyUserToken(db, String(body.token || ""), getManifest(db).auth?.roles || {});
      const { payload } = decodeJwt(body.token);
      markMilestone(db, "identityAt");
      return ok({ valid: true, user: { id: u.id, name: u.name, email: u.email, role: u.role || null, permissions: u.permissions, test: !!u.isTest }, expiresAt: new Date(payload.exp * 1000).toISOString() });
    } catch (e) {
      if (e instanceof IdentityError) return ok({ valid: false, error: e.message, code: e.code });
      throw e;
    }
  }

  // ---- Test page: a short-lived signed identity for this admin ("Test as" role in a company) ----
  if (route === "GET /test-identity") {
    // An admin belongs to one company; the list keeps the page ready for admins of several
    const roles = Object.keys(getManifest(db).auth?.roles || {});
    return ok({ companies: [{ id: db.tenantId, name: db.info().name, roles }], admin: { name: me(db, session.adminId).admin?.name, email: me(db, session.adminId).admin?.email } });
  }
  if (route === "POST /test-identity") {
    if (String(body.companyId || db.tenantId) !== db.tenantId) return fail(403, "You can only test companies you are an admin of.");
    const roles = Object.keys(getManifest(db).auth?.roles || {});
    const role = String(body.role || "").trim();
    if (role && !roles.includes(role)) return fail(422, `Unknown role "${role.slice(0, 40)}". Roles: ${roles.join(", ") || "none yet (set them up in Setup → Users and roles)"}.`);
    const userName = String(body.userName || "").trim().slice(0, 120), userEmail = String(body.userEmail || "").trim().slice(0, 200);
    const token = issueTestToken({ tenantId: db.tenantId, role: role || null, userName: userName || null, userEmail: userEmail || null, adminId: session.adminId });
    return ok({ userToken: token, company: { id: db.tenantId, name: db.info().name }, role: role || null, expiresIn: TEST_TTL_S });
  }

  // Creating or revoking a site key puts the copilot on a website or takes it off: owner only (going live too, below)
  if (self?.role !== "owner" && (route === "POST /api-keys" || (req.method === "DELETE" && m))) return fail(403, "Only the account owner can create or revoke site keys");
  if (route === "GET /api-keys") return ok(db.all("apiKeys").map(publicKey));
  if (route === "POST /api-keys") { const { key, row } = createApiKey(db, String(body.name || "Widget key").slice(0, 80)); return ok({ ...row, key }, 201); }
  if (req.method === "DELETE" && m) {
    const [k] = db.update("apiKeys", { id: m[1] }, { revokedAt: new Date().toISOString() });
    return k ? ok({ revoked: true, id: k.id }) : fail(404, "Key not found");
  }

  if (route === "GET /manifest") return ok(getManifest(db));
  if (route === "PUT /manifest") {
    // Build the tenant's capability manifest from an uploaded OpenAPI spec (JSON)
    const text = typeof body.spec === "string" ? body.spec : JSON.stringify(body.spec || {});
    const manifest = await buildManifest("openapi", { contents: [{ file: "openapi.json", text }], hash: createHash("sha1").update(text).digest("hex") });
    if (!Object.keys(manifest.entities).length) return fail(422, "No entities found in that OpenAPI spec");
    db.upsert("manifests", {}, { manifest });
    return ok({ ok: true, entities: Object.keys(manifest.entities) });
  }

  // ---- Setup wizard ----
  if (route.includes(" /onboarding")) {
    try {
      const raw = getRawManifest(db);
      if (route === "GET /onboarding") return ok({ ...setup.publicState(db, raw), manifest: raw, effective: getManifest(db), training: training.readiness(db, raw) });
      if (route === "GET /onboarding/timing") return ok(timingFor(db));
      if (route === "PATCH /onboarding/company") return ok(setup.saveCompany(db, body));
      if (route === "PATCH /onboarding/connection") return ok(setup.saveConnection(db, body));
      if (route === "POST /onboarding/discover") return ok(await assistant.track(db, "discover", () => setup.discover(db)));
      if (route === "POST /onboarding/test") return ok(await assistant.track(db, "test", () => setup.runTests(db, raw)));
      if (route === "PUT /onboarding/review") return ok(setup.saveReview(db, raw, body));
      if (route === "PUT /onboarding/permissions") return ok(setup.savePermissions(db, raw, body));
      if (route === "POST /onboarding/permissions/check") return ok({ user: await setup.checkCurrentUser(db, getManifest(db)) });
      if (route === "POST /onboarding/playground") return ok(await setup.playground(db, getManifest(db), session.adminId, body, model, { publicUrl: baseUrl }));
      // MCP servers: list / add / edit / remove / test (secrets are never returned). Connecting (OAuth sign-in too),
      // editing (feature picker too) and deleting are for the owner; agents view, sync and test
      const mcpChange = route === "POST /onboarding/mcp" || (/^\/admin\/api\/onboarding\/mcp\/[\w-]+$/.test(pathname) && ["PATCH", "PUT", "DELETE"].includes(req.method))
        || (req.method === "POST" && /^\/admin\/api\/onboarding\/mcp\/[\w-]+\/(oauth|features)$/.test(pathname));
      if (mcpChange && self?.role !== "owner") return fail(403, "Only the account owner can connect, edit or delete MCP servers");
      if (route === "GET /onboarding/mcp") return ok(mcp.listConnections(db));
      if (route === "POST /onboarding/mcp") return ok(await mcp.createConnection(db, body), 201);
      if (route === "POST /onboarding/mcp/done") return ok(setup.finishMcpStep(db));
      if (route === "POST /onboarding/actions/done") return ok(setup.finishActionsStep(db));
      if (route === "GET /onboarding/mcp/health") return ok(mcp.connectionHealth(db));
      // Large servers: choose features to import (stage 2), bulk review of one tool group
      const mb = pathname.match(/^\/admin\/api\/onboarding\/mcp\/([\w-]+)\/(features|tools\/bulk)$/);
      if (mb && req.method === "POST" && mb[2] === "features") return ok(await mcp.importFeatures(db, mb[1], body, { publicUrl: baseUrl, model }));
      if (mb && req.method === "POST" && mb[2] === "tools/bulk") return ok(mcp.bulkTools(db, mb[1], body));
      const mt = pathname.match(/^\/admin\/api\/onboarding\/mcp\/([\w-]+)\/tools\/([\w-]+)(\/try)?$/);
      if (mt && req.method === "PATCH" && !mt[3]) return ok(mcp.updateTool(db, mt[1], mt[2], body));
      if (mt && req.method === "GET" && !mt[3]) return ok(mcp.toolDetail(db, mt[1], mt[2]));
      if (mt && req.method === "POST" && mt[3]) return ok(await mcp.tryTool(db, mt[1], mt[2], body, { actor: { adminId: session.adminId, email: meta.email, owner: self?.role === "owner" }, publicUrl: baseUrl }));
      const mc = pathname.match(/^\/admin\/api\/onboarding\/mcp\/([\w-]+)(\/test|\/oauth|\/ping|\/crawl|\/discover|\/recheck)?$/);
      if (mc && req.method === "GET" && mc[2] === "/crawl") return ok(mcp.crawlStatus(db, mc[1]));
      if (mc && req.method === "POST" && mc[2] === "/ping") return ok(await mcp.pingConnection(db, mc[1], { publicUrl: baseUrl }));
      if (mc && req.method === "POST" && mc[2] === "/recheck") return ok(await mcp.recheckConnection(db, mc[1], { publicUrl: baseUrl }));
      if (mc && req.method === "POST" && mc[2] === "/discover") return ok(await mcp.rediscover(db, mc[1], { publicUrl: baseUrl, model }));
      if (mc && req.method === "POST" && mc[2] === "/test") return ok(await mcp.testConnection(db, mc[1], { publicUrl: baseUrl, model }));
      if (mc && req.method === "POST" && mc[2] === "/oauth") return ok(await mcp.startOAuth(db, mc[1], { reconnect: body.reconnect === true, publicUrl: baseUrl, model }));
      if (mc && req.method === "PATCH" && !mc[2]) return ok(await mcp.updateConnection(db, mc[1], body));
      if (mc && req.method === "DELETE" && !mc[2]) return ok(mcp.deleteConnection(db, mc[1]));
      const health = () => { const list = assistant.checklist(db, getRawManifest(db)); return { checklist: list, ...assistant.summary(list) }; };
      if (route === "GET /onboarding/assistant") return ok(health());
      if (route === "POST /onboarding/assistant") return ok({ ...(await assistant.chat(db, assistant.checklist(db, raw), body.message, model)), ...health() });
      if (route === "POST /onboarding/assistant/retry") {
        if (!assistant.RETRY.has(body.step)) return fail(422, "This step has no automatic check. Open it in the wizard instead.");
        try { await assistant.retry(db, getRawManifest(db), getManifest(db), String(body.step || "")); } catch (e) { if (!(e instanceof setup.SetupError) && !e.status && !/HTTP|fetch|Timed out/i.test(e.message)) throw e; }
        return ok(health());
      }
      if (route === "POST /onboarding/assistant/describe") { assistant.describeField(db, raw, body); return ok(health()); }
      if (route === "POST /onboarding/go-live") {
        if (self?.role !== "owner") return fail(403, "Only the account owner can go live");
        // The copilot must finish Company Training before it can go live
        const ready = training.readiness(db, raw);
        if (!ready.ready) return fail(422, `Finish Company Training first: ${ready.missing.join(", ")}.`);
        const proto = String(req.headers["x-forwarded-proto"] || "http").split(",")[0];
        return ok(setup.goLive(db, getManifest(db), `${proto}://${req.headers.host}`, body), 201);
      }
    } catch (err) {
      if (err instanceof setup.SetupError || err instanceof mcp.McpError) return fail(err.status, err.message);
      throw err;
    }
  }

  // ---- Company Training: scan → profile → interview → readiness ----
  // ---- AI Actions: everything the copilot can do (API + MCP), per-action switches, all changes audited ----
  if (route.includes(" /ai-actions")) {
    const actor = { adminId: session.adminId, email: meta.email };
    try {
      const view = () => aiActions.listActions(db, getManifest(db), training.trainingFor(db));
      if (route === "GET /ai-actions") return ok(view());
      if (route === "GET /ai-actions/history") return ok(aiActions.history(db));
      if (route === "PATCH /ai-actions") { const r = aiActions.updateActions(db, getManifest(db), body.ids, body, actor); return ok({ ...view(), changed: r.changed }); }
      if (route === "POST /ai-actions/bulk") { const r = aiActions.bulk(db, getManifest(db), body.op, actor, { module: body.module }); return ok({ ...view(), changed: r.changed }); }
    } catch (err) {
      if (err instanceof aiActions.AiActionError) return fail(err.status, err.message);
      throw err;
    }
  }

  if (route.includes(" /training")) {
    try {
      const view = () => ok(training.state(db, getRawManifest(db)));
      if (route === "GET /training") return view();
      if (route === "POST /training/analyze") { await training.analyze(db, { model, canAddSources: self?.role === "owner", manifest: () => getManifest(db), syncMcp: (id) => mcp.testConnection(db, id, { publicUrl: baseUrl, model }) }); return view(); }
      if (route === "GET /training/capabilities") return ok({ capabilities: capabilityList(db, getRawManifest(db)), workflows: workflowsOf(db) });
      if (route === "PATCH /training/profile") { training.editProfile(db, body); return view(); }
      if (route === "POST /training/profile/confirm") { training.confirmProfile(db); return view(); }
      const qa = pathname.match(/^\/admin\/api\/training\/answers\/([^/]+)$/);
      if (qa && req.method === "PUT") { training.saveAnswer(db, getRawManifest(db), decodeURIComponent(qa[1]), body); return view(); }
    } catch (err) {
      if (err instanceof training.TrainingError || err instanceof setup.SetupError || err instanceof knowledge.KnowledgeError) return fail(err.status, err.message);
      throw err;
    }
  }

  // ---- Knowledge ----
  if (route.includes(" /knowledge")) {
    // Adding, editing and deleting sources is for the owner: their text reaches every customer. Agents view and re-sync
    const changes = route === "POST /knowledge/sources" || (["PATCH", "PUT", "DELETE"].includes(req.method) && pathname.startsWith("/admin/api/knowledge/sources/"));
    if (changes && self?.role !== "owner") return fail(403, "Only the account owner can add, edit or delete knowledge sources");
    try {
      const k = pathname.match(/^\/admin\/api\/knowledge\/sources\/([\w-]+)(\/sync|\/flagged)?$/);
      // The page polls this while sources index: unfinished, re-index and due retries continue in the background
      // (one worker per source via the DB lease; never triggered by chat)
      if (route === "GET /knowledge") { for (const job of knowledge.resumeDue(db)) background(job); return ok(knowledge.overview(db)); }
      if (route === "POST /knowledge/sources") {
        const s = knowledge.createSource(db, body);
        const run = background(knowledge.syncSource(db, s.id, { untilDone: !!body.wait }));
        if (body.wait) await run;
        return ok(knowledge.adminSource(knowledge.listSources(db).find((x) => x.id === s.id)), 201);
      }
      if (route === "POST /knowledge/search") return ok({ hits: (await knowledge.search(db, body.query)).map(({ text, ...h }) => ({ ...h, text: text.slice(0, 400) })) });
      // Ask a test question: the hits, scores and answer a visitor would get. Owner only, capped per company (model calls)
      if (route === "POST /knowledge/test") {
        if (self?.role !== "owner") return fail(403, "Only the account owner can run test questions");
        const question = checkQuestion(body.question);
        for (const name of ["testQuestionPerHour", "testQuestionPerDay"]) {
          const rl = await limit([[name, db.tenantId]]);
          if (!rl.ok) return { ...fail(429, `You've used this ${name === "testQuestionPerDay" ? "day" : "hour"}'s test questions. Please try again later.`), headers: { "Retry-After": String(rl.retryAfter) } };
        }
        return ok(await runTestQuestion(db, question, { model, intentModel, settings: getSettings(db), training: training.trainingFor(db), appName: getManifest(db).app?.name }));
      }
      if (k && req.method === "POST" && k[2] === "/sync") {
        if (!db.get("knowledgeSources", { id: k[1] })) return fail(404, "Source not found");
        // The admin's Re-sync: also the way out of "failed" after the automatic retries
        const run = background(knowledge.syncSource(db, k[1], { manual: true, untilDone: !!body.wait }));
        return ok(knowledge.adminSource(body.wait ? await run : knowledge.listSources(db).find((x) => x.id === k[1])));
      }
      if (k && req.method === "PATCH" && !k[2]) {
        const s = knowledge.updateSource(db, k[1], body);
        if (s.status === "pending") { const run = background(knowledge.syncSource(db, s.id, { manual: true, untilDone: !!body.wait })); if (body.wait) return ok(knowledge.adminSource(await run)); }
        return ok(knowledge.adminSource(s));
      }
      // A flagged page the admin checked: { key, ok } (ok = false positive, kept from the next sync on)
      if (k && req.method === "POST" && k[2] === "/flagged") {
        const me = db.get("admins", { id: session.adminId });
        if (me?.role !== "owner") return fail(403, "Only the account owner can mark a flagged page as OK");
        return ok(knowledge.adminSource(knowledge.markPageOk(db, k[1], String(body.key || ""), body.ok !== false, { adminId: me.id, email: me.email })));
      }
      if (k && req.method === "DELETE" && !k[2]) return ok(await knowledge.deleteSource(db, k[1]));
    } catch (err) {
      if (err instanceof knowledge.KnowledgeError || err instanceof setup.SetupError) return fail(err.status, err.message);
      throw err;
    }
  }

  if (route === "GET /analytics") {
    const q = new URL(req.url, "http://x").searchParams;
    try { return ok(analytics.compute(db, { from: q.get("from") || undefined, to: q.get("to") || undefined })); }
    catch (e) { if (e instanceof analytics.AnalyticsError) return fail(e.status, e.message); throw e; }
  }
  // "Add answer" on an unanswered question: { key (the row), question (as edited), answer } → a Q&A linked to the row.
  // Owner only. Q&A text can be shown to any customer, so likely personal data needs acknowledgePersonalData
  if (route === "POST /analytics/answers") {
    if (self?.role !== "owner") return fail(403, "Only the account owner can add an answer");
    const question = String(body.question ?? "").trim(), answer = String(body.answer ?? "").trim();
    if (!/^[a-f0-9]{64}$/.test(String(body.key || ""))) return fail(422, "Choose the question to answer from the unanswered list.");
    const personalData = { question: personalDataIn(question), answer: personalDataIn(answer) };
    const found = [...new Set([...personalData.question, ...personalData.answer])];
    if (question && answer && found.length && body.acknowledgePersonalData !== true)
      return { status: 409, body: { error: `This looks like it contains ${found.map((x) => PERSONAL_LABELS[x]).join(" and ")}. Q&A text can be shown to other customers.`, personalData } };
    try {
      const s = knowledge.createSource(db, { type: "qa", question, answer }, { answersKey: body.key });
      const run = background(knowledge.syncSource(db, s.id, { untilDone: !!body.wait }));
      if (body.wait) await run;
      return ok(knowledge.adminSource(knowledge.listSources(db).find((x) => x.id === s.id)), 201);
    } catch (e) { if (e instanceof knowledge.KnowledgeError) return fail(e.status, e.message); throw e; }
  }
  if (route === "GET /chat-logs") return ok(db.all("chatLogs").slice(-500));
  if (route === "GET /audit") return ok(db.all("auditLog").slice(-200));

  return fail(404, "Not found");
}
