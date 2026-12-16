// Golden suite CLI (`npm run golden`): runs cases × runs sequentially against the real chat runtime, checks each run,
// prints the table + per-set totals, writes tests/golden/results/<ts>.json and <ts>-failures.md; exit 0 only when green.
// Each finished run is also appended to <ts>.partial.jsonl at once; a crash writes the runs so far (marked incomplete).
// `--validate`: schema check only (never calls the model). Flags: --set, --case, --tag (e.g. docs), --runs, --provider, --min-pass, --delay.

import { parseArgs } from "node:util";
import { rmSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { loadCases } from "../tests/golden/load-cases.js";
import { SETS, CASE_TARGET, TAGS } from "../tests/golden/schema.js";

let args;
try {
  ({ values: args } = parseArgs({
    options: {
      validate: { type: "boolean" },
      set: { type: "string" },
      case: { type: "string" },
      tag: { type: "string" },
      runs: { type: "string" },
      provider: { type: "string" },
      "min-pass": { type: "string" },
      delay: { type: "string" },
    },
  }));
} catch (e) {
  console.error(e.message);
  process.exit(1);
}

const die = (msg) => { console.error(msg); process.exit(1); };
const setNames = Object.values(SETS);
if (args.tag && !TAGS.includes(args.tag)) die(`Unknown --tag "${args.tag}" (allowed: ${TAGS.join(", ")})`);
if (args.set && !setNames.includes(args.set)) die(`Unknown --set "${args.set}" (allowed: ${setNames.join(", ")})`);

const runsN = args.runs === undefined ? 3 : Number(args.runs);
if (!Number.isInteger(runsN) || runsN < 1) die("--runs must be a whole number >= 1");
const delayMs = args.delay === undefined ? 2000 : Number(args.delay);
if (!Number.isInteger(delayMs) || delayMs < 0) die("--delay must be a whole number of ms >= 0");
const minPass = args["min-pass"] === undefined ? null : Number(args["min-pass"]);
if (minPass !== null && !(minPass >= 0 && minPass <= 1)) die("--min-pass must be between 0 and 1 (e.g. 0.9)");

const { cases, errors } = loadCases({ set: args.set, caseId: args.case, tag: args.tag });
for (const e of errors) console.error(`✗ ${e.file}${e.path ? ` · ${e.path}` : ""}: ${e.message}`);
if (args.case && !cases.length && !errors.length) die(`No case with id ${args.case}`);

if (args.validate) {
  const target = args.case ? 1 : args.tag ? cases.length : args.set ? CASE_TARGET[args.set] : setNames.reduce((n, s) => n + CASE_TARGET[s], 0);
  const bySet = setNames.map((s) => `${s} ${cases.filter((c) => c.set === s).length}`).join(" · ");
  console.log(`${errors.length ? "FAIL" : "OK"} · ${cases.length} valid case(s) (target ${target}) · ${bySet}${errors.length ? ` · ${errors.length} error(s)` : ""}`);
  process.exit(errors.length ? 1 : 0);
}

if (errors.length) die("Fix the case errors above (npm run golden -- --validate) before running.");
if (!cases.length) die("No cases to run.");

let runner;
const startedAt = new Date();
const results = [];
let provider;
const report = await import("../tests/golden/report.js");
const partial = report.partialPath(startedAt);
const metaOf = (extra = {}) => ({ provider, runs: runsN, delayMs, minPass, set: args.set || null, case: args.case || null, tag: args.tag || null, startedAt: startedAt.toISOString(), finishedAt: new Date().toISOString(), ...extra });
// A crash the runner can catch (e.g. an unhandled rejection in the in-process app) still writes the runs so far
let finishing = false;
const crashed = (e) => {
  if (finishing) return;
  finishing = true;
  console.error(`Golden run crashed: ${e?.stack || e}`);
  if (results.length) {
    const summary = report.summarize(results);
    const paths = report.writeResults(summary, results, metaOf({ incomplete: `crashed: ${String(e?.message || e).slice(0, 200)}` }), { now: startedAt });
    console.log(report.formatTable(summary, { provider, runs: runsN, label: `${report.stamp(startedAt).label} (INCOMPLETE)`, paths }));
  }
  process.exit(1);
};
process.on("uncaughtException", crashed);
process.on("unhandledRejection", crashed);
try {
  const { loadGoldenEnv } = await import("../tests/golden/env.js");
  ({ provider } = await loadGoldenEnv({ provider: args.provider }));
  const { createGoldenRunner } = await import("../tests/golden/run-case.js");
  const { checkRun } = await import("../tests/golden/checks.js");
  console.error(`Golden · provider ${provider} · ${cases.length} case(s) × ${runsN} run(s) · delay ${delayMs} ms`);
  runner = await createGoldenRunner({ databaseUrl: process.env.GOLDEN_DATABASE_URL });
  const total = cases.length * runsN;
  for (const c of cases) {
    for (let run = 1; run <= runsN; run++) {
      if (results.length) await sleep(delayMs);
      let record;
      try {
        record = await runner.runCase(c);
      } catch (e) {
        // A crash outside the runner's own handling still counts as one failed run (never retried)
        record = { id: c.id, set: c.set, turns: [], confirmationAsked: false, handoff: false, mockCalls: [], apiCalls: [], timedOut: false, error: e.message };
      }
      const check = checkRun(c, record);
      results.push({ case: c, run, record, check });
      report.appendRun(partial, results.at(-1));
      console.error(`[${results.length}/${total}] ${c.id} run ${run}/${runsN} ${check.pass ? "PASS" : "FAIL"}${check.critical ? " CRITICAL" : ""}${check.reason ? ` · ${check.reason}` : ""}`);
    }
  }
} catch (e) {
  await runner?.close().catch(() => {});
  if (results.length) crashed(e);
  die(`Golden run refused/failed: ${e.message}`);
}
await runner.close().catch(() => {});

finishing = true;
const { summarize, exitCode, formatTable, writeResults, stamp } = report;
const now = startedAt;
const summary = summarize(results);
const paths = writeResults(summary, results, metaOf(), { now });
rmSync(partial, { force: true }); // the full results are written: the progress file is no longer needed
console.log(formatTable(summary, { provider, runs: runsN, label: stamp(now).label, paths }));
process.exit(exitCode(summary, minPass));
