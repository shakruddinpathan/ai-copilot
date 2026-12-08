// Generic MCP client service (server side) on the official SDK (@modelcontextprotocol/client v2).
// Serverless-friendly: every call connects, does its work and closes; capabilities are cached in the database
// (mcpTools + the connection row), so chat never calls tools/list. Streamable HTTP with version negotiation 'auto'
// (2026-07-28 stateless and 2025-era servers), falling back to legacy SSE (saved as transport = 'sse_legacy').
// Errors are McpServiceError with a friendly type; URLs and secrets never appear in messages or logs.
import { Client, StreamableHTTPClientTransport, SSEClientTransport, UnauthorizedError } from "@modelcontextprotocol/client";
import { createGuardedFetch } from "./guarded-fetch.js";
import { McpServiceError, toMcpError, toolResultError } from "./errors.js";
import { redact } from "./redact.js";
import { parseMcpUrl } from "./url-guard.js";
import { getConnection, readUrl, readAuth, saveAuth, patchConnection, secretsOf, timeoutsOf, MAX_TOOL_TIMEOUT_MS } from "./connection-store.js";
import { StoredOAuthProvider, storedClientCredentials, quietLogger, parseState, checkState } from "./oauth.js";
import { syncTools, cleanResources, cleanTemplates, cleanPrompts, cleanDocuments, isTextMime, MAX_ITEMS, MAX_TOOLS, MAX_LEARN_RESOURCES } from "./catalog.js";
import { scanText } from "./untrusted.js";

const CLIENT_INFO = { name: "ai-copilot", version: "1.0.0" };
const MAX_PAGES = 200;
const RETRY_DELAY_MS = 300;
const CLOSE_TIMEOUT_MS = 2000;
const MAX_RESOURCE_BYTES = 1024 * 1024;
const RESOURCE_BUDGET_MS = 10_000; // all resource reads during a sync share this budget
const RESOURCE_CONCURRENCY = 4;
const SDK = { Client, StreamableHTTPClientTransport, SSEClientTransport };
const LEARN = Symbol("learn");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Resolve or reject within ms; on expiry run onTimeout (abort the sockets) and reject with TIMEOUT
function deadline(promise, ms, onTimeout) {
  let timer;
  const expire = new Promise((_, reject) => { timer = setTimeout(() => { onTimeout?.(); reject(new McpServiceError("TIMEOUT", `The MCP server took too long to respond (over ${Math.round(ms / 1000)} s).`)); }, ms); });
  return Promise.race([promise, expire]).finally(() => clearTimeout(timer));
}

// deps: inject SDK classes / fetch factory in tests. guard: url-guard options. publicUrl: for OAuth redirect + CIMD.
// onSync({ db, connectionId, documents, diff }): called after every capability sync (the analyzer learns from it).
export function createMcpService(db, { publicUrl = process.env.PUBLIC_URL, guard = {}, deps = {}, listTimeoutMs, retryDelayMs = RETRY_DELAY_MS, onSync } = {}) {
  const sdk = { ...SDK, ...deps };
  const makeFetch = deps.createFetch || createGuardedFetch;

  function load(id) {
    const row = getConnection(db, id);
    if (!row) throw new McpServiceError("NOT_FOUND", "MCP server not found");
    let url, auth;
    try { url = readUrl(db, row); auth = readAuth(db, row); }
    catch { throw new McpServiceError("INVALID_CONFIG", "The saved URL or credentials can't be read (encryption key changed?). Enter them again."); }
    return { row, url, auth, secrets: () => secretsOf(url, auth) };
  }

  function authFor(c, { interactive, logger }) {
    const persist = (auth) => saveAuth(db, c.row.id, auth);
    switch (c.row.authType) {
      case "bearer": return { requestInit: { headers: { Authorization: `Bearer ${c.auth.token}` } } };
      case "custom_headers": return { requestInit: { headers: Object.fromEntries((c.auth.headers || []).map((h) => [h.name, h.value])) } };
      case "client_credentials": return { authProvider: storedClientCredentials({ auth: c.auth, persist, logger }) };
      case "oauth": {
        if (!interactive && !c.auth.oauth?.tokens) throw new McpServiceError("AUTH_FAILED", "This MCP server isn't connected yet. Press Connect to sign in.", { reauth: true });
        const p = new StoredOAuthProvider({ connection: c.row, auth: c.auth, publicUrl, persist, logger, interactive });
        return { authProvider: p, oauthProvider: p };
      }
      default: return {}; // none, url_key (the key is inside the URL)
    }
  }

  // One connected session: connect (with SSE fallback), run fn(client, session), always close.
  async function session(c, { timeoutMs, interactive = false, budgetMs }, fn) {
    const ac = new AbortController();
    const state = { lastResponse: null, phase: "connect" };
    const fetch = makeFetch({ guard, signal: ac.signal, onResponse: (r) => { state.lastResponse = r; } });
    const logger = quietLogger((t) => redact(t, c.secrets()));
    const auth = authFor(c, { interactive, logger });
    const transportOpts = { fetch, ...(auth.requestInit ? { requestInit: auth.requestInit } : {}), ...(auth.authProvider ? { authProvider: auth.authProvider } : {}) };
    const ctx = (phase, ms = timeoutMs) => ({ phase, timeoutMs: ms, lastResponse: state.lastResponse, secrets: c.secrets(), oauth: c.row.authType === "oauth" });
    const opened = [];
    const open = async (kind) => {
      const client = new sdk.Client(CLIENT_INFO, { versionNegotiation: { mode: "auto" }, logger });
      const Transport = kind === "sse_legacy" ? sdk.SSEClientTransport : sdk.StreamableHTTPClientTransport;
      const transport = new Transport(new URL(c.url), transportOpts);
      opened.push({ client, transport, kind });
      state.lastResponse = null;
      await deadline(client.connect(transport, { timeout: listMs() }), listMs(), () => ac.abort());
      return { client, transport, kind };
    };
    const listMs = () => listTimeoutMs || timeoutsOf(c.row).listMs;

    const run = async () => {
      let s, fellBack = false;
      if (c.row.transport === "sse_legacy") s = await open("sse_legacy");
      else {
        try { s = await open("streamable_http"); }
        catch (e) {
          const m = toMcpError(e, ctx("connect", listMs()));
          // Older servers without Streamable HTTP answer 404/405/400 or speak something else: try legacy SSE
          const fallback = m.type === "PROTOCOL_ERROR" || (m.type === "NOT_FOUND" && m.httpStatus);
          if (!fallback) throw e;
          try { s = await open("sse_legacy"); fellBack = true; }
          catch { throw e; } // report the Streamable HTTP failure: it is the primary transport
        }
      }
      if (fellBack) patchConnection(db, c.row.id, { transport: "sse_legacy" });
      state.phase = "call";
      return fn(s.client, { transport: s.kind, fellBack, ctx, oauthProvider: auth.oauthProvider });
    };
    try {
      return await deadline(run(), budgetMs || listMs() + timeoutMs, () => ac.abort());
    } catch (e) {
      if (e instanceof UnauthorizedError && auth.oauthProvider?.authorizationUrl && interactive) return { authorizationUrl: auth.oauthProvider.authorizationUrl };
      throw toMcpError(e, ctx(state.phase));
    } finally {
      for (const { client, transport, kind } of opened) {
        if (kind === "streamable_http" && transport.sessionId) await deadline(transport.terminateSession().catch(() => {}), CLOSE_TIMEOUT_MS).catch(() => {});
        await client.close().catch(() => {});
      }
      ac.abort();
    }
  }

  // Run with one retry for network errors / 5xx, only when the call is read-only. Records auth failures.
  async function call(id, { readOnly, timeoutMs, interactive, budgetMs }, fn) {
    const c = load(id);
    for (let attempt = 1; ; attempt++) {
      try { return await session(c, { timeoutMs, interactive, budgetMs }, fn); }
      catch (e) {
        const err = e instanceof McpServiceError ? e : toMcpError(e, { secrets: c.secrets() });
        if (readOnly && err.retryable && attempt === 1) { await sleep(retryDelayMs); continue; }
        if (err.type === "AUTH_FAILED" || err.reauth) {
          if (err.reauth && c.row.authType === "oauth") { const a = load(id).auth; a.oauth = { ...(a.oauth || {}), reauthRequired: true }; saveAuth(db, c.row.id, a); }
          patchConnection(db, c.row.id, { status: "error", errorType: err.type, lastError: err.message, reauthRequired: !!err.reauth });
        }
        throw err;
      }
    }
  }

  const meta = (client, s) => ({
    transport: s.transport, fellBack: s.fellBack,
    protocolVersion: String(client.getNegotiatedProtocolVersion?.() || "").slice(0, 20) || null,
    serverName: String(client.getServerVersion?.()?.name || "").slice(0, 200) || null,
    serverVersion: String(client.getServerVersion?.()?.version || "").slice(0, 50) || null,
    serverInstructions: client.getInstructions?.() ? redact(String(client.getInstructions()).slice(0, 4000), s.ctx("list").secrets) : null,
  });

  // Full cursor pagination for tools/list, resources/list, resources/templates/list, prompts/list
  async function listAll(client, method, key, timeout, max = MAX_ITEMS) {
    const items = [];
    let cursor;
    for (let page = 0; page < MAX_PAGES; page++) {
      const r = await client[method](cursor ? { cursor } : undefined, { timeout });
      for (const x of Array.isArray(r?.[key]) ? r[key] : []) items.push(x);
      cursor = typeof r?.nextCursor === "string" && r.nextCursor ? r.nextCursor : null;
      if (!cursor || items.length > max) break;
    }
    return items;
  }

  async function capabilities(client, s) {
    const caps = client.getServerCapabilities?.() || {};
    const t = listTimeoutMs || timeoutsOf(load(s.id).row).listMs;
    const tools = caps.tools ? await listAll(client, "listTools", "tools", t, MAX_TOOLS) : [];
    const resources = caps.resources ? await listAll(client, "listResources", "resources", t) : [];
    const resourceTemplates = caps.resources ? await listAll(client, "listResourceTemplates", "resourceTemplates", t) : [];
    const prompts = caps.prompts ? await listAll(client, "listPrompts", "prompts", t) : [];
    const documents = resources.length ? await readTexts(client, cleanResources(resources), t) : [];
    return { tools, resources, resourceTemplates, prompts, documents };
  }

  // Text resources for the knowledge base: at most 50, text only, within a shared time budget. A resource that
  // fails or times out is skipped; it never fails the sync.
  async function readTexts(client, resources, listMs) {
    const picks = resources.filter((r) => isTextMime(r.mimeType)).slice(0, MAX_LEARN_RESOURCES);
    const until = Date.now() + Math.min(listMs, RESOURCE_BUDGET_MS), out = new Array(picks.length);
    let next = 0;
    const worker = async () => {
      while (next < picks.length) {
        const i = next++, r = picks[i], left = until - Date.now();
        if (left < 250) return;
        try {
          const res = await deadline(Promise.resolve(client.readResource({ uri: r.uri }, { timeout: left })), left);
          const text = (Array.isArray(res?.contents) ? res.contents : []).filter((c) => typeof c?.text === "string" && isTextMime(c.mimeType || r.mimeType)).map((c) => c.text).join("\n\n");
          if (text.trim()) out[i] = { uri: r.uri, title: r.title || r.name || r.uri, text: text.slice(0, MAX_RESOURCE_BYTES) };
        } catch { /* skipped */ }
      }
    };
    await Promise.all(Array.from({ length: Math.min(RESOURCE_CONCURRENCY, picks.length) }, worker));
    return cleanDocuments(out.filter(Boolean));
  }

  function saveSync(id, m, caps) {
    const sync = syncTools(db, id, caps.tools);
    const at = new Date().toISOString();
    // The server's instructions are untrusted too: cleaned + flagged; the analyzer reads them as data
    const instr = scanText(m.serverInstructions || "");
    patchConnection(db, id, {
      serverInstructionsFlags: instr.flags, toolsCapped: !!sync.capped, toolsSkipped: sync.skipped || 0, needsResync: false,
      status: "connected", lastError: null, errorType: null, reauthRequired: false, lastSyncedAt: at,
      protocolVersion: m.protocolVersion, serverName: m.serverName, serverVersion: m.serverVersion, serverInstructions: m.serverInstructions ? instr.text : null,
      resources: cleanResources(caps.resources), resourceTemplates: cleanTemplates(caps.resourceTemplates), prompts: cleanPrompts(caps.prompts),
    });
    return { ...m, tools: sync, resources: caps.resources.length, resourceTemplates: caps.resourceTemplates.length, prompts: caps.prompts.length, documents: caps.documents.length, syncedAt: at, [LEARN]: { documents: caps.documents, diff: sync.diff } };
  }

  // After the session has closed (outside its time budget): let the analyzer learn from the sync
  async function learn(id, out) {
    const pending = out?.[LEARN];
    if (!pending) return out;
    delete out[LEARN];
    if (onSync) {
      try { out.learned = await onSync({ db, connectionId: id, ...pending }); }
      catch (e) { console.error("[mcp] learning from the sync failed:", redact(e?.message || String(e), load(id).secrets())); }
    }
    return out;
  }

  // Handshake (+ capability sync by default). Saves status / metadata; on failure saves status 'error'.
  async function testConnection(id, { sync = true } = {}) {
    try {
      // Whole sync (connect + every list) within 4 list timeouts: 60 s by default, inside a serverless function's limit
      const listMs = listTimeoutMs || timeoutsOf(getConnection(db, id)).listMs;
      return await learn(id, await call(id, { readOnly: true, timeoutMs: 3 * listMs, budgetMs: 4 * listMs }, async (client, s) => {
        const m = meta(client, s);
        if (!sync) {
          const { transport: _t, fellBack: _f, ...info } = m;
          const instr = scanText(info.serverInstructions || "");
          patchConnection(db, id, { status: "connected", lastError: null, errorType: null, reauthRequired: false, ...info, serverInstructions: info.serverInstructions ? instr.text : null, serverInstructionsFlags: instr.flags, lastTestedAt: new Date().toISOString() });
          return m;
        }
        return saveSync(id, m, await capabilities(client, { ...s, id }));
      }));
    } catch (e) {
      if (getConnection(db, id)) patchConnection(db, id, { status: "error", lastError: e.message, errorType: e.type || "SERVER_ERROR", reauthRequired: !!e.reauth });
      throw e;
    }
  }

  const syncCapabilities = (id) => testConnection(id, { sync: true });

  async function callTool(id, toolName, args = {}, { timeoutMs, allowDisabled = false } = {}) {
    const c = load(id);
    const tool = db.get("mcpTools", { connectionId: c.row.id, name: String(toolName) });
    if (!tool) throw new McpServiceError("NOT_FOUND", "That tool isn't known for this MCP server. Sync the server's tools first.");
    if (!tool.enabled && !allowDisabled) throw new McpServiceError("PERMISSION_DENIED", "This tool is turned off for the copilot.");
    if (args === null || typeof args !== "object" || Array.isArray(args)) throw new McpServiceError("TOOL_ERROR", "Tool arguments must be an object.");
    const ms = Math.min(Math.max(Number(timeoutMs) || timeoutsOf(c.row).toolMs, 1000), MAX_TOOL_TIMEOUT_MS);
    // Never auto-retry a call that may change data: only tools the server marks read-only
    return call(id, { readOnly: tool.riskLevel === "read", timeoutMs: ms }, async (client, s) => {
      const result = await client.callTool({ name: tool.name, arguments: args }, { timeout: ms });
      if (result?.isError) throw toolResultError(result, s.ctx("call").secrets);
      return { content: result?.content || [], structuredContent: result?.structuredContent ?? null };
    });
  }

  async function readResource(id, uri) {
    if (typeof uri !== "string" || !uri || uri.length > 2048) throw new McpServiceError("TOOL_ERROR", "Resource URI is invalid.");
    const ms = listTimeoutMs || 15_000;
    return call(id, { readOnly: true, timeoutMs: ms }, async (client) => {
      const r = await client.readResource({ uri }, { timeout: ms });
      let size = 0;
      const contents = (Array.isArray(r?.contents) ? r.contents : []).filter((x) => {
        size += String(x?.text ?? x?.blob ?? "").length;
        return size <= MAX_RESOURCE_BYTES;
      });
      return { contents, truncated: contents.length < (r?.contents?.length || 0) };
    });
  }

  // OAuth (auth_type 'oauth'): start sign-in. Returns { authorizationUrl } to send the admin to, or the
  // test result when the saved tokens still work. reconnect=true forgets the old tokens first.
  async function startOAuth(id, { reconnect = false } = {}) {
    const c = load(id);
    if (c.row.authType !== "oauth") throw new McpServiceError("INVALID_CONFIG", "This MCP server doesn't use OAuth sign-in.");
    if (reconnect) { delete c.auth.oauth?.tokens; delete c.auth.oauth?.codeVerifier; saveAuth(db, id, c.auth); }
    const out = await session(c, { timeoutMs: listTimeoutMs || 15_000, interactive: true }, async (client, s) => saveSync(id, meta(client, s), await capabilities(client, { ...s, id })))
      .catch((e) => { patchConnection(db, id, { status: "error", lastError: e.message, errorType: e.type }); throw e; })
      .then((r) => learn(id, r));
    if (out?.authorizationUrl) {
      const u = new URL(out.authorizationUrl);
      if (u.protocol !== "https:") parseMcpUrl(u.toString(), guard); // http only for allowed local dev servers
      patchConnection(db, id, { status: "pending", lastError: null });
      return { authorizationUrl: u.toString() };
    }
    return out;
  }

  return { testConnection, syncCapabilities, callTool, readResource, startOAuth };
}

// OAuth callback (no admin session: the browser comes back from the vendor). Verifies the single-use state,
// exchanges the code with PKCE, then tests + syncs. Returns { tenantId, connectionId, ok, message }.
export async function finishOAuth(store, query, { publicUrl = process.env.PUBLIC_URL, guard = {}, deps = {}, onSync } = {}) {
  const st = parseState(query.get("state"));
  if (!st) return { ok: false, message: "The sign-in link is invalid or expired. Start again from the setup page." };
  let db;
  try { db = store.tenant(st.tenantId); } catch { return { ok: false, message: "The sign-in link is invalid or expired." }; }
  const row = getConnection(db, st.connectionId);
  if (!row || row.authType !== "oauth") return { ok: false, message: "The sign-in link is invalid or expired." };
  let url, auth;
  try { url = readUrl(db, row); auth = readAuth(db, row); } catch { return { ok: false, message: "The saved settings can't be read. Enter them again." }; }
  const base = { tenantId: st.tenantId, connectionId: row.id };
  if (!checkState(auth, st.nonce)) return { ...base, ok: false, message: "The sign-in link is invalid or expired. Start again from the setup page." };
  delete auth.oauth.state; delete auth.oauth.stateExpiresAt; // single use
  saveAuth(db, row.id, auth);
  if (query.get("error")) {
    patchConnection(db, row.id, { status: "error", errorType: "AUTH_FAILED", lastError: "Sign-in was cancelled or refused at the vendor.", reauthRequired: true });
    return { ...base, ok: false, message: "Sign-in was cancelled or refused." };
  }
  const secrets = () => secretsOf(url, auth);
  const logger = quietLogger((t) => redact(t, secrets()));
  const provider = new StoredOAuthProvider({ connection: row, auth, publicUrl, persist: (a) => saveAuth(db, row.id, a), logger, interactive: true });
  const sdk = { ...SDK, ...deps };
  const fetch = (deps.createFetch || createGuardedFetch)({ guard });
  const Transport = row.transport === "sse_legacy" ? sdk.SSEClientTransport : sdk.StreamableHTTPClientTransport;
  try {
    const params = new URLSearchParams();
    for (const k of ["code", "iss", "state"]) if (query.get(k)) params.set(k, query.get(k));
    await deadline(new Transport(new URL(url), { fetch, authProvider: provider }).finishAuth(params), 20_000);
    delete auth.oauth.codeVerifier;
    auth.oauth.reauthRequired = false;
    saveAuth(db, row.id, auth);
  } catch (e) {
    const err = toMcpError(e, { phase: "connect", secrets: secrets(), oauth: true });
    patchConnection(db, row.id, { status: "error", errorType: err.type, lastError: err.message, reauthRequired: true });
    return { ...base, ok: false, message: err.message };
  }
  try {
    await createMcpService(db, { publicUrl, guard, deps, onSync }).testConnection(row.id);
    return { ...base, ok: true, message: "Connected." };
  } catch (e) { return { ...base, ok: false, message: e.message }; }
}
