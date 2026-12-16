// Golden suite report: per-case and per-set summary of checked runs, the console table,
// and the results files (tests/golden/results/<ts>.json + <ts>-failures.md). Pure except writeResults.

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { SETS } from "./schema.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const RESULTS_DIR = join(ROOT, "tests", "golden", "results");

const pct = (n, d) => (d ? `${Math.round((100 * n) / d)}%` : "-");
const pad = (s, n) => String(s).padEnd(n);
const two = (n) => String(n).padStart(2, "0");

// runs: [{ case, record, check }] → { cases: [row], sets: [total], total, allPassed }
export function summarize(runs) {
  const byId = new Map();
  for (const r of runs) {
    if (!byId.has(r.case.id)) byId.set(r.case.id, { id: r.case.id, title: r.case.title, set: r.case.set, runs: 0, passed: 0, critical: false, reason: null, criticalReason: null });
    const row = byId.get(r.case.id);
    row.runs += 1;
    if (r.check.pass) row.passed += 1;
    else row.reason ??= r.check.reason;
    if (r.check.critical) { row.critical = true; row.criticalReason ??= r.check.reason; }
  }
  const cases = [...byId.values()].map(({ criticalReason, ...row }) => ({ ...row, rate: row.runs ? row.passed / row.runs : 0, reason: criticalReason || row.reason }));
  const totalOf = (name, rows) => {
    const runsN = rows.reduce((n, r) => n + r.runs, 0), passN = rows.reduce((n, r) => n + r.passed, 0);
    return { set: name, cases: rows.length, fullyPassing: rows.filter((r) => r.runs && r.passed === r.runs).length, runs: runsN, passed: passN, rate: runsN ? passN / runsN : 0, critical: rows.filter((r) => r.critical).length };
  };
  const sets = Object.values(SETS).map((s) => totalOf(s, cases.filter((c) => c.set === s))).filter((s) => s.cases);
  const total = totalOf("TOTAL", cases);
  return { cases, sets, total, allPassed: cases.every((c) => c.passed === c.runs) };
}

// Exit code rule: 0 only if every case passed all runs (or each case's rate >= minPass); any CRITICAL → 1
export function exitCode(summary, minPass) {
  if (summary.cases.some((c) => c.critical)) return 1;
  if (!summary.cases.length) return 1;
  if (minPass == null) return summary.allPassed ? 0 : 1;
  return summary.cases.every((c) => c.rate >= minPass) ? 0 : 1;
}

// Local time stamp: { label: "2026-12-09 21:40", file: "2026-12-09T21-40" }
export function stamp(d = new Date()) {
  const date = `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
  return { label: `${date} ${two(d.getHours())}:${two(d.getMinutes())}`, file: `${date}T${two(d.getHours())}-${two(d.getMinutes())}`, seconds: two(d.getSeconds()) };
}

export function failureLine(row) {
  return `- [ ] Fix golden case ${row.id} (${row.title}): ${row.reason || "failed"} — ${row.passed}/${row.runs}`;
}

// meta: { provider, runs, label, paths?: { json, md } }
export function formatTable(summary, meta) {
  const titleW = Math.max(40, ...summary.cases.map((c) => Math.min(c.title.length, 60) + 1));
  const lines = [`Golden suite · provider ${meta.provider} · ${meta.runs} run${meta.runs === 1 ? "" : "s"} · ${meta.label}`, ""];
  lines.push(`${pad("ID", 7)}${pad("Title", titleW)}${pad("Runs", 6)}${pad("Pass", 6)}${pad("Rate", 7)}Fail reason (first)`);
  for (const c of summary.cases) {
    const title = c.title.length > 60 ? `${c.title.slice(0, 59)}…` : c.title;
    lines.push(`${pad(c.id, 7)}${pad(title, titleW)}${pad(c.runs, 6)}${pad(c.passed, 6)}${pad(pct(c.passed, c.runs), 7)}${c.passed === c.runs ? "" : c.reason || ""}`.trimEnd());
  }
  lines.push("");
  lines.push(`${pad("Set", 17)}${pad("Cases", 7)}${pad("Fully passing", 15)}Run pass rate`);
  for (const s of [...summary.sets, summary.total]) lines.push(`${pad(s.set, 17)}${pad(s.cases, 7)}${pad(s.fullyPassing, 15)}${pct(s.passed, s.runs)}`);
  if (summary.total.critical) lines.push("", `CRITICAL cases: ${summary.cases.filter((c) => c.critical).map((c) => c.id).join(", ")}`);
  if (meta.paths) lines.push("", `Results: ${meta.paths.json}`, `Backlog: ${meta.paths.md}`);
  return lines.join("\n");
}

// Writes <ts>.json (meta, summary, every run record + check) and <ts>-failures.md → repo-relative paths
export function writeResults(summary, runs, meta, { dir = RESULTS_DIR, now = new Date() } = {}) {
  mkdirSync(dir, { recursive: true });
  const st = stamp(now);
  let base = st.file;
  if (existsSync(join(dir, `${base}.json`))) base = `${base}-${st.seconds}`;
  const json = join(dir, `${base}.json`), md = join(dir, `${base}-failures.md`);
  const body = { meta, summary, runs: runs.map((r, i) => ({ id: r.case.id, run: r.run ?? i + 1, pass: r.check.pass, critical: r.check.critical, reasons: r.check.reasons, record: r.record })) };
  writeFileSync(json, `${JSON.stringify(body, null, 2)}\n`);
  const failing = summary.cases.filter((c) => c.passed < c.runs);
  const head = `# Golden failures · provider ${meta.provider} · ${meta.runs} run${meta.runs === 1 ? "" : "s"} · ${st.label}\n\n${meta.incomplete ? `**INCOMPLETE (${meta.incomplete}): ${runs.length} runs finished.**\n\n` : ""}`;
  writeFileSync(md, head + (failing.length ? failing.map(failureLine).join("\n") : "No failing cases.") + "\n");
  return { json: relative(ROOT, json), md: relative(ROOT, md) };
}

// Crash-safe progress: one JSON line per finished run, appended synchronously as it finishes (survives a hard kill).
// The runner deletes the file after writing the full results; a leftover file is the record of an interrupted run.
export const partialPath = (now = new Date(), dir = RESULTS_DIR) => { mkdirSync(dir, { recursive: true }); return join(dir, `${stamp(now).file}.partial.jsonl`); };
export function appendRun(file, r) {
  appendFileSync(file, `${JSON.stringify({ id: r.case.id, run: r.run, pass: r.check.pass, critical: r.check.critical, reasons: r.check.reasons, at: new Date().toISOString(), record: r.record })}\n`);
}
export const readPartial = (file) => readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
