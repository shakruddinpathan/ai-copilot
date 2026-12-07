// Generic record access driven by the manifest: HTTP client, entity lookup,
// natural-language record resolution and value normalization/validation.

import { singular } from "./discovery.js";

export function createHttp(baseUrl, headers = {}) {
  return async (method, path, { query, body } = {}) => {
    let url = baseUrl + path;
    if (query && Object.keys(query).length) url += "?" + new URLSearchParams(query);
    const res = await fetch(url, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch { data = text; }
    return { ok: res.ok, status: res.status, data };
  };
}

export const norm = (s) => String(s ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
export const fillPath = (p, id) => p.replace(/\{[^}]+\}/, encodeURIComponent(id));
export const errorText = (res) => (typeof res.data === "object" ? res.data?.error || res.data?.message || JSON.stringify(res.data) : String(res.data)) || `HTTP ${res.status}`;

export function findEntity(manifest, name) {
  const raw = norm(name);
  if (!raw) return null;
  const key = singular(raw.replace(/ /g, "_"));
  return manifest.entities[key] || Object.values(manifest.entities).find((e) => [e.plural, e.label, e.name].map(norm).includes(raw) || norm(e.label) === norm(key)) || null;
}

export function describe(entity, r) {
  if (!r) return entity.label;
  const id = r[entity.idField];
  const disp = entity.displayField !== entity.idField ? r[entity.displayField] : null;
  return `${entity.label} ${disp ? `"${disp}" ` : ""}(#${id})`;
}

// Generic vocabulary for status-like enums. Only used when the word is not already an exact enum value.
const SYNONYMS = {
  active: ["enabled", "live", "running", "on", "resume", "resumed", "start", "started", "activate", "unpause"],
  paused: ["pause", "stopped", "on hold", "hold", "suspended", "inactive", "disabled", "off"],
  paid: ["settled", "cleared", "payed"],
  unpaid: ["due", "outstanding", "open", "not paid", "pending payment"],
  cancelled: ["canceled", "cancel", "void", "voided"],
  canceled: ["cancelled", "cancel", "void", "voided"],
  approved: ["approve", "accepted", "accept", "verified"],
  blocked: ["block", "banned", "ban", "rejected", "reject"],
  pending: ["waiting", "awaiting", "in review", "under review", "review"],
  ended: ["finished", "completed", "complete", "closed", "end", "over"],
  overdue: ["late", "past due"],
  archived: ["archive"],
  draft: ["drafts"],
};

function lev(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
}

// Map a natural word to a real enum value: exact, synonym, then (optionally) fuzzy
export function matchEnum(values, raw, fuzzy = true) {
  const w = norm(raw);
  const exact = values.filter((v) => norm(v) === w);
  if (exact.length) return { value: exact[0] };
  const syn = values.filter((v) => (SYNONYMS[norm(v)] || []).includes(w));
  if (syn.length === 1) return { value: syn[0] };
  if (syn.length > 1) return { ambiguous: syn };
  if (!fuzzy || w.length < 3) return {};
  const close = values.filter((v) => { const n = norm(v); return n.startsWith(w) || (w.length >= 4 && lev(n, w) <= (w.length > 6 ? 2 : 1)); });
  if (close.length === 1) return { value: close[0] };
  return close.length > 1 ? { ambiguous: close } : {};
}

export async function fetchAll(entity, ctx) {
  if (ctx.cache.has(entity.name)) return ctx.cache.get(entity.name);
  const a = entity.actions.list;
  if (!a) return { error: `There is no way to list ${entity.plural} in this app.` };
  const res = await ctx.http(a.method, a.path);
  if (!res.ok) return { error: errorText(res), status: res.status };
  const d = res.data;
  const rows = Array.isArray(d) ? d : d?.data || d?.items || d?.results || d?.rows || d?.[entity.plural] || [];
  const out = { rows };
  ctx.cache.set(entity.name, out);
  return out;
}

const STOP = new Set("the a an my our this that of with called named for which is record records one item please".split(" "));
const DESC = new Set(["latest", "newest", "last", "recent", "most", "youngest"]);
const ASC = new Set(["oldest", "first", "earliest"]);

function sortField(entity) {
  const f = entity.fields;
  return ["createdAt", "created_at", "date", "updatedAt"].find((k) => f[k]) || Object.keys(f).find((k) => f[k].type === "date") || entity.idField;
}

// Parse "latest unpaid", "Acme", "paused campaigns" into filters + order + free text
export function parseQuery(entity, text) {
  const words = norm(text).split(" ").filter(Boolean);
  const entityWords = new Set([entity.name, entity.plural, ...entity.label.split(" ")].map(norm));
  const filters = {};
  let order = null;
  const rest = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i], pair = words[i + 1] ? `${w} ${words[i + 1]}` : null;
    if (DESC.has(w)) { order = "desc"; continue; }
    if (ASC.has(w)) { order = "asc"; continue; }
    let hit = false;
    for (const [k, f] of Object.entries(entity.fields)) {
      if (!f.enum || filters[k]) continue;
      const m = (pair && matchEnum(f.enum, pair, false).value) ? { value: matchEnum(f.enum, pair, false).value, two: true } : matchEnum(f.enum, w, false);
      if (m.value) { filters[k] = m.value; hit = true; if (m.two) i++; break; }
    }
    if (!hit && !STOP.has(w) && !entityWords.has(w)) rest.push(w);
  }
  return { filters, order, terms: rest };
}

const haystack = (entity, r) => norm(entity.searchFields.map((k) => r[k]).join(" "));

async function applyQuery(entity, rows, q, ctx) {
  let out = rows.filter((r) => Object.entries(q.filters).every(([k, v]) => String(r[k]) === String(v)));
  if (q.terms.length) {
    const phrase = q.terms.join(" ");
    let byText = out.filter((r) => q.terms.every((t) => haystack(entity, r).includes(t)));
    if (!byText.length) {
      // Try the words as the name of a related record ("invoice for Acme")
      for (const rel of entity.relations) {
        const target = ctx.manifest.entities[rel.entity];
        const { rows: refs = [] } = await fetchAll(target, ctx);
        const ids = refs.filter((x) => q.terms.every((t) => haystack(target, x).includes(t))).map((x) => String(x[target.idField]));
        if (!ids.length) continue;
        byText = out.filter((r) => [].concat(r[rel.field] ?? []).some((v) => ids.includes(String(v))));
        if (byText.length) break;
      }
    }
    const exact = byText.filter((r) => entity.searchFields.some((k) => norm(r[k]) === phrase));
    out = exact.length ? exact : byText;
  }
  if (q.order) {
    const k = sortField(entity), dir = q.order === "desc" ? -1 : 1;
    out = [...out].sort((a, b) => (a[k] > b[k] ? 1 : a[k] < b[k] ? -1 : 0) * dir);
  }
  return out;
}

export async function searchRecords(entity, { query = "", filters = {}, sort, limit = 10 } = {}, ctx) {
  const all = await fetchAll(entity, ctx);
  if (all.error) return all;
  const q = parseQuery(entity, query);
  for (const [k, v] of Object.entries(filters || {})) {
    const f = entity.fields[k] || entity.fields[resolveFieldName(entity, k) || ""];
    const key = entity.fields[k] ? k : resolveFieldName(entity, k);
    if (!key) continue;
    q.filters[key] = f?.enum ? matchEnum(f.enum, v).value ?? v : v;
  }
  if (sort) q.order = String(sort).startsWith("-") || /desc|latest|newest/i.test(sort) ? "desc" : "asc";
  const rows = await applyQuery(entity, all.rows, q, ctx);
  return { total: rows.length, rows: rows.slice(0, Math.min(Number(limit) || 10, 50)) };
}

// Find exactly one record from the user's words: id, code/number, name, or a description like "latest unpaid"
export async function resolveRecord(entity, ref, ctx) {
  const all = await fetchAll(entity, ctx);
  if (all.error) return all;
  const rows = all.rows;
  if (ref && typeof ref === "object") ref = ref[entity.idField] ?? ref.id ?? Object.values(ref)[0];
  let s = String(ref ?? "").trim().replace(/^#/, "");
  const hint = s.match(/\(?#(\d+)\)?/);
  if (hint && rows.some((r) => String(r[entity.idField]) === hint[1])) s = hint[1];
  const words = norm(s).split(" ").filter((w) => w && ![entity.name, entity.plural, ...entity.label.split(" ")].includes(w) && !STOP.has(w));
  if (!words.length) return rows.length === 1 ? { record: rows[0] } : { empty: true, options: rows };
  const byId = rows.filter((r) => String(r[entity.idField]) === s);
  const exact = rows.filter((r) => entity.searchFields.some((k) => norm(r[k]) === norm(s)));
  const digits = /^\d+$/.test(s) ? rows.filter((r) => entity.searchFields.some((k) => (String(r[k] ?? "").match(/\d+/g) || []).includes(s))) : [];
  const direct = [...new Set([...byId, ...exact, ...digits])];
  if (direct.length === 1) return { record: direct[0] };
  if (direct.length > 1) return { ambiguous: direct };
  const q = parseQuery(entity, s);
  const found = await applyQuery(entity, rows, q, ctx);
  if (!found.length) return { notFound: true };
  if (q.order || found.length === 1) return { record: found[0] };
  return { ambiguous: found };
}

export function resolveFieldName(entity, name) {
  const fields = Object.keys(entity.fields);
  if (entity.fields[name]) return name;
  const n = norm(name).replace(/ /g, "");
  return fields.find((k) => norm(k).replace(/ /g, "") === n)
    || fields.find((k) => entity.fields[k].ref && [entity.fields[k].ref, entity.fields[k].ref + "s"].map((x) => norm(x).replace(/ /g, "")).includes(singular(n)) )
    || fields.find((k) => norm(k).replace(/ /g, "").replace(/ids?$/, "") === n.replace(/ids?$/, ""))
    || null;
}

function coerceScalar(f, v) {
  if (f.type === "number") {
    if (typeof v === "number") return { value: v };
    const m = String(v).trim().toLowerCase().replace(/[,₹$€£\s]|inr|usd|rs\.?/g, "").match(/^(-?\d+(?:\.\d+)?)(k|m|l|lakh)?$/);
    if (!m) return { error: `must be a number` };
    const mult = { k: 1e3, m: 1e6, l: 1e5, lakh: 1e5 }[m[2]] || 1;
    return { value: Number(m[1]) * mult };
  }
  if (f.type === "boolean") {
    if (typeof v === "boolean") return { value: v };
    const w = norm(v);
    if (["true", "yes", "on", "enabled", "1"].includes(w)) return { value: true };
    if (["false", "no", "off", "disabled", "0"].includes(w)) return { value: false };
    return { error: "must be yes or no" };
  }
  if (f.type === "date") {
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? { error: "must be a date" } : { value: d.toISOString() };
  }
  return { value: typeof v === "object" ? JSON.stringify(v) : String(v) };
}

// Normalize the AI's proposed values against the manifest. Returns values + anything that needs the user.
export async function normalizeData(entity, data, mode, ctx, current = null) {
  const allowed = entity.actions[mode]?.fields || Object.keys(entity.fields).filter((k) => !entity.fields[k].readOnly);
  const out = { values: {}, display: {}, errors: [], questions: [], missing: [], followUps: [] };
  for (const [rawKey, raw] of Object.entries(data || {})) {
    const key = resolveFieldName(entity, rawKey);
    if (!key) {
      // Inverse side of a relation (e.g. "campaigns" on a publisher): becomes a follow-up update of the other entity
      const owner = Object.values(ctx.manifest.entities).find((b) => [b.name, b.plural, b.label].map(norm).includes(norm(rawKey).replace(/ ids?$/, "")) && b.relations.some((r) => r.entity === entity.name));
      if (owner && mode === "create") {
        const rel = owner.relations.find((r) => r.entity === entity.name);
        const targets = raw && typeof raw === "object" && !Array.isArray(raw) ? raw.add ?? raw.set ?? Object.values(raw)[0] : raw;
        for (const t of [].concat(targets)) out.followUps.push({ entity: owner.name, record: String(t), field: rel.field, many: rel.many });
        continue;
      }
    }
    if (!key) { out.errors.push(`Unknown field "${rawKey}". Valid fields: ${allowed.join(", ")}`); continue; }
    const f = entity.fields[key];
    if (f.readOnly || !allowed.includes(key)) { out.errors.push(`"${key}" cannot be ${mode === "create" ? "set" : "changed"} here`); continue; }
    if (raw === null || raw === "") { out.values[key] = null; continue; }

    if (f.ref) {
      const target = ctx.manifest.entities[f.ref];
      let items = raw, op = "set";
      if (f.many && raw && typeof raw === "object" && !Array.isArray(raw)) { op = raw.add !== undefined ? "add" : raw.remove !== undefined ? "remove" : "set"; items = raw.add ?? raw.remove ?? raw.set ?? []; }
      else if (f.many && !Array.isArray(raw)) op = "add";
      const ids = [], names = [];
      for (const item of [].concat(items)) {
        const r = await resolveRecord(target, item, ctx);
        if (r.error) { out.errors.push(r.error); continue; }
        if (r.notFound) { out.errors.push(`No ${target.label} matches "${item}"`); continue; }
        if (r.ambiguous) { out.questions.push({ field: key, text: `Which ${target.label} did you mean: ${r.ambiguous.slice(0, 5).map((x) => describe(target, x)).join(", ")}?` }); continue; }
        ids.push(r.record[target.idField]); names.push(describe(target, r.record));
      }
      if (!f.many) { if (ids.length) { out.values[key] = ids[0]; out.display[key] = names[0]; } continue; }
      const existing = [].concat(current?.[key] ?? []);
      const next = op === "add" ? [...new Set([...existing, ...ids])] : op === "remove" ? existing.filter((x) => !ids.includes(x)) : ids;
      out.values[key] = next; out.display[key] = `${op === "set" ? "" : op + " "}${names.join(", ")}`;
      continue;
    }
    if (f.enum) {
      const m = matchEnum(f.enum, raw);
      if (m.value !== undefined) out.values[key] = m.value;
      else if (m.ambiguous) out.questions.push({ field: key, text: `Which ${key} did you mean: ${m.ambiguous.join(" or ")}?` });
      else out.errors.push(`"${raw}" is not a valid ${key}. Options: ${f.enum.join(", ")}`);
      continue;
    }
    const c = coerceScalar(f, raw);
    if (c.error) { out.errors.push(`${key} ${c.error} (got "${raw}")`); continue; }
    if (f.min !== undefined && c.value < f.min) { out.errors.push(`${key} must be at least ${f.min}`); continue; }
    if (f.max !== undefined && c.value > f.max) { out.errors.push(`${key} must be at most ${f.max}`); continue; }
    out.values[key] = c.value;
  }
  if (mode === "create") {
    for (const k of allowed) {
      const f = entity.fields[k];
      if (f.required && f.default === undefined && out.values[k] === undefined && !out.questions.some((q) => q.field === k)) out.missing.push(k);
    }
  }
  return out;
}
