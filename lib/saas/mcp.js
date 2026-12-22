// MCP connections for the setup wizard: add/edit/remove MCP servers per company, test them, OAuth sign-in.
// Talking to the server is done by lib/mcp/service.js (official SDK); this file validates input and builds the
// admin view. The server URL and auth config are encrypted; the admin UI only ever sees host + ****.
// Every sync feeds the analyzer (mcp-learning.js); the admin approves tools one by one (updateTool).
import { randomUUID, createHash } from "node:crypto";
import { McpSecretError } from "../mcp/secrets.js";
import { maskUrl, redact } from "../mcp/redact.js";
import { validateMcpUrl, McpUrlError } from "../mcp/url-guard.js";
import { McpServiceError } from "../mcp/errors.js";
import { createMcpService, finishOAuth as finishMcpOAuth } from "../mcp/service.js";
import { effectiveRisk, nameWords, singular } from "../mcp/catalog.js";
import { featureKey } from "../mcp/crawler.js";
import { verbRank } from "../mcp/grouping.js";
import { flagText } from "../mcp/untrusted.js";
import { learnFromSync, forgetConnection } from "./mcp-learning.js";
import { markMilestone } from "./onboarding-timing.js";
import { embedTools, summaryOf, formatResult, modelPayload, redactArgs } from "../copilot/mcp-runtime.js";
import { toModelSchema, validate } from "../mcp/schema.js";
import { STYLES, ROLES, META_ROLES, CLASSIFY_VERSION, classifyTools, styleOf } from "../mcp/classify.js";
import { classifyParams, userFields, autoFields, modelSchema } from "../mcp/params.js";
import { encryptUrl, encryptAuth, readUrl, readAuth, getConnection, DEFAULT_TOOL_TIMEOUT_MS, MAX_TOOL_TIMEOUT_MS } from "../mcp/connection-store.js";

export const TRANSPORTS = ["streamable_http", "sse_legacy"];
// Protocol mode: auto (probe server/discover, fall back to initialize), legacy (2025 initialize only), modern (2026-07-28)
export const PROTOCOL_MODES = ["auto", "legacy", "modern"];
export const AUTH_TYPES = ["none", "url_key", "bearer", "custom_headers", "oauth", "client_credentials"];
export const MAX_CONNECTIONS = 10;
const MAX_HEADERS = 20;
// Per auth type: fields shown to the admin (plain) and secret fields (never sent back)
const AUTH_FIELDS = {
  none: { plain: [], secret: [], required: [] },
  url_key: { plain: [], secret: [], required: [] },
  bearer: { plain: [], secret: ["token"], required: ["token"] },
  custom_headers: { plain: [], secret: [], required: [] },
  // Optional pre-registered client; without one the SDK uses a Client ID Metadata Document or registers dynamically
  oauth: { plain: ["clientId", "scope"], secret: ["clientSecret"], required: [] },
  client_credentials: { plain: ["clientId", "issuer"], secret: ["clientSecret"], required: ["clientId", "clientSecret"] },
};
const LABEL = { token: "Bearer token", clientId: "Client ID", clientSecret: "Client secret", scope: "Scope", issuer: "Authorization server (issuer)" };
// Headers the client sets itself; a custom header must not override them
const RESERVED_HEADERS = new Set(["host", "content-length", "content-type", "accept", "connection", "transfer-encoding", "upgrade", "te", "trailer", "keep-alive", "proxy-authorization", "proxy-connection", "mcp-session-id", "mcp-protocol-version", "user-agent", "expect"]);
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,100}$/;

export class McpError extends Error { constructor(status, message) { super(message); this.status = status; } }
const bad = (msg, status = 422) => { throw new McpError(status, msg); };
const str = (v, max = 500) => String(v ?? "").trim().slice(0, max);
const now = () => new Date().toISOString();

// Any error from an MCP action → McpError with a redacted message. Unexpected errors are logged redacted only.
async function guarded(fn, secrets = []) {
  try { return await fn(); }
  catch (e) {
    if (e instanceof McpError) throw new McpError(e.status, redact(e.message, secrets));
    if (e instanceof McpUrlError || e instanceof McpSecretError || e instanceof McpServiceError) throw new McpError(e.status || 422, redact(e.message, secrets));
    console.error("[mcp]", redact(e?.stack || String(e), secrets));
    throw new McpError(500, "Something went wrong with the MCP connection");
  }
}

function load(db, id) {
  const row = getConnection(db, id);
  if (!row) bad("MCP server not found", 404);
  return row;
}

// ---- Input validation ----
function cleanHeaders(list, previous = []) {
  if (!Array.isArray(list)) bad("Custom headers must be a list of { name, value }");
  if (list.length > MAX_HEADERS) bad(`At most ${MAX_HEADERS} custom headers`);
  const seen = new Set();
  return list.filter((h) => str(h?.name)).map((h) => {
    const name = str(h.name, 100);
    if (!HEADER_NAME.test(name)) bad(`"${name.slice(0, 40)}" is not a valid header name`);
    if (RESERVED_HEADERS.has(name.toLowerCase())) bad(`The ${name} header is set by the copilot and can't be overridden`);
    if (seen.has(name.toLowerCase())) bad(`Header ${name} is listed twice`);
    seen.add(name.toLowerCase());
    // Empty value = keep the saved value for this header
    let value = String(h.value ?? "");
    if (!value) value = previous.find((p) => p.name.toLowerCase() === name.toLowerCase())?.value || "";
    if (!value) bad(`Enter a value for header ${name}`);
    if (value.length > 4096 || /[\r\n\0]/.test(value)) bad(`The value of header ${name} is invalid`);
    return { name, value };
  });
}

// body.auth for the chosen type → the config to encrypt. Empty secret fields keep the saved value (same type only).
// Saved tokens / OAuth state are kept while the credentials that produced them are unchanged.
async function cleanAuth(type, input = {}, previous = {}, guard) {
  const spec = AUTH_FIELDS[type];
  const out = {};
  for (const k of spec.plain) { const v = str(input[k], 2000); if (v) out[k] = v; }
  for (const k of spec.secret) {
    const v = typeof input[k] === "string" ? input[k].trim() : "";
    if (v.length > 8192 || /[\r\n\0]/.test(v)) bad(`${LABEL[k]} is invalid`);
    if (v) out[k] = v; else if (previous[k]) out[k] = previous[k];
  }
  if (type === "custom_headers") {
    out.headers = cleanHeaders(input.headers ?? [], previous.headers || []);
    if (!out.headers.length) bad("Add at least one header");
  }
  for (const k of spec.required) if (!out[k]) bad(`${LABEL[k]} is required`);
  if (out.issuer) out.issuer = await validateMcpUrl(out.issuer, guard).then((u) => u.replace(/\/$/, "")).catch((e) => bad(e.message.replace(/^Server URL/, "Issuer URL").replace(/^Server host/, "Issuer host")));
  const same = (keys) => keys.every((k) => (previous[k] || "") === (out[k] || ""));
  if (type === "client_credentials" && previous.tokens && same(["clientId", "clientSecret", "issuer"])) out.tokens = previous.tokens;
  if (type === "oauth" && previous.oauth && same(["clientId", "clientSecret"])) out.oauth = previous.oauth;
  return out;
}

// ---- What the admin UI sees ----
function publicAuth(type, auth) {
  const spec = AUTH_FIELDS[type] || AUTH_FIELDS.none;
  return {
    ...Object.fromEntries(spec.plain.filter((k) => auth[k]).map((k) => [k, auth[k]])),
    saved: spec.secret.filter((k) => auth[k]),
    ...(type === "custom_headers" ? { headers: (auth.headers || []).map((h) => ({ name: h.name, value: "****" })) } : {}),
    ...(type === "oauth" ? { signedIn: !!auth.oauth?.tokens } : {}),
  };
}

export function publicConnection(db, row) {
  let serverUrl = "****", auth = {}, problem = null;
  try { serverUrl = maskUrl(readUrl(db, row)); auth = publicAuth(row.authType, readAuth(db, row)); }
  catch { problem = "The saved credentials can't be read (encryption key changed?). Enter the URL and credentials again."; }
  const all = db.all("mcpTools", { connectionId: row.id });
  const tools = all.filter((t) => !t.internal); // meta-tools are internal: never offered for approval
  const oauthNeeded = row.authType === "oauth" && !auth.signedIn;
  return {
    id: row.id, name: row.name, serverUrl, transport: row.transport, protocolMode: row.protocolMode || "auto", protocolEra: row.protocolEra || null, authType: row.authType, auth,
    status: row.status, errorType: row.errorType || null, reauthRequired: !!row.reauthRequired || (oauthNeeded && row.status !== "pending"),
    protocolVersion: row.protocolVersion || null, serverName: row.serverName || null, serverVersion: row.serverVersion || null,
    serverInstructions: row.serverInstructions || null, lastSyncedAt: row.lastSyncedAt || null, lastError: problem || row.lastError || null,
    toolTimeoutMs: row.toolTimeoutMs || DEFAULT_TOOL_TIMEOUT_MS,
    createdAt: row.createdAt, updatedAt: row.updatedAt || row.createdAt,
    tools: tools.map((t) => ({
      id: t.id, name: t.name, title: t.title || null, description: t.description || "", riskLevel: t.riskLevel, riskConflict: !!t.riskConflict,
      enabled: !!t.enabled, requiresConfirmation: t.requiresConfirmation !== false,
      reviewState: t.reviewState || null, changedFields: t.changedFields || [],
      suspicious: !!t.suspicious, warning: t.suspicious ? `Possible prompt injection: ${flagText(t.flags)}. Turned off until you review it.` : null,
      originalDescription: t.suspicious ? t.originalDescription || null : null,
      purpose: t.adminPurpose || null, audience: t.audience || null,
      origin: t.origin || "server", product: t.product || null, group: t.group || null, feature: groupOf(t), rank: verbRank(t.name), check: t.check || null,
      // What end users are asked (business fields only), what is looked up by name, what is filled automatically
      fields: userFields(t.params || []).filter((f) => f.kind === "business").map((f) => ({ name: f.arg, kind: f.kind, required: f.required, path: f.path.join(".") })),
      lookups: userFields(t.params || []).filter((f) => f.kind === "reference").map((f) => ({ name: f.arg, entity: f.entity, required: f.required, path: f.path.join(".") })),
      internalFields: autoFields(t.params || []).map((f) => f.path.join(".")),
    })),
    style: row.style || "flat", classification: row.classification ? { style: row.classification.style, source: row.classification.source, confirmed: !!row.classification.confirmed, unsure: row.classification.unsure || [], roles: row.classification.roles || {} } : null,
    metaTools: all.filter((t) => t.internal).map((t) => ({ name: t.name, role: t.role || null })),
    crawl: row.crawl || null, catalog: row.catalog ? { products: row.catalog.products || [] } : null,
    features: featureList(db, row), featuresPending: !!row.featuresPending,
    summary: { tools: tools.length, features: new Set(tools.map(groupOf)).size, approved: tools.filter((t) => t.enabled).length },
    context: Object.fromEntries(Object.entries(row.context || {}).map(([k, v]) => [k, String(v)])), contextOverrides: row.contextOverrides || {},
    contextChoices: (row.contextChoices || []).filter((c) => !(c.key in (row.contextOverrides || {}))),
    resources: (row.resources || []).length, resourceTemplates: (row.resourceTemplates || []).length, prompts: (row.prompts || []).length,
    learnedResources: row.learnedResources || 0, lastSyncDiff: row.lastSyncDiff || null, lastTestedAt: row.lastTestedAt || null,
    needsResync: !!row.needsResync, toolsCapped: !!row.toolsCapped, toolsSkipped: row.toolsSkipped || 0,
    instructionsWarning: row.serverInstructionsFlags?.length ? `Possible prompt injection in the server's instructions: ${flagText(row.serverInstructionsFlags)}. It was removed.` : null,
    flagged: { tools: tools.filter((t) => t.suspicious).length, resources: (row.flaggedResources || []).length, prompts: (row.prompts || []).filter((p) => p.suspicious).length },
    flaggedResources: (row.flaggedResources || []).map((r) => ({ title: r.title, warning: flagText(r.flags) })),
    flaggedPrompts: (row.prompts || []).filter((p) => p.suspicious).map((p) => ({ name: p.name, warning: flagText(p.flags) })),
  };
}

export const listConnections = (db) => { cleanupMetaTools(db); return db.all("mcpConnections").map((r) => publicConnection(db, r)); };

// Rows saved before the current meta-tool heuristics (CLASSIFY_VERSION): decide the style again from the stored
// server tools; on a discovery / hybrid server the meta-tools become internal (off, never offered for approval)
// and the server is flagged for a re-sync so the crawler runs. Idempotent; an admin's style choice is kept.
export function cleanupMetaTools(db) {
  let changed = 0;
  for (const c of db.all("mcpConnections")) {
    if (!c.lastSyncedAt || c.classification?.v === CLASSIFY_VERSION) continue;
    const rows = db.all("mcpTools", { connectionId: c.id }).filter((t) => (t.origin || "server") === "server");
    const tools = rows.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }));
    const h = classifyTools(tools), admin = c.classification?.source === "admin";
    const roles = admin ? (c.classification.style === "flat" ? {} : { ...h.detected, ...(c.classification.roles || {}) }) : h.roles;
    const style = admin ? c.classification.style : styleOf(tools, roles);
    if (style !== "flat") {
      for (const t of rows) {
        if (!META_ROLES.includes(roles[t.name]) || t.internal) continue;
        db.update("mcpTools", { id: t.id }, { internal: true, role: roles[t.name], enabled: false, requiresConfirmation: true, reviewState: "internal" });
        changed++;
      }
    }
    const resync = style !== (c.style || "flat") || (style !== "flat" && !c.crawl);
    db.update("mcpConnections", { id: c.id }, {
      classification: admin ? { ...c.classification, roles, v: CLASSIFY_VERSION } : { style, roles, source: "heuristic", confirmed: !h.unsure.length, hash: null, unsure: h.unsure.slice(0, 10), at: new Date().toISOString(), v: CLASSIFY_VERSION },
      style, ...(resync ? { needsResync: true } : {}),
    });
  }
  return changed;
}

// "Re-run discovery": classify the server again from scratch (an admin's style override stays) and crawl it
export async function rediscover(db, id, opts = {}) {
  const row = load(db, id);
  if (row.classification && row.classification.source !== "admin") db.update("mcpConnections", { id: row.id }, { classification: null });
  return testConnection(db, row.id, opts);
}

// ---- Create / update / delete ----
function pickEnum(v, list, label, fallback) {
  const s = str(v ?? fallback, 40);
  if (!list.includes(s)) bad(`${label} must be one of: ${list.join(", ")}`);
  return s;
}
function toolTimeout(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 1000 || n > MAX_TOOL_TIMEOUT_MS) bad(`Tool timeout must be between 1 and ${MAX_TOOL_TIMEOUT_MS / 1000} seconds`);
  return Math.round(n);
}
export const isMaskedUrl = (v) => /\*{4}|leave empty to keep/i.test(String(v || ""));
const inputSecrets = (body) => [body.serverUrl, body.auth?.token, body.auth?.clientSecret, (body.auth?.headers || []).map((h) => h?.value)];

export async function createConnection(db, body = {}, { guard } = {}) {
  const url = typeof body.serverUrl === "string" ? body.serverUrl.trim() : "";
  return guarded(async () => {
    if (db.all("mcpConnections").length >= MAX_CONNECTIONS) bad(`You can connect at most ${MAX_CONNECTIONS} MCP servers`);
    const name = str(body.name, 80);
    if (!name) bad("Name is required");
    if (db.all("mcpConnections").some((c) => c.name.toLowerCase() === name.toLowerCase())) bad("An MCP server with this name already exists");
    const transport = pickEnum(body.transport, TRANSPORTS, "Transport", "streamable_http");
    const protocolMode = pickEnum(body.protocolMode, PROTOCOL_MODES, "Protocol mode", "auto");
    const authType = pickEnum(body.authType, AUTH_TYPES, "Auth type", "none");
    const serverUrl = await validateMcpUrl(url, guard);
    const auth = await cleanAuth(authType, body.auth || {}, {}, guard);
    const id = randomUUID();
    const firstSource = !db.get("onboarding")?.connection && !db.all("mcpConnections").length;
    const row = db.insert("mcpConnections", {
      id, name, transport, authType, status: "pending", updatedAt: now(),
      serverUrl: encryptUrl(db, id, serverUrl), authConfig: encryptAuth(db, id, auth),
      toolTimeoutMs: body.toolTimeoutMs != null && body.toolTimeoutMs !== "" ? toolTimeout(body.toolTimeoutMs) : DEFAULT_TOOL_TIMEOUT_MS,
      protocolMode, protocolEra: null, protocolVersion: null, serverName: null, serverVersion: null, serverInstructions: null, lastSyncedAt: null, lastError: null,
    });
    if (firstSource) markMilestone(db, "connectionAt");
    return publicConnection(db, row);
  }, inputSecrets(body));
}

export async function updateConnection(db, id, body = {}, { guard } = {}) {
  const row = load(db, id);
  // Empty or the masked placeholder ("host/****", "… saved, leave empty to keep") = keep the saved encrypted URL
  const typed = typeof body.serverUrl === "string" ? body.serverUrl.trim() : "";
  const newUrl = isMaskedUrl(typed) ? "" : typed;
  return guarded(async () => {
    const patch = { updatedAt: now() };
    if (body.name !== undefined) {
      const name = str(body.name, 80);
      if (!name) bad("Name is required");
      if (db.all("mcpConnections").some((c) => c.id !== row.id && c.name.toLowerCase() === name.toLowerCase())) bad("An MCP server with this name already exists");
      patch.name = name;
    }
    if (body.transport !== undefined) patch.transport = pickEnum(body.transport, TRANSPORTS, "Transport");
    if (body.protocolMode !== undefined && body.protocolMode !== (row.protocolMode || "auto")) patch.protocolMode = pickEnum(body.protocolMode, PROTOCOL_MODES, "Protocol mode");
    if (body.toolTimeoutMs !== undefined && body.toolTimeoutMs !== "") patch.toolTimeoutMs = toolTimeout(body.toolTimeoutMs);
    // Server style: the admin overrides (or confirms) what the sync decided; a new style needs a re-sync
    // "auto": drop the admin's override; the next sync decides the style again
    if (body.style === "auto") {
      if (row.classification?.source === "admin") Object.assign(patch, { classification: null, needsResync: true });
    } else if (body.style !== undefined || body.roles !== undefined || body.confirmStyle === true) {
      const prev = row.classification || { style: row.style || "flat", roles: {} };
      const style = body.style !== undefined ? pickEnum(body.style, STYLES, "Server style") : prev.style;
      const roles = body.roles !== undefined ? cleanRoles(body.roles) : prev.roles || {};
      patch.classification = { ...prev, style, roles, source: body.style !== undefined || body.roles !== undefined ? "admin" : prev.source, confirmed: true, unsure: [] };
      if (style !== (row.style || "flat") || body.roles !== undefined) Object.assign(patch, { style, needsResync: true });
    }
    // Connection context (org / account ids the server needs): the admin's values win over what the sync found
    if (body.context !== undefined) {
      patch.contextOverrides = cleanContext(body.context);
      patch.context = { ...(row.contextAuto || {}), ...patch.contextOverrides };
    }
    if (newUrl) patch.serverUrl = encryptUrl(db, row.id, await validateMcpUrl(newUrl, guard));
    if (body.authType !== undefined || body.auth !== undefined) {
      const authType = pickEnum(body.authType ?? row.authType, AUTH_TYPES, "Auth type");
      let previous = {};
      try { previous = authType === row.authType ? readAuth(db, row) : {}; } catch { /* unreadable: must be re-entered */ }
      // A new URL means a different resource: OAuth tokens and client registration don't carry over
      if (patch.serverUrl) { delete previous.oauth; delete previous.tokens; }
      patch.authType = authType;
      patch.authConfig = encryptAuth(db, row.id, await cleanAuth(authType, body.auth || {}, previous, guard));
    } else if (patch.serverUrl) {
      try { const a = readAuth(db, row); delete a.oauth; delete a.tokens; patch.authConfig = encryptAuth(db, row.id, a); } catch { /* re-entered later */ }
    }
    // Anything that changes how we connect needs a new test
    if (patch.serverUrl || patch.authConfig || patch.transport || patch.protocolMode) Object.assign(patch, { status: "pending", lastError: null, errorType: null, reauthRequired: false });
    // A new URL or mode: the saved protocol era no longer applies, the next connect finds it again
    if (patch.serverUrl || patch.protocolMode) patch.protocolEra = null;
    db.update("mcpConnections", { id: row.id }, patch);
    // New context: parameters are classified again (a value the context knows is filled, not asked)
    if (patch.context) for (const t of db.all("mcpTools", { connectionId: row.id }).filter((x) => !x.internal)) db.update("mcpTools", { id: t.id }, { params: classifyParams(t.inputSchema, { toolName: t.name, context: patch.context }) });
    return publicConnection(db, load(db, row.id));
  }, inputSecrets({ ...body, serverUrl: newUrl }));
}

function cleanRoles(v) {
  if (!v || typeof v !== "object" || Array.isArray(v)) bad("Roles must be an object of tool name → role");
  const out = {};
  for (const [k, r] of Object.entries(v).slice(0, 200)) {
    if (r === null || r === "none" || r === "") continue;
    if (!ROLES.includes(r)) bad(`Role must be one of: ${ROLES.join(", ")}`);
    out[str(k, 128)] = r;
  }
  return out;
}
function cleanContext(v) {
  if (!v || typeof v !== "object" || Array.isArray(v)) bad("Context must be an object of name → value");
  const entries = Object.entries(v).filter(([k, x]) => str(k) && x !== null && x !== "");
  if (entries.length > 30) bad("At most 30 context values");
  return Object.fromEntries(entries.map(([k, x]) => {
    if (!/^[A-Za-z][\w.-]{0,63}$/.test(k)) bad(`"${String(k).slice(0, 40)}" isn't a valid name`);
    if (!["string", "number"].includes(typeof x) || String(x).length > 200) bad(`The value of ${k} must be a short text or number`);
    return [k, x];
  }));
}

// ---- Large servers: features (stage 1), the admin's choice, import (stage 2), bulk review per group ----
// A tool's group in the admin list: product › feature for discovered tools; the server's own tools together
export const groupOf = (t) => ((t.origin || "server") === "discovered" ? featureKey([t.product, t.group]) : "Server tools");
// Starter set: groups for what most companies need first (contacts / customers, invoices, payments), plus groups
// the company profile talks about. A group's main noun counts most ("Customer payments" → payment); words like
// "template" or "comment" mark a side group and lower the score.
const STARTER = new Set(["contact", "customer", "client", "invoice", "payment"]);
const SIDE = new Set(["template", "comment", "attachment", "setting", "log", "history", "document", "pdf", "recurring", "credit", "vendor"]);
const PROFILE_STOP = new Set(["company", "product", "service", "user", "customer", "business", "team", "data", "tool", "with", "that", "this", "from", "your", "their", "have", "will", "help", "about", "name", "description"]);
function suggested(db, features) {
  const profile = new Set(nameWords(JSON.stringify(db.get("companyProfiles") || {}).slice(0, 20_000)).map(singular).filter((w) => w.length > 3 && !PROFILE_STOP.has(w)));
  return features.map((f) => {
    const ws = nameWords(f.entity ? f.entity : `${f.group || f.product || f.key}`).map(singular), main = ws.at(-1);
    const score = (STARTER.has(main) ? 3 : ws.some((w) => STARTER.has(w)) ? 1 : 0) + (profile.has(main) ? 2 : 0) - (ws.some((w) => SIDE.has(w)) ? 2 : 0);
    return { key: f.key, score, count: f.count || 0 };
  }).filter((x) => x.score >= 2).sort((a, b) => b.score - a.score || b.count - a.count).slice(0, 8).map((x) => x.key);
}
export function featureList(db, row) {
  const fs = row.catalog?.features || [];
  if (!fs.length) return [];
  const tools = db.all("mcpTools", { connectionId: row.id }).filter((t) => !t.internal && t.origin === "discovered");
  const chosen = Array.isArray(row.selectedFeatures) ? new Set(row.selectedFeatures) : null, sug = new Set(suggested(db, fs));
  return fs.map((f) => {
    const mine = tools.filter((t) => groupOf(t) === f.key);
    return { key: f.key, product: f.product, group: f.group, byEntity: !!f.parent, count: f.total ?? f.count ?? 0, imported: mine.length, approved: mine.filter((t) => t.enabled).length,
      limit: f.limit || null, cut: !!f.cut, selected: chosen ? chosen.has(f.key) : mine.length > 0, suggested: sug.has(f.key) };
  });
}
// "Import tools": the features to import (and optional per-feature limits: "import the rest"), then a sync
export async function importFeatures(db, id, body = {}, opts = {}) {
  const row = load(db, id), keys = new Set((row.catalog?.features || []).map((f) => f.key));
  if (!keys.size) bad("This server has no features to choose from. Re-sync it first.");
  if (!Array.isArray(body.features)) bad("features must be a list of feature names");
  const selected = [...new Set(body.features.map((k) => str(k, 300)))];
  const unknown = selected.filter((k) => !keys.has(k));
  if (unknown.length) bad(`Unknown feature: ${unknown[0].slice(0, 80)}. Re-sync the server to refresh its features.`);
  const limits = { ...(row.featureLimits || {}) };
  for (const [k, n] of Object.entries(body.limits && typeof body.limits === "object" ? body.limits : {})) {
    if (!keys.has(k)) continue;
    const v = Math.floor(Number(n));
    if (!(v >= 1 && v <= 2000)) bad("A feature's limit must be between 1 and 2000 tools");
    limits[k] = v;
  }
  db.update("mcpConnections", { id: row.id }, { selectedFeatures: selected, featureLimits: limits, updatedAt: now() });
  return testConnection(db, row.id, opts);
}
// Bulk review of one group ("Contacts", "Server tools", or "*" = every tool): approve_read turns on every read
// tool that isn't flagged; turn_off turns every tool of the group off
export function bulkTools(db, id, body = {}) {
  const row = load(db, id), action = pickEnum(body.action, ["approve_read", "turn_off"], "Action"), group = str(body.group, 300) || bad("group is required");
  const tools = db.all("mcpTools", { connectionId: row.id }).filter((t) => !t.internal && (group === "*" || groupOf(t) === group));
  if (!tools.length) bad("No tools in this group", 404);
  let changed = 0, skipped = 0;
  for (const t of tools) {
    if (action === "turn_off") { if (t.enabled) { db.update("mcpTools", { id: t.id }, { enabled: false, updatedAt: now() }); changed++; } continue; }
    if (t.enabled || effectiveRisk(t.riskLevel) !== "read") continue;
    if (t.suspicious) { skipped++; continue; } // flagged tools are approved one by one, after reading the warning
    db.update("mcpTools", { id: t.id }, { enabled: true, reviewState: "approved", approvedAt: now(), approvedHash: t.schemaHash, changedFields: [], updatedAt: now() });
    changed++;
  }
  return { changed, skipped, connection: publicConnection(db, load(db, row.id)) };
}

// The crawl's progress and step log (the admin polls this while a sync runs)
export function crawlStatus(db, id) {
  const row = load(db, id);
  return { id: row.id, style: row.style || "flat", status: row.status, crawl: row.crawl || null, found: db.all("mcpTools", { connectionId: row.id }).filter((t) => t.origin === "discovered").length };
}

export function deleteConnection(db, id) {
  const row = load(db, id);
  forgetConnection(db, row.id);
  db.remove("mcpTools", { connectionId: row.id });
  db.remove("mcpConnections", { id: row.id });
  return { ok: true };
}

// ---- Tool review: the admin turns tools on (approves them) or off ----
// Suspicious tools need acknowledgeWarning; destructive, unclassified and flagged tools always confirm first.
export function updateTool(db, connectionId, toolId, body = {}) {
  const row = load(db, connectionId);
  const t = db.get("mcpTools", { id: toolId, connectionId: row.id }) || bad("Tool not found", 404);
  if (t.internal) bad("This is one of the server's internal discovery tools; the copilot uses it by itself.", 409);
  const patch = {};
  if (body.enabled !== undefined) {
    const on = body.enabled === true;
    if (on && t.suspicious && body.acknowledgeWarning !== true) bad("This tool's description looked like it contained instructions to the AI. Read it, then confirm you want to turn it on anyway.");
    patch.enabled = on;
    if (on && !t.enabled && effectiveRisk(t.riskLevel) !== "read") markMilestone(db, "actionApprovedAt");
    if (on) Object.assign(patch, { reviewState: "approved", approvedAt: now(), approvedHash: t.schemaHash, changedFields: [] });
  }
  if (body.requiresConfirmation !== undefined) {
    const confirm = body.requiresConfirmation !== false;
    if (!confirm && (effectiveRisk(t.riskLevel) === "destructive" || t.suspicious)) bad("Destructive, unclassified and flagged tools always ask the user to confirm first.");
    patch.requiresConfirmation = confirm;
  }
  if (Object.keys(patch).length) db.update("mcpTools", { id: t.id }, { ...patch, updatedAt: now() });
  return publicConnection(db, load(db, row.id));
}

// After every sync: keep the diff for the admin, then let the analyzer learn (resources → knowledge)
async function onSync(ctx) {
  const { db, connectionId, diff } = ctx;
  markMilestone(db, "sourceReadyAt");
  if (diff && (diff.added.length || diff.changed.length || diff.removed.length)) db.update("mcpConnections", { id: connectionId }, { lastSyncDiff: { at: now(), ...diff } });
  const learned = await learnFromSync(ctx);
  // Big servers: embed the tools now, so the first chat message doesn't have to
  try { await embedTools(db, connectionId); } catch (e) { console.warn("[mcp] tool embeddings after sync failed:", e.message); }
  return learned;
}

export const finishOAuth = (store, query, opts = {}) => finishMcpOAuth(store, query, { ...opts, onSync });

// ---- Talking to the server (lib/mcp/service.js) ----
// Test + sync. A connection failure is a result (status 'error' + friendly lastError), not an HTTP error.
export async function testConnection(db, id, { publicUrl, guard, deps, model } = {}) {
  load(db, id);
  try {
    const sync = await createMcpService(db, { publicUrl, guard, deps, onSync, model }).testConnection(id);
    return { ...publicConnection(db, load(db, id)), sync };
  } catch (e) {
    if (!(e instanceof McpServiceError) || !getConnection(db, id)) throw e;
    return { ...publicConnection(db, load(db, id)), sync: null };
  }
}

// Self-check again with the current context (after the admin picked an organization or set values)
export async function recheckConnection(db, id, { publicUrl, guard, deps } = {}) {
  load(db, id);
  try { await createMcpService(db, { publicUrl, guard, deps }).recheck(id); }
  catch (e) { if (!(e instanceof McpServiceError) || !getConnection(db, id)) throw e; }
  return publicConnection(db, load(db, id));
}

// OAuth: { authorizationUrl } to open, or the connection when the saved tokens still work
export async function startOAuth(db, id, { reconnect = false, publicUrl, guard, deps, model } = {}) {
  load(db, id);
  return guarded(async () => {
    const r = await createMcpService(db, { publicUrl, guard, deps, onSync, model }).startOAuth(id, { reconnect });
    return r?.authorizationUrl ? { authorizationUrl: r.authorizationUrl } : { ...publicConnection(db, load(db, id)), sync: r };
  });
}


// Handshake only (no capability sync): the health view's "Test" button
export async function pingConnection(db, id, { publicUrl, guard, deps } = {}) {
  load(db, id);
  try { await createMcpService(db, { publicUrl, guard, deps }).testConnection(id, { sync: false }); }
  catch (e) { if (!(e instanceof McpServiceError) || !getConnection(db, id)) throw e; }
  return publicConnection(db, load(db, id));
}

// ---- Connection health: one card per server ----
function authStatus(c) {
  if (c.authType === "oauth") return c.reauthRequired ? "Sign-in needed" : c.auth.signedIn ? "Signed in" : "Not signed in";
  if (c.errorType === "AUTH_FAILED" || c.reauthRequired) return "Credentials rejected";
  return c.authType === "none" ? "No sign-in needed" : c.authType === "url_key" ? "Key in URL" : "Credentials saved";
}
export function connectionHealth(db, now = Date.now()) {
  cleanupMetaTools(db);
  const since = new Date(now - 864e5).toISOString();
  const calls = db.all("toolCalls").filter((c) => c.time >= since && (c.status === "ok" || c.status === "error") && c.channel !== "admin-try");
  return db.all("mcpConnections").map((row) => {
    const c = publicConnection(db, row), mine = calls.filter((x) => x.connectionId === row.id);
    const errors = mine.filter((x) => x.status === "error"), lat = mine.map((x) => x.durationMs).filter(Number.isFinite);
    const byType = {};
    for (const e of errors) byType[e.errorType || "UNKNOWN"] = (byType[e.errorType || "UNKNOWN"] || 0) + 1;
    return {
      id: c.id, name: c.name, serverUrl: c.serverUrl, status: c.status, errorType: c.errorType, lastError: c.lastError,
      transport: c.transport, protocolMode: c.protocolMode, protocolEra: c.protocolEra, protocolVersion: c.protocolVersion, serverName: c.serverName, serverVersion: c.serverVersion,
      authType: c.authType, authStatus: authStatus(c), lastSyncedAt: c.lastSyncedAt, lastTestedAt: c.lastTestedAt,
      toolCount: c.tools.length, enabledTools: c.tools.filter((t) => t.enabled).length, needsResync: c.needsResync, toolsCapped: c.toolsCapped, toolsSkipped: c.toolsSkipped,
      instructionsWarning: c.instructionsWarning, flagged: c.flagged, lastRequest: row.lastRequest || null,
      style: c.style, styleSource: c.classification?.source || null, styleConfirmed: c.classification ? c.classification.confirmed : true,
      crawl: row.crawl ? { status: row.crawl.status, found: row.crawl.found, calls: row.crawl.calls, finishedAt: row.crawl.finishedAt || null, steps: (row.crawl.steps || []).slice(-100) } : null,
      checks: ["verified", "needs_attention", "skipped", "not_run"].reduce((o, k) => ({ ...o, [k]: c.tools.filter((t) => t.check?.status === k).length }), {}),
      calls24h: mine.length, errorRate24h: mine.length ? Math.round((errors.length / mine.length) * 1000) / 1000 : null,
      avgLatencyMs24h: lat.length ? Math.round(lat.reduce((a, b) => a + b, 0) / lat.length) : null, errorsByType24h: byType,
    };
  });
}

// ---- "Try a tool" (admins): schema, example arguments, run, raw result ----
const placeholder = (p = {}) => {
  const t = Array.isArray(p.type) ? p.type.find((x) => x !== "null") : p.type;
  if (Array.isArray(p.enum) && p.enum.length) return p.enum[0];
  if (p.default !== undefined) return p.default;
  return { string: "", number: 0, integer: 0, boolean: false, array: [], object: {} }[t] ?? "";
};
function loadTool(db, connectionId, toolId) {
  const row = load(db, connectionId);
  return { row, t: db.get("mcpTools", { id: toolId, connectionId: row.id }) || bad("Tool not found", 404) };
}
export function toolDetail(db, connectionId, toolId) {
  const { row, t } = loadTool(db, connectionId, toolId);
  const required = Array.isArray(t.inputSchema?.required) ? t.inputSchema.required : [];
  return {
    id: t.id, connectionId: row.id, server: row.name, name: t.name, title: t.title || null, description: t.description || "",
    riskLevel: t.riskLevel, write: effectiveRisk(t.riskLevel) !== "read", enabled: !!t.enabled, suspicious: !!t.suspicious,
    warning: t.suspicious ? `Possible prompt injection: ${flagText(t.flags)}.` : null,
    inputSchema: t.inputSchema || { type: "object" }, modelSchema: t.params ? modelSchema(t.params) : toModelSchema(t.inputSchema, 0),
    params: t.params || null, check: t.check || null, via: t.via ? { tool: t.via.tool } : null, product: t.product || null, group: t.group || null,
    example: Object.fromEntries(required.map((k) => [k, placeholder(t.inputSchema?.properties?.[k])])),
  };
}
const stableJson = (v) => JSON.stringify(v, (_k, x) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, x[k]])) : x));
const MAX_RAW = 256 * 1024;
const capRaw = (v) => { const s = JSON.stringify(v ?? null); return s.length > MAX_RAW ? { truncated: true, preview: s.slice(0, MAX_RAW) } : v; };

// Read-only tools run at once; anything else first returns a confirmation (summary + confirmHash of these exact
// arguments) and runs only when called again with that hash, and only for the owner (actor.owner). Disabled tools can
// be tried (that's the point).
export async function tryTool(db, connectionId, toolId, body = {}, { actor = {}, publicUrl, guard, deps } = {}) {
  const { row, t } = loadTool(db, connectionId, toolId);
  if (effectiveRisk(t.riskLevel) !== "read" && !actor.owner) bad("Only the account owner can run a tool that may change data", 403);
  const args = body.args ?? {};
  if (!args || typeof args !== "object" || Array.isArray(args)) bad("Arguments must be a JSON object.");
  const errs = validate(args, t.inputSchema);
  if (errs.length) return { ok: false, validationErrors: errs };
  const risk = effectiveRisk(t.riskLevel);
  const confirmHash = createHash("sha256").update(stableJson([t.id, t.schemaHash || null, args])).digest("hex").slice(0, 32);
  if (risk !== "read" && body.confirmHash !== confirmHash) {
    const { summary, details } = summaryOf(t, row, args);
    return { ok: false, needsConfirmation: true, confirmHash, summary, details, destructive: risk === "destructive" };
  }
  const t0 = Date.now();
  const log = (status, errorType = null) => db.insert("toolCalls", { time: new Date().toISOString(), userId: `admin:${actor.adminId || ""}`, userName: actor.email || null, role: "admin", channel: "admin-try",
    connectionId: row.id, connectionName: row.name, toolId: t.id, tool: t.name, risk: t.riskLevel, args: redactArgs(args), status, errorType, durationMs: Date.now() - t0 });
  try {
    const r = await createMcpService(db, { publicUrl, guard, deps }).callTool(row.id, t.name, args, { allowDisabled: true });
    log("ok");
    return { ok: true, durationMs: Date.now() - t0, raw: capRaw(r), modelView: modelPayload(formatResult(r), row) };
  } catch (e) {
    if (!(e instanceof McpServiceError)) throw e;
    log("error", e.type);
    return { ok: false, durationMs: Date.now() - t0, error: { type: e.type, message: redact(e.message) }, raw: e.result ? capRaw(e.result) : null };
  }
}

// Daily cron: re-sync servers flagged by the chat (a tool vanished) or not synced for a day; at most `limit` per run
export async function resyncDue(store, { publicUrl, now = Date.now(), limit = 20, model = null } = {}) {
  const due = [];
  for (const tenantId of store.tenantIds()) {
    const db = store.tenant(tenantId);
    for (const c of db.all("mcpConnections")) {
      if (c.status === "pending" || (c.authType === "oauth" && c.reauthRequired)) continue;
      if (c.needsResync || !c.lastSyncedAt || now - Date.parse(c.lastSyncedAt) > 20 * 36e5) due.push({ db, id: c.id, first: c.needsResync ? 0 : 1 });
    }
  }
  due.sort((a, b) => a.first - b.first);
  let n = 0;
  for (const d of due.slice(0, limit)) { try { await testConnection(d.db, d.id, { publicUrl, model }); n++; } catch (e) { console.warn("[mcp] scheduled re-sync failed:", redact(e.message)); } }
  return n;
}
