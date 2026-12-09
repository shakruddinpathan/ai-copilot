// Parameter classification per capability (cached on the tool row at sync): business = what a person knows (asked
// in plain words), reference = the id of another record (looked up by name), internal = org/account ids,
// pagination, query/option objects, flags, single-value enums and defaults (filled by code, never asked or shown).
// Also: the model-facing schema (business + reference names only), assembling the real nested arguments, and
// filling internal fields from defaults, the connection's context and earlier results.
import { nameWords, singular, toolCapability } from "./catalog.js";
import { toModelSchema, validate } from "./schema.js";

const MAX_DEPTH = 4;
const MAX_FIELDS = 60;
// Always internal: the account/tenant the call runs in
const ORG = new Set(["org", "organization", "organisation", "tenant", "workspace", "realm", "portal", "instance", "environment", "env", "datacenter", "dc", "subdomain", "region"]);
// Internal only when the connection's context knows a value for them (else a reference: "company of a contact")
const MAYBE_ORG = new Set(["account", "company", "business", "site", "store", "shop", "team", "project", "space", "owner", "user"]);
const PAGING = /^(page|page_?(no|num|number|index)|per_?page|page_?size|limit|offset|skip|top|cursor|next_?cursor|after|starting_?after|next_?(page_?)?token|page_?token|continuation_?token|max_?results|sort|sort_?(by|column|field|order|dir|direction)|order_?(by|direction)|direction)$/i;
const OPTIONS = /^(fields|expand|include|includes|embed|select|format|response_?format|output_?format|verbose|debug|dry_?run|pretty|locale|lang|timezone|tz|api_?version|version|trace|request_?id|idempotency_?key|callback_?url|view|mode|raw)$/i;
const SEARCH = /^(q|query|search|search_?text|search_?term|term|keyword|keywords|text|filter|name|.*_name|display_?name|title|email)$/i;
const REF = /^(.*?)[_-]?(id|ids|uuid|key)$/i;
// Wrapper objects whose fields are flattened (classified one by one): every word of the key is a wrapper word
// (path_variables, query_params, request_body, url_params, form_data, …); any other object is one business field
const CONTAINER_WORDS = new Set(["body", "data", "payload", "param", "params", "parameter", "query", "querystring", "path", "url", "route", "uri", "variable", "var", "vars", "request", "req", "input", "argument", "arg", "args", "option", "filter", "attribute", "property", "record", "item", "field", "form", "json", "header", "content", "string"]);
const isContainer = (key) => { const ws = nameWords(key).map(singular); return ws.length > 0 && ws.every((w) => CONTAINER_WORDS.has(w)); };
const MAX_FIELD_SCHEMA = 8 * 1024;

const words = (s) => nameWords(s).map(singular);
const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
const typeOf = (p) => (Array.isArray(p?.type) ? p.type.find((t) => t !== "null") : p?.type) || (p?.properties ? "object" : p?.items ? "array" : Array.isArray(p?.enum) ? typeof p.enum[0] : null);
const resolve = (p, root) => {
  for (let i = 0; i < 8 && p?.$ref && typeof p.$ref === "string" && p.$ref.startsWith("#/"); i++) p = p.$ref.slice(2).split("/").reduce((n, k) => n?.[k], root);
  if (p && Array.isArray(p.allOf)) p = p.allOf.reduce((a, x) => ({ ...a, ...resolve(x, root), properties: { ...(a.properties || {}), ...(resolve(x, root)?.properties || {}) }, required: [...(a.required || []), ...(resolve(x, root)?.required || [])] }), { ...p, allOf: undefined });
  const u = p && (p.anyOf || p.oneOf);
  if (Array.isArray(u)) { const opts = u.filter((x) => x && x.type !== "null"); if (opts.length === 1) p = { ...resolve(opts[0], root), ...(p.description && { description: p.description }) }; }
  return p && typeof p === "object" ? p : {};
};
const human = (k) => nameWords(k).join(" ");

// One leaf → { kind, entity?, fill? }. contextKeys: normalized keys the connection's context knows.
function leafKind(key, p, { required, toolName, contextKeys }) {
  const t = typeOf(p), w = words(key);
  if (p.const !== undefined) return { kind: "internal", fill: { value: p.const } };
  if (Array.isArray(p.enum) && p.enum.length === 1) return { kind: "internal", fill: { value: p.enum[0] } };
  const m = key.match(REF), base = m ? words(m[1]) : w;
  const orgish = (set) => (base.length ? base : w).every((x) => set.has(x)) && (base.length || w.length);
  if (orgish(ORG)) return { kind: "internal", fill: { context: true } };
  if (orgish(MAYBE_ORG) && contextKeys.has(norm(key))) return { kind: "internal", fill: { context: true } };
  if (PAGING.test(key)) return { kind: "internal", fill: required ? { paging: /page$|page_?(no|num|number|index)$/i.test(key) ? 1 : /size|limit|per_?page|max|top|count/i.test(key) ? Math.min(Number(p.maximum) || 25, 25) : null } : null };
  if (OPTIONS.test(key)) return { kind: "internal", fill: p.default !== undefined ? { value: p.default } : null };
  if (t === "boolean" && (!required || p.default !== undefined)) return { kind: "internal", fill: p.default !== undefined && required ? { value: p.default } : null };
  if (p.default !== undefined && !required) return { kind: "internal", fill: null };
  if (t === "object" && !Object.keys(p.properties || {}).length) return { kind: "internal", fill: required ? { value: {} } : null };
  if (contextKeys.has(norm(key))) return { kind: "internal", fill: { context: true } };
  if (m && ["string", "integer", "number", "array", null].includes(t)) {
    const entity = base.length ? base.join(" ") : toolCapability(toolName || "").words.join(" ") || "record";
    return { kind: "reference", entity, many: t === "array" || /ids$/i.test(key) };
  }
  return { kind: "business" };
}

// Input schema → [{ path, key, arg, kind, entity?, many?, required, type, enum?, title, description, fill? }]
export function classifyParams(schema, { toolName = "", context = {} } = {}) {
  const root = schema && typeof schema === "object" ? schema : {};
  const contextKeys = new Set(Object.keys(context || {}).flatMap((k) => [norm(k), alias(norm(k)), alias(norm(k)).replace(/^organization/, "org")]));
  const out = [];
  const walk = (s, path, req, depth) => {
    const node = resolve(s, root), props = node.properties && typeof node.properties === "object" ? node.properties : {};
    const reqs = new Set(Array.isArray(node.required) ? node.required : []);
    for (const [key, raw] of Object.entries(props)) {
      if (out.length >= MAX_FIELDS) return;
      const p = resolve(raw, root), required = req && reqs.has(key), t = typeOf(p);
      if (t === "object" && Object.keys(p.properties || {}).length && depth < MAX_DEPTH) {
        // Flatten wrappers and objects holding internal values (org ids, paging); keep other objects whole
        const inner = Object.entries(p.properties).some(([k2, c]) => { const r = resolve(c, root); return !(typeOf(r) === "object" && r.properties) && leafKind(k2, r, { required: false, toolName, contextKeys }).kind === "internal"; });
        if (isContainer(key) || inner) {
          // The container itself: always sent when required (even if every field in it is optional and empty)
          if (required) out.push({ path: [...path, key], key, kind: "internal", required: true, type: "object", container: true, fill: { value: {} }, title: null, description: null });
          walk(p, [...path, key], required, depth + 1);
          continue;
        }
      }
      const k = leafKind(key, p, { required, toolName, contextKeys });
      // Object / array business fields keep their schema (with the root's definitions for $refs) for the model
      const sub = k.kind === "business" && (t === "object" || t === "array") ? { ...raw, ...(root.$defs && { $defs: root.$defs }), ...(root.definitions && { definitions: root.definitions }) } : null;
      out.push({
        path: [...path, key], key, kind: k.kind, required, type: t || "string",
        ...(k.entity && { entity: k.entity, many: !!k.many }), ...(k.fill && { fill: k.fill }),
        ...(Array.isArray(p.enum) && p.enum.length > 1 && { enum: p.enum.slice(0, 50) }),
        title: String(p.title || "").slice(0, 80) || null, description: String(p.description || "").slice(0, 200) || null,
        ...(p.format && { format: String(p.format) }), ...(p.default !== undefined && { default: p.default }), ...(sub && JSON.stringify(sub).length <= MAX_FIELD_SCHEMA && { schema: sub }),
      });
    }
  };
  walk(root, [], true, 0);
  // Model-facing names: the key, or the reference's entity ("customer_id" → "customer"); unique and model-safe
  const used = new Set();
  for (const f of out) {
    if (f.kind === "internal") continue;
    let a = (f.kind === "reference" ? f.entity.replace(/\s+/g, "_") + (f.many ? "s" : "") : f.key).replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 60) || "value";
    if (used.has(a)) a = f.path.join("_").replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 60);
    used.add(a); f.arg = a;
  }
  return out;
}

export const userFields = (fields = []) => fields.filter((f) => f.kind !== "internal");
// Internal values filled automatically (not the wrapper objects themselves)
export const autoFields = (fields = []) => fields.filter((f) => f.kind === "internal" && !f.container);
export const labelOf = (f) => String(f.title || (f.kind === "reference" ? f.entity : human(f.key))).toLowerCase();

// What the model sees: business fields as they are, references as names, nothing internal
export function modelSchema(fields, level = 0) {
  const properties = {}, required = [];
  for (const f of userFields(fields)) {
    const desc = f.kind === "reference"
      ? `The ${f.entity}${f.many ? "s" : ""} by name, in the user's words${f.many ? " (a list)" : ""}. The server finds the record.`
      : (f.description || f.title || human(f.key));
    const s = f.kind === "reference"
      ? (f.many ? { type: "array", items: { type: "string" } } : { type: "string" })
      : f.schema ? toModelSchema({ type: "object", properties: { v: f.schema }, ...(f.schema.$defs && { $defs: f.schema.$defs }), ...(f.schema.definitions && { definitions: f.schema.definitions }) }, level).properties?.v || { type: f.type }
      : { type: f.type === "null" ? "string" : f.type, ...(f.enum && { enum: f.enum }) };
    properties[f.arg] = { ...s, description: String(desc).slice(0, 200) };
    if (f.required) required.push(f.arg);
  }
  return { type: "object", properties, ...(required.length && { required }) };
}
// Type errors in the values the model gave (by arg name), before anything is looked up or asked
export function checkGiven(fields, given = {}) {
  const errs = [];
  for (const f of userFields(fields)) {
    const v = given[f.arg];
    if (v === undefined || v === null || v === "" || f.kind === "reference") continue;
    const s = f.schema || { type: f.type, ...(f.enum && { enum: f.enum }) };
    for (const e of validate({ v }, { type: "object", properties: { v: s }, ...(s.$defs && { $defs: s.$defs }), ...(s.definitions && { definitions: s.definitions }) })) errs.push(e.replace(/^v\b/, f.arg));
  }
  return errs;
}

const getPath = (o, path) => path.reduce((x, k) => (x && typeof x === "object" ? x[k] : undefined), o);
const setPath = (o, path, v) => { let cur = o; path.slice(0, -1).forEach((k) => { cur[k] = cur[k] && typeof cur[k] === "object" && !Array.isArray(cur[k]) ? cur[k] : {}; cur = cur[k]; }); cur[path.at(-1)] = v; return o; };

// Value for an internal field: fixed value → paging default → connection context → earlier results
export function internalValue(f, { context = {}, values = {} } = {}) {
  if (f.fill?.value !== undefined) return f.fill.value;
  if (f.fill?.paging != null) return f.fill.paging;
  const k = alias(norm(f.key));
  const byNorm = (o) => { for (const [x, v] of Object.entries(o || {})) if (alias(norm(x)) === k) return v; return undefined; };
  return byNorm(context) ?? byNorm(values);
}
// "org_id" = "organization_id", "organisationId" = "organization_id"
const alias = (k) => k.replace(/^organisation/, "organization").replace(/^org(?!ani)/, "organization");

// Model args (by arg name) + resolved references + internal fills → the real nested arguments.
// → { args, missing: [business/reference fields], missingInternal: [fields] }
export function assemble(fields, modelArgs = {}, { refs = {}, context = {}, values = {} } = {}) {
  const args = {}, missing = [], missingInternal = [];
  for (const f of fields) {
    if (f.container) { if (getPath(args, f.path) === undefined) setPath(args, f.path, {}); continue; }
    if (f.kind === "internal") {
      const v = internalValue(f, { context, values });
      if (v !== undefined && v !== null) setPath(args, f.path, f.type === "string" && typeof v !== "string" ? String(v) : v);
      else if (f.required) missingInternal.push(f);
      continue;
    }
    const v = f.kind === "reference" ? refs[f.arg] : modelArgs[f.arg];
    if (v === undefined || v === null || v === "") { if (f.required) missing.push(f); continue; }
    setPath(args, f.path, v);
  }
  // Required containers that ended up empty still have to be sent
  return { args, missing, missingInternal };
}

// A validation error path ("body.name is required") → the field it is about
export const fieldOfError = (fields, err) => {
  const p = String(err).split(" ")[0];
  return fields.find((f) => f.path.join(".") === p || p.startsWith(`${f.path.join(".")}[`)) || null;
};

// Is this field something a list/search tool can take the user's words in?
export const isSearchField = (f) => f.kind === "business" && f.type === "string" && SEARCH.test(f.key);
export const normKey = norm;
