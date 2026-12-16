// Knowledge indexing into pgvector (docs/specs/docs-answers.md step 4): stable chunk ids + re-use, orphan clean-up,
// time budget + resume, one worker per source (DB lease), re-index on embedder change without re-fetching,
// bounded automatic retries for failed sources, delete, tenant isolation. Fake embedder and a local site.
import { test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { newPg } from "./helpers/pg.js";
import { createPgStore } from "../lib/saas/pg-store.js";
import * as knowledge from "../lib/saas/knowledge.js";
process.env.ALLOW_LOCAL_MCP = "true"; // the test sites run on 127.0.0.1 (the crawl's SSRF guard allows it only with this, never in production)

const { createSource, syncSource, indexSource, resumeDue, markReindex, deleteSource, setEmbedder, setKnowledgeFlush, localEmbedder, RETRY_GAPS_MS, LEASE_MS, HARD_MS, MAX_DEFERRALS } = knowledge;

// ---- fake embedder: counts every text it embeds ----
let embedded = [], failing = false, delayMs = 0, hook = null, seenOpts = null;
const fakeEmbedder = (model, dims) => ({
  provider: "fake", model, dims, id: `fake:${model}:${dims}`, minScore: 0,
  async embed(texts, opts = {}) {
    seenOpts = opts;
    if (hook) return hook(texts, opts);
    if (failing) { embedded.push(...texts.map(() => "(failed)")); throw Object.assign(new Error("The AI assistant is unavailable right now."), { code: "unreachable" }); }
    if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
    embedded.push(...texts);
    return texts.map((t) => Array.from({ length: dims }, (_, i) => ((t.length + i) % 5) + 1));
  },
});

// ---- a small help site; requests are counted ----
let site, siteUrl, siteRequests = 0;
const pages = {
  "/help/": `<html><head><title>Help</title></head><body><a href="/help/a">A</a> <a href="/help/b">B</a> <a href="/help/c">C</a></body></html>`,
  "/help/a": "Creating an invoice: open Invoices, click New invoice, pick the contact and save it.",
  "/help/b": "Refund policy: customers can ask for a refund within seven days of the payment date.",
  "/help/c": "Adding a teammate: go to Settings, then Team, and invite them with their work email.",
};
const page = (title, text) => `<html><head><title>${title}</title></head><body><main><p>${text}</p></main></body></html>`;

let pg, store, A, B;
before(async () => {
  site = http.createServer((req, res) => {
    siteRequests++;
    const body = pages[req.url];
    res.writeHead(body ? 200 : 404, { "Content-Type": "text/html" });
    res.end(!body ? "nope" : req.url === "/help/" ? body : page(req.url.slice(6).toUpperCase(), body));
  });
  await new Promise((r) => site.listen(0, "127.0.0.1", r));
  siteUrl = `http://127.0.0.1:${site.address().port}`;
  pg = newPg();
  store = await createPgStore(pg);
  setKnowledgeFlush(() => store.flush());
  A = store.tenant(store.createTenant({ name: "A Co", slug: "a-co" }).id);
  B = store.tenant(store.createTenant({ name: "B Co", slug: "b-co" }).id);
  await store.flush();
});
after(() => { site.close(); setEmbedder(localEmbedder); setKnowledgeFlush(null); });
afterEach(() => { failing = false; delayMs = 0; hook = null; delete process.env.INDEX_BUDGET_MS; });

const vectorRows = async (db, sourceId) => (await pg.query("SELECT chunk_id, embedder_id FROM knowledge_embeddings WHERE tenant_id = $1 AND source_id = $2 ORDER BY chunk_id", [db.tenantId, sourceId])).rows;
const chunkIdsOf = (db, sourceId) => db.all("knowledgeChunks", { sourceId }).map((c) => c.id).sort();
const longFile = (paragraphs) => ({ type: "file", fileName: "guide.md", contentBase64: Buffer.from(Array.from({ length: paragraphs }, (_, i) => `Section ${i}. ${"Explains feature ".repeat(40)}${i}.`).join("\n\n")).toString("base64") });

test("re-sync: unchanged chunks keep their id and vector; a changed page is embedded alone; a removed page leaves nothing", async () => {
  setEmbedder(fakeEmbedder("m1", 3)); embedded = [];
  const s = createSource(A, { type: "docs", urls: [`${siteUrl}/help/`], maxPages: 10 });
  const first = await syncSource(A, s.id);
  assert.equal(first.status, "ready"); assert.equal(first.embedderId, "fake:m1:3");
  assert.equal(embedded.length, 3);
  const ids1 = chunkIdsOf(A, s.id);
  assert.deepEqual((await vectorRows(A, s.id)).map((r) => r.chunk_id), ids1);

  // Page B changes: only its chunk is embedded again; A and C keep their ids
  pages["/help/b"] = "Refund policy: customers can ask for a refund within fourteen days of the payment date.";
  embedded = [];
  await syncSource(A, s.id);
  assert.equal(embedded.length, 1); assert.match(embedded[0], /fourteen/);
  const ids2 = chunkIdsOf(A, s.id);
  assert.equal(ids2.filter((id) => ids1.includes(id)).length, 2);
  assert.deepEqual((await vectorRows(A, s.id)).map((r) => r.chunk_id), ids2, "the old chunk's vector is gone");

  // Page C disappears: its chunk and its vector go, nothing is embedded
  delete pages["/help/c"]; embedded = [];
  await syncSource(A, s.id);
  assert.equal(embedded.length, 0);
  assert.equal(chunkIdsOf(A, s.id).length, 2);
  assert.equal((await vectorRows(A, s.id)).length, 2);
  pages["/help/c"] = "Adding a teammate: go to Settings, then Team, and invite them with their work email.";
});

test("time budget: an unfinished index stays 'indexing n/N'; the next run continues; nothing is embedded twice", async () => {
  setEmbedder(fakeEmbedder("m1", 3)); embedded = [];
  process.env.INDEX_BUDGET_MS = "1"; // exactly one batch of 32 per run
  const s = createSource(A, longFile(70));
  let out = await syncSource(A, s.id);
  const total = A.all("knowledgeChunks", { sourceId: s.id }).length;
  assert.ok(total > 64, `${total} chunks`);
  assert.equal(out.status, "indexing"); assert.equal(out.progress.done, 32); assert.equal(out.progress.total, total);
  const before = siteRequests;
  out = await indexSource(A, s.id);
  assert.equal(out.status, "indexing"); assert.equal(out.progress.done, 64);
  for (let i = 0; i < 5 && out.status !== "ready"; i++) out = await indexSource(A, s.id);
  assert.equal(out.status, "ready");
  assert.equal(embedded.length, total);
  assert.equal(new Set(embedded).size, total, "each chunk embedded once");
  assert.equal((await vectorRows(A, s.id)).length, total);
  assert.equal(siteRequests, before, "resuming never re-fetches");
});

test("one worker per source: two concurrent runs embed each chunk once (DB lease)", async () => {
  setEmbedder(fakeEmbedder("m1", 3)); embedded = [];
  process.env.INDEX_BUDGET_MS = "1";
  const s = createSource(A, longFile(40));
  await syncSource(A, s.id); // chunks stored, one batch embedded
  delete process.env.INDEX_BUDGET_MS;
  embedded = []; delayMs = 15;
  const total = A.all("knowledgeChunks", { sourceId: s.id }).length;
  const [r1, r2] = await Promise.all([indexSource(A, s.id), indexSource(A, s.id)]);
  assert.equal([r1, r2].filter((r) => r.busy).length, 1, "the second worker finds the lease taken");
  assert.ok(embedded.length <= total);
  assert.equal(new Set(embedded).size, embedded.length, "no chunk embedded twice");
  assert.equal((await vectorRows(A, s.id)).length, total);
  assert.equal(A.get("knowledgeSources", { id: s.id }).status, "ready");
});

test("lease: taken only when free or expired; renew and release only by the holder", async () => {
  const L = A.leases;
  assert.equal(await L.acquire("src-x", "w1"), true);
  assert.equal(await L.acquire("src-x", "w2"), false);
  assert.equal(await L.renew("src-x", "w2"), false);
  assert.equal(await L.renew("src-x", "w1"), true);
  await pg.query("UPDATE knowledge_index_leases SET lease_until = now() - interval '1 second' WHERE source_id = 'src-x'");
  assert.equal(await L.acquire("src-x", "w2"), true, "an expired lease (dead worker) is taken over");
  await L.release("src-x", "w1"); // not the holder: no effect
  assert.equal(await L.acquire("src-x", "w3"), false);
  await L.release("src-x", "w2");
  assert.equal(await L.acquire("src-x", "w3"), true);
  assert.equal(await B.leases.acquire("src-x", "w9"), true, "leases are per tenant");
});

test("embedder change (model, then dims): re-index from chunk rows, no re-fetch; old vectors removed", async () => {
  setEmbedder(fakeEmbedder("m1", 3)); embedded = [];
  const s = createSource(B, { type: "docs", urls: [`${siteUrl}/help/`], maxPages: 10 });
  await syncSource(B, s.id);
  const n = B.all("knowledgeChunks", { sourceId: s.id }).length;
  const fetched = siteRequests;
  for (const [model, dims] of [["m2", 3], ["m2", 4]]) {
    setEmbedder(fakeEmbedder(model, dims)); embedded = [];
    assert.equal(markReindex(B), 1);
    assert.equal(B.get("knowledgeSources", { id: s.id }).status, "needs_reindex");
    await Promise.all(resumeDue(B));
    const src = B.get("knowledgeSources", { id: s.id });
    assert.equal(src.status, "ready"); assert.equal(src.embedderId, `fake:${model}:${dims}`);
    assert.equal(embedded.length, n);
    assert.deepEqual([...new Set((await vectorRows(B, s.id)).map((r) => r.embedder_id))], [`fake:${model}:${dims}`]);
  }
  assert.equal(siteRequests, fetched, "re-index never re-fetches pages");
  assert.equal(markReindex(B), 0, "same embedder: nothing to do");
});

test("sources indexed before step 4 (no embedderId, random chunk ids) are re-indexed once from their rows", async () => {
  setEmbedder(fakeEmbedder("m2", 4)); embedded = []; // B's other source is already on m2:4
  const s = B.insert("knowledgeSources", { type: "qa", name: "Old", question: "Old?", answer: "Yes.", status: "ready", schedule: "off", chunkCount: 1 });
  B.insert("knowledgeChunks", { sourceId: s.id, sourceType: "qa", title: "Old?", text: "Q: Old?\nA: Yes.", embedModel: "local-hash-512", vector: [1] });
  await Promise.all(resumeDue(B));
  assert.equal(B.get("knowledgeSources", { id: s.id }).status, "ready");
  assert.equal(B.get("knowledgeSources", { id: s.id }).embedderId, "fake:m2:4");
  assert.equal((await vectorRows(B, s.id)).length, 1);
  assert.deepEqual(embedded, ["Old?\nQ: Old?\nA: Yes."]);
});

test("failed sources: retried automatically at most 3 times with growing gaps, never on every poll; then only by the admin", async () => {
  setEmbedder(fakeEmbedder("m1", 3)); embedded = []; failing = true;
  const s = createSource(A, { type: "qa", question: "Down?", answer: "Always." });
  let out = await syncSource(A, s.id);
  assert.equal(out.status, "failed"); assert.equal(out.failures, 1); assert.equal(out.failedPhase, "index");
  const attempts = () => embedded.length;
  assert.equal(attempts(), 1);
  const at = (ms) => Date.now() + ms;
  // The admin page polls every 3 s: no call before the retry time
  for (let i = 0; i < 10; i++) await Promise.all(resumeDue(A));
  assert.equal(attempts(), 1);
  // Retry times grow: 2, 10, 60 minutes, each counted from the last failure
  let src = A.get("knowledgeSources", { id: s.id });
  assert.ok(Math.abs(Date.parse(src.retryAt) - at(RETRY_GAPS_MS[0])) < 5000);
  let t = Date.now();
  for (const [k, gap] of RETRY_GAPS_MS.entries()) {
    await Promise.all(resumeDue(A, { now: t + gap - 30_000 }));
    assert.equal(attempts(), k + 1, "not before its time");
    t += gap + 1000;
    await Promise.all(resumeDue(A, { now: t }));
    assert.equal(attempts(), k + 2);
    src = A.get("knowledgeSources", { id: s.id });
    assert.equal(src.failures, k + 2);
    if (k < 2) assert.equal(Date.parse(src.retryAt), t + RETRY_GAPS_MS[k + 1]);
  }
  assert.equal(src.retryAt, null, "after 3 retries: no more automatic tries");
  for (let i = 0; i < 5; i++) await Promise.all(resumeDue(A, { now: at(1000 * 3600 * 24 * 30) }));
  assert.equal(attempts(), 4, "1 attempt + 3 retries, then nothing");
  // The admin's Re-sync starts over
  failing = false; embedded = [];
  out = await syncSource(A, s.id, { manual: true });
  assert.equal(out.status, "ready"); assert.equal(out.failures, 0); assert.equal(out.retryAt, null);
});

test("a fetch failure is retried as a full sync; deleting a source removes its vectors and lease", async () => {
  setEmbedder(fakeEmbedder("m1", 3));
  const s = createSource(A, { type: "website", urls: [`${siteUrl}/missing`], maxPages: 2 });
  const out = await syncSource(A, s.id);
  assert.equal(out.status, "failed"); assert.equal(out.failedPhase, "fetch");
  pages["/missing"] = "This page now exists and has enough words to be indexed properly.";
  await Promise.all(resumeDue(A, { now: Date.now() + RETRY_GAPS_MS[0] + 1000 }));
  assert.equal(A.get("knowledgeSources", { id: s.id }).status, "ready");
  assert.equal((await vectorRows(A, s.id)).length, 1);
  await A.leases.acquire(s.id, "someone");
  await deleteSource(A, s.id);
  assert.equal((await vectorRows(A, s.id)).length, 0);
  assert.equal((await pg.query("SELECT count(*)::int AS n FROM knowledge_index_leases WHERE source_id = $1", [s.id])).rows[0].n, 0);
  delete pages["/missing"];
});

test("tenants: the same page indexes separately, with its own chunk ids and vectors", async () => {
  setEmbedder(fakeEmbedder("m1", 3));
  const a = createSource(A, { type: "qa", question: "Same?", answer: "Same text." });
  const b = createSource(B, { type: "qa", question: "Same?", answer: "Same text." });
  await syncSource(A, a.id); await syncSource(B, b.id);
  const [ra, rb] = [await vectorRows(A, a.id), await vectorRows(B, b.id)];
  assert.equal(ra.length, 1); assert.equal(rb.length, 1);
  assert.notEqual(ra[0].chunk_id, rb[0].chunk_id);
});

test("time limits: a run ends within HARD_MS and the lease outlasts it; each batch gets the hard deadline + keepAlive", async () => {
  assert.ok(LEASE_MS > HARD_MS && HARD_MS <= 55_000, "a run never outlives its lease or Vercel's 60 s");
  setEmbedder(fakeEmbedder("m1", 3)); embedded = [];
  const s = createSource(A, { type: "qa", question: "Limits?", answer: "Yes." });
  const t = Date.now();
  await syncSource(A, s.id);
  assert.ok(seenOpts.deadline >= t + HARD_MS && seenOpts.deadline <= Date.now() + HARD_MS);
  assert.equal(typeof seenOpts.keepAlive, "function");
});

test("a provider wait that doesn't fit: no failure, resumed after the wait, no calls on polls before; 3 in a row = failed", async () => {
  setEmbedder(fakeEmbedder("m1", 3));
  let calls = 0;
  hook = async () => { calls++; throw Object.assign(new Error("out of time"), { code: "out_of_time", deferred: true, retryInMs: 20_000 }); };
  const s = createSource(A, { type: "qa", question: "Slow?", answer: "Rate-limited." });
  let out = await syncSource(A, s.id);
  assert.equal(out.status, "indexing"); assert.equal(out.failures || 0, 0); assert.equal(out.deferrals, 1);
  let t = Date.now();
  assert.ok(Math.abs(Date.parse(out.resumeAt) - (t + 20_000)) < 2000);
  for (let i = 0; i < 5; i++) await Promise.all(resumeDue(A, { now: t + 10_000 }));
  assert.equal(calls, 1, "polls before resumeAt make no calls");
  for (let k = 2; k <= MAX_DEFERRALS; k++) { t += 21_000; await Promise.all(resumeDue(A, { now: t })); assert.equal(calls, k); }
  const src = A.get("knowledgeSources", { id: s.id });
  assert.equal(src.status, "failed"); assert.equal(src.failures, 1); assert.ok(src.retryAt, "then the normal retry policy");
  // A batch that succeeds clears the deferral count
  hook = null;
  out = await syncSource(A, s.id, { manual: true });
  assert.equal(out.status, "ready"); assert.equal(out.deferrals, 0); assert.equal(out.resumeAt, null);
});

test("lease lost mid-batch (another worker took over): nothing written, no failure recorded", async () => {
  setEmbedder(fakeEmbedder("m1", 3));
  const s = createSource(A, { type: "qa", question: "Taken?", answer: "By another worker." });
  hook = async (texts, opts) => {
    await pg.query("UPDATE knowledge_index_leases SET lease_until = now() - interval '1 second' WHERE source_id = $1", [s.id]);
    assert.equal(await A.leases.acquire(s.id, "other-worker"), true);
    await opts.keepAlive(); // throws: the lease is gone
    return texts.map(() => [1, 2, 3]);
  };
  const out = await syncSource(A, s.id);
  assert.equal(out.status, "indexing"); assert.equal(out.failures || 0, 0); assert.equal(out.deferrals || 0, 0);
  assert.equal((await vectorRows(A, s.id)).length, 0);
  // The returned vectors are never written even if the embedder ignores keepAlive: the lease is checked again after it
  hook = async (texts) => {
    await pg.query("UPDATE knowledge_index_leases SET holder = 'other', lease_until = now() + interval '1 minute' WHERE source_id = $1", [s.id]);
    return texts.map(() => [1, 2, 3]);
  };
  await A.leases.release(s.id, "other-worker");
  await indexSource(A, s.id);
  assert.equal((await vectorRows(A, s.id)).length, 0);
});
