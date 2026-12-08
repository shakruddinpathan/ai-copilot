// MCP URL validator (SSRF guard): https in production, no local/private hosts, re-checked after DNS resolution,
// http://localhost only with ALLOW_LOCAL_MCP=true outside production.
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseMcpUrl, validateMcpUrl, resolvePublic, isPublicAddress, guardedLookup, McpUrlError } from "../lib/mcp/url-guard.js";

const PROD = { env: { NODE_ENV: "production" } };
const DEV = { env: { NODE_ENV: "development" } };
const DEV_LOCAL = { env: { NODE_ENV: "development", ALLOW_LOCAL_MCP: "true" } };
const dns = (map) => async (host) => { if (!(host in map)) throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" }); return map[host].map((address) => ({ address, family: address.includes(":") ? 6 : 4 })); };
const PUBLIC_DNS = { lookup: dns({ "mcp.vendor.com": ["93.184.216.34"] }) };

test("accepts a public https URL", async () => {
  assert.equal(await validateMcpUrl("https://mcp.vendor.com/mcp?key=abc", { ...PROD, ...PUBLIC_DNS }), "https://mcp.vendor.com/mcp?key=abc");
});

test("requires https in production, allows http to public hosts in development", async () => {
  await assert.rejects(validateMcpUrl("http://mcp.vendor.com/mcp", { ...PROD, ...PUBLIC_DNS }), /https/);
  assert.ok(await validateMcpUrl("http://mcp.vendor.com/mcp", { ...DEV, ...PUBLIC_DNS }));
});

test("rejects malformed URLs, other schemes, credentials and fragments", () => {
  for (const u of ["", "mcp.vendor.com", "ftp://mcp.vendor.com", "file:///etc/passwd", "gopher://x.com", "javascript:alert(1)", "https://user:pw@mcp.vendor.com", "https://mcp.vendor.com/#x", "https://mcp.vendor.com/a b", "https://mcp.vendor.com\\@evil.com"]) {
    assert.throws(() => parseMcpUrl(u, PROD), McpUrlError, u);
  }
});

test("blocks localhost and private / reserved IP literals", () => {
  for (const u of [
    "https://localhost/mcp", "https://foo.localhost/", "https://127.0.0.1/", "https://127.1.2.3/", "https://0.0.0.0/", "https://10.0.0.5/",
    "https://172.16.0.1/", "https://172.31.255.255/", "https://192.168.1.1/", "https://169.254.169.254/latest/meta-data", "https://100.64.0.1/",
    "https://[::1]/", "https://[::]/", "https://[fc00::1]/", "https://[fd12:3456::1]/", "https://[fe80::1]/", "https://[::ffff:127.0.0.1]/",
    "https://[::ffff:169.254.169.254]/", "https://[64:ff9b::a00:1]/", "https://2130706433/", "https://0x7f.0.0.1/", "https://017700000001/",
    "https://224.0.0.1/", "https://metadata.google.internal/", "https://intranet/", "https://printer.local/",
  ]) assert.throws(() => parseMcpUrl(u, PROD), McpUrlError, u);
});

test("does not block public lookalikes", () => {
  for (const u of ["https://172.32.0.1/", "https://8.8.8.8/", "https://[2606:4700::1111]/", "https://192.169.1.1/", "https://localhost.example.com/"]) assert.ok(parseMcpUrl(u, PROD), u);
});

test("re-checks after DNS resolution: any private record blocks the URL", async () => {
  const lookup = dns({ "rebind.example.com": ["127.0.0.1"], "metadata.example.com": ["169.254.169.254"], "mixed.example.com": ["93.184.216.34", "10.0.0.1"], "v6.example.com": ["::ffff:192.168.0.1"] });
  for (const h of ["rebind.example.com", "metadata.example.com", "mixed.example.com", "v6.example.com"]) {
    await assert.rejects(validateMcpUrl(`https://${h}/mcp`, { ...PROD, lookup }), /private or local/, h);
  }
  await assert.rejects(validateMcpUrl("https://nx.example.com/", { ...PROD, lookup }), /could not be found/);
});

test("ALLOW_LOCAL_MCP=true allows http://localhost in development only", async () => {
  assert.throws(() => parseMcpUrl("http://localhost:3001/mcp", DEV), /ALLOW_LOCAL_MCP/);
  const lookup = dns({ localhost: ["127.0.0.1"] });
  assert.equal(await validateMcpUrl("http://localhost:3001/mcp", { ...DEV_LOCAL, lookup }), "http://localhost:3001/mcp");
  assert.ok(await validateMcpUrl("http://127.0.0.1:3001/mcp", DEV_LOCAL));
  assert.throws(() => parseMcpUrl("http://localhost:3001/mcp", { env: { NODE_ENV: "production", ALLOW_LOCAL_MCP: "true" } }), McpUrlError);
  // The flag is for loopback only: private networks stay blocked
  assert.throws(() => parseMcpUrl("http://192.168.1.10/mcp", DEV_LOCAL), McpUrlError);
  await assert.rejects(resolvePublic("localhost", { ...DEV_LOCAL, lookup: dns({ localhost: ["10.0.0.1"] }) }), McpUrlError);
  await assert.rejects(resolvePublic("evil.example.com", { ...DEV_LOCAL, lookup: dns({ "evil.example.com": ["127.0.0.1"] }) }), McpUrlError, "public names may not resolve to loopback");
});

test("isPublicAddress", () => {
  assert.equal(isPublicAddress("93.184.216.34"), true);
  assert.equal(isPublicAddress("10.1.2.3"), false);
  assert.equal(isPublicAddress("::ffff:a00:1"), false);
  assert.equal(isPublicAddress("2002:a00:1::"), false, "6to4 wrapping a private address");
  assert.equal(isPublicAddress("not-an-ip"), false);
});

test("guardedLookup refuses private addresses at connect time", async () => {
  const lookup = guardedLookup({ ...PROD, lookup: dns({ "rebind.example.com": ["10.0.0.1"], "mcp.vendor.com": ["93.184.216.34"] }) });
  const call = (h, o = {}) => new Promise((resolve) => lookup(h, o, (err, addr, fam) => resolve({ err, addr, fam })));
  const bad = await call("rebind.example.com");
  assert.equal(bad.err.code, "EMCPBLOCKED");
  const good = await call("mcp.vendor.com");
  assert.deepEqual([good.err, good.addr, good.fam], [null, "93.184.216.34", 4]);
  const all = await call("mcp.vendor.com", { all: true });
  assert.deepEqual(all.addr, [{ address: "93.184.216.34", family: 4 }]);
});
