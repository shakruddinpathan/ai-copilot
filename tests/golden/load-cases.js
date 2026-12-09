// Golden suite loader: reads tests/golden/cases/**/*.yaml, validates each case, flags duplicate ids.
// loadCases({ dir, set, caseId }) → { cases, errors: [{ file, path, message }] }.

import { readdirSync, readFileSync } from "node:fs";
import { join, relative, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { validateCase } from "./schema.js";

export const CASES_DIR = join(dirname(fileURLToPath(import.meta.url)), "cases");

export function loadCases({ dir = CASES_DIR, set, caseId } = {}) {
  const cases = [];
  const errors = [];
  const seen = new Map();
  const files = readdirSync(dir, { recursive: true })
    .map(String)
    .filter((f) => /\.ya?ml$/i.test(f))
    .sort();

  for (const rel of files) {
    const file = relative(process.cwd(), join(dir, rel));
    let obj;
    try {
      obj = YAML.parse(readFileSync(join(dir, rel), "utf8"));
    } catch (e) {
      errors.push({ file, path: "", message: `YAML parse error: ${e.message.split("\n")[0]}` });
      continue;
    }
    const caseErrors = validateCase(obj, rel);
    for (const e of caseErrors) errors.push({ file, ...e });
    if (obj && typeof obj.id === "string") {
      if (seen.has(obj.id)) errors.push({ file, path: "id", message: `duplicate id ${obj.id} (also in ${seen.get(obj.id)})` });
      else seen.set(obj.id, file);
    }
    if (caseErrors.length) continue;
    if (set && obj.set !== set) continue;
    if (caseId && obj.id !== caseId) continue;
    cases.push({ ...obj, file });
  }
  return { cases, errors };
}
