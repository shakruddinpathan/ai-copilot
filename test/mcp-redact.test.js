// MCP redaction helper: URLs become host + ****, tokens / header values / known secrets never survive.
import { test } from "node:test";
import assert from "node:assert/strict";
import { maskUrl, redact, redactHeaders, redactObject } from "../lib/mcp/redact.js";

test("maskUrl keeps only scheme and host", () => {
  assert.equal(maskUrl("https://mcp.vendor.test/v1/sk_live_abc/mcp?key=123"), "https://mcp.vendor.test/****");
  assert.equal(maskUrl("https://user:pw@mcp.vendor.test:8443/x"), "https://mcp.vendor.test:8443/****");
  assert.equal(maskUrl("not a url"), "****");
  assert.equal(maskUrl(undefined), "****");
});

test("redacts URLs anywhere in a message", () => {
  const out = redact("connect ECONNREFUSED at https://mcp.vendor.test/key/abcd1234efgh?api_key=zzz, retrying");
  assert.equal(out, "connect ECONNREFUSED at https://mcp.vendor.test/****, retrying");
});

test("redacts known secret values and their URL parts", () => {
  const url = "https://mcp.vendor.test/servers/s3cr3tPathKey99/mcp?token=qwerty12";
  const msg = `bad value s3cr3tPathKey99 and qwerty12 and the url ${url} and hdr-value-777`;
  const out = redact(msg, [url, "hdr-value-777"]);
  for (const s of ["s3cr3tPathKey99", "qwerty12", "hdr-value-777", "/servers/"]) assert.ok(!out.includes(s), `${s} leaked: ${out}`);
  assert.ok(out.includes("****"));
});

test("redacts bearer tokens, header pairs, JSON fields, JWTs and opaque keys", () => {
  const cases = [
    ["Authorization: Bearer abc.def.ghi", "abc.def.ghi"],
    ["authorization=Basic dXNlcjpwYXNz", "dXNlcjpwYXNz"],
    ['x-api-key: key-123456', "key-123456"],
    ['{"access_token":"tok_998877","ok":true}', "tok_998877"],
    ["client_secret=shh-secret&grant_type=client_credentials", "shh-secret"],
    ["got eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig_part here", "eyJhbGciOiJIUzI1NiJ9"],
    ["key sk_live_51Habcdefghijkl in text", "sk_live_51Habcdefghijkl"],
    ["random 0123456789abcdef0123456789abcdef01 blob", "0123456789abcdef0123456789abcdef01"],
  ];
  for (const [input, secret] of cases) assert.ok(!redact(input).includes(secret), `${secret} leaked from: ${redact(input)}`);
  assert.ok(redact("Authorization: Bearer abc.def.ghi").startsWith("Authorization: "));
});

test("leaves ordinary messages readable", () => {
  for (const m of ["The server answered with HTTP 404", "Server host could not be found (DNS lookup failed)", "Name is required"]) assert.equal(redact(m), m);
  assert.equal(redact(null), "");
});

test("redactHeaders masks every value, keeps names", () => {
  assert.deepEqual(redactHeaders({ Authorization: "Bearer x", "X-Tenant": "acme" }), { Authorization: "****", "X-Tenant": "****" });
  assert.deepEqual(redactHeaders(undefined), {});
});

test("redactObject masks secret-looking keys, URLs and headers deeply", () => {
  const out = redactObject({ name: "Billing", serverUrl: "https://a.test/k/123", auth: { token: "t0k3n" }, headers: { "X-Key": "v" }, nested: [{ note: "see https://b.test/secret-path" }] });
  assert.equal(out.name, "Billing");
  assert.equal(out.serverUrl, "****");
  assert.equal(out.auth, "****");
  assert.deepEqual(out.headers, { "X-Key": "****" });
  assert.equal(out.nested[0].note, "see https://b.test/****");
  assert.ok(!JSON.stringify(out).includes("t0k3n"));
});
