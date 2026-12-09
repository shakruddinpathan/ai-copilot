// Golden suite CLI (`npm run golden`). `--validate`: schema check only (never calls the model).
// `--case <ID>` (step 6): runs that case once against the real chat runtime and prints the raw run record.

import { parseArgs } from "node:util";
import { loadCases } from "../tests/golden/load-cases.js";
import { SETS, CASES_PER_SET } from "../tests/golden/schema.js";

let args;
try {
  ({ values: args } = parseArgs({
    options: {
      validate: { type: "boolean" },
      set: { type: "string" },
      case: { type: "string" },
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

const setNames = Object.values(SETS);
if (args.set && !setNames.includes(args.set)) {
  console.error(`Unknown --set "${args.set}" (allowed: ${setNames.join(", ")})`);
  process.exit(1);
}

if (!args.validate) {
  // Step 6: one case, once, raw record. Checks, runs × cases, table and results files arrive in steps 7–8.
  if (!args.case) {
    console.error("Step 6 runs a single case: npm run golden -- --case <ID> (or --validate).");
    process.exit(1);
  }
  const { cases, errors } = loadCases({ caseId: args.case });
  for (const e of errors) console.error(`✗ ${e.file}${e.path ? ` · ${e.path}` : ""}: ${e.message}`);
  if (errors.length) process.exit(1);
  if (!cases.length) { console.error(`No case with id ${args.case}`); process.exit(1); }
  let runner;
  try {
    const { loadGoldenEnv } = await import("../tests/golden/env.js");
    const { databaseUrl, provider } = await loadGoldenEnv({ provider: args.provider });
    console.error(`Golden · provider ${provider} · case ${cases[0].id} · 1 run`);
    const { createGoldenRunner } = await import("../tests/golden/run-case.js");
    runner = await createGoldenRunner({ databaseUrl });
    const record = await runner.runCase(cases[0]);
    console.log(JSON.stringify(record, null, 2));
    await runner.close();
    process.exit(record.error || record.timedOut ? 1 : 0);
  } catch (e) {
    console.error(`Golden run refused/failed: ${e.message}`);
    await runner?.close().catch(() => {});
    process.exit(1);
  }
}

const { cases, errors } = loadCases({ set: args.set, caseId: args.case });
for (const e of errors) console.error(`✗ ${e.file}${e.path ? ` · ${e.path}` : ""}: ${e.message}`);
if (args.case && !cases.length && !errors.length) {
  console.error(`No case with id ${args.case}`);
  process.exit(1);
}

const target = args.case ? 1 : args.set ? CASES_PER_SET : CASES_PER_SET * setNames.length;
const bySet = setNames.map((s) => `${s} ${cases.filter((c) => c.set === s).length}`).join(" · ");
console.log(`${errors.length ? "FAIL" : "OK"} · ${cases.length} valid case(s) (target ${target}) · ${bySet}${errors.length ? ` · ${errors.length} error(s)` : ""}`);
process.exit(errors.length ? 1 : 0);
