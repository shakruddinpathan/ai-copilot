// Embedder comparison on the FROZEN held-out questions (tests/golden/fixtures/docs-heldout.yaml): search only, no chat
// model, thresholds as calibrated for the configured embedder (EMBED_*). docs/specs/docs-answers.md step 11.
// Usage: npm run docs:heldout [-- --json]   (each question runs with the saved English rewrite and without it)
import "../lib/load-env.js";
import { readFileSync, readdirSync } from "node:fs";
import YAML from "yaml";
import { newPg } from "../test/helpers/pg.js";
import { createPgStore } from "../lib/saas/pg-store.js";
import { createSource, syncSource, search, thresholdsFor, currentEmbedder } from "../lib/saas/knowledge.js";
import { startOpenapiMock } from "../tests/golden/mocks/openapi-mock/server.js";
import { loadFixtures } from "../tests/golden/fixtures.js";

const FIX = new URL("../tests/golden/fixtures/", import.meta.url);
const has = (text, frag) => String(text || "").toLowerCase().includes(String(frag).toLowerCase());
const pct = (list, p) => { const s = [...list].sort((a, b) => a - b); return s.length ? Math.round(s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)] * 10) / 10 : null; };

async function buildCorpus(db, company, helpUrl) {
  const docs = loadFixtures().fixtures.companies[company].docs;
  const file = (dir, f) => ({ type: "file", fileName: f, contentBase64: readFileSync(new URL(`${dir}/${f}`, FIX)).toString("base64") });
  const bodies = [{ type: "docs", name: "Help center", urls: [new URL(docs.site, helpUrl).toString()], maxPages: 20 },
    ...docs.files.map((f) => file("docs", f)), ...readdirSync(new URL("docs-heldout/", FIX)).filter((f) => f.endsWith(".md")).sort().map((f) => file("docs-heldout", f))];
  for (const b of bodies) {
    const out = await syncSource(db, createSource(db, b).id, { untilDone: true });
    if (out?.status !== "ready") throw new Error(`source ${b.name || b.fileName} not indexed (${out?.error || out?.status})`);
  }
  return bodies.length;
}

// first = the right page is the top hit; lower = shown, not first; wrong = only other pages; miss = nothing passed
function outcome(q, hits) {
  if (q.expect === "none") return hits.length ? "false" : "ok";
  const at = hits.findIndex((h) => has([h.title, h.url, h.sourceName].join(" "), q.expect));
  return at === 0 ? "first" : at > 0 ? "lower" : hits.length ? "wrong" : "miss";
}

async function main() {
  process.env.ALLOW_LOCAL_MCP = "true"; // the help site is the local mock (this process only; refused in production)
  const set = YAML.parse(readFileSync(new URL("docs-heldout.yaml", FIX), "utf8"));
  const mock = await startOpenapiMock(), store = await createPgStore(newPg());
  try {
    const t = store.createTenant({ name: "heldout", slug: "heldout" });
    store.setTenantLimits(t.id, { knowledgeSources: 100, knowledgeChunks: 3000 });
    await store.flush();
    const db = store.tenant(t.id), sources = await buildCorpus(db, set.company, mock.url);
    await store.flush();
    const emb = currentEmbedder(), th = thresholdsFor(emb.id);
    if (th.from !== "calibrated") throw new Error(`no calibrated thresholds for ${emb.id}: run npm run docs:calibrate -- --write first`);
    await search(db, "warm up"); // loads a local model; not timed
    const rows = [], ms = [];
    for (const q of set.questions) for (const rewrite of [true, false]) {
      const a = performance.now();
      const hits = await search(db, q.q, { rewrite: rewrite ? q.rewrite || null : null });
      ms.push(performance.now() - a);
      rows.push({ id: q.id, group: q.group, rewrite, outcome: outcome(q, hits), hits: hits.map((h) => ({ title: h.title, similarity: h.similarity, coverage: h.coverage })) });
    }
    const report = { embedderId: emb.id, thresholds: { minScore: th.minScore, rankFloor: th.rankFloor }, sources, chunks: db.all("knowledgeChunks").length, searchMs: { p50: pct(ms, 0.5), p95: pct(ms, 0.95) }, rows };
    if (process.argv.includes("--json")) console.log(JSON.stringify(report, null, 2)); else print(report, set.questions);
  } finally { await mock.stop(); }
}

function print(r, questions) {
  console.log(`Embedder ${r.embedderId} · minScore ${r.thresholds.minScore}, rankFloor ${r.thresholds.rankFloor} · ${r.sources} sources, ${r.chunks} chunks · search p50 ${r.searchMs.p50} ms, p95 ${r.searchMs.p95} ms\n`);
  for (const q of questions) {
    const [on, off] = [true, false].map((x) => r.rows.find((y) => y.id === q.id && y.rewrite === x));
    console.log(`${q.id}  ${on.outcome.padEnd(6)} ${off.outcome.padEnd(6)} ${q.q}  →  ${on.hits.map((h) => h.title).join(" | ") || "—"}`);
  }
  const groups = [...new Set(questions.map((q) => q.group))];
  for (const rewrite of [true, false]) {
    console.log(`\nRewrite ${rewrite ? "on" : "off"}`);
    for (const g of [...groups, "answerable"]) {
      const rows = r.rows.filter((x) => x.rewrite === rewrite && (g === "answerable" ? x.group !== "not_covered" : x.group === g)), n = {};
      for (const x of rows) n[x.outcome] = (n[x.outcome] || 0) + 1;
      console.log(`  ${g.padEnd(12)} ${rows.length}  ${Object.entries(n).map(([k, v]) => `${k} ${v}`).join(", ")}`);
    }
  }
}

if (import.meta.url === `file://${process.argv[1]}`) main().catch((e) => { console.error(e.stack || e.message); process.exitCode = 1; });
