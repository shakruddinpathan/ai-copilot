// Setup messages name wizard steps by their title, never by number, and every step they name exists
// (spec test 5). The wizard (web/src/pages/setup/wizard.jsx) and the server agree on the step titles.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { STEPS, STEP_TITLES, stepRef } from "../lib/saas/onboarding.js";
import { checklist } from "../lib/saas/assistant.js";
import { createMemoryStore } from "../lib/saas/store.js";

const read = (f) => readFile(new URL(`../${f}`, import.meta.url), "utf8");
const SOURCES = ["lib/saas/onboarding.js", "lib/saas/assistant.js", "lib/saas/mcp.js", "lib/saas/training.js", "lib/saas/admin-api.js"];

test("every step has a title, and the wizard shows the same titles", async () => {
  assert.deepEqual(Object.keys(STEP_TITLES), STEPS);
  const html = await read("web/src/pages/setup/wizard.jsx");
  const ui = Object.fromEntries([...html.matchAll(/\{ id: "(\w+)", title: "([^"]+)", sub:/g)].map((m) => [m[1], m[2]]));
  for (const id of STEPS) assert.equal(ui[id], STEP_TITLES[id], `wizard title for ${id}`);
});

test("no setup message uses a step number", async () => {
  for (const f of SOURCES) {
    const src = await read(f);
    const hits = src.split("\n").filter((l) => !/^\s*\/\//.test(l) && /[Ss]tep \d|\(step \d/.test(l));
    assert.deepEqual(hits, [], f);
  }
});

test("every step a message names exists", async () => {
  assert.throws(() => stepRef("nope"), /Unknown step/);
  const titles = new Set(Object.values(STEP_TITLES));
  for (const f of SOURCES) {
    const src = await read(f);
    for (const [, id] of src.matchAll(/stepRef\("(\w+)"\)/g)) assert.ok(STEPS.includes(id), `${f}: stepRef("${id}")`);
    // Titles written out by hand must be real titles
    for (const [, t] of src.matchAll(/the “([^”$]+)” step/g)) assert.ok(titles.has(t), `${f}: “${t}”`);
  }
  // Checklist items open a real step, and their text names real steps
  const store = createMemoryStore({}, () => {});
  const db = store.tenant(store.createTenant({ name: "X", slug: "x" }).id);
  for (const i of checklist(db, { entities: {} })) {
    assert.ok(STEPS.includes(i.step), `${i.id} → ${i.step}`);
    for (const [, t] of `${i.explain} ${i.ask}`.matchAll(/the “([^”]+)” step/g)) assert.ok(titles.has(t), `${i.id}: “${t}”`);
  }
});
