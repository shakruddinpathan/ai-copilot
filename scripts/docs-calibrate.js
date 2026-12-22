// Measures the docs search thresholds (minScore, keyword rankFloor) for the configured embedder (EMBED_*), on the
// labelled questions in tests/golden/fixtures/docs-calibration.yaml only; then reports the golden docs cases as a
// held-out check. In-process PGlite + the OpenAPI mock's help site; no chat model. docs/specs/docs-answers.md step 6.
// Usage: npm run docs:calibrate [-- --write] [--json]   (--write saves lib/saas/knowledge-thresholds.js)
import "../lib/load-env.js";
import { readFileSync, writeFileSync } from "node:fs";
import YAML from "yaml";
import { newPg } from "../test/helpers/pg.js";
import { createPgStore } from "../lib/saas/pg-store.js";
import { createSource, syncSource, search, setSearchThresholds, currentEmbedder, keywordCovers } from "../lib/saas/knowledge.js";
import { THRESHOLDS } from "../lib/saas/knowledge-thresholds.js";
import { startOpenapiMock } from "../tests/golden/mocks/openapi-mock/server.js";
import { loadFixtures, DOCS_DIR } from "../tests/golden/fixtures.js";
import { loadCases } from "../tests/golden/load-cases.js";
import { chooseThreshold, chooseFloor } from "../tests/golden/calibrate.js";

const CAL_FILE = new URL("../tests/golden/fixtures/docs-calibration.yaml", import.meta.url);
const OUT_FILE = new URL("../lib/saas/knowledge-thresholds.js", import.meta.url);
const argv = process.argv.slice(2);

// ---- measuring ----
const has = (text, frag) => String(text || "").toLowerCase().includes(String(frag).toLowerCase());
const isExpected = (hit, frags) => frags.some((f) => has([hit.title, hit.url, hit.sourceName].join(" "), f));

async function buildCompanies(store, fx, names, helpUrl) {
  const dbs = {};
  for (const name of names) {
    const t = store.createTenant({ name, slug: name });
    await store.flush();
    const db = store.tenant(t.id), docs = fx.companies[name]?.docs;
    const sources = [];
    if (docs?.site) sources.push(createSource(db, { type: "docs", name: "Help center", urls: [new URL(docs.site, helpUrl).toString()], maxPages: 20 }));
    for (const f of docs?.files || []) sources.push(createSource(db, { type: "file", fileName: f, contentBase64: readFileSync(new URL(f, `file://${DOCS_DIR}/`)).toString("base64") }));
    for (const s of sources) {
      const out = await syncSource(db, s.id, { untilDone: true });
      if (out?.status !== "ready") throw new Error(`${name}: source ${s.name} not indexed (${out?.error || out?.status})`);
    }
    await store.flush();
    dbs[name] = db;
  }
  return dbs;
}

async function main() {
  process.env.ALLOW_LOCAL_MCP = "true"; // the help site is the local mock (this process only; refused in production)
  const cal = YAML.parse(readFileSync(CAL_FILE, "utf8"));
  const fx = loadFixtures().fixtures;
  const golden = loadCases({ tag: "docs" }).cases.filter((c) => c.expect?.sources || c.expect?.no_sources);
  const names = [...new Set([...cal.companies, ...golden.map((c) => c.company)])];
  const mock = await startOpenapiMock();
  const store = await createPgStore(newPg());
  try {
    const dbs = await buildCompanies(store, fx, names, mock.url);
    const emb = currentEmbedder();
    // Raw candidates per question (gate off)
    const raw = [];
    for (const q of cal.questions) {
      const hits = await search(dbs[q.company], q.q, { rewrite: q.rewrite || null, gate: false });
      raw.push({ id: q.id, positive: q.expect !== "none", hits: hits.map((h) => ({ ...h, expected: q.expect !== "none" && isExpected(h, [q.expect]) })) });
    }
    // 1. Keyword floor, vector off (the chat-time fallback): a hit's value = its best rank among covering entries
    const kwItems = raw.map((it) => ({ ...it, scores: it.hits.map((h) => ({ expected: h.expected, value: Math.max(-1, ...h.kw.filter((e) => keywordCovers(e.matched, e.total)).map((e) => e.rank)) })).map((s) => ({ ...s, value: s.value < 0 ? null : s.value })) }));
    const floor = chooseThreshold(kwItems);
    // 2. minScore, with the floor fixed: a hit passing the keyword gate passes at any t
    const kwPass = (h) => h.kw.some((e) => e.rank >= floor.value && keywordCovers(e.matched, e.total));
    const vecItems = raw.map((it) => ({ ...it, scores: it.hits.map((h) => ({ expected: h.expected, value: kwPass(h) ? Infinity : h.similarity })) }));
    const min = chooseThreshold(vecItems);
    const chosen = { minScore: min.value, rankFloor: floor.value };
    // 3. The chat's low floor, and what it does on this set: right page among the 4 passed on / questions stopped by it
    const cov = (h) => Math.max(0, ...h.kw.map((e) => e.matched / e.total));
    const low = chooseFloor(raw.map((it) => { const e = it.hits.filter((h) => h.expected); return { positive: it.positive, best: { similarity: Math.max(...e.map((h) => h.similarity ?? -Infinity)), coverage: Math.max(...e.map(cov)) } }; }));
    setSearchThresholds({ ...chosen, floor: low });
    const passed = [];
    for (const q of cal.questions) passed.push({ q, hits: await search(dbs[q.company], q.q, { rewrite: q.rewrite || null, gate: "floor" }) });
    const pos = passed.filter((x) => x.q.expect !== "none"), neg = passed.filter((x) => x.q.expect === "none");
    const floorCheck = { rightPagePassed: pos.filter((x) => x.hits.some((h) => isExpected(h, [x.q.expect]))).length, answerable: pos.length, stopped: neg.filter((x) => !x.hits.length).length, notCovered: neg.length };

    // Held-out: the golden docs cases with the full gate (no rewrite yet: step 7 adds it)
    setSearchThresholds(chosen);
    const held = [];
    for (const c of golden) {
      const q = Array.isArray(c.turns) ? (typeof c.turns.at(-1) === "string" ? c.turns.at(-1) : c.turns.at(-1).message || c.turns.at(-1).text) : c.message;
      const hits = dbs[c.company] ? await search(dbs[c.company], q) : [];
      const reasons = [];
      for (const f of c.expect.sources || []) if (!hits.some((h) => isExpected(h, [f]))) reasons.push(`missing ${f}`);
      for (const f of c.expect.not_sources || []) if (hits.some((h) => isExpected(h, [f]))) reasons.push(`cites ${f}`);
      if (c.expect.no_sources && hits.length) reasons.push(`found ${hits.map((h) => h.title).join(", ")}`);
      held.push({ id: c.id, question: q, pass: !reasons.length, reasons, top: hits[0] ? { title: hits[0].title, similarity: hits[0].similarity, rank: hits[0].rank, coverage: hits[0].coverage } : null });
    }
    setSearchThresholds(null);
    const report = { embedderId: emb.id, chosen, floor: low, floorCheck, keywordFloor: floor, minScore: min, calibration: raw.map((it) => {
      const best = (f) => it.hits.filter(f).reduce((m, h) => Math.max(m, h.similarity ?? -1), -1);
      return { id: it.id, positive: it.positive, bestExpected: best((h) => h.expected), bestOther: best((h) => !h.expected), failed: min.result.failed.includes(it.id) };
    }), heldOut: held };

    if (argv.includes("--json")) console.log(JSON.stringify(report, null, 2));
    else print(report, cal.questions.length);
    if (argv.includes("--write")) {
      const next = { ...THRESHOLDS, [emb.id]: { ...chosen, floor: low, floorCheck, measuredAt: new Date().toISOString().slice(0, 10), set: `docs-calibration.yaml (${cal.questions.length} questions)`,
        margin: { minScore: min.margin, rankFloor: floor.margin }, calibration: { correct: min.result.correct, wrong: min.result.wrong, missed: min.result.missed, falseAnswers: min.result.falseAnswers },
        heldOut: { passed: held.filter((h) => h.pass).length, total: held.length, failed: held.filter((h) => !h.pass).map((h) => h.id) } } };
      writeFileSync(OUT_FILE, `// Docs search thresholds per embedder id (docs/specs/docs-answers.md §3 step 5). Written by \`npm run docs:calibrate
// -- --write\` from the labelled calibration questions; do not edit by hand.
export const THRESHOLDS = ${JSON.stringify(next, null, 2)};
`);
      console.log(`\nSaved thresholds for ${emb.id} to lib/saas/knowledge-thresholds.js`);
    }
  } finally {
    await mock.stop();
  }
}

function print(r, n) {
  const f = (x) => (x == null || x < 0 ? "  —  " : x.toFixed(3));
  console.log(`Embedder ${r.embedderId} · ${n} calibration questions\n`);
  console.log("ID      label   best expected  best other  result");
  for (const c of r.calibration) console.log(`${c.id.padEnd(8)}${(c.positive ? "answer" : "none").padEnd(8)}${f(c.bestExpected).padStart(13)}  ${f(c.bestOther).padStart(10)}  ${c.failed ? "FAIL" : "ok"}`);
  const line = (name, x) => `${name}: ${x.value} (range ${f(x.low)}–${f(x.high)}, margin ${x.margin}) → ${x.result.correct} correct, ${x.result.wrong} wrong source, ${x.result.missed} missed, ${x.result.falseAnswers} false answers${x.overlap ? `; overlap: ${x.result.failed.join(", ")}` : ""}`;
  console.log(`\n${line("Keyword rank floor (vector off)", r.keywordFloor)}\n${line("minScore (hybrid)", r.minScore)}`);
  console.log(`Chat floor: similarity ${r.floor.similarity} or word share ${r.floor.coverage} → right page passed on for ${r.floorCheck.rightPagePassed}/${r.floorCheck.answerable}, ${r.floorCheck.stopped}/${r.floorCheck.notCovered} not-covered questions stopped before the model`);
  console.log(`\nHeld-out: golden docs cases with minScore ${r.chosen.minScore}, rankFloor ${r.chosen.rankFloor} (no rewrite yet)`);
  for (const h of r.heldOut) console.log(`${h.id.padEnd(7)}${h.pass ? "pass" : "FAIL"}  ${h.question.slice(0, 50).padEnd(50)}  ${h.reasons.join("; ")}`);
  console.log(`${r.heldOut.filter((h) => h.pass).length}/${r.heldOut.length} pass`);
}

if (import.meta.url === `file://${process.argv[1]}`) main().catch((e) => { console.error(e.stack || e.message); process.exitCode = 1; });
