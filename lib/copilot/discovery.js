// Project discovery: scans the host project (routes, OpenAPI, models, validation, enums, roles)
// and builds a capability manifest. Nothing here knows about any specific entity.

import { readdir, readFile, writeFile, mkdir, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { collectEnums, collectModels, collectRoutes, collectRoles, parsePrisma, mapType } from "./parsers.js";

const SELF_DIR = path.dirname(fileURLToPath(import.meta.url));
const SKIP_DIRS = new Set(["node_modules", ".git", ".copilot", "dist", "build", "coverage", ".next", "out", "public", "test", "tests", "__tests__", "test-fixtures", "fixtures", "__fixtures__", "vendor", "tmp"]);
const CODE_EXT = /\.(m?js|cjs|jsx|tsx?)$/;
const SPEC_NAME = /(openapi|swagger|api-docs)[^/]*\.(json|ya?ml)$/i;
const AUTO_FIELDS = new Set(["id", "_id", "uuid", "createdAt", "updatedAt", "deletedAt", "created_at", "updated_at", "deleted_at"]);
const ME_PATH = /\/(me|whoami|session|current-?user|profile)$/i;
const AUTH_PATH = /\/(me|whoami|session|current-?user|profile|login|logout|signup|register|auth|token|refresh|health)$/i;
const DISPLAY = ["name", "title", "label", "number", "code", "slug", "email", "subject", "username"];

export const singular = (w) => String(w).toLowerCase().replace(/-/g, "_")
  .replace(/ies$/, "y").replace(/(ss|x|z|ch|sh)es$/, "$1").replace(/([^s])s$/, "$1");
const snake = (s) => s.replace(/([a-z])([A-Z])/g, "$1_$2").replace(/[^a-zA-Z0-9]+/g, "_").toLowerCase();
const normPath = (p) => p.replace(/:(\w+)\??/g, "{$1}").replace(/<(?:\w+:)?(\w+)>/g, "{$1}").replace(/\/+$/, "") || "/";
const isParam = (s) => /^\{.+\}$/.test(s);

async function walk(root, dir = root, out = []) {
  let items;
  try { items = await readdir(dir, { withFileTypes: true }); } catch { return out; }
  for (const it of items) {
    const full = path.join(dir, it.name);
    if (it.isDirectory()) {
      if (SKIP_DIRS.has(it.name) || it.name.startsWith(".") || full === SELF_DIR) continue;
      await walk(root, full, out);
    } else if ((CODE_EXT.test(it.name) && !/\.(d|test|spec|min)\.\w+$/.test(it.name)) || it.name.endsWith(".prisma") || SPEC_NAME.test(it.name)) {
      if ((await stat(full)).size < 1_000_000) out.push(full);
    }
  }
  return out;
}

export async function scanFiles(root) {
  const files = (await walk(root)).sort();
  const hash = createHash("sha1");
  const contents = [];
  for (const f of files) {
    const text = await readFile(f, "utf8");
    hash.update(path.relative(root, f)).update("\0").update(text);
    contents.push({ file: path.relative(root, f), text });
  }
  return { contents, hash: hash.digest("hex") };
}

async function parseSpecText(file, text) {
  if (file.endsWith(".json")) { try { return JSON.parse(text); } catch { return null; } }
  for (const mod of ["yaml", "js-yaml"]) {
    try { const y = await import(mod); return (y.parse || y.load || y.default?.parse || y.default?.load)(text); } catch {}
  }
  return null;
}

// A spec the company gave us (upload, URL): parsed with a clear, user-facing error when it isn't usable
export class SpecError extends Error { constructor(message) { super(message); this.status = 422; } }
export async function parseSpec(text) {
  const raw = String(text || "");
  let spec;
  if (/^\s*[{[]/.test(raw)) {
    try { spec = JSON.parse(raw); } catch (e) { throw new SpecError(`The spec isn't valid JSON (${String(e.message).replace(/^.*?:\s*/, "").slice(0, 160)}).`); }
  } else {
    const y = await import("yaml");
    const doc = y.parseDocument(raw, { uniqueKeys: false, maxAliasCount: 1000 });
    if (doc.errors.length) {
      const e = doc.errors[0], line = e.linePos?.[0]?.line;
      throw new SpecError(`The spec isn't valid YAML${line ? ` (line ${line})` : ""}: ${String(e.message).split("\n")[0].slice(0, 160)}`);
    }
    spec = doc.toJS({ maxAliasCount: 1000 });
  }
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) throw new SpecError("The spec is empty or isn't an object.");
  if (!spec.openapi && !spec.swagger) throw new SpecError("This doesn't look like an OpenAPI or Swagger spec: it has no \"openapi\" or \"swagger\" version field.");
  if (!/^(2\.0|3\.[01]\.\d+|3\.[01])$/.test(String(spec.openapi || spec.swagger))) throw new SpecError(`Unsupported spec version ${String(spec.openapi || spec.swagger).slice(0, 20)}. Use OpenAPI 3.x or Swagger 2.0.`);
  if (!spec.paths || typeof spec.paths !== "object" || Array.isArray(spec.paths) || !Object.keys(spec.paths).length) throw new SpecError("The spec has no paths (endpoints).");
  return spec;
}

// Local $ref → schema, following chains (A → B → C); unknown or circular refs end as {}
function resolveRef(s, spec, seen = new Set()) {
  while (s?.$ref) {
    if (seen.has(s.$ref) || seen.size > 20) return {};
    seen.add(s.$ref);
    const name = String(s.$ref).split("/").pop();
    s = spec.components?.schemas?.[name] || spec.definitions?.[name] || {};
  }
  return s || {};
}
// allOf merged, oneOf/anyOf options' properties unioned (as optional); circular references stop
function flatSchema(schema, spec, seen = new Set(), depth = 0) {
  const s = resolveRef(schema, spec);
  if (depth > 8 || seen.has(s)) return { properties: {}, required: [] };
  seen.add(s);
  const out = { properties: { ...(s.properties || {}) }, required: [...(s.required || [])], discriminator: s.discriminator?.propertyName || null };
  for (const part of s.allOf || []) {
    const f = flatSchema(part, spec, seen, depth + 1);
    Object.assign(out.properties, f.properties); out.required.push(...f.required);
  }
  for (const part of [...(s.oneOf || []), ...(s.anyOf || [])]) {
    const f = flatSchema(part, spec, seen, depth + 1);
    for (const [k, v] of Object.entries(f.properties)) out.properties[k] ??= v;
  }
  return out;
}

function openApiSchemaToFields(schema, spec, required) {
  const deref = (s) => resolveRef(s, spec);
  const s = flatSchema(schema, spec);
  required ||= s.required;
  const fields = {};
  for (const [k, raw] of Object.entries(s.properties)) {
    const p = deref(raw);
    const type = Array.isArray(p.type) ? p.type.find((t) => t !== "null") : p.type || (p.properties || p.allOf || p.oneOf || p.anyOf ? "object" : undefined);
    const f = { type: type === "array" ? mapType(deref(p.items).type) : mapType(p.format === "date-time" ? "date" : type) };
    if (type === "array") f.many = true;
    if (p.enum) f.enum = p.enum;
    if (p.readOnly) f.readOnly = true;
    if (p.deprecated) f.deprecated = true;
    if (typeof p.minimum === "number") f.min = p.minimum;
    if (p.description) f.description = String(p.description).slice(0, 500);
    const ref = raw.$ref || raw.items?.$ref || p["x-ref"];
    if (ref && !p.properties) f.ref = ref.split("/").pop();
    if (required.includes(k)) f.required = true;
    fields[k] = f;
  }
  return fields;
}

const resolveParam = (x, spec) => (x?.$ref ? spec.components?.parameters?.[x.$ref.split("/").pop()] || spec.parameters?.[x.$ref.split("/").pop()] || {} : x || {});

function parseOpenApi(spec, file) {
  const routes = [], models = [];
  for (const [p, ops] of Object.entries(spec.paths || {})) {
    for (const method of ["get", "post", "put", "patch", "delete"]) {
      const op = ops[method];
      if (!op || op.deprecated) continue; // deprecated endpoints aren't offered to the copilot
      const scopes = (op.security || []).flatMap((s) => Object.values(s).flat());
      const params = [...(ops.parameters || []), ...(op.parameters || [])].map((x) => resolveParam(x, spec));
      const content = op.requestBody?.content || {};
      const body = content["application/json"]?.schema || Object.entries(content).find(([t]) => /json/i.test(t))?.[1]?.schema || params.find((x) => x.in === "body")?.schema;
      routes.push({
        method: method.toUpperCase(), path: p, file,
        permission: op["x-permission"] || op["x-required-permission"] || scopes[0] || null,
        auth: !!(op.security?.length || spec.security?.length),
        summary: [op.summary, op.description].filter(Boolean).join(". ") || undefined,
        bodyFields: body ? openApiSchemaToFields(body, spec) : undefined,
        query: params.filter((x) => x.in === "query").map((x) => x.name),
      });
    }
  }
  for (const [name, schema] of Object.entries(spec.components?.schemas || spec.definitions || {})) {
    models.push({ name, kind: "openapi", fields: openApiSchemaToFields(schema, spec), file });
  }
  const schemes = Object.values(spec.components?.securitySchemes || spec.securityDefinitions || {});
  return { routes, models, info: spec.info, scheme: schemes[0] ? (schemes[0].scheme || schemes[0].in || schemes[0].type) : null };
}

function classify(p) {
  const segs = p.split("/").filter(Boolean);
  const n = segs.length;
  if (!n) return null;
  const last = segs[n - 1];
  if (!isParam(last)) {
    if (n >= 3 && isParam(segs[n - 2]) && !isParam(segs[n - 3])) return { resource: segs[n - 3], scope: "item", action: last, base: "/" + segs.slice(0, n - 2).join("/") };
    return { resource: last, scope: "collection", base: p };
  }
  if (n >= 2 && !isParam(segs[n - 2])) return { resource: segs[n - 2], scope: "item", base: "/" + segs.slice(0, n - 1).join("/") };
  return null;
}

function mergeFields(target, src) {
  for (const [k, f] of Object.entries(src)) {
    const t = (target[k] ||= {});
    for (const [prop, v] of Object.entries(f)) if (v !== undefined && t[prop] === undefined) t[prop] = v;
    if (f.enum?.length && !t.enum?.length) t.enum = f.enum;
  }
}

export async function buildManifest(root, scanned) {
  const { contents, hash } = scanned || await scanFiles(root);
  const enums = {}, models = [], routes = [], roles = {};
  let app = null, scheme = null, bearerHint = false;

  for (const { file, text } of contents) if (CODE_EXT.test(file)) collectEnums(text, enums);
  for (const { file, text } of contents) {
    if (file.endsWith(".prisma")) { const r = parsePrisma(text, file); models.push(...r.models); Object.assign(enums, r.enums); continue; }
    if (SPEC_NAME.test(file)) {
      const spec = await parseSpecText(file, text);
      if (spec && (spec.openapi || spec.swagger)) { const r = parseOpenApi(spec, file); routes.push(...r.routes); models.push(...r.models); app ||= r.info; scheme ||= r.scheme; }
      continue;
    }
    models.push(...collectModels(text, enums, file));
    routes.push(...collectRoutes(text, file));
    Object.assign(roles, collectRoles(text));
    if (/authorization/i.test(text) && /bearer/i.test(text)) bearerHint = true;
  }

  // Merge routes found in code and in OpenAPI
  const byKey = new Map();
  for (const r of routes) {
    const key = `${r.method} ${normPath(r.path)}`;
    const prev = byKey.get(key) || { method: r.method, path: normPath(r.path), sources: [] };
    prev.permission ||= r.permission; prev.auth ||= r.auth; prev.summary ||= r.summary;
    prev.bodyFields ||= r.bodyFields; prev.query ||= r.query; prev.sources.push(r.file);
    byKey.set(key, prev);
  }

  const entities = {};
  let meEndpoint = null;
  for (const r of byKey.values()) {
    if (r.method === "GET" && ME_PATH.test(r.path)) { meEndpoint ||= r.path; continue; }
    if (AUTH_PATH.test(r.path)) continue;
    const c = classify(r.path);
    if (!c) continue;
    const key = singular(c.resource);
    const e = (entities[key] ||= { name: key, plural: c.resource.toLowerCase(), label: key.replace(/_/g, " "), path: null, actions: {}, fields: {} });
    let action;
    if (c.action) action = snake(c.action);
    else if (c.scope === "collection") action = r.method === "GET" ? "list" : r.method === "POST" ? "create" : null;
    else action = { GET: "read", PATCH: "update", PUT: "update", DELETE: "delete" }[r.method];
    if (!action || (action === "update" && e.actions.update?.method === "PATCH")) continue;
    if (c.scope === "collection") e.path = c.base;
    e.actions[action] = {
      kind: ["list", "read", "create", "update", "delete"].includes(action) ? action : "custom",
      method: r.method, path: r.path, scope: c.scope,
      permission: r.permission || null, permissionSource: r.permission ? "declared" : null, auth: !!r.auth,
      ...(r.summary && { description: r.summary }),
      ...(r.query?.length && { query: r.query }),
      ...(r.bodyFields && { bodyFields: r.bodyFields }),
    };
    if (e.actions[action].kind === "custom") e.actions[action].label = action.replace(/_/g, " ");
  }
  // Nested sub-collections that are really other entities are not custom actions
  for (const e of Object.values(entities)) for (const a of Object.keys(e.actions)) if (entities[singular(a)] && e.actions[a].kind === "custom") delete e.actions[a];

  // Fields: models first, then validation schemas, then request bodies
  const findModels = (key, kind) => models.filter((m) => m.kind === kind && singular(m.name) === key);
  for (const [key, e] of Object.entries(entities)) {
    for (const m of [...findModels(key, "model"), ...findModels(key, "openapi")]) mergeFields(e.fields, m.fields);
    for (const v of findModels(key, "validation")) {
      mergeFields(e.fields, v.fields);
      const target = v.purpose && e.actions[v.purpose];
      if (target) target.fields = Object.keys(v.fields);
    }
    for (const a of Object.values(e.actions)) {
      if (!a.bodyFields) continue;
      mergeFields(e.fields, Object.fromEntries(Object.entries(a.bodyFields).map(([k, f]) => [k, a.kind === "update" ? { ...f, required: undefined } : f])));
      if (a.kind === "create" || a.kind === "update") a.fields ||= Object.keys(a.bodyFields);
      if (a.kind === "custom") a.fields = Object.keys(a.bodyFields);
      delete a.bodyFields;
    }
    for (const [k, f] of Object.entries(e.fields)) {
      if (AUTO_FIELDS.has(k)) f.readOnly = true;
      if (f.readOnly) delete f.required;
      f.type ||= "string";
      if (f.ref) f.ref = singular(f.ref);
      else {
        const m = k.match(/^(\w+?)_?Ids?$/i);
        if (m && entities[singular(m[1])] && k !== "id") f.ref = singular(m[1]);
      }
      if (f.ref && !entities[f.ref]) delete f.ref;
      if (f.ref && /Ids$|_ids$/.test(k)) f.many = true;
    }
    for (const kind of ["create", "update"]) {
      const a = e.actions[kind];
      if (a) a.fields = (a.fields || Object.keys(e.fields)).filter((k) => e.fields[k] && !e.fields[k].readOnly);
    }
    e.idField = e.fields.id ? "id" : e.fields._id ? "_id" : "id";
    e.displayField = DISPLAY.find((k) => e.fields[k]) || Object.keys(e.fields).find((k) => e.fields[k].type === "string") || e.idField;
    e.searchFields = Object.keys(e.fields).filter((k) => e.fields[k].type === "string" && !e.fields[k].enum);
    e.relations = Object.entries(e.fields).filter(([, f]) => f.ref).map(([field, f]) => ({ field, entity: f.ref, many: !!f.many }));
    e.path ||= Object.values(e.actions)[0].path.replace(/\/\{[^}]+\}.*$/, "");
  }

  // Permission convention: infer missing permissions from the declared ones (e.g. "invoices:delete")
  const declared = Object.values(entities).flatMap((e) => Object.entries(e.actions).filter(([, a]) => a.permission).map(([n, a]) => ({ e, n, p: a.permission })));
  const sep = [":", ".", "_"].map((s) => [s, declared.filter((d) => d.p.includes(s)).length]).sort((a, b) => b[1] - a[1]).find(([, n]) => n)?.[0] || ":";
  const prefixed = declared.filter(({ e, p }) => p.startsWith(e.plural + sep) || p.startsWith(e.name + sep));
  const verbOf = {};
  for (const { e, n, p } of prefixed) (verbOf[n] ||= p.slice(p.indexOf(sep) + 1));
  const usePlural = prefixed.filter(({ e, p }) => p.startsWith(e.plural + sep)).length >= prefixed.length / 2;
  if (prefixed.length && prefixed.length >= declared.length / 2) {
    for (const e of Object.values(entities)) for (const [n, a] of Object.entries(e.actions)) {
      if (a.permission) continue;
      const verb = verbOf[n] || ({ list: verbOf.read, read: verbOf.list }[n]) || n;
      a.permission = `${usePlural ? e.plural : e.name}${sep}${verb}`;
      a.permissionSource = "inferred";
    }
  }

  const authDetected = !!(meEndpoint || Object.keys(roles).length || declared.length);
  return {
    version: 1,
    generatedAt: new Date().toISOString(),
    source: { root, hash, files: contents.length },
    app: { name: app?.title || path.basename(root), description: app?.description || "" },
    auth: {
      detected: authDetected,
      scheme: scheme || (bearerHint ? "bearer" : authDetected ? "session" : "none"),
      meEndpoint,
      permissionFields: ["permissions", "scopes", "grants"],
      roles,
      separator: sep,
    },
    entities,
  };
}

export function manifestPath(outDir) {
  return path.join(outDir, ".copilot", "manifest.json");
}

// The manifest without what changes on every build (time, source hash and file count): equal → the file is left untouched
const sameContent = (a, b) => { const strip = (m) => JSON.stringify({ ...m, generatedAt: null, source: { ...m?.source, hash: null, files: null } }); return !!a && strip(a) === strip(b); };

// Load the stored manifest; rebuild it when the project's files changed (or when forced). The file is written only
// when the manifest's content changed, so builds never leave timestamp- or hash-only diffs.
export async function ensureManifest({ root, outDir = root, force = false, log = () => {} }) {
  const file = manifestPath(outDir);
  const scanned = await scanFiles(root);
  let old = null;
  try { old = JSON.parse(await readFile(file, "utf8")); } catch {}
  if (!force && old?.source?.hash === scanned.hash) return { manifest: old, regenerated: false, file };
  const manifest = await buildManifest(root, scanned);
  if (sameContent(old, manifest)) { log(`Manifest unchanged (${Object.keys(old.entities || {}).length} entities): ${file} not rewritten`); return { manifest: old, regenerated: false, file }; }
  // The cache file is optional: serverless filesystems are read-only
  try {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify(manifest, null, 2));
    log(`Manifest regenerated: ${Object.keys(manifest.entities).length} entities from ${scanned.contents.length} files -> ${file}`);
  } catch (e) { log(`Manifest built (${Object.keys(manifest.entities).length} entities); cache not written: ${e.code || e.message}`); }
  return { manifest, regenerated: true, file };
}
