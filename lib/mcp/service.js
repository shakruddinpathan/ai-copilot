// Generic MCP client service (server side) on the official SDK (@modelcontextprotocol/client v2).
// Serverless-friendly: every call connects, does its work and closes; capabilities are cached in the database
// (mcpTools + the connection row), so chat never calls tools/list. Streamable HTTP with version negotiation 'auto'
// (2026-07-28 stateless and 2025-era servers), falling back to legacy SSE (saved as transport = 'sse_legacy').
// Errors are McpServiceError with a friendly type; URLs and secrets never appear in messages or logs.
import { Client, StreamableHTTPClientTransport, SSEClientTransport, UnauthorizedError, ProtocolErrorCode } from "@modelcontextprotocol/client";
import { createGuardedFetch } from "./guarded-fetch.js";
import { McpServiceError, toMcpError, toolResultError } from "./errors.js";
import { redact, describeRequest } from "./redact.js";
import { parseMcpUrl } from "./url-guard.js";
import { getConnection, readUrl, readAuth, saveAuth, patchConnection, secretsOf, timeoutsOf, MAX_TOOL_TIMEOUT_MS } from "./connection-store.js";
import { StoredOAuthProvider, storedClientCredentials, quietLogger, parseState, checkState } from "./oauth.js";
import { syncTools, cleanResources, cleanTemplates, cleanPrompts, cleanDocuments, isTextMime, MAX_ITEMS, MAX_TOOLS, MAX_LEARN_RESOURCES } from "./catalog.js";
import { scanText } from "./untrusted.js";
import { classifyServer, toolRole, wrapCall, META_ROLES } from "./classify.js";
import { crawl, crawlStages, featureKey, payloadOf, mainArray, resultData, LIMITS as CRAWL_LIMITS } from "./crawler.js";
import { looksLikeContext } from "./grouping.js";
import { classifyParams, assemble, labelOf } from "./params.js";
import { toolCapability, effectiveRisk } from "./catalog.js";

const CLIENT_INFO = { name: "ai-copilot", version: "1.0.0" };
const MAX_PAGES = 200;
const RETRY_DELAY_MS = 300;
const CLOSE_TIMEOUT_MS = 2000;
const MAX_RESOURCE_BYTES = 1024 * 1024;
const RESOURCE_BUDGET_MS = 10_000; // all resource reads during a sync share this budget
const RESOURCE_CONCURRENCY = 4;
const SDK = { Client, StreamableHTTPClientTransport, SSEClientTransport };
const LEARN = Symbol("learn");
// Request log ("[mcp] → POST https://host/mcp/[KEY]/message (initialize)"): on in development, MCP_DEBUG=1 anywhere
const DEBUG = () => process.env.MCP_DEBUG === "1" || (process.env.MCP_DEBUG !== "0" && process.env.NODE_ENV !== "production" && !process.env.VERCEL && !process.env.NODE_TEST_CONTEXT);
// A list method the server doesn't implement (-32601) though it advertised the capability: treat as empty
// Protocol eras: "modern" = 2026-07-28+ (server/discover), "legacy" = 2025-era initialize handshake
export const PROTOCOL_MODES = ["auto", "legacy", "modern"];
const MODERN_FROM = "2026-07-28";
const eraOf = (version) => (String(version || "") >= MODERN_FROM ? "modern" : "legacy");
// A failed connect worth retrying with another handshake: not auth, not a timeout, not an unreachable host
const protocolRetry = (m) => !["AUTH_FAILED", "PERMISSION_DENIED", "TIMEOUT", "RATE_LIMITED", "INVALID_CONFIG"].includes(m.type) && !m.reauth
  && !(m.type === "NOT_FOUND" && !m.httpStatus) && !(m.type === "SERVER_ERROR" && m.retryable && !m.httpStatus)
  // 404/405/406/415 on POST: the endpoint or transport is wrong, another handshake on it gets the same answer
  && ![404, 405, 406, 415].includes(m.httpStatus);
const optional = (p) => p.catch((e) => { if (e?.code === ProtocolErrorCode.MethodNotFound || e?.code === -32601) return []; throw e; });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Resolve or reject within ms; on expiry run onTimeout (abort the sockets) and reject with TIMEOUT
function deadline(promise, ms, onTimeout) {
  let timer;
  const expire = new Promise((_, reject) => { timer = setTimeout(() => { onTimeout?.(); reject(new McpServiceError("TIMEOUT", `The MCP server took too long to respond (over ${Math.round(ms / 1000)} s).`)); }, ms); });
  return Promise.race([promise, expire]).finally(() => clearTimeout(timer));
}

// deps: inject SDK classes / fetch factory in tests. guard: url-guard options. publicUrl: for OAuth redirect + CIMD.
// onSync({ db, connectionId, documents, diff }): called after every capability sync (the analyzer learns from it).
// model: the AI model (messages, tools) → { content }, asked once at sync when the server's style is unclear or a
// discovery meta-tool's arguments can't be filled from its schema.
export function createMcpService(db, { publicUrl = process.env.PUBLIC_URL, guard = {}, deps = {}, listTimeoutMs, retryDelayMs = RETRY_DELAY_MS, onSync, model = null } = {}) {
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
    const state = { lastResponse: null, phase: "connect", lastRequest: null, closing: false };
    const sendRaw = makeFetch({ guard, signal: ac.signal, onResponse: (r) => { state.lastResponse = r; } });
    // The URL goes to fetch exactly as saved (new URL(saved) keeps path, last segment, query and case). This wrapper
    // only observes: it logs a masked line before sending and the status after, and keeps the last one for health.
    const fetch = async (input, init = {}) => {
      const req = describeRequest(input, init), line = `${req.method} ${req.protocol}//${req.host}${req.path}${req.rpc ? ` (${req.rpc})` : ""}`;
      if (DEBUG()) console.debug(`[mcp] → ${line}`);
      let status = null;
      try { const r = await sendRaw(input, init); status = r.status; return r; }
      finally {
        if (DEBUG()) console.debug(`[mcp] ← ${line} ${status ?? "no response"}`);
        if (!state.closing) state.lastRequest = { ...req, status, at: new Date().toISOString() };
      }
    };
    const logger = quietLogger((t) => redact(t, c.secrets()));
    const auth = authFor(c, { interactive, logger });
    const transportOpts = { fetch, ...(auth.requestInit ? { requestInit: auth.requestInit } : {}), ...(auth.authProvider ? { authProvider: auth.authProvider } : {}) };
    const ctx = (phase, ms = timeoutMs) => ({ phase, timeoutMs: ms, lastResponse: state.lastResponse, rpc: state.lastRequest?.rpc || null, secrets: c.secrets(), oauth: c.row.authType === "oauth" });
    const opened = [];
    // mode "auto": server/discover first, then initialize. "legacy": only the initialize handshake (2025-era servers).
    const open = async (kind, mode = "auto") => {
      const client = new sdk.Client(CLIENT_INFO, { versionNegotiation: { mode }, logger });
      const Transport = kind === "sse_legacy" ? sdk.SSEClientTransport : sdk.StreamableHTTPClientTransport;
      const transport = new Transport(new URL(c.url), transportOpts);
      opened.push({ client, transport, kind });
      state.lastResponse = null;
      try { await deadline(client.connect(transport, { timeout: listMs() }), listMs(), () => ac.abort()); }
      catch (e) { await client.close().catch(() => {}); throw e; } // a failed handshake's client is closed before any retry
      return { client, transport, kind, mode };
    };
    const listMs = () => listTimeoutMs || timeoutsOf(c.row).listMs;

    const run = async () => {
      let s, fellBack = false;
      // Admin's Protocol mode (auto | legacy | modern). In auto, a saved era skips the probe: legacy → initialize only.
      const mode = PROTOCOL_MODES.includes(c.row.protocolMode) ? c.row.protocolMode : "auto";
      const first = mode === "legacy" || (mode === "auto" && c.row.protocolEra === "legacy") ? "legacy" : "auto";
      if (c.row.transport === "sse_legacy") s = await open("sse_legacy", "legacy");
      else {
        try { s = await open("streamable_http", first); }
        catch (e) {
          const m = toMcpError(e, ctx("connect", listMs()));
          // Any other failure of the first handshake: a fresh client with the other handshake on the same URL
          // (auto probe failed → legacy initialize; saved legacy era failed → auto), then legacy SSE. The first
          // error is only reported when every attempt fails.
          const second = mode === "auto" && protocolRetry(m) ? (first === "auto" ? "legacy" : "auto") : null;
          try { if (!second) throw e; s = await open("streamable_http", second); }
          catch {
            const fallback = m.type === "PROTOCOL_ERROR" || (m.type === "NOT_FOUND" && m.httpStatus);
            if (!fallback || mode === "modern") throw e;
            try { s = await open("sse_legacy", "legacy"); fellBack = true; }
            catch { throw e; } // report the Streamable HTTP failure: it is the primary transport
          }
        }
      }
      const era = eraOf(s.client.getNegotiatedProtocolVersion?.());
      if (mode === "modern" && era !== "modern") {
        throw new McpServiceError("PROTOCOL_ERROR", `Protocol mode is Modern (${MODERN_FROM}) but the server only speaks ${String(s.client.getNegotiatedProtocolVersion?.() || "an older version").slice(0, 20)}. Set Protocol mode to Auto or Legacy 2025.`);
      }
      // Remember the era that worked: next connect goes straight to it
      if (era !== c.row.protocolEra || fellBack) { patchConnection(db, c.row.id, { protocolEra: era, ...(fellBack ? { transport: "sse_legacy" } : {}) }); c.row = getConnection(db, c.row.id) || c.row; }
      state.phase = "call";
      return fn(s.client, { transport: s.kind, fellBack, ctx, oauthProvider: auth.oauthProvider });
    };
    try {
      return await deadline(run(), budgetMs || listMs() + timeoutMs, () => ac.abort());
    } catch (e) {
      if (e instanceof UnauthorizedError && auth.oauthProvider?.authorizationUrl && interactive) return { authorizationUrl: auth.oauthProvider.authorizationUrl };
      throw toMcpError(e, ctx(state.phase));
    } finally {
      state.closing = true;
      if (state.lastRequest && getConnection(db, c.row.id)) patchConnection(db, c.row.id, { lastRequest: state.lastRequest });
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
    const resources = caps.resources ? await optional(listAll(client, "listResources", "resources", t)) : [];
    const resourceTemplates = caps.resources ? await optional(listAll(client, "listResourceTemplates", "resourceTemplates", t)) : [];
    const prompts = caps.prompts ? await optional(listAll(client, "listPrompts", "prompts", t)) : [];
    const documents = resources.length ? await readTexts(client, cleanResources(resources), t) : [];
    // Tool resolution layer: what style of server this is; discovery/hybrid servers are crawled for their real tools
    const row = load(s.id).row;
    const classification = await classifyServer(tools, { previous: row.classification || null, model });
    let crawled = null;
    if (classification.style !== "flat") {
      const startedAt = new Date().toISOString();
      const budgetMs = Math.max(3000, Math.min(CRAWL_LIMITS.budgetMs, (s.until || Date.now() + 4 * t) - Date.now() - 12_000));
      const steps = [];
      patchConnection(db, s.id, { crawl: { status: "running", startedAt, steps, found: 0 } });
      // Two stages: products / features with counts, then tools of the features the admin chose (small servers: all)
      crawled = await crawlStages({
        tools, roles: classification.roles, model, limits: { budgetMs }, context: row.contextOverrides || {},
        callTool: (name, args, ms) => client.callTool({ name, arguments: args }, { timeout: ms }),
        // Progress + the latest steps, so the admin sees the log while the sync runs
        onStep: (st, progress) => { steps.push(st); patchConnection(db, s.id, { crawl: { status: "running", startedAt, found: progress.found + progress.pending, steps: steps.slice(-50) } }); },
      }, { selected: Array.isArray(row.selectedFeatures) ? row.selectedFeatures : null, featureLimits: row.featureLimits || {} });
      crawled.startedAt = startedAt;
      if (DEBUG()) for (const st of crawled.steps) console.debug(st.note ? `[mcp] crawl: ${st.note}` : `[mcp] crawl ${st.tool} ${JSON.stringify(st.args)} → [${st.shape}] ${st.result} (${st.ms} ms)`);
    }
    return { tools, resources, resourceTemplates, prompts, documents, classification, crawled };
  }

  // One call to a capability inside an open session: discovered tools go through the server's executor
  async function invoke(client, tool, args, ms, secrets) {
    const r = await client.callTool(tool.via ? { name: tool.via.tool, arguments: wrapCall(tool.via, tool.name, args) } : { name: tool.name, arguments: args }, { timeout: ms });
    if (r?.isError) throw toolResultError(r, secrets);
    return r;
  }

  // After the tool sync, still connected: learn the connection's context (org / account ids from context tools),
  // classify every capability's parameters with it, then self-check each read capability with one safe call.
  async function resolveSetup(client, id, until, secrets) {
    const left = () => until - Date.now();
    const conn = getConnection(db, id);
    const rows = () => db.all("mcpTools", { connectionId: id }).filter((r) => !r.internal);
    // Context tools (organizations / accounts / workspaces / "me", no required parameters): one call each. Several
    // organizations and none marked default → the admin picks one, once (contextChoices); never asked in chat.
    const auto = {}, choices = [];
    for (const r of rows().filter((x) => x.role === "context" && effectiveRisk(x.riskLevel) === "read").slice(0, 3)) {
      if (left() < 1000) break;
      try {
        const res = await invoke(client, r, {}, Math.min(20_000, left()), secrets);
        const found = contextValues(r, resultData(res).data);
        for (const [k, v] of Object.entries(found.values)) if (!(k in auto)) auto[k] = v;
        if (found.choice && !choices.some((c) => c.key === found.choice.key)) choices.push(found.choice);
      } catch { /* optional */ }
    }
    const overrides = conn.contextOverrides || {};
    const context = { ...auto, ...overrides };
    patchConnection(db, id, { context, contextAuto: auto, contextChoices: choices.filter((c) => !(c.key in overrides)) });
    await selfCheck(client, id, until, secrets, context);
  }

  // Self-check: every read capability once with auto-filled arguments (never writes). Runs at sync after the context
  // is found, and again when the admin sets context values (recheck). Says exactly which field is missing.
  async function selfCheck(client, id, until, secrets, context) {
    const left = () => until - Date.now();
    const rows = () => db.all("mcpTools", { connectionId: id }).filter((r) => !r.internal);
    for (const r of rows()) db.update("mcpTools", { id: r.id }, { params: classifyParams(r.inputSchema, { toolName: r.name, context }) });
    // Self-check: reads only (never writes), with auto-filled arguments; no user input → verified / needs attention
    const at = new Date().toISOString();
    let n = 0;
    // Most useful first: enabled capabilities, then those whose arguments need auto-filling
    const order = rows().sort((a, b) => (b.enabled - a.enabled) || ((b.params || []).filter((f) => f.kind === "internal").length - (a.params || []).filter((f) => f.kind === "internal").length));
    for (const r of order) {
      if (effectiveRisk(r.riskLevel) !== "read") { db.update("mcpTools", { id: r.id }, { check: { status: "not_run", reason: "Changes data: never run automatically.", at } }); continue; }
      const { args, missing, missingInternal } = assemble(r.params || [], {}, { context });
      let check;
      const picks = getConnection(db, id)?.contextChoices || [];
      if (missingInternal.length) check = { status: "needs_attention", missing: missingInternal.map((f) => f.path.join(".")), reason: `Needs ${missingInternal.map((f) => f.path.join(".")).join(", ")}, which the server didn't provide. ${picks.length ? `Pick the ${picks[0].label} to use under Context.` : "Add it under Context."}` };
      else if (missing.length) check = { status: "skipped", missing: missing.map((f) => f.path.join(".")), reason: `Needs ${missing.map((f) => `${labelOf(f)} (${f.path.join(".")})`).join(", ")} from the user, so it can't be checked automatically.` };
      else if (n >= 25 || left() < 1500) check = { status: "skipped", reason: "Not checked: the sync ran out of time. Re-sync to check it." };
      else {
        n++;
        try { await invoke(client, r, args, Math.min(20_000, left() - 500), secrets); check = { status: "verified", reason: null }; }
        catch (e) { check = { status: "needs_attention", reason: redact(String(e?.message || "The call failed."), secrets).slice(0, 300) }; }
      }
      db.update("mcpTools", { id: r.id }, { check: { ...check, at } });
    }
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
    const cls = caps.classification || { style: "flat", roles: {} }, crawled = caps.crawled;
    const meta = (t) => cls.style !== "flat" && META_ROLES.includes(cls.roles[t.name]);
    const list = [
      ...caps.tools.map((t) => ({ ...t, internal: meta(t), role: cls.roles[t.name] || null, origin: "server" })),
      ...(crawled?.tools || []).map((d) => ({ ...d, origin: "discovered", role: isContextTool(d) ? "context" : null })),
    ];
    // A partial crawl (time limits) keeps the discovered tools of the chosen features it didn't reach this time;
    // tools of features the admin no longer imports are removed
    const chosen = (r) => crawled?.select == null || crawled.select.includes(featureKey([r.product, r.group]));
    const sync = syncTools(db, id, list, { keep: crawled?.partial ? (r) => r.origin === "discovered" && chosen(r) : null });
    const at = new Date().toISOString();
    // The server's instructions are untrusted too: cleaned + flagged; the analyzer reads them as data
    const instr = scanText(m.serverInstructions || "");
    patchConnection(db, id, {
      serverInstructionsFlags: instr.flags, toolsCapped: !!sync.capped, toolsSkipped: sync.skipped || 0, needsResync: false,
      status: "connected", lastError: null, errorType: null, reauthRequired: false, lastSyncedAt: at,
      protocolVersion: m.protocolVersion, serverName: m.serverName, serverVersion: m.serverVersion, serverInstructions: m.serverInstructions ? instr.text : null,
      classification: cls, style: cls.style, catalog: crawled?.catalog || null, featuresPending: !!crawled?.awaitingSelection,
      crawl: crawled ? { status: crawled.partial ? "partial" : "done", startedAt: crawled.startedAt, finishedAt: at, found: crawled.tools.length, calls: crawled.calls, steps: crawled.steps } : null,
      resources: cleanResources(caps.resources), resourceTemplates: cleanTemplates(caps.resourceTemplates), prompts: cleanPrompts(caps.prompts),
    });
    return { ...m, style: cls.style, discovered: crawled ? crawled.tools.length : 0, tools: sync, resources: caps.resources.length, resourceTemplates: caps.resourceTemplates.length, prompts: caps.prompts.length, documents: caps.documents.length, syncedAt: at, [LEARN]: { documents: caps.documents, diff: sync.diff } };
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
        const until = Date.now() + 4 * listMs - 2000;
        const out = saveSync(id, m, await capabilities(client, { ...s, id, until }));
        await resolveSetup(client, id, until, s.ctx("call").secrets);
        return out;
      }));
    } catch (e) {
      if (getConnection(db, id)) patchConnection(db, id, { status: "error", lastError: e.message, errorType: e.type || "SERVER_ERROR", reauthRequired: !!e.reauth });
      throw e;
    }
  }

  const syncCapabilities = (id) => testConnection(id, { sync: true });

  // Self-check again with the connection's current context (after the admin picked an organization / set values)
  async function recheck(id) {
    const listMs = listTimeoutMs || timeoutsOf(load(id).row).listMs;
    return call(id, { readOnly: true, timeoutMs: 3 * listMs, budgetMs: 4 * listMs }, async (client, s) => {
      const conn = getConnection(db, id), context = { ...(conn.contextAuto || {}), ...(conn.contextOverrides || {}) };
      patchConnection(db, id, { context, contextChoices: (conn.contextChoices || []).filter((c) => !(c.key in (conn.contextOverrides || {}))) });
      await selfCheck(client, id, Date.now() + 4 * listMs - 2000, s.ctx("call").secrets, context);
      return { ok: true };
    });
  }

  // Debugging (npm run mcp:crawl): list tools, classify and crawl in one session; nothing is saved. fresh: decide
  // the style again (an admin's override still applies). → { tools, classification, crawled }
  async function inspectDiscovery(id, { onStep = () => {}, fresh = true, budgetMs = CRAWL_LIMITS.budgetMs } = {}) {
    const listMs = listTimeoutMs || timeoutsOf(load(id).row).listMs;
    return call(id, { readOnly: true, timeoutMs: listMs + budgetMs, budgetMs: 2 * listMs + budgetMs }, async (client) => {
      const caps = client.getServerCapabilities?.() || {};
      const tools = caps.tools ? await listAll(client, "listTools", "tools", listMs, MAX_TOOLS) : [];
      const row = load(id).row;
      const previous = fresh ? (row.classification?.source === "admin" ? row.classification : null) : row.classification || null;
      const classification = await classifyServer(tools, { previous, model });
      const crawled = classification.style === "flat" ? null : await crawl({
        tools, roles: classification.roles, model, limits: { budgetMs }, onStep, context: row.contextOverrides || {},
        callTool: (name, args, ms) => client.callTool({ name, arguments: args }, { timeout: ms }),
      });
      return { tools, classification, crawled };
    });
  }

  async function callTool(id, toolName, args = {}, { timeoutMs, allowDisabled = false } = {}) {
    const c = load(id);
    const tool = db.get("mcpTools", { connectionId: c.row.id, name: String(toolName) });
    if (!tool) throw new McpServiceError("NOT_FOUND", "That tool isn't known for this MCP server. Sync the server's tools first.");
    if (!tool.enabled && !allowDisabled) throw new McpServiceError("PERMISSION_DENIED", "This tool is turned off for the copilot.");
    if (args === null || typeof args !== "object" || Array.isArray(args)) throw new McpServiceError("TOOL_ERROR", "Tool arguments must be an object.");
    const ms = Math.min(Math.max(Number(timeoutMs) || timeoutsOf(c.row).toolMs, 1000), MAX_TOOL_TIMEOUT_MS);
    // Never auto-retry a call that may change data: only tools the server marks read-only
    // A discovered tool runs through the server's executor (an internal meta-tool)
    if (tool.via && !db.get("mcpTools", { connectionId: c.row.id, name: tool.via.tool })) throw new McpServiceError("NOT_FOUND", "This tool's runner is gone from the server. Sync the server's tools again.");
    return call(id, { readOnly: tool.riskLevel === "read", timeoutMs: ms }, async (client, s) => {
      const result = await invoke(client, tool, args, ms, s.ctx("call").secrets);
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
    const out = await session(c, { timeoutMs: listTimeoutMs || 15_000, interactive: true }, async (client, s) => {
      const r = saveSync(id, meta(client, s), await capabilities(client, { ...s, id }));
      await resolveSetup(client, id, Date.now() + 15_000, s.ctx("call").secrets);
      return r;
    })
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

  return { testConnection, syncCapabilities, recheck, inspectDiscovery, callTool, readResource, startOAuth };
}

// OAuth callback (no admin session: the browser comes back from the vendor). Verifies the single-use state,
// exchanges the code with PKCE, then tests + syncs. Returns { tenantId, connectionId, ok, message }.
export async function finishOAuth(store, query, { publicUrl = process.env.PUBLIC_URL, guard = {}, deps = {}, onSync, model = null } = {}) {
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
    await createMcpService(db, { publicUrl, guard, deps, onSync, model }).testConnection(row.id);
    return { ...base, ok: true, message: "Connected." };
  } catch (e) { return { ...base, ok: false, message: e.message }; }
}

// Context values from a context tool's result: ids (and names) of the organization / account / user it returns.
// A list counts only when it has one item, or a default/primary one, or the tool is about organizations/workspaces.
const ORG_WORDS = /organi[sz]ation|^org$|workspace|tenant|portal|realm/;
// What a context tool tells: { values: { organization_id, … }, choice: { key, label, options: [{ value, label }] } | null }.
// One record (or one marked default / primary) gives values; several organizations without a default give a choice.
// A discovered tool that tells the account the calls run in, in any layout: "list_organizations",
// "BooksDemo_list_organizations" (product-prefixed), "crm_get_current_user". No required parameters.
export function isContextTool(d) {
  if (toolRole(d)?.role === "context") return true;
  const req = Array.isArray(d.inputSchema?.required) ? d.inputSchema.required : [];
  return !req.length && looksLikeContext(d.name, d.product || "");
}

function contextValues(tool, payload) {
  const items = mainArray(payload).filter((x) => x && typeof x === "object" && !Array.isArray(x));
  const entity = toolCapability(tool.name).words.filter((w) => !["me", "current", "self", "my", "whoami", "info", "detail", "all"].includes(w)).join("_") || "user";
  const valuesOf = (rec) => {
    const out = {};
    for (const [k, v] of Object.entries(rec)) {
      if (!["string", "number"].includes(typeof v) || String(v).length > 200) continue;
      if (k === "id") out[`${entity}_id`] = v;
      else if (/(_id|Id|_key)$/.test(k)) out[k] = v;
      else if (k === "name" || k === `${entity}_name`) out[`${entity}_name`] = v;
      if (Object.keys(out).length >= 20) break;
    }
    return out;
  };
  const pick = items.length === 1 ? items[0] : items.find((x) => x.is_default === true || x.default === true || x.primary === true || x.is_primary === true);
  if (pick) return { values: valuesOf(pick), choice: null };
  if (items.length < 2 || !ORG_WORDS.test(entity)) return { values: {}, choice: null };
  // The id key the records share ("organization_id", else the entity's id)
  const first = valuesOf(items[0]), key = Object.keys(first).find((k) => k === `${entity}_id`) || Object.keys(first).find((k) => /(_id|Id)$/.test(k));
  if (!key) return { values: {}, choice: null };
  const options = items.slice(0, 50).map((x) => { const v = valuesOf(x); return v[key] == null ? null : { value: String(v[key]), label: String(x.name || x.display_name || x.title || v[`${entity}_name`] || v[key]).slice(0, 120) }; }).filter(Boolean);
  return { values: {}, choice: options.length > 1 ? { key, label: entity.replace(/_/g, " "), options } : null };
}
