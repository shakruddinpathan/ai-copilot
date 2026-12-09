// Golden suite CLI (`npm run golden`). Step 1: only `--validate` (schema check, never calls the model).
// The runner (--runs, --provider, --min-pass, --delay) arrives in steps 6–8.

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
  console.error("Runner not implemented yet (step 6). Use --validate.");
  process.exit(1);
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
