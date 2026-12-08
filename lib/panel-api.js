// Demo host project: an ad-panel REST API with its own auth, roles and validation.
// Data lives in Postgres under the demo tenant (tables demo_*). In a real product this is the company's own backend.

import { MODELS } from "./panel-models.js";

// ---- Auth & roles (host project's own permission system) ----
export const ROLE_PERMISSIONS = {
  admin: ["*"],
  finance: ["invoices:*", "advertisers:read", "publishers:read", "campaigns:read"],
  manager: ["advertisers:*", "campaigns:*", "publishers:read", "publishers:create", "publishers:update", "invoices:read"],
  viewer: ["*:read"],
};

// The demo tenant's tables (store.tenant(id)); set for the duration of each synchronous request
let tdb = null;
const pub = (row) => { if (!row) return row; const { tenantId: _t, ...rest } = row; return rest; };
export const panelUsers = (db) => db.all("panelUsers").map(pub);

export function hasPermission(granted, needed) {
  const n = needed.split(":");
  return granted.some((g) => {
    const p = g.split(":");
    if (p.length === 1 && p[0] === "*") return true;
    return p.length === n.length && p.every((seg, i) => seg === "*" || seg === n[i]);
  });
}

function authenticate(req) {
  const token = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  const user = token ? pub(tdb.get("panelUsers", { token })) : null;
  if (!user) return { status: 401, body: { error: "Not logged in" } };
  req.user = { ...user, permissions: ROLE_PERMISSIONS[user.role] || [] };
}

function requirePermission(permission) {
  return (req) => {
    const err = authenticate(req);
    if (err) return err;
    if (!hasPermission(req.user.permissions, permission)) return { status: 403, body: { error: `Missing permission ${permission}` } };
  };
}

// ---- Data ----
const now = () => new Date().toISOString();
const RESOURCES = ["advertisers", "publishers", "campaigns", "invoices"];
const rowsOf = (resource) => tdb.all(resource).map(pub).sort((a, b) => a.id - b.id);
// Everything in the panel, for the demo page
export const panelData = (db) => Object.fromEntries(RESOURCES.map((r) => [r, db.all(r).map(pub).sort((a, b) => a.id - b.id)]));
const nextId = (list) => (list.length ? Math.max(...list.map((x) => x.id)) + 1 : 1);

// ---- Backend validation (driven by the models) ----
function validate(resource, body, { partial = false } = {}) {
  const fields = MODELS[resource].fields;
  for (const [key, value] of Object.entries(body)) {
    const f = fields[key];
    if (!f) return `Unknown field ${key}`;
    if (f.readOnly) return `${key} is read-only`;
    if (f.enum && !f.enum.includes(value)) return `${key} must be one of: ${f.enum.join(", ")}`;
    if (f.type === Number && (typeof value !== "number" || Number.isNaN(value))) return `${key} must be a number`;
    if (f.min !== undefined && value < f.min) return `${key} must be at least ${f.min}`;
    if (f.ref) {
      const target = f.ref.toLowerCase() + "s";
      for (const id of Array.isArray(value) ? value : [value]) if (!tdb.get(target, { id })) return `${f.ref} ${id} does not exist`;
    }
  }
  if (!partial) for (const [key, f] of Object.entries(fields)) if (f.required && (body[key] === undefined || body[key] === "")) return `${key} is required`;
  return null;
}

function defaults(resource) {
  const out = {};
  for (const [key, f] of Object.entries(MODELS[resource].fields)) if (f.default !== undefined) out[key] = structuredClone(f.default);
  return out;
}

// ---- Generic handlers ----
const list = (resource) => (req) => {
  let rows = rowsOf(resource);
  const { q, sort, limit, ...filters } = req.query;
  for (const [k, v] of Object.entries(filters)) rows = rows.filter((r) => String(r[k]) === v);
  if (q) rows = rows.filter((r) => JSON.stringify(r).toLowerCase().includes(q.toLowerCase()));
  if (sort) {
    const desc = sort.startsWith("-"), key = sort.replace(/^-/, "");
    rows = [...rows].sort((a, b) => (a[key] > b[key] ? 1 : a[key] < b[key] ? -1 : 0) * (desc ? -1 : 1));
  }
  if (limit) rows = rows.slice(0, Number(limit));
  return { status: 200, body: rows };
};
const find = (resource, id) => pub(tdb.get(resource, { id: Number(id) }));
const read = (resource) => (req) => {
  const item = find(resource, req.params.id);
  return item ? { status: 200, body: item } : { status: 404, body: { error: `${resource} ${req.params.id} not found` } };
};
const create = (resource) => (req) => {
  const err = validate(resource, req.body);
  if (err) return { status: 422, body: { error: err } };
  const item = { id: nextId(rowsOf(resource)), ...defaults(resource), ...req.body, createdAt: now() };
  if (resource === "invoices") item.number = `INV-${1020 + item.id}`;
  return { status: 201, body: pub(tdb.insert(resource, item)) };
};
const update = (resource) => (req) => {
  const item = find(resource, req.params.id);
  if (!item) return { status: 404, body: { error: `${resource} ${req.params.id} not found` } };
  const err = validate(resource, req.body, { partial: true });
  if (err) return { status: 422, body: { error: err } };
  return { status: 200, body: pub(tdb.update(resource, { id: item.id }, req.body)[0]) };
};
const remove = (resource) => (req) => {
  const item = find(resource, req.params.id);
  if (!item) return { status: 404, body: { error: `${resource} ${req.params.id} not found` } };
  tdb.remove(resource, { id: item.id });
  return { status: 200, body: { deleted: true, id: item.id } };
};
const markPaid = (req) => {
  const item = find("invoices", req.params.id);
  if (!item) return { status: 404, body: { error: `invoice ${req.params.id} not found` } };
  if (item.status === "paid") return { status: 409, body: { error: `${item.number} is already paid` } };
  return { status: 200, body: pub(tdb.update("invoices", { id: item.id }, { status: "paid", paidAt: now() })[0]) };
};

// ---- Tiny express-style router ----
const routes = [];
const router = Object.fromEntries(["get", "post", "patch", "delete"].map((m) => [m, (path, ...handlers) => routes.push({ method: m.toUpperCase(), path, handlers })]));

router.get("/api/me", (req) => authenticate(req) || { status: 200, body: { id: req.user.id, name: req.user.name, role: req.user.role, permissions: req.user.permissions } });

router.get("/api/advertisers", requirePermission("advertisers:read"), list("advertisers"));
router.get("/api/advertisers/:id", requirePermission("advertisers:read"), read("advertisers"));
router.post("/api/advertisers", requirePermission("advertisers:create"), create("advertisers"));
router.patch("/api/advertisers/:id", requirePermission("advertisers:update"), update("advertisers"));
router.delete("/api/advertisers/:id", requirePermission("advertisers:delete"), remove("advertisers"));

router.get("/api/publishers", requirePermission("publishers:read"), list("publishers"));
router.get("/api/publishers/:id", requirePermission("publishers:read"), read("publishers"));
router.post("/api/publishers", requirePermission("publishers:create"), create("publishers"));
router.patch("/api/publishers/:id", requirePermission("publishers:update"), update("publishers"));
router.delete("/api/publishers/:id", requirePermission("publishers:delete"), remove("publishers"));

router.get("/api/campaigns", requirePermission("campaigns:read"), list("campaigns"));
router.get("/api/campaigns/:id", requirePermission("campaigns:read"), read("campaigns"));
router.post("/api/campaigns", requirePermission("campaigns:create"), create("campaigns"));
router.patch("/api/campaigns/:id", requirePermission("campaigns:update"), update("campaigns"));
router.delete("/api/campaigns/:id", requirePermission("campaigns:delete"), remove("campaigns"));

router.get("/api/invoices", requirePermission("invoices:read"), list("invoices"));
router.get("/api/invoices/:id", requirePermission("invoices:read"), read("invoices"));
router.post("/api/invoices", requirePermission("invoices:create"), create("invoices"));
router.patch("/api/invoices/:id", requirePermission("invoices:update"), update("invoices"));
router.delete("/api/invoices/:id", requirePermission("invoices:delete"), remove("invoices"));
router.post("/api/invoices/:id/mark-paid", requirePermission("invoices:mark_paid"), markPaid);

// Returns { status, body }, or null if the route is not part of the panel API. db = the demo tenant's store.
export function handlePanelApi(db, method, pathname, body, headers = {}, query = {}) {
  if (!db) return pathname.startsWith("/api/") ? { status: 503, body: { error: "The demo panel is not set up. Run: npm run seed" } } : null;
  tdb = db;
  try { return route(method, pathname, body, headers, query); } finally { tdb = null; }
}
function route(method, pathname, body, headers, query) {
  for (const r of routes) {
    if (r.method !== method) continue;
    const keys = [];
    const re = new RegExp("^" + r.path.replace(/:(\w+)/g, (_, k) => (keys.push(k), "([^/]+)")) + "$");
    const m = pathname.match(re);
    if (!m) continue;
    const req = { method, headers, body: body || {}, query, params: Object.fromEntries(keys.map((k, i) => [k, decodeURIComponent(m[i + 1])])) };
    for (const h of r.handlers) {
      const out = h(req);
      if (out) return out;
    }
  }
  return pathname.startsWith("/api/") ? { status: 404, body: { error: "Not found" } } : null;
}
