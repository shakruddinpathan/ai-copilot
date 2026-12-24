// Public pages: landing, demo and test website are served from the frontend build (their content: web/src/site/render.test.jsx),
// and the old demo Ad Panel routes are gone.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { newPg } from "./helpers/pg.js";
import { createApp } from "../server.js";

let app, base;
before(async () => {
  const webDir = await mkdtemp(path.join(tmpdir(), "pages-web-"));
  for (const f of ["index", "demo", "test"]) await writeFile(path.join(webDir, `${f}.html`), `built ${f}`);
  await writeFile(path.join(webDir, "copilot-widget.js"), "widget()");
  app = await createApp({ pgClient: newPg(), model: async () => ({ content: "ok" }), dataDir: await mkdtemp(path.join(tmpdir(), "pages-")), webDir });
  base = `http://127.0.0.1:${await app.listen(0, "127.0.0.1")}`;
});
after(() => app.server.close());

const PAGES = { "/": "index", "/demo": "demo", "/demo.html": "demo", "/test.html": "test" };

test("landing, demo and test website come from the build and may be framed", async () => {
  for (const [p, name] of Object.entries(PAGES)) {
    const r = await fetch(base + p);
    assert.equal(r.status, 200, p); assert.match(r.headers.get("content-type"), /text\/html/);
    assert.equal(await r.text(), `built ${name}`); assert.equal(r.headers.get("x-frame-options"), null);
  }
});

test("the widget script keeps its address: customers' websites load it from there", async () => {
  const r = await fetch(base + "/copilot-widget.js");
  assert.equal(r.status, 200); assert.match(r.headers.get("content-type"), /javascript/); assert.equal(await r.text(), "widget()");
  const v = JSON.parse(await readFile(new URL("../vercel.json", import.meta.url), "utf8"));
  assert.equal(v.rewrites.find((x) => x.source === "/copilot-widget.js").destination, "/app/copilot-widget.js");
  assert.ok(v.headers.some((x) => x.source === "/copilot-widget.js"), "still cached for 5 minutes only");
  await assert.rejects(readFile(new URL("../public/copilot-widget.js", import.meta.url)), { code: "ENOENT" }); // a file in public/ would win on Vercel
});

test("Vercel serves the same pages from the same files", async () => {
  const v = JSON.parse(await readFile(new URL("../vercel.json", import.meta.url), "utf8"));
  for (const [p, name] of Object.entries(PAGES)) {
    assert.equal(v.rewrites.find((r) => r.source === p)?.destination, `/app/${name}.html`, p);
    // On Vercel a file in public/ would win over the rewrite
    await assert.rejects(readFile(new URL(`../public/${name}.html`, import.meta.url)), { code: "ENOENT" });
  }
});

test("the demo Ad Panel routes are gone and no demo company is created", async () => {
  for (const p of ["/openapi.json", "/panel-data", "/demo-users", "/demo-identity", "/api/invoices", "/api/me"]) {
    assert.equal((await fetch(base + p)).status, 404, p);
  }
  assert.equal(app.store.findTenantBySlug("demo"), null);
  assert.equal(app.store.tenantIds().length, 0);
});
