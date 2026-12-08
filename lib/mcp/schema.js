// MCP input schemas (JSON Schema) → the model's tool format, and argument validation against the ORIGINAL schema.
// toModelSchema(level 0) keeps the structure; level 1 simplifies (shallower, no unions/patterns) for models that
// reject the full schema. validate() covers the JSON Schema keywords tool servers use; unknown keywords pass.

const MAX_REF_DEPTH = 8;
const DESC_MAX = 200;

function resolveRef(ref, root) {
  if (typeof ref !== "string" || !ref.startsWith("#/")) return null;
  let node = root;
  for (const part of ref.slice(2).split("/").map((p) => p.replace(/~1/g, "/").replace(/~0/g, "~"))) {
    if (!node || typeof node !== "object" || !(part in node)) return null;
    node = node[part];
  }
  return node && typeof node === "object" ? node : null;
}

const firstType = (t) => (Array.isArray(t) ? t.find((x) => x !== "null") || t[0] : t);

// The schema the model sees. level 0: full (depth 6, unions kept); level 1: depth 3, unions flattened, no patterns.
export function toModelSchema(schema, level = 0) {
  const maxDepth = level === 0 ? 6 : 3;
  const root = schema && typeof schema === "object" ? schema : {};
  const conv = (s, depth, refs) => {
    if (!s || typeof s !== "object") return {};
    if (s.$ref) {
      if (refs >= MAX_REF_DEPTH) return { type: "object" };
      const r = resolveRef(s.$ref, root);
      return r ? conv({ ...r, ...(s.description && { description: s.description }) }, depth, refs + 1) : {};
    }
    if (Array.isArray(s.allOf)) {
      const merged = { type: "object", properties: {}, required: [] };
      for (const part of s.allOf) { const p = conv(part, depth, refs); Object.assign(merged.properties, p.properties || {}); merged.required.push(...(p.required || [])); }
      return conv({ ...s, allOf: undefined, ...merged, properties: { ...merged.properties, ...(s.properties || {}) } }, depth, refs);
    }
    const union = s.anyOf || s.oneOf;
    if (Array.isArray(union)) {
      const options = union.filter((u) => u && u.type !== "null");
      if (level > 0 || options.length === 1) return conv({ ...options[0], ...(s.description && { description: s.description }) }, depth, refs);
      return { anyOf: options.slice(0, 5).map((u) => conv(u, depth + 1, refs)), ...(s.description && { description: String(s.description).slice(0, DESC_MAX) }) };
    }
    const out = {};
    const type = level > 0 ? firstType(s.type) : s.type;
    if (type) out.type = type;
    if (typeof s.description === "string" && s.description) out.description = s.description.slice(0, DESC_MAX);
    if (Array.isArray(s.enum)) out.enum = s.enum.slice(0, 50);
    if (s.const !== undefined) out.enum = [s.const];
    for (const k of ["minimum", "maximum", "minLength", "maxLength", "minItems", "maxItems"]) if (typeof s[k] === "number") out[k] = s[k];
    if (level === 0) { if (typeof s.pattern === "string") out.pattern = s.pattern; if (typeof s.format === "string") out.format = s.format; }
    const t = firstType(s.type) || (s.properties ? "object" : s.items ? "array" : null);
    if (t === "object" || s.properties) {
      if (depth >= maxDepth) return { type: "object", description: `${out.description ? `${out.description} ` : ""}(an object, pass it as JSON)`.trim() };
      if (s.properties && typeof s.properties === "object") out.properties = Object.fromEntries(Object.entries(s.properties).slice(0, 100).map(([k, v]) => [k, conv(v, depth + 1, refs)]));
      if (Array.isArray(s.required)) out.required = s.required.filter((r) => typeof r === "string");
      if (level === 0 && s.additionalProperties === false) out.additionalProperties = false;
      out.type ||= "object";
    }
    if (t === "array" || s.items) {
      if (depth >= maxDepth) return { type: "array", ...(out.description && { description: out.description }) };
      if (s.items && typeof s.items === "object" && !Array.isArray(s.items)) out.items = conv(s.items, depth + 1, refs);
      out.type ||= "array";
    }
    return out;
  };
  const out = conv(root, 0, 0);
  // Function parameters must be an object schema
  return out.type === "object" ? { properties: {}, ...out } : { type: "object", properties: {} };
}

const typeOf = (v) => (v === null ? "null" : Array.isArray(v) ? "array" : Number.isInteger(v) ? "integer" : typeof v);
const isType = (v, t) => (t === "number" ? typeof v === "number" && Number.isFinite(v) : t === "integer" ? Number.isInteger(v) : typeOf(v) === t || (t === "object" && typeOf(v) === "object"));
const deepEq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// Errors (max 10) of value against the original schema; [] = valid
export function validate(value, schema) {
  const errors = [], root = schema && typeof schema === "object" ? schema : {};
  const err = (path, msg) => { if (errors.length < 10) errors.push(`${path || "arguments"} ${msg}`); };
  const check = (v, s, path, depth) => {
    if (!s || typeof s !== "object" || depth > 50 || s.truncated) return;
    if (s.$ref) { const r = resolveRef(s.$ref, root); if (r) check(v, r, path, depth + 1); return; }
    if (Array.isArray(s.allOf)) for (const p of s.allOf) check(v, p, path, depth + 1);
    // Try a sub-schema without keeping its errors
    const passes = (sub) => { const saved = errors.splice(0); check(v, sub, path, depth + 1); const ok = errors.length === 0; errors.splice(0, errors.length, ...saved); return ok; };
    if (Array.isArray(s.anyOf) && !s.anyOf.some(passes)) err(path, "doesn't match any allowed form");
    if (Array.isArray(s.oneOf) && s.oneOf.filter(passes).length !== 1) err(path, "must match exactly one allowed form");
    if (s.not && passes(s.not)) err(path, "is not allowed");
    if (Array.isArray(s.enum) && !s.enum.some((e) => deepEq(e, v))) { err(path, `must be one of: ${s.enum.slice(0, 20).map((e) => JSON.stringify(e)).join(", ")}`); return; }
    if (s.const !== undefined && !deepEq(s.const, v)) { err(path, `must be ${JSON.stringify(s.const)}`); return; }
    if (s.type) {
      const types = Array.isArray(s.type) ? s.type : [s.type];
      if (!types.some((t) => isType(v, t))) { err(path, `must be ${types.join(" or ")}, got ${typeOf(v)}`); return; }
    }
    if (typeof v === "string") {
      if (typeof s.minLength === "number" && [...v].length < s.minLength) err(path, `must have at least ${s.minLength} characters`);
      if (typeof s.maxLength === "number" && [...v].length > s.maxLength) err(path, `must have at most ${s.maxLength} characters`);
      if (typeof s.pattern === "string") { try { if (!new RegExp(s.pattern, "u").test(v)) err(path, "has the wrong format"); } catch { /* invalid pattern: skip */ } }
    }
    if (typeof v === "number") {
      if (typeof s.minimum === "number" && v < s.minimum) err(path, `must be ≥ ${s.minimum}`);
      if (typeof s.maximum === "number" && v > s.maximum) err(path, `must be ≤ ${s.maximum}`);
      if (typeof s.exclusiveMinimum === "number" && v <= s.exclusiveMinimum) err(path, `must be > ${s.exclusiveMinimum}`);
      if (typeof s.exclusiveMaximum === "number" && v >= s.exclusiveMaximum) err(path, `must be < ${s.exclusiveMaximum}`);
      if (typeof s.multipleOf === "number" && s.multipleOf > 0 && Math.abs(v / s.multipleOf - Math.round(v / s.multipleOf)) > 1e-9) err(path, `must be a multiple of ${s.multipleOf}`);
    }
    if (typeOf(v) === "object") {
      const props = s.properties && typeof s.properties === "object" ? s.properties : {};
      for (const r of Array.isArray(s.required) ? s.required : []) if (!(r in v)) err(path ? `${path}.${r}` : r, "is required");
      for (const [k, x] of Object.entries(v)) {
        const p = path ? `${path}.${k}` : k;
        if (props[k]) check(x, props[k], p, depth + 1);
        else if (s.additionalProperties === false) err(p, "is not a known field");
        else if (s.additionalProperties && typeof s.additionalProperties === "object") check(x, s.additionalProperties, p, depth + 1);
      }
      if (typeof s.minProperties === "number" && Object.keys(v).length < s.minProperties) err(path, `needs at least ${s.minProperties} fields`);
    }
    if (Array.isArray(v)) {
      if (typeof s.minItems === "number" && v.length < s.minItems) err(path, `needs at least ${s.minItems} items`);
      if (typeof s.maxItems === "number" && v.length > s.maxItems) err(path, `allows at most ${s.maxItems} items`);
      if (s.uniqueItems === true && new Set(v.map((x) => JSON.stringify(x))).size !== v.length) err(path, "must not repeat items");
      if (Array.isArray(s.items)) s.items.forEach((it, i) => i < v.length && check(v[i], it, `${path}[${i}]`, depth + 1));
      else if (s.items && typeof s.items === "object") v.forEach((x, i) => check(x, s.items, `${path}[${i}]`, depth + 1));
    }
  };
  if (value === null || typeof value !== "object" || Array.isArray(value)) return ["arguments must be an object"];
  check(value, root, "", 0);
  return errors;
}
