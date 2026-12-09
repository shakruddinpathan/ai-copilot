// SSRF guard for MCP server URLs (and OAuth token URLs): https only in production, no credentials in the URL host
// part, no localhost / private / link-local / metadata addresses, checked again after DNS resolution and at connect
// time (guardedLookup) so DNS rebinding cannot switch to a private address. ALLOW_LOCAL_MCP=true (development
// only) allows http://localhost and loopback addresses.
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP, BlockList } from "node:net";

export class McpUrlError extends Error { constructor(message, status = 422) { super(message); this.status = status; } }
const bad = (msg) => { throw new McpUrlError(msg); };

const BLOCKED = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
]) BLOCKED.addSubnet(net, bits, "ipv4");
for (const [net, bits] of [
  ["::", 128], ["::1", 128], ["::", 96], ["100::", 64], ["2001:db8::", 32], ["2001::", 23], ["fc00::", 7], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8],
]) BLOCKED.addSubnet(net, bits, "ipv6");

const LOOPBACK = new BlockList();
LOOPBACK.addSubnet("127.0.0.0", 8, "ipv4");
LOOPBACK.addAddress("::1", "ipv6");

const LOCAL_NAMES = /^(localhost|localhost\.localdomain|ip6-localhost|ip6-loopback)$|\.localhost$/i;
// Names that only resolve inside a private network or a cloud provider
const INTERNAL_NAMES = /(^|\.)(local|internal|intranet|lan|home|corp|localdomain|home\.arpa)$|^metadata(\.google\.internal)?$|^instance-data$/i;

const opts = (o = {}) => {
  const env = o.env || process.env;
  const production = o.production ?? (env.NODE_ENV === "production" || !!env.VERCEL);
  return { production, allowLocal: !production && env.ALLOW_LOCAL_MCP === "true", lookup: o.lookup || ((h) => dnsLookup(h, { all: true, verbatim: true })) };
};

// IPv4-mapped / NAT64 / 6to4 IPv6 → the embedded IPv4 address, so it is checked against the IPv4 ranges
function embeddedV4(addr) {
  const a = addr.toLowerCase();
  const dotted = a.match(/^(?:::ffff:(?:0:)?|64:ff9b::|::)(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) return dotted[1];
  const hex = a.match(/^(?:::ffff:(?:0:)?|64:ff9b::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (hex) { const n = (parseInt(hex[1], 16) << 16 >>> 0) + parseInt(hex[2], 16); return [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join("."); }
  const six = a.match(/^2002:([0-9a-f]{1,4}):([0-9a-f]{1,4}):/);
  if (six) { const n = (parseInt(six[1], 16) << 16 >>> 0) + parseInt(six[2], 16); return [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join("."); }
  return null;
}

const isLoopback = (ip) => { const v4 = isIP(ip) === 6 ? embeddedV4(ip) : null; return v4 ? LOOPBACK.check(v4, "ipv4") : LOOPBACK.check(ip, isIP(ip) === 6 ? "ipv6" : "ipv4"); };

// true when the address is public (may be connected to)
export function isPublicAddress(ip, o = {}) {
  const fam = isIP(ip);
  if (!fam) return false;
  if (o.allowLocal && isLoopback(ip)) return true;
  if (fam === 6) {
    const v4 = embeddedV4(ip);
    if (v4) return isPublicAddress(v4, o);
    return !BLOCKED.check(ip, "ipv6");
  }
  return !BLOCKED.check(ip, "ipv4");
}

const stripBrackets = (h) => h.replace(/^\[|\]$/g, "");

// Syntax and policy checks without DNS. Returns the parsed URL.
export function parseMcpUrl(raw, o = {}) {
  const { production, allowLocal } = opts(o);
  const s = String(raw ?? "").trim();
  if (!s) bad("Server URL is required");
  if (s.length > 2048) bad("Server URL is too long");
  if (/[\s\u0000-\u001f\u007f\\]/.test(s)) bad("Server URL contains invalid characters");
  let u;
  try { u = new URL(s); } catch { bad("Server URL must be a full URL, e.g. https://mcp.example.com/mcp"); }
  if (u.protocol !== "https:" && u.protocol !== "http:") bad("Server URL must start with https://");
  if (u.username || u.password) bad("Server URL must not contain a username or password. Use an auth type instead.");
  if (u.hash) bad("Server URL must not contain a #fragment");
  const host = stripBrackets(u.hostname).toLowerCase().replace(/\.$/, "");
  if (!host) bad("Server URL has no host");
  const local = LOCAL_NAMES.test(host) || (isIP(host) && isLoopback(host));
  if (local) {
    if (!allowLocal) bad(production ? "Server URL must be a public address" : "Local MCP servers are blocked. Set ALLOW_LOCAL_MCP=true to allow http://localhost in development.");
  } else {
    if (u.protocol !== "https:" && production) bad("Server URL must use https://");
    if (isIP(host) && !isPublicAddress(host)) bad("Server URL must be a public address");
    if (!isIP(host) && (INTERNAL_NAMES.test(host) || !host.includes("."))) bad("Server URL must be a public address");
  }
  if (u.port && !local && !["443", "80", "8443", "8080"].includes(u.port) && production) bad("Server URL must use a standard port (443, 8443, 80 or 8080)");
  return u;
}

// Resolve the host and check every address (all must be public; one private record blocks the URL)
export async function resolvePublic(hostname, o = {}) {
  const { allowLocal, lookup } = opts(o);
  const host = stripBrackets(hostname).toLowerCase().replace(/\.$/, "");
  if (isIP(host)) {
    if (!isPublicAddress(host, { allowLocal })) bad("Server URL must be a public address");
    return [{ address: host, family: isIP(host) }];
  }
  let addrs;
  try { addrs = await lookup(host); } catch { bad("Server host could not be found (DNS lookup failed)"); }
  addrs = (Array.isArray(addrs) ? addrs : [addrs]).filter(Boolean).map((a) => (typeof a === "string" ? { address: a, family: isIP(a) } : a));
  if (!addrs.length) bad("Server host could not be found (DNS lookup failed)");
  const local = LOCAL_NAMES.test(host);
  for (const a of addrs) {
    const ok = local ? allowLocal && isLoopback(a.address) : isPublicAddress(a.address, { allowLocal: false });
    if (!ok) bad("Server URL resolves to a private or local address");
  }
  return addrs;
}

// Full check: syntax + policy + DNS. Returns the URL exactly as entered (only outer whitespace trimmed): never
// rebuilt from parts, so path, last segment, query and case reach the server byte for byte.
export async function validateMcpUrl(raw, o = {}) {
  const s = String(raw ?? "").trim();
  // "*" is never part of a real server URL here: it is the admin UI's mask ("host/****") pasted back
  if (s.includes("*")) bad("Server URL contains \"*\". That looks like the masked saved URL: paste the full URL, or leave the field empty to keep the saved one.");
  const u = parseMcpUrl(s, o);
  await resolvePublic(u.hostname, o);
  return s;
}

// net/http `lookup` option: resolves and refuses private addresses at connect time (defeats DNS rebinding)
export function guardedLookup(o = {}) {
  return (hostname, options, cb) => {
    if (typeof options === "function") { cb = options; options = {}; }
    resolvePublic(hostname, o).then((addrs) => {
      if (options?.all) return cb(null, addrs.map((a) => ({ address: a.address, family: a.family || isIP(a.address) })));
      const a = addrs[0];
      cb(null, a.address, a.family || isIP(a.address));
    }, (err) => cb(Object.assign(new Error(err.message), { code: "EMCPBLOCKED" })));
  };
}
