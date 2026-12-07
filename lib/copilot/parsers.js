// Tolerant, dependency-free source parsers used by discovery.
// They read code as text (never execute it) and extract routes, models, validation schemas, enums and roles.

const OPEN = { "{": "}", "[": "]", "(": ")" };

function skipString(src, i) {
  const q = src[i];
  for (let j = i + 1; j < src.length; j++) {
    if (src[j] === "\\") { j++; continue; }
    if (src[j] === q) return j;
  }
  return src.length;
}

// Index of the bracket that closes the one at `start`, or -1
export function matchBlock(src, start) {
  let depth = 0;
  for (let i = start; i < src.length; i++) {
    const c = src[i];
    if (c === '"' || c === "'" || c === "`") { i = skipString(src, i); continue; }
    if (c === "/" && src[i + 1] === "/") { const e = src.indexOf("\n", i); if (e < 0) return -1; i = e; continue; }
    if (c === "/" && src[i + 1] === "*") { const e = src.indexOf("*/", i); if (e < 0) return -1; i = e + 1; continue; }
    if (OPEN[c]) depth++;
    else if (c === "}" || c === "]" || c === ")") { depth--; if (depth === 0) return i; }
  }
  return -1;
}

export function blockAt(src, openIdx) {
  const end = matchBlock(src, openIdx);
  return end < 0 ? null : src.slice(openIdx + 1, end);
}

// Split "a: 1, b: { c, d }" at top-level commas, dropping comments
export function splitTopLevel(body) {
  const parts = [];
  let depth = 0, cur = "";
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c === '"' || c === "'" || c === "`") { const e = skipString(body, i); cur += body.slice(i, e + 1); i = e; continue; }
    if (c === "/" && body[i + 1] === "/") { const e = body.indexOf("\n", i); i = e < 0 ? body.length : e; continue; }
    if (c === "/" && body[i + 1] === "*") { const e = body.indexOf("*/", i); i = e < 0 ? body.length : e + 1; continue; }
    if (OPEN[c]) depth++;
    else if (c === "}" || c === "]" || c === ")") depth--;
    if (c === "," && depth === 0) { parts.push(cur.trim()); cur = ""; continue; }
    cur += c;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts.filter(Boolean);
}

export function entries(body) {
  const out = [];
  for (const part of splitTopLevel(body)) {
    const m = part.match(/^["']?([\w$]+)["']?\??\s*:\s*([\s\S]+)$/);
    if (m) out.push([m[1], m[2].trim()]);
  }
  return out;
}

export const strings = (expr) => [...expr.matchAll(/["'`]([^"'`]*)["'`]/g)].map((m) => m[1]);
const literal = (expr) => {
  const s = expr.trim();
  if (/^["'`]/.test(s)) return strings(s)[0];
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
  if (s === "true" || s === "false") return s === "true";
  if (s === "[]") return [];
  return undefined;
};

export function mapType(t = "") {
  const s = String(t).replace(/^(DataTypes|Sequelize|Schema\.Types|mongoose\.Schema\.Types|Types)\./, "").toLowerCase();
  if (/^(string|text|char|varchar|uuid|citext|email|url)/.test(s)) return "string";
  if (/^(number|int|integer|float|double|decimal|bigint|real|numeric|smallint)/.test(s)) return "number";
  if (/^(bool)/.test(s)) return "boolean";
  if (/^(date|datetime|timestamp|time)/.test(s)) return "date";
  if (/^(objectid)/.test(s)) return "id";
  if (/^(json|object|mixed|map)/.test(s)) return "object";
  return s || "string";
}

const resolveEnum = (expr, enums) => {
  const s = expr.trim();
  if (s.startsWith("[")) return strings(s);
  const ref = s.match(/^(?:Object\.values\()?\s*([\w$]+)\s*\)?$/);
  return ref && enums[ref[1]] ? enums[ref[1]] : undefined;
};

// Parse one field definition (mongoose/defineModel object, sequelize, shorthand, zod or joi chain)
export function parseField(expr, enums = {}) {
  const s = expr.trim();
  const f = {};
  if (/^(z|yup)\./.test(s)) {
    const t = s.match(/^(?:z|yup)\.(\w+)/)[1];
    f.type = t === "enum" || t === "nativeEnum" ? "string" : t === "array" ? "array" : mapType(t);
    const en = s.match(/^z\.enum\(\s*(\[[^\]]*\])/) || s.match(/^z\.nativeEnum\(\s*([\w$]+)/) || s.match(/\.oneOf\(\s*(\[[^\]]*\])/);
    if (en) f.enum = resolveEnum(en[1], enums);
    f.required = /^yup\./.test(s) ? /\.required\(/.test(s) : !/\.(optional|nullish|default)\(/.test(s);
    return f;
  }
  if (/^Joi\./.test(s)) {
    f.type = mapType(s.match(/^Joi\.(\w+)/)[1]);
    const v = s.match(/\.valid\(([^)]*)\)/);
    if (v) f.enum = v[1].trim().startsWith("[") || /^\s*["']/.test(v[1]) ? strings(v[1]) : resolveEnum(v[1], enums);
    f.required = /\.required\(/.test(s);
    return f;
  }
  if (s.startsWith("[")) {
    const inner = blockAt(s, 0) || "";
    return { ...parseField(inner || "String", enums), many: true };
  }
  if (s.startsWith("{")) {
    const props = Object.fromEntries(entries(blockAt(s, 0) || ""));
    if (props.type) {
      if (props.type.startsWith("[")) { Object.assign(f, parseField(props.type, enums)); }
      else {
        const en = props.type.match(/ENUM\(([^)]*)\)/);
        if (en) { f.type = "string"; f.enum = strings(en[1]); } else f.type = mapType(props.type);
      }
    }
    if (props.required === "true" || props.allowNull === "false") f.required = true;
    if (props.enum) f.enum = resolveEnum(props.enum, enums) || f.enum;
    if (props.values) f.enum = strings(props.values);
    if (props.ref) f.ref = literal(props.ref);
    if (props.references) f.ref = (props.references.match(/model\s*:\s*["']?([\w$]+)/) || [])[1];
    if (props.readOnly === "true" || props.immutable === "true" || props.readonly === "true") f.readOnly = true;
    if (props.description) f.description = literal(props.description);
    if (props.default !== undefined) {
      const d = literal(props.default);
      if (d !== undefined) f.default = d;
      else { const m = props.default.match(/^([\w$]+)\.([\w$]+)$/); if (m && enums[`${m[1]}.${m[2]}`]) f.default = enums[`${m[1]}.${m[2]}`]; }
    }
    if (props.min !== undefined) f.min = literal(props.min);
    if (props.max !== undefined) f.max = literal(props.max);
    return f;
  }
  return { type: mapType(s) };
}

// Enum-like constants: Object.freeze({A:"a"}), {A:"a"}, TS enums, string arrays
export function collectEnums(src, enums) {
  for (const m of src.matchAll(/(?:const|let|var)\s+([\w$]+)\s*=\s*(?:Object\.freeze\(\s*)?\{/g)) {
    const body = blockAt(src, m.index + m[0].length - 1);
    if (!body) continue;
    const es = entries(body);
    if (es.length >= 2 && es.every(([, v]) => /^["'][^"']*["']$/.test(v))) {
      enums[m[1]] = es.map(([, v]) => strings(v)[0]);
      for (const [k, v] of es) enums[`${m[1]}.${k}`] = strings(v)[0];
    }
  }
  for (const m of src.matchAll(/(?:const|let|var)\s+([\w$]+)\s*=\s*\[\s*((?:["'][^"']*["']\s*,?\s*)+)\]/g)) enums[m[1]] = strings(m[2]);
  for (const m of src.matchAll(/\benum\s+([\w$]+)\s*\{([^}]*)\}/g)) {
    const vals = splitTopLevel(m[2]).map((p) => { const [k, v] = p.split("=").map((x) => x.trim()); return v ? literal(v) ?? k : k; });
    enums[m[1]] = vals.map(String);
  }
}

// Models and validation schemas
export function collectModels(src, enums, file) {
  const out = [];
  const add = (name, kind, openIdx, purpose) => {
    const body = blockAt(src, openIdx);
    if (!body) return;
    const fields = {};
    for (const [k, v] of entries(body)) fields[k] = parseField(v, enums);
    if (Object.keys(fields).length) out.push({ name, kind, purpose, fields, file });
  };
  for (const m of src.matchAll(/\b(?:defineModel|model|define)\(\s*["'`]([\w$]+)["'`]\s*,\s*\{/g)) add(m[1], "model", m.index + m[0].length - 1);
  for (const m of src.matchAll(/([\w$]+)\s*=\s*new\s+(?:mongoose\.)?Schema\s*\(\s*\{/g)) add(m[1].replace(/Schema$/i, ""), "model", m.index + m[0].length - 1);
  for (const m of src.matchAll(/([\w$]+)\s*=\s*(?:z|Joi|yup)\.object\(\s*(?:\(\s*)?\{/g)) {
    const v = m[1];
    const purpose = /^(create|new|add)/i.test(v) ? "create" : /^(update|edit|patch)/i.test(v) ? "update" : null;
    const name = v.replace(/^(create|new|add|update|edit|patch)/i, "").replace(/(Schema|Validator|Validation|Input|Dto|Body|Payload)$/i, "");
    add(name, "validation", m.index + m[0].length - 1, purpose);
  }
  return out;
}

export function parsePrisma(src, file) {
  const enums = {};
  for (const m of src.matchAll(/^\s*enum\s+(\w+)\s*\{([^}]*)\}/gm)) enums[m[1]] = m[2].split(/\s+/).filter((x) => /^\w+$/.test(x));
  const models = [];
  const blocks = [...src.matchAll(/^\s*model\s+(\w+)\s*\{([^}]*)\}/gm)];
  const modelNames = new Set(blocks.map((b) => b[1]));
  for (const [, name, body] of blocks) {
    const fields = {};
    for (const line of body.split("\n")) {
      const m = line.trim().match(/^(\w+)\s+(\w+)(\[\])?(\?)?\s*(.*)$/);
      if (!m || m[1].startsWith("@@")) continue;
      const [, fname, type, many, optional, attrs] = m;
      if (modelNames.has(type)) {
        const fk = attrs.match(/fields:\s*\[(\w+)/);
        if (fk) (fields[fk[1]] ||= {}).ref = type;
        continue;
      }
      fields[fname] = { ...(fields[fname] || {}), type: enums[type] ? "string" : mapType(type) };
      const f = fields[fname];
      if (enums[type]) f.enum = enums[type];
      if (many) f.many = true;
      if (!optional && !/@default/.test(attrs) && !/@updatedAt/.test(attrs)) f.required = true;
      if (/@id|@updatedAt|@default\((now|autoincrement|uuid|cuid)/.test(attrs)) { f.readOnly = true; delete f.required; }
      const d = attrs.match(/@default\(("?)(\w+)\1\)/);
      if (d && !/^(now|autoincrement|uuid|cuid)$/.test(d[2])) f.default = d[2];
    }
    models.push({ name, kind: "model", fields, file });
  }
  return { models, enums };
}

const PERM_FN = /\b(?:requirePermissions?|authorize|checkPermissions?|hasPermission|can|permit|requireScopes?|guard|allow)\s*\(\s*["'`]([^"'`]+)["'`]/;
const AUTH_FN = /\b(?:authenticate|requireAuth|isAuthenticated|ensureAuth\w*|auth|protect|verifyToken|jwtAuth|passport\.authenticate)\b/;

// Express / Koa / Fastify / Hono style routes and NestJS controllers
export function collectRoutes(src, file) {
  const out = [];
  for (const m of src.matchAll(/\b(?:app|router|server|routes?|fastify|[\w$]+Router)\s*\.\s*(get|post|put|patch|delete)\s*\(\s*(["'`])([^"'`]+)\2/gi)) {
    const open = src.indexOf("(", m.index + m[0].indexOf(m[1]));
    const args = blockAt(src, open) || m[0];
    const handlerStart = args.search(/=>|function|\bhandler\b/);
    const head = handlerStart > 0 ? args.slice(0, handlerStart + 2) : args;
    const perm = head.match(PERM_FN);
    out.push({ method: m[1].toUpperCase(), path: m[3], permission: perm?.[1] || null, auth: !!perm || AUTH_FN.test(head), file });
  }
  const ctrl = src.match(/@Controller\(\s*(?:["'`]([^"'`]*)["'`])?/);
  if (ctrl) {
    const base = "/" + (ctrl[1] || "").replace(/^\//, "");
    const decos = [...src.matchAll(/@(Get|Post|Put|Patch|Delete)\(\s*(?:["'`]([^"'`]*)["'`])?\s*\)/g)];
    decos.forEach((d, i) => {
      const prevEnd = i ? decos[i - 1].index + decos[i - 1][0].length : 0;
      const nextStart = decos[i + 1]?.index ?? src.length;
      const before = src.slice(Math.max(prevEnd, src.lastIndexOf("}", d.index)), d.index);
      const after = src.slice(d.index, Math.min(nextStart, src.indexOf("{", d.index) + 1 || nextStart));
      const win = before + after;
      const perm = win.match(/@(?:RequirePermissions?|Permissions?|Scopes?|Can)\(\s*["'`]([^"'`]+)/);
      const path = (base + "/" + (d[2] || "").replace(/^\//, "")).replace(/\/+$/, "") || "/";
      out.push({ method: d[1].toUpperCase(), path, permission: perm?.[1] || null, auth: !!perm || /@UseGuards/.test(win), file });
    });
  }
  return out;
}

// role -> permissions maps, e.g. const ROLE_PERMISSIONS = { admin: ["*"], viewer: ["*:read"] }
export function collectRoles(src) {
  const roles = {};
  for (const m of src.matchAll(/(?:const|let|var|export\s+const)\s+([\w$]*(?:role|permission|acl|grant)[\w$]*)\s*(?::[^=]+)?=\s*\{/gi)) {
    const body = blockAt(src, m.index + m[0].length - 1);
    if (!body) continue;
    const es = entries(body).filter(([, v]) => v.startsWith("["));
    if (es.length && es.length === entries(body).length) for (const [role, v] of es) roles[role] = strings(v);
  }
  return roles;
}
