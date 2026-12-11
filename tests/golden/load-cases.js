// Golden suite loader: reads tests/golden/cases/**/*.yaml, validates each case and the fixtures, flags duplicate ids.
// loadCases({ dir, set, caseId, tag, fixturesFile }) → { cases, fixtures, errors: [{ file, path, message }] }.

import { readdirSync, readFileSync } from "node:fs";
import { join, relative, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { validateCase, CASES_PER_SET, MIN_CATALOG_CASES } from "./schema.js";
import { loadFixtures, checkCaseFixtures, FIXTURES_FILE } from "./fixtures.js";

export const CASES_DIR = join(dirname(fileURLToPath(import.meta.url)), "cases");

export function loadCases({ dir = CASES_DIR, set, caseId, tag, fixturesFile = FIXTURES_FILE } = {}) {
  const cases = [];
  const errors = [];
  const fxFile = relative(process.cwd(), fixturesFile);
  let fixtures = null;
  try {
    const loaded = loadFixtures(fixturesFile);
    for (const e of loaded.errors) errors.push({ file: fxFile, ...e });
    if (!loaded.errors.length) fixtures = loaded.fixtures;
  } catch (e) {
    errors.push({ file: fxFile, path: "", message: `cannot load fixtures: ${e.message.split("\n")[0]}` });
  }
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
    if (!caseErrors.length && fixtures) caseErrors.push(...checkCaseFixtures(obj, fixtures));
    for (const e of caseErrors) errors.push({ file, ...e });
    if (obj && typeof obj.id === "string") {
      if (seen.has(obj.id)) errors.push({ file, path: "id", message: `duplicate id ${obj.id} (also in ${seen.get(obj.id)})` });
      else seen.set(obj.id, file);
    }
    if (caseErrors.length) continue;
    if (set && obj.set !== set) continue;
    if (caseId && obj.id !== caseId) continue;
    if (tag && !(obj.tags || []).includes(tag)) continue;
    cases.push({ ...obj, file });
  }
  // Once the discovery-mock set is complete, at least MIN_CATALOG_CASES of its cases must use the catalog layout
  if (!set && !caseId && !tag) {
    const dm = cases.filter((c) => c.set === "discovery-mock");
    if (dm.length >= CASES_PER_SET && dm.filter((c) => c.layout === "catalog").length < MIN_CATALOG_CASES)
      errors.push({ file: relative(process.cwd(), dir), path: "layout", message: `at least ${MIN_CATALOG_CASES} discovery-mock cases need layout: catalog` });
  }
  return { cases, fixtures, errors };
}
