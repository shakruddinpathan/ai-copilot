// The admin panel's own api() against the real server: a change without a body (delete, revoke, re-sync) must work.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { createApp } from "../server.js";

let app, api, cookie = "";
before(async () => {
  app = await createApp({ pgClient: new PGlite(), model: async () => ({ content: "{}" }), dataDir: await mkdtemp(path.join(tmpdir(), "panel-req-")) });
  const base = `http://127.0.0.1:${await app.listen(0, "127.0.0.1")}`;
  const html = await readFile(new URL("../public/admin.html", import.meta.url), "utf8");
  const source = html.match(/const api = (async \(method, path, body\) => \{[\s\S]*?\n\});/)[1];
  // what a browser adds: the page's origin and the session cookie
  const browserFetch = async (url, init) => {
    const r = await fetch(base + url, { ...init, headers: { ...init.headers, ...(cookie && { cookie }) } });
    const set = r.headers.get("set-cookie"); if (set) cookie = set.split(";")[0];
    return r;
  };
  api = new Function("fetch", `return ${source}`)(browserFetch);
  await api("POST", "/signup", { company: "Acme", name: "Asha", email: "asha@acme.test", password: "password-1" });
});
after(() => app.server.close());

test("a site key can be revoked from the panel", async () => {
  const [key] = (await api("GET", "/api-keys")).filter((k) => !k.revokedAt);
  await api("DELETE", `/api-keys/${key.id}`);
  assert.ok(!(await api("GET", "/api-keys")).some((k) => k.id === key.id && !k.revokedAt));
});

test("a knowledge source can be deleted from the panel", async () => {
  await api("POST", "/knowledge/sources", { type: "qa", question: "Refunds?", answer: "Within 30 days.", wait: true });
  const list = async () => (await api("GET", "/knowledge")).sources;
  const [source] = await list();
  await api("DELETE", `/knowledge/sources/${source.id}`);
  assert.equal((await list()).length, 0);
});

test("a POST without a body reaches its route (MCP re-sync, test connection)", async () => {
  await assert.rejects(api("POST", "/onboarding/mcp/nope/ping"), (e) => e.status === 404);
});
