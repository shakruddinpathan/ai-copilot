// The built React panel: /admin-next serves the page with the admin security headers, /app/assets/* only built js/css.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createApp } from "../server.js";
import { newPg } from "./helpers/pg.js";

const start = async (webDir) => {
  const app = await createApp({ pgClient: newPg(), model: async () => ({ content: "" }), dataDir: await mkdtemp(path.join(os.tmpdir(), "next-")), mailer: null, webDir });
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
    for (const p of ["/admin-next", "/admin-next/reset-password"]) {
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

test("not built yet: a clear message, and the current panel still works", async () => {
  const { app, port } = await start("/nonexistent");
  try {
    const r = await get(port, "/admin-next");
    assert.equal(r.status, 503); assert.match(r.body, /npm run build/);
    assert.equal((await get(port, "/admin")).status, 200);
  } finally { app.server.close(); }
});

test("Vercel serves /admin-next with the same security headers as /admin", async () => {
  const v = JSON.parse(await readFile(new URL("../vercel.json", import.meta.url), "utf8"));
  const rule = v.headers.find((h) => h.headers.some((x) => x.key === "Content-Security-Policy"));
  for (const p of ["/admin", "/admin-next", "/admin-next/reset-password", "/app/admin.html"]) assert.match(p, new RegExp(`^${rule.source}$`));
  assert.equal(v.rewrites.find((r) => r.source === "/admin-next").destination, "/app/admin.html");
});
