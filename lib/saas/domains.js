// Allowed embed domains for a tenant's public site key.
// Entries are hostnames ("example.com") or wildcards ("*.example.com", subdomains only).
const HOST = /^(\*\.)?([a-z0-9-]+\.)*[a-z0-9-]+$/;

export function normalizeDomains(input) {
  const list = Array.isArray(input) ? input : String(input ?? "").split(/[\s,]+/);
  const out = [];
  for (let d of list) {
    d = String(d).trim().toLowerCase();
    if (!d) continue;
    if (/^https?:\/\//.test(d)) { try { d = new URL(d).hostname; } catch { return { error: `"${d}" is not a valid domain` }; } }
    d = d.replace(/:\d+$/, "").replace(/\.$/, "");
    if (!HOST.test(d) || d.length > 253) return { error: `"${d}" is not a valid domain` };
    if (!out.includes(d)) out.push(d);
  }
  if (out.length > 50) return { error: "At most 50 allowed domains" };
  return { domains: out };
}

export function hostAllowed(host, domains) {
  host = String(host || "").toLowerCase();
  return !!host && domains.some((d) => (d.startsWith("*.") ? host.endsWith(d.slice(1)) : host === d));
}

// The browser origin of a widget request: Origin header, else the Referer's origin
export function requestOrigin(req) {
  const raw = req.headers.origin || req.headers.referer;
  if (!raw || raw === "null") return null;
  try { const u = new URL(raw); return /^https?:$/.test(u.protocol) ? u : null; } catch { return null; }
}
