// Retrieval in SQL (docs/specs/docs-answers.md step 6): query terms (stopwords, stem prefixes, Devanagari), keyword
// coverage incl. false prefix matches, RRF merge, a gate on every hit, per-page / k / excerpt caps, tenant isolation,
// re-indexing sources found by keyword only, no vectors in chunk JSON (migration 011), threshold calibration.
import { test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { newPg } from "./helpers/pg.js";
import { createPgStore } from "../lib/saas/pg-store.js";
import { createSource, syncSource, search, queryTerms, setEmbedder, setSearchThresholds, thresholdsFor, markReindex, resumeDue, localEmbedder, setKnowledgeFlush } from "../lib/saas/knowledge.js";
import { chooseThreshold, evaluate } from "../tests/golden/calibrate.js";
import { runMigrations } from "../lib/saas/migrations.js";

const PIN = { minScore: 0.344, rankFloor: 0.02 };
let pg, store, A, B;
before(async () => {
  pg = newPg();
  store = await createPgStore(pg);
  setKnowledgeFlush(() => store.flush());
  A = store.tenant(store.createTenant({ name: "A", slug: "a" }).id);
  B = store.tenant(store.createTenant({ name: "B", slug: "b" }).id);
  await store.flush();
});
after(() => { setEmbedder(localEmbedder); setSearchThresholds(null); setKnowledgeFlush(null); });
afterEach(() => { setEmbedder(localEmbedder); setSearchThresholds(PIN); });
setSearchThresholds(PIN);

const md = (name, text) => ({ type: "file", fileName: name, contentBase64: Buffer.from(text).toString("base64") });
const add = async (db, name, text) => { const s = createSource(db, md(name, text)); const out = await syncSource(db, s.id, { untilDone: true }); assert.equal(out.status, "ready", out.error); return s; };
// The query embedding fails: keyword lists only (isolates the keyword gate)
const down = { ...localEmbedder, async embed(texts, o) { if (!o?.background) throw Object.assign(new Error("down"), { code: "unreachable" }); return localEmbedder.embed(texts); } };

test("query terms: English, Hinglish and Hindi stopwords and 1-letter words dropped; Latin 4+ letters → stem prefix; others exact", () => {
  assert.deepEqual(queryTerms("How do I create an invoice?"), [{ word: "creat", prefix: true }, { word: "invoic", prefix: true }]);
  assert.deepEqual(queryTerms("invoice kaise banaye"), [{ word: "invoic", prefix: true }, { word: "banay", prefix: true }]);
  assert.deepEqual(queryTerms("टीम में नया सदस्य कैसे जोड़ें?"), [{ word: "टीम", prefix: false }, { word: "नया", prefix: false }, { word: "सदस्य", prefix: false }, { word: "जोड़ें", prefix: false }]);
  assert.deepEqual(queryTerms("How do I do it? a b"), []);
  assert.deepEqual(queryTerms("uses GST 2"), [{ word: "uses", prefix: false }, { word: "gst", prefix: false }], "a stem under 3 letters stays exact; short words exact");
});

test("stem prefixes: 'create' finds 'creating'; 'user' alone may match 'username', but never covers a 2-word question by itself", async () => {
  setEmbedder(down);
  await add(A, "invoices.md", "# Creating invoices\nOpen Invoices and click New. Creating one takes a minute.");
  await add(A, "profile.md", "# Profile\nChange your username in Profile settings at any time.");
  assert.equal((await search(A, "How do I create an invoice?"))[0]?.title, "invoices.md");
  // "delete" + "user": the username chunk matches user:* only → 1 of 2 content words → not covered
  assert.deepEqual(await search(A, "How do I delete a user?"), []);
  // One content word that the prefix covers: coverage passes (documented behaviour)
  const one = await search(A, "username");
  assert.equal(one[0]?.title, "profile.md");
  const userOnly = await search(A, "user?");
  assert.equal(userOnly[0]?.title, "profile.md", "1 of 1 covered: the prefix match counts");
});

test("a page that shares words but not the point of the question is not a match (keyword false matches)", async () => {
  setEmbedder(down);
  const C = store.tenant(store.createTenant({ name: "D", slug: "d-words" }).id); await store.flush();
  await add(C, "deleting-a-contact.md", "# Deleting a contact\nTo delete a contact, open Contacts and choose Delete contact. Only admins can delete contacts.");
  await add(C, "shipping.md", "# Shipping\nDelivery takes 3 to 5 working days. You choose the address at checkout.");
  for (const q of ["How do I restore a contact I deleted?", "Can I choose a delivery time on Sunday?", "How do I merge two contacts?"]) assert.deepEqual(await search(C, q), [], q);
  assert.equal((await search(C, "How do I delete a contact?"))[0]?.title, "deleting-a-contact.md");
  // Words like many, long and take don't count for or against a page
  assert.deepEqual(queryTerms("How many days does delivery take?"), [{ word: "day", prefix: true }, { word: "delivery", prefix: true }]);
  assert.equal((await search(C, "How many days does delivery take?"))[0]?.title, "shipping.md");
});

test("Devanagari question finds a Devanagari chunk by keyword; stopword-only overlap finds nothing", async () => {
  setEmbedder(down);
  await add(B, "hindi.md", "# टीम\nनया सदस्य जोड़ने के लिए सेटिंग्स में टीम खोलें और आमंत्रण भेजें।");
  await add(B, "ledger.md", "# Ledger\nThe ledger shows how money moves in and out for the month.");
  // Devanagari words match exactly: "जोड़ें" isn't "जोड़ने", so 3 of 4 words isn't enough on its own (the rewrite covers it)
  assert.deepEqual(await search(B, "टीम में नया सदस्य कैसे जोड़ें?"), []);
  const hits = await search(B, "टीम में नया सदस्य");
  assert.equal(hits[0]?.title, "hindi.md"); assert.equal(hits[0].mode, "keyword");
  // Every word is a stopword (English, Hinglish, Hindi): no keyword search at all, though "the", "for", "in" are in the chunk
  assert.deepEqual(await search(B, "How do I do it for the?"), []);
  assert.deepEqual(await search(B, "ye kaise karna hai?"), []);
  assert.deepEqual(await search(B, "यह कैसे करें?"), []);
});

test("Hinglish helper verbs are stopwords: keyword-only search still answers when the rewrite and embedding are missing", async () => {
  assert.deepEqual(queryTerms("Refund kaise milta hai?"), [{ word: "refund", prefix: true }]);
  assert.deepEqual(queryTerms("kya main invoice delete kar sakta hoon"), [{ word: "invoic", prefix: true }, { word: "delet", prefix: true }]);
  assert.deepEqual(queryTerms("password reset karna chahiye ya nahi, milega kab?"), [{ word: "password", prefix: true }, { word: "reset", prefix: true }]);
  const D = store.tenant(store.createTenant({ name: "Hinglish", slug: "hinglish" }).id); await store.flush();
  setEmbedder(down);
  await add(D, "refunds.md", "# Refunds\nCustomers get a refund within seven days of payment.");
  await add(D, "misc.md", "# Misc\nOur office is closed on public holidays.");
  const hits = await search(D, "Refund kaise milta hai?");
  assert.equal(hits[0]?.title, "refunds.md"); assert.equal(hits[0].mode, "keyword");
  assert.deepEqual(await search(D, "office kab khulega, sakte hain milne?"), [], "a content word with no match (khulega, milne) still blocks coverage");
});

test("Hinglish (Roman) question finds the English page through the intent's English rewrite (spec unit test 4)", async () => {
  setEmbedder(down);
  const H = store.tenant(store.createTenant({ name: "Rewrite", slug: "rewrite" }).id); await store.flush();
  await add(H, "invoices.md", "# Creating an invoice\nOpen Invoices and click New invoice. Creating one takes a minute.");
  assert.deepEqual(await search(H, "invoice kaise banaye"), [], "'banaye' is a content word the English page never uses");
  const hits = await search(H, "invoice kaise banaye", { rewrite: "how to create an invoice" });
  assert.equal(hits[0]?.title, "invoices.md");
});

test("isolation: one company's search never returns another company's chunks", async () => {
  const a = await search(A, "username profile settings");
  assert.ok(a.length && a.every((h) => A.get("knowledgeChunks", { id: h.chunkId })));
  assert.deepEqual(await search(B, "username profile settings"), []);
});

test("merge: fused = Σ 1/(60 + rank) over the vector and keyword lists; every hit passes the gate on its own", async () => {
  const C = store.tenant(store.createTenant({ name: "C", slug: "c" }).id); await store.flush();
  await add(C, "refunds.md", "# Refunds\nCustomers can ask for a refund within seven days of payment.");
  await add(C, "payments.md", "# Payments\nPayments are made by card or bank transfer within seven days.");
  await add(C, "misc.md", "# Misc\nOur office is closed on public holidays.");
  setSearchThresholds({ minScore: -1, rankFloor: 0 });
  const raw = await search(C, "refund within seven days", { gate: false });
  const q = "refund within seven days", [v] = await localEmbedder.embed([q]);
  const vec = await C.vectors.search({ embedderId: localEmbedder.id, vector: v, k: 20 });
  const kw = await C.vectors.keywordSearch({ terms: queryTerms(q), k: 20 });
  for (const h of raw) {
    const exp = [vec, kw].reduce((n, list) => { const i = list.findIndex((r) => r.chunkId === h.chunkId); return n + (i < 0 ? 0 : 1 / (61 + i)); }, 0);
    assert.ok(Math.abs(h.fused - exp) < 1e-4, `${h.title}: ${h.fused} vs ${exp}`);
  }
  assert.deepEqual(raw.map((h) => h.fused), [...raw.map((h) => h.fused)].sort((a, b) => b - a));
  // Gate per hit: payments.md is a candidate (it matches payment:*) but covers 1 of 2 content words → dropped,
  // while refunds.md covers both and passes
  setSearchThresholds({ minScore: 2, rankFloor: 0.02 });
  const cand = await search(C, "refund payment", { gate: false });
  assert.ok(cand.some((h) => h.title === "payments.md"));
  assert.deepEqual((await search(C, "refund payment")).map((h) => h.title), ["refunds.md"]);
});

test("caps: at most 2 chunks per page (anchors are one page), k hits, 4,000 excerpt characters", async () => {
  const D = store.tenant(store.createTenant({ name: "D", slug: "d" }).id); await store.flush();
  const long = (i) => `## Topic ${i}\n` + `Shipping rules explained in detail for orders number ${i}. `.repeat(18);
  await add(D, "big.md", "# Shipping\n" + [1, 2, 3, 4, 5].map(long).join("\n"));
  for (const n of [1, 2, 3]) await add(D, `other${n}.md`, `# Shipping ${n}\n` + "Shipping rules explained in detail for orders. ".repeat(20));
  setSearchThresholds({ minScore: -1, rankFloor: 0 });
  const hits = await search(D, "shipping rules orders", { k: 10 });
  assert.ok(hits.filter((h) => h.sourceName === "big.md").length <= 2, "per-page cap");
  assert.ok(hits.reduce((n, h) => n + h.text.length, 0) <= 4000, "excerpt cap");
  assert.ok((await search(D, "shipping rules orders")).length <= 4, "k = 4 by default");
});

test("re-indexing: after an embedder switch the source stays findable by keyword, no old-model vector is scored; then hybrid again", async () => {
  const E = store.tenant(store.createTenant({ name: "E", slug: "e" }).id); await store.flush();
  const s = await add(E, "zephyr.md", "# Zephyr plan\nThe Zephyr plan costs 999 rupees per month per workspace.");
  assert.equal((await search(E, "Zephyr plan price per month"))[0].mode, "hybrid");
  const other = { ...localEmbedder, model: "hash2", id: "local:hash2:512" };
  setEmbedder(other);
  assert.equal(markReindex(E), 1);
  const during = await search(E, "Zephyr plan per month"); // every word is on the page: keywords alone are enough
  assert.equal(during[0]?.title, "zephyr.md");
  assert.ok(during.every((h) => h.mode === "keyword" && h.similarity === null), "old local:hash:512 vectors never scored");
  await Promise.all(resumeDue(E));
  assert.equal(E.get("knowledgeSources", { id: s.id }).status, "ready");
  assert.equal((await search(E, "Zephyr plan price per month"))[0].mode, "hybrid");
});

test("no vectors in chunk JSON: new chunks carry none, migration 011 strips old ones, a cold start loads none", async () => {
  assert.ok(A.all("knowledgeChunks").length && A.all("knowledgeChunks").every((c) => !("vector" in c) && !("embedModel" in c)));
  const id = A.all("knowledgeChunks")[0].id;
  await pg.query(`UPDATE knowledge_chunks SET data = (data::jsonb || '{"vector":[1,2],"embedModel":"local-hash-512"}'::jsonb)::json WHERE id = $1`, [id]);
  await pg.exec(readFileSync(new URL("../migrations/011_strip_chunk_vectors.sql", import.meta.url), "utf8"));
  const cold = await createPgStore(pg);
  const chunks = cold.tenant(A.tenantId).all("knowledgeChunks");
  assert.ok(chunks.length && chunks.every((c) => !("vector" in c) && !("embedModel" in c)));
});

test("thresholds: measured per embedder id, strict defaults (with a warning) for an unmeasured one, pinned in tests", () => {
  setSearchThresholds(null);
  assert.equal(thresholdsFor("local:hash:512").from, "calibrated");
  const d = thresholdsFor("openai:never-measured:1024");
  assert.equal(d.from, "default"); assert.ok(d.minScore >= 0.8);
  setSearchThresholds(PIN);
  assert.equal(thresholdsFor("anything").from, "pinned");
});

test("calibration: picks the middle of the widest zero-error range; reports overlap when no threshold separates", () => {
  const item = (id, positive, scores) => ({ id, positive, scores: scores.map(([value, expected]) => ({ value, expected })) });
  const clean = [item("p1", true, [[0.7, true], [0.3, false]]), item("p2", true, [[0.6, true]]), item("n1", false, [[0.4, false]]), item("n2", false, [[0.2, false]])];
  const c = chooseThreshold(clean);
  assert.equal(c.value, 0.5); assert.equal(c.margin, 0.1); assert.equal(c.overlap, false);
  assert.deepEqual(evaluate(clean, c.value), { correct: 2, wrong: 0, missed: 0, falseAnswers: 0, ok: 2, failed: [] });
  const mixed = [item("p1", true, [[0.5, true]]), item("n1", false, [[0.6, false]]), item("p2", true, [[0.8, true]])];
  const m = chooseThreshold(mixed);
  assert.equal(m.overlap, true); assert.deepEqual(m.result.failed, ["p1"]);
  assert.equal(m.result.falseAnswers, 0, "the strict not-found rule wins over recall");
  // The best range is above every seen value: the threshold keeps a margin over the last false match
  const top = chooseThreshold([item("k", true, [[Infinity, true]]), item("n1", false, [[0.5, false]])]);
  assert.ok(top.value >= 0.51 && top.margin >= 0.01, `${top.value} ± ${top.margin}`);
  // A hit that passes by keyword passes at any threshold
  assert.equal(evaluate([item("k", true, [[Infinity, true]])], 0.99).correct, 1);
});

test("migration 011 is manual: app startup skips it (rollback to main stays safe), npm run migrate applies it once", async () => {
  const db = newPg();
  await createPgStore(db); // app startup
  const names = async () => (await db.query("SELECT name FROM schema_migrations")).rows.map((r) => r.name);
  assert.ok((await names()).includes("010_knowledge_index_leases.sql"));
  assert.ok(!(await names()).includes("011_strip_chunk_vectors.sql"));
  assert.deepEqual(await runMigrations(db), [], "a later startup still skips it");
  assert.deepEqual(await runMigrations(db, { includeManual: true }), ["011_strip_chunk_vectors.sql"]);
  assert.deepEqual(await runMigrations(db, { includeManual: true }), []);
});
