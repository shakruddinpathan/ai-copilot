// OpenAPI mock: a generic contacts + invoices REST API (its own openapi.json, bearer tokens, roles, validation).
// Test-only host API for the golden `openapi` set and the unit tests; no product code imports it.
// GET /openapi.json = the spec; POST /__reset = reseed + clear log; GET /__calls = request log. Standalone: node server.js --port 4103
// GET /help/* = a small help site (help/*.html) for the docs-answers golden cases; not logged.

import http from "node:http";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const SPEC_TEXT = readFileSync(new URL("./openapi.json", import.meta.url), "utf8");
export const SPEC = JSON.parse(SPEC_TEXT);
// Help site: /help/ = index.html, /help/<slug> = <slug>.html
const HELP_DIR = new URL("./help/", import.meta.url);
export const HELP_PAGES = Object.fromEntries(readdirSync(HELP_DIR).filter((f) => f.endsWith(".html"))
  .map((f) => [f === "index.html" ? "/help/" : `/help/${f.slice(0, -5)}`, readFileSync(new URL(f, HELP_DIR), "utf8")]));

// The API's own roles (its /api/me returns the expanded permissions)
export const ROLES = {
  admin: ["*"],
  finance: ["invoices:*", "contacts:read"],
  sales: ["contacts:*", "invoices:read"],
  viewer: ["*:read"],
};

const AT = "2026-11-01T10:00:00Z";
export const DEFAULT_USERS = [
  { id: 1, name: "Asha", role: "admin", token: "admin-token" },
  { id: 2, name: "Farhan", role: "finance", token: "finance-token" },
  { id: 3, name: "Meera", role: "sales", token: "sales-token" },
  { id: 4, name: "Vik", role: "viewer", token: "viewer-token" },
];
// Same names as the other golden mocks: Sharma Traders, Acme Pvt Ltd, Ravi Kumar; INV-1001..1003
export const DEFAULT_SEED = {
  contacts: [
    { id: 1, name: "Sharma Traders", email: "accounts@sharmatraders.in", phone: "9811000001", createdAt: AT },
    { id: 2, name: "Acme Pvt Ltd", email: "billing@acme.in", phone: "9811000002", createdAt: AT },
    { id: 3, name: "Ravi Kumar", email: "ravi.kumar@example.com", phone: "9811000003", createdAt: AT },
  ],
  invoices: [
    { id: 1, number: "INV-1001", ccContactIds: [], contactId: 1, amount: 12000, month: "2026-11", status: "unpaid", paidAt: null, createdAt: AT },
    { id: 2, number: "INV-1002", ccContactIds: [], contactId: 2, amount: 5500, month: "2026-10", status: "paid", paidAt: AT, createdAt: AT },
    { id: 3, number: "INV-1003", ccContactIds: [], contactId: 2, amount: 8000, month: "2026-09", status: "overdue", paidAt: null, createdAt: AT },
  ],
};

const STATUSES = ["unpaid", "paid", "overdue", "cancelled"];
const FIELDS = {
  contacts: { name: { type: "string", required: true }, email: { type: "string" }, phone: { type: "string" } },
  invoices: { contactId: { type: "number", required: true, ref: "contacts" }, ccContactIds: { type: "array", ref: "contacts" }, amount: { type: "number", required: true, min: 0.01 }, month: { type: "string" }, status: { type: "string", enum: STATUSES } },
};

export function hasPermission(granted, needed) {
  const n = needed.split(":");
  return granted.some((g) => {
    const p = g.split(":");
    if (p.length === 1 && p[0] === "*") return true;
    return p.length === n.length && p.every((s, i) => s === "*" || s === n[i]);
  });
}

// Pure request handler over a state object → { status, body }
export function createApi(initial = {}) {
  let state;
  const reset = ({ contacts, invoices, users } = initial) => {
    state = {
      contacts: structuredClone(contacts || DEFAULT_SEED.contacts),
      invoices: structuredClone(invoices || DEFAULT_SEED.invoices),
      users: structuredClone(users || DEFAULT_USERS),
    };
  };
  reset();

  const validate = (res, body, partial) => {
    for (const [k, v] of Object.entries(body)) {
      const f = FIELDS[res][k];
      if (!f) return `Unknown field ${k}`;
      if (f.type === "array" && (!Array.isArray(v) || v.some((x) => typeof x !== "number"))) return `${k} must be a list of ids`;
      if (f.type === "number" && (typeof v !== "number" || Number.isNaN(v))) return `${k} must be a number`;
      if (f.type === "string" && typeof v !== "string") return `${k} must be a string`;
      if (f.enum && !f.enum.includes(v)) return `${k} must be one of: ${f.enum.join(", ")}`;
      if (f.min !== undefined && v < f.min) return `${k} must be at least ${f.min}`;
      if (f.ref) for (const id of [].concat(v)) if (!state[f.ref].some((r) => r.id === id)) return `Contact ${id} does not exist`;
    }
    if (!partial) for (const [k, f] of Object.entries(FIELDS[res])) if (f.required && (body[k] === undefined || body[k] === "")) return `${k} is required`;
    return null;
  };
  const nextId = (rows) => (rows.length ? Math.max(...rows.map((r) => r.id)) + 1 : 1);
  const now = () => new Date().toISOString();

  function handle(method, pathname, body = {}, headers = {}, query = {}) {
    const token = String(headers.authorization || "").replace(/^Bearer\s+/i, "");
    const user = token ? state.users.find((u) => u.token === token) : null;
    if (!pathname.startsWith("/api/")) return { status: 404, body: { error: "Not found" } };
    if (!user) return { status: 401, body: { error: "Not logged in" } };
    const permissions = ROLES[user.role] || [];
    if (method === "GET" && pathname === "/api/me") return { status: 200, body: { id: user.id, name: user.name, role: user.role, permissions } };

    const m = pathname.match(/^\/api\/(contacts|invoices)(?:\/([^/]+))?(?:\/(mark-paid))?$/);
    if (!m) return { status: 404, body: { error: "Not found" } };
    const [, res, rawId, action] = m;
    const verb = action ? "mark_paid" : method === "GET" ? "read" : method === "POST" && !rawId ? "create" : method === "PATCH" ? "update" : method === "DELETE" ? "delete" : null;
    if (!verb || (action && (res !== "invoices" || method !== "POST" || !rawId)) || (!rawId && !["read", "create"].includes(verb)) || (rawId && verb === "create")) return { status: 404, body: { error: "Not found" } };
    if (!hasPermission(permissions, `${res}:${verb}`)) return { status: 403, body: { error: `Missing permission ${res}:${verb}` } };
    const rows = state[res];

    if (!rawId && method === "GET") {
      let out = [...rows].sort((a, b) => a.id - b.id);
      const { q, sort, limit, ...filters } = query;
      for (const [k, v] of Object.entries(filters)) out = out.filter((r) => String(r[k]) === String(v));
      if (q) out = out.filter((r) => JSON.stringify(r).toLowerCase().includes(String(q).toLowerCase()));
      if (sort) {
        const desc = sort.startsWith("-"), key = sort.replace(/^-/, "");
        out.sort((a, b) => (a[key] > b[key] ? 1 : a[key] < b[key] ? -1 : 0) * (desc ? -1 : 1));
      }
      if (limit) out = out.slice(0, Number(limit));
      return { status: 200, body: structuredClone(out) };
    }
    if (!rawId && method === "POST") {
      const err = validate(res, body, false);
      if (err) return { status: 422, body: { error: err } };
      const id = nextId(rows);
      const item = res === "invoices"
        ? { id, number: `INV-${1000 + id}`, ccContactIds: [], status: "unpaid", paidAt: null, ...body, createdAt: now() }
        : { id, email: null, phone: null, ...body, createdAt: now() };
      rows.push(item);
      return { status: 201, body: structuredClone(item) };
    }
    const item = rows.find((r) => r.id === Number(rawId));
    if (!item) return { status: 404, body: { error: `${res.slice(0, -1)} ${rawId} not found` } };
    if (verb === "read") return { status: 200, body: structuredClone(item) };
    if (verb === "update") {
      const err = validate(res, body, true);
      if (err) return { status: 422, body: { error: err } };
      Object.assign(item, body);
      return { status: 200, body: structuredClone(item) };
    }
    if (verb === "delete") {
      state[res] = rows.filter((r) => r !== item);
      return { status: 200, body: { deleted: true, id: item.id } };
    }
    if (item.status === "paid") return { status: 409, body: { error: `${item.number} is already paid` } };
    Object.assign(item, { status: "paid", paidAt: now() });
    return { status: 200, body: structuredClone(item) };
  }

  return { handle, reset, data: () => structuredClone({ contacts: state.contacts, invoices: state.invoices }) };
}

// seed: { contacts?, invoices?, users? } (defaults above) → { url, port, calls(), clear(), reset(seed?), data(), stop() }
export async function startOpenapiMock({ seed = {}, port = 0, host = "127.0.0.1" } = {}) {
  const api = createApi(seed);
  let log = [];
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    let raw = "";
    for await (const chunk of req) raw += chunk;
    let body = {};
    try { body = raw.trim() ? JSON.parse(raw) : {}; } catch { body = {}; }
    const reply = (status, data, type = "application/json") => { res.writeHead(status, { "Content-Type": type }); res.end(type === "application/json" ? JSON.stringify(data ?? null) : data); };
    if (req.method === "GET" && url.pathname === "/openapi.json") return reply(200, SPEC_TEXT, "application/json; charset=utf-8");
    if (req.method === "POST" && url.pathname === "/__reset") { api.reset(); log = []; return reply(200, { ok: true }); }
    if (req.method === "GET" && url.pathname === "/__calls") return reply(200, log);
    if (req.method === "GET" && (url.pathname === "/help" || url.pathname.startsWith("/help/"))) {
      const html = HELP_PAGES[url.pathname === "/help" ? "/help/" : url.pathname.replace(/\.html$/, "")];
      return html ? reply(200, html, "text/html; charset=utf-8") : reply(404, "Not found", "text/plain");
    }
    const out = api.handle(req.method, url.pathname, body, req.headers, Object.fromEntries(url.searchParams));
    log.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), ...(req.method !== "GET" && { body }), status: out.status, at: new Date().toISOString() });
    reply(out.status, out.body);
  });
  await new Promise((resolve) => server.listen(port, host, resolve));
  const actual = server.address().port;
  return {
    port: actual,
    url: `http://${host}:${actual}`,
    calls: () => structuredClone(log),
    clear: () => { log = []; },
    reset: (next) => { api.reset(next || seed); log = []; },
    data: () => api.data(),
    stop: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); }),
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const i = process.argv.indexOf("--port");
  const mock = await startOpenapiMock({ port: i > 0 ? Number(process.argv[i + 1]) : 4103 });
  console.log(`OpenAPI mock on ${mock.url} (spec /openapi.json, tokens admin-token | finance-token | sales-token | viewer-token)`);
}
