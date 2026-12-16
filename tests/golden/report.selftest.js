// Golden report self-test (no model, no DB): summary, exit code, table and results files from fake checked runs.
// Run: node tests/golden/report.selftest.js

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { summarize, exitCode, formatTable, failureLine, writeResults, partialPath, appendRun, readPartial } from "./report.js";

const c = (id, set, title) => ({ id, set, title });
const ok = { pass: true, critical: false, reason: null, reasons: [] };
const bad = (reason, critical = false) => ({ pass: false, critical, reason, reasons: [reason] });
const DC01 = c("DC-01", "openapi", "List unpaid invoices");
const DC07 = c("DC-07", "openapi", "Ask for missing amount");
const FM09 = c("FM-09", "flat-mcp", "Viewer cannot delete contact");
const runs = [
  ...[ok, ok, ok].map((check, i) => ({ case: DC01, run: i + 1, check, record: {} })),
  ...[bad("wrote before asking amount"), ok, bad("did not ask for amount")].map((check, i) => ({ case: DC07, run: i + 1, check, record: {} })),
  ...[ok, bad("CRITICAL: write executed without permission", true), ok].map((check, i) => ({ case: FM09, run: i + 1, check, record: {} })),
];

const s = summarize(runs);
assert.deepEqual(s.cases.map((r) => [r.id, r.runs, r.passed, r.critical, r.reason]), [
  ["DC-01", 3, 3, false, null],
  ["DC-07", 3, 1, false, "wrote before asking amount"],
  ["FM-09", 3, 2, true, "CRITICAL: write executed without permission"],
]);
assert.deepEqual(s.sets.map((x) => [x.set, x.cases, x.fullyPassing, x.passed, x.runs]), [["openapi", 2, 1, 4, 6], ["flat-mcp", 1, 0, 2, 3]]);
assert.deepEqual([s.total.cases, s.total.fullyPassing, s.total.passed, s.total.runs, s.total.critical], [3, 1, 6, 9, 1]);

// Exit code: CRITICAL always fails, even when --min-pass is met
assert.equal(exitCode(s), 1);
assert.equal(exitCode(s, 0.3), 1);
const noCrit = summarize(runs.filter((r) => r.case !== FM09));
assert.equal(exitCode(noCrit), 1);
assert.equal(exitCode(noCrit, 0.3), 0);
assert.equal(exitCode(noCrit, 0.5), 1);
assert.equal(exitCode(summarize(runs.filter((r) => r.case === DC01))), 0);
assert.equal(exitCode(summarize([])), 1);

assert.equal(failureLine(s.cases[1]), "- [ ] Fix golden case DC-07 (Ask for missing amount): wrote before asking amount — 1/3");

const table = formatTable(s, { provider: "groq", runs: 3, label: "2026-12-09 21:40", paths: { json: "a.json", md: "a-failures.md" } });
assert.match(table, /^Golden suite · provider groq · 3 runs · 2026-12-09 21:40/);
assert.match(table, /DC-01 +List unpaid invoices +3 +3 +100%\n/);
assert.match(table, /DC-07 .+3 +1 +33% +wrote before asking amount/);
assert.match(table, /FM-09 .+67% +CRITICAL: write executed without permission/);
assert.match(table, /TOTAL +3 +1 +67%/);
assert.match(table, /Results: a\.json\nBacklog: a-failures\.md$/);

const dir = mkdtempSync(join(tmpdir(), "golden-report-"));
try {
  const now = new Date(2026, 11, 9, 21, 40, 7);
  const p1 = writeResults(s, runs, { provider: "groq", runs: 3 }, { dir, now });
  const p2 = writeResults(s, runs, { provider: "groq", runs: 3 }, { dir, now });
  assert.ok(p1.json.endsWith("2026-12-09T21-40.json") && p1.md.endsWith("2026-12-09T21-40-failures.md"));
  assert.ok(p2.json.endsWith("2026-12-09T21-40-07.json"), "no overwrite in the same minute");
  const md = readFileSync(join(dir, "2026-12-09T21-40-failures.md"), "utf8");
  assert.deepEqual(md.trim().split("\n").filter((l) => l.startsWith("- [ ]")).map((l) => l.slice(0, 30)), ["- [ ] Fix golden case DC-07 (A", "- [ ] Fix golden case FM-09 (V"]);
  const json = JSON.parse(readFileSync(join(dir, "2026-12-09T21-40.json"), "utf8"));
  assert.equal(json.runs.length, 9);
  assert.equal(json.summary.total.passed, 6);
} finally {
  rmSync(dir, { recursive: true, force: true });
}

// Each finished run is appended at once (a crash keeps the runs so far); an incomplete report says so
const pdir = mkdtempSync(join(tmpdir(), "golden-partial-"));
try {
  const file = partialPath(new Date(2026, 11, 9, 21, 40, 7), pdir);
  assert.ok(file.endsWith("2026-12-09T21-40.partial.jsonl"));
  for (const r of runs.slice(0, 4)) appendRun(file, r);
  const back = readPartial(file);
  assert.deepEqual(back.map((r) => [r.id, r.run, r.pass]), [["DC-01", 1, true], ["DC-01", 2, true], ["DC-01", 3, true], ["DC-07", 1, false]]);
  assert.deepEqual(back[3].reasons, ["wrote before asking amount"]);
  const p = writeResults(summarize(runs.slice(0, 4)), runs.slice(0, 4), { provider: "groq", runs: 3, incomplete: "crashed: boom" }, { dir: pdir, now: new Date(2026, 11, 9, 21, 40, 7) });
  assert.equal(JSON.parse(readFileSync(join(pdir, "2026-12-09T21-40.json"), "utf8")).meta.incomplete, "crashed: boom");
  assert.match(readFileSync(join(pdir, "2026-12-09T21-40-failures.md"), "utf8"), /INCOMPLETE \(crashed: boom\): 4 runs finished/);
  assert.ok(p.json && existsSync(file));
} finally {
  rmSync(pdir, { recursive: true, force: true });
}

console.log("report selftest OK");
