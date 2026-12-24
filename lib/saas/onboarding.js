// Setup wizard backend: company basics, API connection, discovery, read-only connection tests,
// review/permission overrides, a live playground and go-live (embed snippet).
// Everything is per tenant (db = store.tenant(id)). Overrides are stored separately from the
// discovered manifest so re-running discovery keeps the admin's edits.
import { createHash } from "node:crypto";
import { buildManifest, parseSpec, SpecError } from "../copilot/discovery.js";
import { endpointsToOpenApi, isPostman, postmanToOpenApi, SpecImportError } from "../copilot/spec-import.js";
import { createHttp, fillPath, errorText } from "../copilot/records.js";
import { getCurrentUser } from "../copilot/permissions.js";
import { handleMessage } from "../copilot/agent.js";
import { knowledgeFor } from "./knowledge.js";
import { createTenantAuditLog } from "../copilot/audit.js";
import { createApiKey } from "./auth.js";
import { encrypt, decrypt, isEncrypted } from "./secrets.js";
import { normalizeDomains } from "./domains.js";
import { trainingFor, restrictManifest } from "./training.js";
import { markMilestone, timingFor } from "./onboarding-timing.js";
import { createMcpRuntime } from "../copilot/mcp-runtime.js";
import { createMcpService } from "../mcp/service.js";
import { effectiveRisk } from "../mcp/catalog.js";
import { hasIdentitySecret } from "./widget.js";

export const STEPS = ["company", "connect", "mcp", "discover", "test", "review", "actions", "permissions", "playground", "live"];
// The wizard's step titles (web/src/pages/setup/wizard.jsx shows the same ones). Messages name steps by title, never by number.
export const STEP_TITLES = { company: "Company basics", connect: "Connect API", mcp: "Connect MCP server", discover: "Auto-discovery", test: "Connection tests", review: "Review", actions: "Approve actions", permissions: "Users and roles", playground: "Test playground", live: "Go live" };
export function stepRef(id) {
  if (!STEP_TITLES[id]) throw new Error(`Unknown step ${id}`);
  return `the “${STEP_TITLES[id]}” step`;
}
export const AUTH_TYPES = ["none", "apiKey", "bearer", "oauth", "basic"];
const SECRET_KEYS = ["apiKey", "token", "accessToken", "clientSecret", "password"];
const CRED_KEYS = { none: [], apiKey: ["headerName", "apiKey"], bearer: ["token"], oauth: ["tokenUrl", "clientId", "clientSecret", "scope", "accessToken"], basic: ["username", "password"] };
const SPEC_PATHS = ["/openapi.json", "/swagger.json", "/v3/api-docs", "/api-docs", "/openapi.yaml", "/swagger/v1/swagger.json", "/api/openapi.json"];
const TIMEOUT_MS = 10_000;
const MAX_SPEC = 2 * 1024 * 1024;

export class SetupError extends Error { constructor(status, message) { super(message); this.status = status; } }
const bad = (msg, status = 422) => { throw new SetupError(status, msg); };

// ---- State ----
export const getState = (db) => db.get("onboarding") || {};
const save = (db, patch) => db.upsert("onboarding", {}, patch);
const str = (v, max = 500) => String(v ?? "").trim().slice(0, max);

// The company's data sources: an API (connected + discovered) and/or MCP servers (connected, with tools)
export const mcpReady = (db) => db.all("mcpConnections").filter((c) => c.status === "connected" && db.all("mcpTools", { connectionId: c.id }).some((t) => !t.internal));
export function sourcesOf(db, manifest) {
  const api = !!(getState(db).connection?.baseUrl && Object.keys(manifest.entities || {}).length);
  return { api, mcp: mcpReady(db).length > 0, any: api || mcpReady(db).length > 0 };
}

const PRIVATE_HOST = /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|0\.0\.0\.0|\[?::1\]?$|\[?f[cd])/i;
export function checkUrl(raw, label) {
  let u;
  try { u = new URL(raw); } catch { bad(`${label} must be a full http(s) URL`); }
  if (!/^https?:$/.test(u.protocol)) bad(`${label} must be a full http(s) URL`);
  // Hostname-level SSRF guard in production; local/private hosts are allowed in development
  if (process.env.NODE_ENV === "production" && PRIVATE_HOST.test(u.hostname)) bad(`${label} must be a public address`);
  return u.toString().replace(/\/+$/, "");
}

const mask = (v) => (v ? `••••${String(v).slice(-4)}` : "");
// What the admin UI may see: secrets are never sent back, only a masked hint
export function publicState(db, manifest) {
  const s = getState(db);
  const conn = s.connection || {};
  const creds = Object.fromEntries(Object.entries(conn.credentials || {}).map(([k, v]) => [k, SECRET_KEYS.includes(k) ? mask(decrypt(v)) : v]));
  return {
    company: s.company || {},
    connection: { baseUrl: conn.baseUrl || "", specUrl: conn.specUrl || "", specName: conn.specName || "", hasSpecFile: !!conn.specText, endpointsText: conn.endpointsText || "", authType: conn.authType || "none", credentials: creds },
    discovery: s.discovery || null,
    tests: s.tests || null,
    review: s.review || { entities: {} },
    permissions: s.permissions || null,
    // How end users are identified: a signed token (widget secret) and/or the host's /me. Neither = anonymous only.
    identity: { secret: hasIdentitySecret(db), mode: s.permissions?.mode || null },
    playgroundUsed: !!s.playgroundAt,
    live: s.live || null,
    allowedDomains: allowedDomains(db),
    // Sign-up → first go-live, in minutes (admin only, never sent to the widget)
    setupMinutes: timingFor(db).minutesToLive,
    // MCP servers are optional: done once one is connected, or the admin moved on without one
    sources: sourcesOf(db, manifest),
    steps: { ...stepStatus(db, s, manifest), mcp: db.all("mcpConnections").some((c) => c.status === "connected") || !!s.mcpDoneAt },
  };
}

function stepStatus(db, s, manifest) {
  const results = s.tests?.results || [];
  const src = sourcesOf(db, manifest);
  return {
    company: !!(s.company?.companyName && s.company?.productName),
    // Any source counts: an API, or a connected MCP server
    connect: !!s.connection?.baseUrl || db.all("mcpConnections").some((c) => c.status === "connected"),
    discover: Object.keys(manifest.entities || {}).length > 0 || src.mcp,
    test: results.some((r) => r.status === "passed") && !results.some((r) => r.status === "failed"),
    // Review is about API entities: nothing to review for an MCP-only company
    review: !!s.review?.savedAt || (!src.api && src.mcp),
    actions: !!s.actionsAt,
    permissions: !!s.permissions?.savedAt,
    playground: !!s.playgroundAt,
    live: !!s.live?.at,
  };
}

// ---- MCP servers (optional) ----
// A large server waiting for the admin's feature choice looks "connected but empty": say so instead of moving on
export function finishMcpStep(db) {
  const waiting = db.all("mcpConnections").find((c) => c.status === "connected" && c.featuresPending);
  if (waiting) bad(`${waiting.name} is connected, but nothing is imported yet: it has too many tools to import at once. Pick the groups your users need (a starter set is already selected), press Import tools, then continue. Or remove the server.`);
  save(db, { mcpDoneAt: new Date().toISOString() });
  return { ok: true };
}

// ---- Approve actions: the switches themselves live in ai-actions.js; this only records that the admin went through them ----
export function finishActionsStep(db) { save(db, { actionsAt: new Date().toISOString() }); return { ok: true }; }

// ---- Step 1: company basics ----
export function saveCompany(db, body) {
  const company = { companyName: str(body.companyName, 120), productName: str(body.productName, 120), websiteUrl: str(body.websiteUrl, 300), description: str(body.description, 500) };
  if (!company.companyName) bad("Company name is required");
  if (!company.productName) bad("Product name is required");
  if (company.websiteUrl) company.websiteUrl = checkUrl(company.websiteUrl, "Website URL");
  const first = !getState(db).company;
  save(db, { company });
  if (first) markMilestone(db, "companyAt");
  return company;
}

// ---- Step 2: connect API ----
export function saveConnection(db, body) {
  const prev = getState(db).connection || {};
  const authType = AUTH_TYPES.includes(body.authType) ? body.authType : "none";
  const baseUrl = checkUrl(str(body.baseUrl, 300), "Base URL");
  const specUrl = str(body.specUrl, 500);
  if (specUrl && !specUrl.startsWith("/")) checkUrl(specUrl, "OpenAPI URL");
  const incoming = body.credentials || {};
  const credentials = {};
  for (const k of CRED_KEYS[authType]) {
    const v = str(incoming[k], 4000);
    // Secrets come back masked in the UI: an empty value means "keep the saved one"
    // Secrets are encrypted at rest; a kept value is already encrypted
    credentials[k] = SECRET_KEYS.includes(k) ? (v ? encrypt(v) : prev.authType === authType ? prev.credentials?.[k] || "" : "") : v;
  }
  if (authType === "apiKey") {
    credentials.headerName ||= "X-API-Key";
    if (!/^[A-Za-z0-9-]{1,64}$/.test(credentials.headerName)) bad("Header name may only contain letters, digits and dashes");
    if (!credentials.apiKey) bad("API key is required");
  }
  if (authType === "bearer" && !credentials.token) bad("Bearer token is required");
  if (authType === "basic" && (!credentials.username || !credentials.password)) bad("Username and password are required");
  if (authType === "oauth") {
    if (!credentials.accessToken && !(credentials.tokenUrl && credentials.clientId && credentials.clientSecret)) bad("Give an access token, or a token URL with client ID and secret");
    if (credentials.tokenUrl) checkUrl(credentials.tokenUrl, "Token URL");
  }
  let { specText = "", specName = "", endpointsText = "" } = prev;
  if (body.removeSpecFile) specText = specName = "";
  if (typeof body.specText === "string" && body.specText.trim()) {
    if (body.specText.length > MAX_SPEC) bad("Spec file is too large (2 MB max)");
    specText = body.specText; specName = str(body.specName, 120) || "openapi.json";
    // A Postman collection is converted to an OpenAPI spec once, on upload
    let parsed = null;
    try { parsed = JSON.parse(specText); } catch {}
    if (isPostman(parsed)) {
      try { specText = JSON.stringify(postmanToOpenApi(parsed)); } catch (e) { if (e instanceof SpecImportError) bad(e.message); throw e; }
      specName = `${specName.replace(/\.json$/i, "")} (Postman collection).json`;
    }
  }
  // No spec at all: the company's own list of main endpoints (checked now, so mistakes show right away)
  if (body.endpointsText !== undefined) {
    endpointsText = str(body.endpointsText, 50_000);
    if (endpointsText) try { endpointsToOpenApi(endpointsText); } catch (e) { if (e instanceof SpecImportError) bad(e.message); throw e; }
  }
  const firstSource = !getState(db).connection && !db.all("mcpConnections").length;
  save(db, { connection: { baseUrl, specUrl, specText, specName, endpointsText, authType, credentials } });
  if (firstSource) markMilestone(db, "connectionAt");
  db.upsert("settings", {}, { apiBaseUrl: baseUrl });
  tokenCache.delete(db.tenantId);
  return publicState(db, { entities: {} }).connection;
}

// Outgoing auth headers for the tenant's configured credentials
const tokenCache = new Map();
export async function authHeaders(db) {
  const { authType = "none", credentials: enc = {} } = getState(db).connection || {};
  const c = Object.fromEntries(Object.entries(enc).map(([k, v]) => [k, SECRET_KEYS.includes(k) ? decrypt(v) : v]));
  if (authType === "apiKey") return { [c.headerName || "X-API-Key"]: c.apiKey };
  if (authType === "bearer") return { authorization: `Bearer ${c.token}` };
  if (authType === "basic") return { authorization: `Basic ${Buffer.from(`${c.username}:${c.password}`).toString("base64")}` };
  if (authType === "oauth") {
    if (c.accessToken) return { authorization: `Bearer ${c.accessToken}` };
    const hit = tokenCache.get(db.tenantId);
    if (hit && hit.exp > Date.now()) return { authorization: `Bearer ${hit.token}` };
    const form = new URLSearchParams({ grant_type: "client_credentials", client_id: c.clientId, client_secret: c.clientSecret, ...(c.scope && { scope: c.scope }) });
    const res = await fetch(c.tokenUrl, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" }, body: form, signal: AbortSignal.timeout(TIMEOUT_MS) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.access_token) bad(`OAuth token request failed (HTTP ${res.status})`, 502);
    tokenCache.set(db.tenantId, { token: data.access_token, exp: Date.now() + ((Number(data.expires_in) || 3600) - 60) * 1000 });
    return { authorization: `Bearer ${data.access_token}` };
  }
  return {};
}

// Re-encrypt any credentials stored before encryption at rest was added
export function encryptStoredSecrets(db) {
  const conn = getState(db).connection;
  if (!conn?.credentials) return false;
  const plain = Object.entries(conn.credentials).filter(([k, v]) => SECRET_KEYS.includes(k) && v && !isEncrypted(v));
  if (!plain.length) return false;
  save(db, { connection: { ...conn, credentials: { ...conn.credentials, ...Object.fromEntries(plain.map(([k, v]) => [k, encrypt(v)])) } } });
  return true;
}

// Read-only client: refuses anything but GET, so discovery and tests can never change data
export async function readOnlyHttp(db) {
  const { baseUrl } = getState(db).connection || {};
  if (!baseUrl) bad(`Connect your API first, in ${stepRef("connect")}`);
  const http = createHttp(baseUrl, await authHeaders(db));
  return async (method, p, opts) => {
    if (method !== "GET") throw new SetupError(500, `Refused ${method} ${p}: setup only sends GET requests`);
    return Promise.race([http("GET", p, opts), new Promise((_, rej) => setTimeout(() => rej(new Error("Timed out")), TIMEOUT_MS))]);
  };
}

// ---- Step 3: auto-discovery ----
export async function discover(db) {
  const conn = getState(db).connection || {};
  const http = await readOnlyHttp(db);
  const looksSpec = (d) => d && typeof d === "object" && (d.openapi || d.swagger);
  let text = "", source = "";
  if (conn.specText) { text = conn.specText; source = `uploaded file ${conn.specName}`; }
  else {
    const candidates = conn.specUrl ? [conn.specUrl] : SPEC_PATHS;
    for (const p of candidates) {
      const abs = /^https?:/i.test(p);
      const res = abs ? await fetch(p, { headers: await authHeaders(db), signal: AbortSignal.timeout(TIMEOUT_MS) }).then(async (r) => ({ ok: r.ok, status: r.status, data: await r.text() })).catch((e) => ({ ok: false, data: e.message })) : await http("GET", p).catch((e) => ({ ok: false, data: e.message }));
      if (!res.ok) continue;
      const body = typeof res.data === "string" ? res.data : JSON.stringify(res.data);
      if (body.length > MAX_SPEC) continue;
      if (looksSpec(res.data) || /^\s*(openapi|swagger)\s*:/m.test(body) || /"(openapi|swagger)"\s*:/.test(body)) { text = body; source = abs ? p : conn.baseUrl + p; break; }
    }
    // No spec anywhere: fall back to the endpoint list the company entered
    if (!text && conn.endpointsText) { text = JSON.stringify(endpointsToOpenApi(conn.endpointsText, { title: getState(db).company?.productName })); source = "your list of endpoints"; }
    if (!text) bad(conn.specUrl ? `Couldn't load an OpenAPI spec from ${conn.specUrl}` : `No OpenAPI/Swagger spec found at the usual paths. In ${stepRef("connect")}, add a spec URL, upload the spec or a Postman collection, or list your main endpoints.`);
  }
  try { await parseSpec(text); } catch (e) { if (e instanceof SpecError) bad(`${e.message} (from ${source})`); throw e; }
  const file = /^\s*[{[]/.test(text) ? "openapi.json" : "openapi.yaml";
  const manifest = await buildManifest("openapi", { contents: [{ file, text }], hash: createHash("sha1").update(text).digest("hex") });
  const entities = Object.keys(manifest.entities);
  if (!entities.length) bad("No entities found in that spec. Check that it lists your REST paths.");
  // Connection test results stay valid while the API itself hasn't changed
  const same = JSON.stringify(db.get("manifests")?.manifest?.entities) === JSON.stringify(manifest.entities);
  db.upsert("manifests", {}, { manifest });
  const discovery = { at: new Date().toISOString(), source, entities: entities.length, actions: entities.reduce((n, k) => n + Object.keys(manifest.entities[k].actions).length, 0), meEndpoint: manifest.auth.meEndpoint || null, scheme: manifest.auth.scheme };
  const earlier = getState(db).discovery?.at;
  save(db, { discovery, ...(same ? {} : { tests: null }) });
  markMilestone(db, "sourceReadyAt", earlier);
  return { discovery, manifest };
}

// ---- Step 4: connection tests (GET only) ----
const rowsOf = (entity, d) => (Array.isArray(d) ? d : d?.data || d?.items || d?.results || d?.rows || d?.[entity.plural] || null);
export async function runTests(db, manifest) {
  const src = sourcesOf(db, manifest);
  if (!src.any) bad("Connect your API and run discovery, or connect an MCP server, first");
  const results = [];
  if (src.api) await apiTests(db, manifest, results);
  // MCP servers: the self-check from the last sync (reads only, never writes)
  for (const c of mcpReady(db)) mcpTestRows(db, c, results);
  const tests = { at: new Date().toISOString(), results, passed: results.filter((r) => r.status === "passed").length, failed: results.filter((r) => r.status === "failed").length };
  save(db, { tests });
  return tests;
}

const CHECK_STATUS = { verified: "passed", needs_attention: "failed" };
function mcpTestRows(db, conn, results) {
  const tools = db.all("mcpTools", { connectionId: conn.id }).filter((t) => !t.internal);
  for (const t of tools.filter((x) => effectiveRisk(x.riskLevel) === "read")) {
    const status = CHECK_STATUS[t.check?.status] || "skipped";
    results.push({ source: "mcp", entity: conn.name, action: t.name, method: "MCP", path: "", status, ...(status === "failed" ? { error: t.check?.reason || "The check failed" } : { note: t.check?.reason || (t.check ? null : "Not checked yet: re-sync the server") }) });
  }
  const writes = tools.filter((x) => effectiveRisk(x.riskLevel) !== "read").map((x) => x.name);
  if (writes.length) results.push({ source: "mcp", entity: conn.name, action: writes.join(", "), method: "—", path: "", status: "skipped", note: "Write actions are never called during tests" });
}

async function apiTests(db, manifest, results) {
  const http = await readOnlyHttp(db);
  const call = async (row, p) => {
    const t0 = Date.now();
    try {
      const res = await http("GET", p);
      Object.assign(row, { status: res.ok ? "passed" : "failed", httpStatus: res.status, ms: Date.now() - t0, ...(res.ok ? {} : { error: errorText(res).slice(0, 200) }) });
      return res;
    } catch (e) { Object.assign(row, { status: "failed", error: e.message, ms: Date.now() - t0 }); return null; }
  };
  const me = getState(db).permissions?.meEndpoint || manifest.auth.meEndpoint;
  if (me) { const row = { entity: "(current user)", action: "me", method: "GET", path: me }; results.push(row); await call(row, me); }
  for (const [key, e] of Object.entries(manifest.entities)) {
    const list = e.actions.list, read = e.actions.read;
    let sampleId = null;
    if (list && list.method === "GET" && !/\{/.test(list.path)) {
      const row = { entity: key, action: "list", method: "GET", path: list.path };
      results.push(row);
      const res = await call(row, list.path);
      const rows = res?.ok ? rowsOf(e, res.data) : null;
      if (res?.ok) { row.count = rows ? rows.length : null; if (!rows) row.note = "Response is not a list"; }
      sampleId = rows?.[0]?.[e.idField] ?? null;
    }
    if (read && read.method === "GET") {
      const row = { entity: key, action: "read", method: "GET", path: read.path };
      results.push(row);
      if (sampleId === null) Object.assign(row, { status: "skipped", note: "No sample record to read" });
      else { row.path = fillPath(read.path, sampleId); await call(row, row.path); }
    }
    const writes = Object.keys(e.actions).filter((n) => !["list", "read"].includes(n));
    if (writes.length) results.push({ entity: key, action: writes.join(", "), method: "—", path: "", status: "skipped", note: "Write actions are never called during tests" });
    if (!list && !read) results.push({ entity: key, action: "—", method: "—", path: "", status: "skipped", note: "No read-only endpoint to test" });
  }
}

// ---- Step 5: review ----
export function saveReview(db, manifest, body) {
  const entities = {};
  for (const [key, raw] of Object.entries(body.entities || {})) {
    const e = manifest.entities[key];
    if (!e || !raw || typeof raw !== "object") continue;
    const actions = {}, fields = {};
    for (const [n, on] of Object.entries(raw.actions || {})) if (e.actions[n]) actions[n] = !!on;
    for (const [f, d] of Object.entries(raw.fields || {})) if (e.fields[f] && str(d, 300)) fields[f] = str(d, 300);
    entities[key] = { enabled: raw.enabled !== false, label: str(raw.label, 60), actions, fields };
  }
  const review = { savedAt: new Date().toISOString(), entities };
  save(db, { review });
  return review;
}

// ---- Users and roles ----
// token: the company's server signs a user token (widget secret); its role maps to the role map below. No endpoint.
// roles: the host's /me endpoint + a role map. api: the host's /me endpoint returns the permissions itself.
export const PERMISSION_MODES = ["token", "roles", "api"];
export function savePermissions(db, manifest, body) {
  const mode = PERMISSION_MODES.includes(body.mode) ? body.mode : "roles";
  const meEndpoint = str(body.meEndpoint, 300);
  if (mode !== "token" && !meEndpoint.startsWith("/")) bad("Current-user endpoint must be a path like /me. No such endpoint? Choose “Signed token from your server” instead.");
  const permissions = { savedAt: new Date().toISOString(), mode, ...(mode !== "token" && { meEndpoint }) };
  const field = (v, d) => { const f = str(v, 60) || d; if (!/^[\w.$-]+$/.test(f)) bad("Field names may only contain letters, digits, dots and underscores"); return f; };
  if (mode === "roles" || mode === "token") {
    if (mode === "roles") permissions.roleField = field(body.roleField, "role");
    permissions.roles = {};
    for (const [role, list] of Object.entries(body.roles || {})) {
      const name = str(role, 60);
      if (!name) continue;
      permissions.roles[name] = (Array.isArray(list) ? list : []).map(String).filter((p) => { const [k, a] = p.split(":"); return manifest.entities[k]?.actions[a]; });
    }
    // Roles give API actions to signed users; an MCP-only company may limit tools by role under AI Actions instead
    if (!Object.keys(permissions.roles).length && (mode === "roles" || Object.keys(manifest.entities || {}).length)) bad("Add at least one role");
  } else {
    permissions.permissionsField = field(body.permissionsField, "permissions");
  }
  const earlier = getState(db).permissions?.savedAt;
  save(db, { permissions });
  markMilestone(db, "identityAt", earlier);
  return permissions;
}

// ---- Effective manifest: discovered manifest + the admin's wizard edits ----
export function applyOverrides(raw, s) {
  if (!s || (!s.company && !s.review && !s.permissions)) return raw;
  const m = structuredClone(raw);
  if (s.company?.productName) m.app = { ...m.app, name: s.company.productName, description: s.company.description || m.app?.description || "" };
  for (const [key, o] of Object.entries(s.review?.entities || {})) {
    const e = m.entities[key];
    if (!e) continue;
    if (!o.enabled) { delete m.entities[key]; continue; }
    if (o.label) e.label = o.label;
    for (const [n, on] of Object.entries(o.actions || {})) if (!on) delete e.actions[n];
    for (const [f, d] of Object.entries(o.fields || {})) if (e.fields[f]) e.fields[f].note = d;
    if (!Object.keys(e.actions).length) delete m.entities[key];
  }
  const p = s.permissions;
  if (p?.mode === "roles" || p?.mode === "token") {
    // token: the role comes from the signed token; the host's /me (if the spec has one) still works as before
    m.auth = p.mode === "roles" ? { ...m.auth, detected: true, meEndpoint: p.meEndpoint, roleField: p.roleField, permissionFields: [], roles: p.roles, separator: ":" } : { ...m.auth, roles: p.roles || {}, separator: ":" };
    for (const [key, e] of Object.entries(m.entities)) for (const [n, a] of Object.entries(e.actions)) { a.permission = `${key}:${n}`; a.permissionSource = "admin"; }
  } else if (p?.mode === "api") {
    m.auth = { ...m.auth, detected: true, meEndpoint: p.meEndpoint, permissionFields: [p.permissionsField] };
  }
  return m;
}

// ---- Step 7: playground (live chat with the tenant's configured credentials) ----
const playSessions = new Map();
export async function checkCurrentUser(db, manifest) {
  const http = await readOnlyHttp(db);
  return getCurrentUser({ manifest, http });
}

const noApi = async () => ({ ok: false, status: 503, data: { error: "No API connected" } });
export async function playground(db, manifest, adminId, body, model, { publicUrl } = {}) {
  const src = sourcesOf(db, manifest);
  if (!src.any) bad("Connect your API and run discovery, or connect an MCP server, first");
  const baseUrl = src.api ? getState(db).connection.baseUrl : "";
  const key = `${db.tenantId}:${adminId}`;
  if (body.reset) { playSessions.delete(key); return { ok: true }; }
  const http = src.api ? createHttp(baseUrl, await authHeaders(db)) : noApi;
  const roles = { ...manifest.auth?.roles, ...getState(db).permissions?.roles };
  const asRole = body.asRole && roles[body.asRole] ? body.asRole : null;
  // No API to ask "who am I": a signed-in test user (MCP tools still follow AI Actions and their role limits)
  const user = asRole
    ? { id: `playground:${asRole}`, name: `Test user (${asRole})`, role: asRole, permissions: roles[asRole], authenticated: true }
    : src.api ? await getCurrentUser({ manifest, http }) : { id: "playground:admin", name: "Test user", role: null, permissions: [], authenticated: true };
  if (!user.authenticated) bad("Your API didn't accept the configured credentials for the current-user endpoint. Pick a role to test as, or fix the credentials.");
  const session = playSessions.get(key)?.asRole === asRole ? playSessions.get(key) : { history: [], pending: null, asRole };
  playSessions.set(key, session);
  const trained = trainingFor(db);
  const mcp = src.mcp ? createMcpRuntime({ db, tenant: db.info(), user, service: createMcpService(db, { publicUrl }), meta: { channel: "playground", sessionId: key } }) : null;
  const restricted = restrictManifest(manifest, trained);
  const ctx = { tenant: db.info(), db, manifest: mcp ? mcp.hideDuplicates(restricted) : restricted, mcp, apiSource: src.api, training: trained, user, baseUrl, http, audit: createTenantAuditLog(db, { channel: "playground", actor: adminId }), model, cache: new Map(), knowledge: knowledgeFor(db), settings: { ...db.get("settings") } };
  const result = await handleMessage({ session, message: str(body.message, 4000), confirm: body.confirm, ctx });
  if (!getState(db).playgroundAt) { save(db, { playgroundAt: new Date().toISOString() }); markMilestone(db, "playgroundAt"); }
  return { ...result, user: { name: user.name, role: user.role } };
}

// ---- Step 8: go live ----
// Domains where the public site key works. Defaults to the company website's host.
export function allowedDomains(db) {
  const saved = db.get("settings")?.allowedDomains;
  if (saved?.length) return saved;
  const site = getState(db).company?.websiteUrl;
  if (!site) return [];
  const host = new URL(site).hostname;
  return host.startsWith("www.") ? [host, host.slice(4)] : [host, `www.${host}`];
}

export function saveAllowedDomains(db, input) {
  const { domains, error } = normalizeDomains(input);
  if (error) bad(error);
  db.upsert("settings", {}, { allowedDomains: domains });
  return domains;
}

export function goLive(db, manifest, origin, body = {}) {
  const s = getState(db);
  if (!sourcesOf(db, manifest).any) bad("Connect your API and run discovery, or connect an MCP server, before going live");
  if (body.allowedDomains !== undefined) saveAllowedDomains(db, body.allowedDomains);
  if (!allowedDomains(db).length) bad("Add at least one website domain where the copilot may run");
  if (s.live?.keyId) db.update("apiKeys", { id: s.live.keyId }, { revokedAt: new Date().toISOString() });
  const { key, row } = createApiKey(db, "Website embed (site key)");
  const live = { at: new Date().toISOString(), keyId: row.id, keyPrefix: row.prefix };
  // Not a blocker: without sign-in, visitors get answers and actions ask them to sign in
  const warnings = hasIdentitySecret(db) || (s.permissions && s.permissions.mode !== "token") ? [] : [`No sign-in is set up, so every visitor is anonymous: they get answers, and actions ask them to sign in first. Set it up in ${stepRef("permissions")}.`];
  markMilestone(db, "liveAt", s.live?.at); // before saving: a new key must not move the first go-live time
  save(db, { live });
  return { live, siteKey: key, allowedDomains: allowedDomains(db), snippet: embedSnippet(origin, key), warnings, setupMinutes: timingFor(db).minutesToLive };
}

export const embedSnippet = (origin, key) => `<script src="${origin}/copilot-widget.js" data-site-key="${key}" async></script>`;
