// The built React panel: /admin (and the addresses in emails) serve the page with the admin security headers, /app/assets/* only built js/css.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createApp } from "../server.js";
import { newPg } from "./helpers/pg.js";

const start = async (webDir) => {
  const app = await createApp({ pgClient: newPg(), model: async () => ({ content: "" }), dataDir: await mkdtemp(path.join(os.tmpdir(), "panel-")), mailer: null, webDir });
  return { app, port: await app.listen(0, "127.0.0.1") };
};
// fetch() would tidy up "..", so the raw path is sent with node:http
const get = (port, p) => new Promise((ok, no) => http.get({ host: "127.0.0.1", port, path: p }, (r) => { let body = ""; r.on("data", (d) => (body += d)); r.on("end", () => ok({ status: r.statusCode, headers: r.headers, body })); }).on("error", no));

test("the panel, its reset link and its assets are served; nothing outside the assets folder is", async () => {
  const webDir = await mkdtemp(path.join(os.tmpdir(), "web-"));
  await mkdir(path.join(webDir, "assets"));
  await writeFile(path.join(webDir, "admin.html"), "<div id=root>"); await writeFile(path.join(webDir, "secret.js"), "secret");
  await writeFile(path.join(webDir, "assets", "admin-a_B-1.js"), "js()");
  const { app, port } = await start(webDir);
  try {
    for (const p of ["/admin", "/admin/reset-password", "/admin.html", "/admin?mcp=connected"]) {
      const r = await get(port, p);
      assert.equal(r.status, 200); assert.equal(r.body, "<div id=root>");
      assert.equal(r.headers["x-frame-options"], "DENY"); assert.match(r.headers["content-security-policy"], /frame-ancestors 'none'/);
    }
    const js = await get(port, "/app/assets/admin-a_B-1.js");
    assert.equal(js.status, 200); assert.match(js.headers["content-type"], /javascript/); assert.match(js.headers["cache-control"], /immutable/);
    for (const p of ["/app/assets/../secret.js", "/app/assets/..%2fsecret.js", "/app/assets/%2e%2e/secret.js", "/app/assets/gone.js"]) {
      const r = await get(port, p);
      assert.notEqual(r.status, 200, p); assert.doesNotMatch(r.body, /^secret/, p);
    }
  } finally { app.server.close(); }
});

test("the panel's address never hides the API, and the old panel's files are gone", async () => {
  const webDir = await mkdtemp(path.join(os.tmpdir(), "web-"));
  await writeFile(path.join(webDir, "admin.html"), "<div id=root>");
  const { app, port } = await start(webDir);
  try {
    const me = await get(port, "/admin/api/me");
    assert.equal(me.status, 401); assert.match(me.headers["content-type"], /json/);
    for (const p of ["/admin-next", "/ui.js", "/ui.css", "/shadcn.css"]) assert.equal((await get(port, p)).status, 404, p);
  } finally { app.server.close(); }
});

test("not built yet: a clear message", async () => {
  const { app, port } = await start("/nonexistent");
  try {
    const r = await get(port, "/admin");
    assert.equal(r.status, 503); assert.match(r.body, /npm run build/);
  } finally { app.server.close(); }
});

test("Vercel serves the panel at the same addresses with the security headers; the API keeps its own rule first", async () => {
  const v = JSON.parse(await readFile(new URL("../vercel.json", import.meta.url), "utf8"));
  const rule = v.headers.find((h) => h.headers.some((x) => x.key === "Content-Security-Policy"));
  for (const p of ["/admin", "/admin.html", "/admin/reset-password", "/app/admin.html"]) assert.match(p, new RegExp(`^${rule.source}$`));
  const at = (source) => v.rewrites.findIndex((r) => r.source === source);
  for (const s of ["/admin", "/admin.html", "/admin/:__vp*"]) assert.equal(v.rewrites[at(s)].destination, "/app/admin.html", s);
  assert.ok(at("/admin/api/:__vp*") < at("/admin/:__vp*"));
  await assert.rejects(readFile(new URL("../public/admin.html", import.meta.url)), { code: "ENOENT" }); // a file in public/ would win
});
