// For APIs with no OpenAPI spec: turn a pasted list of endpoints or a Postman collection into an OpenAPI 3
// document, so discovery (buildManifest) reads it exactly like a real spec.
//
// Endpoint list, one per line (# starts a comment):
//   GET    /api/orders                                      List orders
//   POST   /api/orders {customerId*, total:number, status: pending|paid}   Create an order
//   PATCH  /api/orders/:id {status: pending|paid|refunded}
//   POST   /api/orders/{id}/refund                          Refund an order
// Fields in {}: * = required, ": a|b|c" = allowed values, ": number|integer|boolean|date|string" = type.

export class SpecImportError extends Error { constructor(message) { super(message); this.status = 422; } }
const METHODS = ["get", "post", "put", "patch", "delete"];
const MAX_ENDPOINTS = 300;
const TYPES = new Set(["string", "number", "integer", "boolean", "date"]);

const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const singularOf = (w) => String(w).replace(/ies$/i, "y").replace(/(ss|us)$/i, "$1").replace(/(x|ch|sh|ses)es$/i, (m) => m.slice(0, -2)).replace(/s$/i, "");
const camel = (w) => String(w).replace(/[-_\s]+([a-z0-9])/gi, (_, c) => c.toUpperCase());
const isParam = (seg) => /^\{.+\}$/.test(seg);

// "/api/orders/:id", "{{baseUrl}}/orders/123" → "/api/orders/{id}", "/orders/{id}"
export function normalizePath(input) {
  let p = String(input || "").trim().replace(/\{\{[^}]*(base|host|url|domain|server)[^}]*\}\}/gi, "");
  try { if (/^https?:\/\//i.test(p)) p = new URL(p).pathname; } catch {}
  p = p.split(/[?#]/)[0];
  const parts = p.split("/").filter(Boolean);
  // Literal ids in example URLs (numbers, UUIDs, Mongo ids) become parameters: the last one {id}, earlier ones {orderId} etc.
  const literal = (s) => /^\d+$/.test(s) || /^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(s) || /^[0-9a-f]{24}$/i.test(s);
  const lastLit = parts.map(literal).lastIndexOf(true);
  const segs = parts.map((s, i) => {
    if (/^:\w+$/.test(s)) return `{${s.slice(1)}}`;
    if (/^\{\{\w+\}\}$/.test(s)) return `{${s.slice(2, -2)}}`;
    if (literal(s)) return i === lastLit || i === 0 ? "{id}" : `{${camel(singularOf(parts[i - 1]))}Id}`;
    return s;
  });
  return "/" + segs.join("/");
}

// The resource a path is about: /api/orders/{id}/refund → orders
function resourceOf(p) {
  const segs = p.split("/").filter(Boolean);
  for (let i = segs.length - 1; i >= 0; i--) if (!isParam(segs[i]) && !(i === segs.length - 1 && i > 0 && isParam(segs[i - 1]))) return segs[i];
  return null;
}

// JSON example value → OpenAPI property
function propFromExample(v) {
  if (Array.isArray(v)) return { type: "array", items: v.length ? propFromExample(v[0]) : { type: "string" } };
  if (v === null) return { type: "string" };
  if (typeof v === "number") return { type: Number.isInteger(v) ? "integer" : "number" };
  if (typeof v === "boolean") return { type: "boolean" };
  if (typeof v === "object") return { type: "object" };
  if (/^\d{4}-\d{2}-\d{2}(T|$)/.test(v)) return { type: "string", format: "date-time" };
  return { type: "string" };
}
const propsFromExample = (obj) => (obj && typeof obj === "object" && !Array.isArray(obj) ? Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, propFromExample(v)])) : {});

// Postman bodies often hold {{variables}}: make them parseable
function parseLooseJson(text) {
  if (typeof text !== "string" || !text.trim()) return null;
  try { return JSON.parse(text); } catch {}
  try { return JSON.parse(text.replace(/"\{\{[^}]+\}\}"/g, '"x"').replace(/\{\{[^}]+\}\}/g, '"x"')); } catch { return null; }
}

// ops: [{ method, path, summary, body: {props, required}, response: props }] → OpenAPI 3
function buildSpec(ops, { title, description, security }) {
  if (!ops.length) throw new SpecImportError("No endpoints found.");
  const paths = {}, schemas = {};
  for (const op of ops) {
    const res = resourceOf(op.path);
    const name = res ? cap(camel(singularOf(res))) : null;
    // Each resource's fields: the union of what its bodies send and its responses return
    if (name) {
      const s = (schemas[name] ||= { type: "object", properties: { id: { type: "integer", readOnly: true } }, required: [] });
      for (const [k, v] of Object.entries({ ...op.response, ...op.body?.props })) s.properties[k] = { ...s.properties[k], ...v };
      if (op.method === "post" && op.body) for (const k of op.body.required) if (!s.required.includes(k)) s.required.push(k);
    }
    const params = [...op.path.matchAll(/\{(\w+)\}/g)].map((m) => ({ name: m[1], in: "path", required: true, schema: { type: "string" } }));
    const o = { summary: op.summary || `${op.method.toUpperCase()} ${op.path}`, ...(params.length && { parameters: params }), responses: { 200: { description: "OK" } } };
    if (op.body && Object.keys(op.body.props).length) o.requestBody = { content: { "application/json": { schema: { type: "object", ...(op.body.required.length && { required: op.body.required }), properties: op.body.props } } } };
    (paths[op.path] ||= {})[op.method] = o;
  }
  for (const s of Object.values(schemas)) if (!s.required.length) delete s.required;
  return { openapi: "3.0.3", info: { title: title || "API", description: description || "", version: "1.0.0" }, ...(security && { security: [{ auth: [] }] }), paths, components: { schemas, ...(security && { securitySchemes: { auth: security } }) } };
}

// ---- Pasted endpoint list ----
export function endpointsToOpenApi(text, { title } = {}) {
  const ops = [], errors = [];
  const lines = String(text || "").split(/\r?\n/);
  lines.forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith("//")) return;
    const m = /^(GET|POST|PUT|PATCH|DELETE)\s+(\S+)\s*(\{[^}]*\})?\s*(.*)$/i.exec(line);
    if (!m) { errors.push(`Line ${i + 1}: start with a method and a path, e.g. "GET /api/orders"`); return; }
    const p = normalizePath(m[2]);
    if (p === "/") { errors.push(`Line ${i + 1}: "${m[2]}" isn't a path`); return; }
    const body = { props: {}, required: [] };
    for (const part of (m[3] || "").slice(1, -1).split(",").map((s) => s.trim()).filter(Boolean)) {
      const [nameRaw, specRaw = ""] = part.split(/:(.*)/s).map((s) => s.trim());
      const req = nameRaw.endsWith("*"), name = nameRaw.replace(/\*$/, "").trim();
      if (!/^[A-Za-z_][\w.-]*$/.test(name)) { errors.push(`Line ${i + 1}: "${nameRaw}" isn't a field name`); continue; }
      const spec = specRaw.toLowerCase();
      body.props[name] = specRaw.includes("|") ? { type: "string", enum: specRaw.split("|").map((v) => v.trim()).filter(Boolean) }
        : TYPES.has(spec) ? (spec === "date" ? { type: "string", format: "date-time" } : { type: spec }) : { type: "string" };
      if (req) body.required.push(name);
    }
    ops.push({ method: m[1].toLowerCase(), path: p, summary: m[4].replace(/^[-–—:#|]+\s*/, "").slice(0, 200), body: m[3] ? body : null, response: {} });
  });
  if (errors.length) throw new SpecImportError(`Couldn't read your endpoint list. ${errors.slice(0, 3).join(". ")}${errors.length > 3 ? ` (and ${errors.length - 3} more)` : ""}.`);
  if (ops.length > MAX_ENDPOINTS) throw new SpecImportError(`List at most ${MAX_ENDPOINTS} endpoints.`);
  if (!ops.length) throw new SpecImportError("Add at least one endpoint, like: GET /api/orders");
  return buildSpec(ops, { title, description: "Built from the endpoint list you entered." });
}

// ---- Postman collection (v2.0 / v2.1) ----
export const isPostman = (o) => !!(o && typeof o === "object" && o.info && Array.isArray(o.item) && (o.info._postman_id || /postman/i.test(o.info.schema || "")));

const POSTMAN_AUTH = { bearer: { type: "http", scheme: "bearer" }, basic: { type: "http", scheme: "basic" }, apikey: { type: "apiKey", in: "header", name: "X-API-Key" }, oauth2: { type: "oauth2", flows: {} } };

export function postmanToOpenApi(collection) {
  if (!isPostman(collection)) throw new SpecImportError("That file isn't a Postman collection (v2.0 or v2.1).");
  const ops = [];
  const walk = (items, folder) => {
    for (const it of items || []) {
      if (Array.isArray(it.item)) { walk(it.item, it.name); continue; }
      const r = it.request;
      if (!r) continue;
      const method = String(typeof r === "string" ? "get" : r.method || "get").toLowerCase();
      if (!METHODS.includes(method)) continue;
      const url = typeof r === "string" ? r : r.url;
      const raw = typeof url === "string" ? url : Array.isArray(url?.path) ? "/" + url.path.map((s) => (typeof s === "string" ? s : s?.value || "")).join("/") : url?.raw || "";
      const p = normalizePath(raw);
      if (p === "/") continue;
      const json = r.body?.mode === "raw" ? parseLooseJson(r.body.raw) : null;
      const form = ["urlencoded", "formdata"].includes(r.body?.mode) ? Object.fromEntries((r.body[r.body.mode] || []).filter((x) => x?.key && !x.disabled).map((x) => [x.key, x.value ?? ""])) : null;
      const example = json && !Array.isArray(json) ? json : form;
      const resp = (it.response || []).map((x) => parseLooseJson(x.body)).find((x) => x && typeof x === "object");
      const respObj = Array.isArray(resp) ? resp[0] : resp?.data && typeof resp.data === "object" ? (Array.isArray(resp.data) ? resp.data[0] : resp.data) : resp;
      const desc = typeof r.description === "string" ? r.description : r.description?.content || "";
      ops.push({ method, path: p, summary: [it.name, desc.split("\n")[0]].filter(Boolean).join(". ").slice(0, 200) || (folder ? `${folder}: ${method.toUpperCase()} ${p}` : ""),
        body: example ? { props: propsFromExample(example), required: [] } : null, response: propsFromExample(respObj) });
    }
  };
  walk(collection.item);
  if (ops.length > MAX_ENDPOINTS) ops.length = MAX_ENDPOINTS;
  const desc = typeof collection.info.description === "string" ? collection.info.description : collection.info.description?.content || "";
  return buildSpec(ops, { title: collection.info.name, description: desc.slice(0, 500) || "Built from your Postman collection.", security: POSTMAN_AUTH[collection.auth?.type] });
}
