// Golden suite CLI (`npm run golden`): runs cases × runs sequentially against the real chat runtime, checks each run,
// prints the table + per-set totals, writes tests/golden/results/<ts>.json and <ts>-failures.md; exit 0 only when green.
// `--validate`: schema check only (never calls the model). Flags: --set, --case, --tag (e.g. docs), --runs, --provider, --min-pass, --delay.

import { parseArgs } from "node:util";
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
      console.error(`[${results.length}/${total}] ${c.id} run ${run}/${runsN} ${check.pass ? "PASS" : "FAIL"}${check.critical ? " CRITICAL" : ""}${check.reason ? ` · ${check.reason}` : ""}`);
    }
  }
} catch (e) {
  await runner?.close().catch(() => {});
  die(`Golden run refused/failed: ${e.message}`);
}
await runner.close().catch(() => {});

const { summarize, exitCode, formatTable, writeResults, stamp } = await import("../tests/golden/report.js");
const now = startedAt;
const summary = summarize(results);
const meta = { provider, runs: runsN, delayMs, minPass, set: args.set || null, case: args.case || null, tag: args.tag || null, startedAt: now.toISOString(), finishedAt: new Date().toISOString() };
const paths = writeResults(summary, results, meta, { now });
console.log(formatTable(summary, { provider, runs: runsN, label: stamp(now).label, paths }));
process.exit(exitCode(summary, minPass));
