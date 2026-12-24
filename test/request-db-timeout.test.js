// A database error at the start of a request (store.pull: query timeout, lost connection) answers that request
// with 503 and never takes the process down; the next request works again.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { newPg } from "./helpers/pg.js";
import { createApp } from "../server.js";
import { DbError } from "../lib/saas/pg-store.js";

let app;
after(() => app?.server.close());

test("store.pull times out at request start → 503 for that request, the server keeps running", async () => {
  app = await createApp({ pgClient: newPg(), model: async () => ({ content: "" }), dataDir: await mkdtemp(path.join(tmpdir(), "db-timeout-")) });
  const base = `http://127.0.0.1:${await app.listen(0, "127.0.0.1")}`;
  const pull = app.store.pull;
  let fail = 2;
  app.store.pull = async (...a) => { if (fail-- > 0) throw new DbError("query_timeout", "A database query took longer than 30 s and was stopped."); return pull.apply(app.store, a); };
  for (const p of ["/copilot/chat", "/admin/api/onboarding"]) {
    const r = await fetch(base + p, { method: p.endsWith("chat") ? "POST" : "GET", headers: { "content-type": "application/json" }, body: p.endsWith("chat") ? "{}" : undefined, signal: AbortSignal.timeout(5000) });
    assert.equal(r.status, 503, p);
    const body = await r.json();
    assert.match(body.error, /try again/i); assert.doesNotMatch(body.error, /30 s|query|database/i, "no internals");
  }
  const ok = await fetch(base + "/admin/api/onboarding", { signal: AbortSignal.timeout(5000) });
  assert.equal(ok.status, 401, "the next request works: the process is still up");
});
