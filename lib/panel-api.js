// Demo host project: an ad-panel REST API with its own auth, roles and validation.
// Data is in memory and resets on restart. In a real product this is the company's own backend.

import { MODELS } from "./panel-models.js";

// ---- Auth & roles (host project's own permission system) ----
export const ROLE_PERMISSIONS = {
  admin: ["*"],
  finance: ["invoices:*", "advertisers:read", "publishers:read", "campaigns:read"],
  manager: ["advertisers:*", "campaigns:*", "publishers:read", "publishers:create", "publishers:update", "invoices:read"],
  viewer: ["*:read"],
};

export const USERS = [
  { id: 1, name: "Asha", role: "admin", token: "admin-token" },
  { id: 2, name: "Farhan", role: "finance", token: "finance-token" },
  { id: 3, name: "Meera", role: "manager", token: "manager-token" },
  { id: 4, name: "Vik", role: "viewer", token: "viewer-token" },
];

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
  const user = USERS.find((u) => u.token === token);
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
const db = {
  advertisers: [{ id: 1, name: "Acme Shoes", email: "ads@acme.in", createdAt: "2026-10-01T10:00:00Z" }, { id: 2, name: "Nykaa", email: "ads@nykaa.com", createdAt: "2026-10-05T10:00:00Z" }],
  publishers: [{ id: 1, name: "TechBlog India", email: "team@techblog.in", website: "techblog.in", status: "approved", createdAt: "2026-10-02T10:00:00Z" }, { id: 2, name: "ABC Media", email: "hi@abc.media", website: "abc.media", status: "pending", createdAt: "2026-11-02T10:00:00Z" }],
  campaigns: [
    { id: 1, name: "Winter Sale", advertiserId: 1, publisherIds: [1], payout: 50, status: "active", createdAt: "2026-11-01T10:00:00Z" },
    { id: 2, name: "Summer Sale", advertiserId: 2, publisherIds: [], payout: 40, status: "paused", createdAt: "2026-06-01T10:00:00Z" },
  ],
  invoices: [
    { id: 1, number: "INV-1021", advertiserId: 1, amount: 12000, month: "2026-09", status: "paid", paidAt: "2026-10-03T10:00:00Z", createdAt: "2026-10-01T10:00:00Z" },
    { id: 2, number: "INV-1022", advertiserId: 2, amount: 8000, month: "2026-10", status: "unpaid", paidAt: null, createdAt: "2026-11-01T10:00:00Z" },
    { id: 3, number: "INV-1023", advertiserId: 1, amount: 15000, month: "2026-10", status: "unpaid", paidAt: null, createdAt: "2026-11-02T10:00:00Z" },
    { id: 4, number: "INV-1024", advertiserId: 2, amount: 9500, month: "2026-11", status: "unpaid", paidAt: null, createdAt: "2026-12-01T10:00:00Z" },
  ],
};

export const getDb = () => db;
// Serverless hosting keeps the demo data in the database between function instances
export const exportPanelState = () => structuredClone(db);
export function importPanelState(state) { for (const k of Object.keys(db)) if (Array.isArray(state?.[k])) db[k] = structuredClone(state[k]); }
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
      for (const id of Array.isArray(value) ? value : [value]) if (!db[target].some((r) => r.id === id)) return `${f.ref} ${id} does not exist`;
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
  let rows = db[resource];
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
const find = (resource, id) => db[resource].find((x) => x.id === Number(id));
const read = (resource) => (req) => {
  const item = find(resource, req.params.id);
  return item ? { status: 200, body: item } : { status: 404, body: { error: `${resource} ${req.params.id} not found` } };
};
const create = (resource) => (req) => {
  const err = validate(resource, req.body);
  if (err) return { status: 422, body: { error: err } };
  const list = db[resource];
  const item = { id: nextId(list), ...defaults(resource), ...req.body, createdAt: now() };
  if (resource === "invoices") item.number = `INV-${1020 + item.id}`;
  list.push(item);
  return { status: 201, body: item };
};
const update = (resource) => (req) => {
  const item = find(resource, req.params.id);
  if (!item) return { status: 404, body: { error: `${resource} ${req.params.id} not found` } };
  const err = validate(resource, req.body, { partial: true });
  if (err) return { status: 422, body: { error: err } };
  Object.assign(item, req.body);
  return { status: 200, body: item };
};
const remove = (resource) => (req) => {
  const item = find(resource, req.params.id);
  if (!item) return { status: 404, body: { error: `${resource} ${req.params.id} not found` } };
  db[resource].splice(db[resource].indexOf(item), 1);
  return { status: 200, body: { deleted: true, id: item.id } };
};
const markPaid = (req) => {
  const item = find("invoices", req.params.id);
  if (!item) return { status: 404, body: { error: `invoice ${req.params.id} not found` } };
  if (item.status === "paid") return { status: 409, body: { error: `${item.number} is already paid` } };
  Object.assign(item, { status: "paid", paidAt: now() });
  return { status: 200, body: item };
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

// Returns { status, body }, or null if the route is not part of the panel API
export function handlePanelApi(method, pathname, body, headers = {}, query = {}) {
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
