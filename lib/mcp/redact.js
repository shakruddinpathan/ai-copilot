// Redaction for MCP secrets: masks server URLs (vendors put API keys in them), tokens and header values in any
// text that may reach a client, a log or the database (error messages, lastError). maskUrl gives the admin UI view.

const MASK = "****";
const URL_RE = /\b(?:https?|wss?):\/\/[^\s"'<>`]+/gi;
// "Authorization: Bearer x", "x-api-key=x", "token": "x", ?access_token=x …
const SECRET_NAME = String.raw`(?:authorization|proxy-authorization|api[-_]?key|x-api-key|apikey|access[-_]?token|refresh[-_]?token|id[-_]?token|client[-_]?secret|secret|password|passwd|token|session|cookie|set-cookie|key|signature|auth)`;
const PAIR_RE = new RegExp(String.raw`(["']?\b[\w-]*${SECRET_NAME}[\w-]*["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|(?:bearer|basic|token)\s+[^\s,;"'}]+|[^\s,;&"'}]+)`, "gi");
// Credential after Bearer/Basic: needs a digit or token symbol, so plain words ("Bearer token is required") stay
const SCHEME_RE = /\b(bearer|basic)\s+(?=[A-Za-z]*[0-9._~+/=-])[A-Za-z0-9._~+/=-]{6,}/gi;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}(?:\.[A-Za-z0-9_-]*)?/g;
// Long opaque strings that look like keys (sk_live_…, ghp_…, 32+ hex/base64 chars)
const OPAQUE_RE = /\b(?:sk|pk|rk|tok|key|ghp|gho|ghs|xox[abpr]|glpat|AKIA)[-_A-Za-z0-9]{8,}|\b[a-z]{2,10}_(?:live|test|prod)_[A-Za-z0-9]{6,}|\b[A-Za-z0-9_-]{32,}\b/g;

// "https://user:pw@mcp.example.com/key/abc?x=1" → "https://mcp.example.com/****"
export function maskUrl(raw) {
  try {
    const u = new URL(String(raw));
    return `${u.protocol}//${u.host}/${MASK}`;
  } catch { return MASK; }
}

// Safe description of one outgoing request for logs / the health view: every path segment over 20 chars → [KEY],
// query string never shown (only "?…"). JSON-RPC method from the body when it is a small JSON string.
export function describeRequest(input, init = {}) {
  let u;
  try { u = new URL(typeof input === "string" || input instanceof URL ? input : input.url); } catch { return { method: init.method || "GET", protocol: "?", host: "?", path: "?", rpc: null }; }
  const path = u.pathname.split("/").map((s) => (s.length > 20 ? "[KEY]" : s)).join("/") + (u.search ? "?…" : "");
  let rpc = null;
  if (typeof init.body === "string" && init.body.length < 65536) {
    try { const b = JSON.parse(init.body); rpc = Array.isArray(b) ? "batch" : typeof b?.method === "string" ? b.method.slice(0, 60) : null; } catch { /* not JSON */ }
  }
  return { method: init.method || "GET", protocol: u.protocol, host: u.host, path, rpc };
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Known secret values plus their URL-encoded forms; very short values are skipped (they would mask normal words)
function literals(secrets) {
  const out = new Set();
  for (const s of secrets.flat(Infinity)) {
    if (s == null || typeof s === "object") continue;
    const v = String(s);
    if (v.length < 4) continue;
    out.add(v);
    try { out.add(encodeURIComponent(v)); } catch { /* lone surrogate */ }
    // A secret URL also leaks through its parts (path segments, query values, userinfo)
    try {
      const u = new URL(v);
      if (u.username) out.add(u.username);
      if (u.password) out.add(u.password);
      for (const seg of u.pathname.split("/")) if (seg.length >= 8) out.add(seg);
      for (const [, val] of u.searchParams) if (val.length >= 4) out.add(val), out.add(encodeURIComponent(val));
      out.add(u.href);
    } catch { /* not a URL */ }
  }
  return [...out].sort((a, b) => b.length - a.length);
}

// Redact a string. `secrets` = known values (server URL, tokens, header values) to remove wherever they appear.
export function redact(text, secrets = []) {
  if (text == null) return "";
  let s = String(text);
  for (const lit of literals(Array.isArray(secrets) ? secrets : [secrets])) s = s.replace(new RegExp(escapeRe(lit), "g"), MASK);
  return s
    .replace(URL_RE, (u) => maskUrl(u.replace(/[).,;:]+$/, "")) + (u.match(/[).,;:]+$/)?.[0] || ""))
    .replace(SCHEME_RE, (_m, scheme) => `${scheme} ${MASK}`)
    .replace(PAIR_RE, (_m, name) => `${name}${MASK}`)
    .replace(JWT_RE, MASK)
    .replace(OPAQUE_RE, MASK);
}

// Header map → same names, every value masked (header values are credentials by assumption)
export function redactHeaders(headers = {}) {
  return Object.fromEntries(Object.keys(headers || {}).map((k) => [k, MASK]));
}

// Deep copy with secret-looking keys masked and every string passed through redact()
export function redactObject(value, secrets = [], depth = 0) {
  if (depth > 8) return MASK;
  if (typeof value === "string") return redact(value, secrets);
  if (Array.isArray(value)) return value.map((v) => redactObject(v, secrets, depth + 1));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k,
      new RegExp(`^${SECRET_NAME}$|url$|headers?$`, "i").test(k) ? (k.match(/headers?$/i) && v && typeof v === "object" ? redactHeaders(v) : MASK) : redactObject(v, secrets, depth + 1)]));
  }
  return value;
}
