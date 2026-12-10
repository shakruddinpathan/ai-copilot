// Public pages: the demo is "connect your MCP server or upload your OpenAPI spec" (no bundled demo app),
// and the old demo Ad Panel routes are gone.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { createApp } from "../server.js";

let app, base;
before(async () => {
  app = await createApp({ pgClient: new PGlite(), model: async () => ({ content: "ok" }), dataDir: await mkdtemp(path.join(tmpdir(), "pages-")) });
  base = `http://127.0.0.1:${await app.listen(0, "127.0.0.1")}`;
});
after(() => app.server.close());

test("/demo offers the two ways in: connect an MCP server or upload an OpenAPI spec", async () => {
  const r = await fetch(base + "/demo");
  assert.equal(r.status, 200);
  assert.match(r.headers.get("content-type"), /text\/html/);
  const html = await r.text();
  assert.match(html, /href="\/admin\?start=mcp"/);
  assert.match(html, /href="\/admin\?start=api"/);
  assert.doesNotMatch(html, /campaign|advertiser|publisher|panel-data|demo-identity/i);
  const landing = await (await fetch(base + "/")).text();
  assert.doesNotMatch(landing, /campaign|advertiser|publisher|demo panel/i);
  assert.match(await (await fetch(base + "/admin")).text(), /start=/, "the admin app reads ?start=");
});

test("the demo Ad Panel routes are gone and no demo company is created", async () => {
  for (const p of ["/openapi.json", "/panel-data", "/demo-users", "/demo-identity", "/api/invoices", "/api/me"]) {
    assert.equal((await fetch(base + p)).status, 404, p);
  }
  assert.equal(app.store.findTenantBySlug("demo"), null);
  assert.equal(app.store.tenantIds().length, 0);
});
