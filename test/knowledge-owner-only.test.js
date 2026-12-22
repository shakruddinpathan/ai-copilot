// Knowledge sources are owner-only to add, edit and delete (their text reaches every customer). Agents can view and
// re-sync them. Covers the analyzer too: an agent's analysis never adds the company website as a new source.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { createApp } from "../server.js";

const LIMITS = { chatPerClient: { limit: 1000, windowMs: 60_000 }, authPerIp: { limit: 1000, windowMs: 60_000 } };
let app, base, owner, agent, db, qa;
const client = () => {
  let cookie = "";
  return async (method, p, body) => {
    const r = await fetch(base + "/admin/api" + p, { method, headers: { "content-type": "application/json", ...(cookie && { cookie }) }, body: body && JSON.stringify(body) });
    const set = r.headers.get("set-cookie"); if (set) cookie = set.split(";")[0];
    return { status: r.status, body: await r.json() };
  };
};
before(async () => {
  app = await createApp({ pgClient: new PGlite(), model: async () => ({ content: "{}" }), dataDir: await mkdtemp(path.join(tmpdir(), "kn-owner-")), rateLimits: LIMITS });
  base = `http://127.0.0.1:${await app.listen(0, "127.0.0.1")}`;
  owner = client(); agent = client();
  await owner("POST", "/signup", { company: "Acme", email: "o@acme.test", password: "password-1" });
  await owner("POST", "/team", { email: "agent@acme.test", name: "Agent", password: "password-3" });
  assert.equal((await agent("POST", "/login", { email: "agent@acme.test", password: "password-3" })).status, 200);
  db = app.store.tenant((await owner("GET", "/me")).body.tenant.id);
  qa = (await owner("POST", "/knowledge/sources", { type: "qa", question: "Do you offer refunds?", answer: "Yes, full refunds within 30 days.", wait: true })).body;
});
after(() => app.server.close());

test("an agent gets 403 for adding any type of source, and nothing is saved", async () => {
  const count = db.all("knowledgeSources").length;
  for (const body of [{ type: "qa", question: "Q?", answer: "A." }, { type: "website", urls: ["https://evil.test"] }, { type: "docs", urls: ["https://evil.test/docs"] },
    { type: "file", fileName: "a.txt", contentBase64: Buffer.from("Some text that is long enough to index.").toString("base64") }]) {
    const r = await agent("POST", "/knowledge/sources", body);
    assert.equal(r.status, 403, body.type); assert.match(r.body.error, /owner/);
  }
  assert.equal(db.all("knowledgeSources").length, count);
});

test("an agent gets 403 for editing and deleting a source, and it stays as it was", async () => {
  const before = JSON.stringify(db.get("knowledgeSources", { id: qa.id }));
  for (const [method, body] of [["PATCH", { answer: "No refunds, ever." }], ["PATCH", { schedule: "daily" }], ["DELETE"]]) {
    const r = await agent(method, `/knowledge/sources/${qa.id}`, body);
    assert.equal(r.status, 403, method); assert.match(r.body.error, /owner/);
  }
  assert.equal((await agent("DELETE", "/knowledge/sources/nope")).status, 403, "the role is checked before the id is looked up");
  assert.equal(JSON.stringify(db.get("knowledgeSources", { id: qa.id })), before);
  assert.ok(db.all("knowledgeChunks").some((c) => c.sourceId === qa.id));
});

test("an agent can still view and re-sync sources", async () => {
  const list = await agent("GET", "/knowledge");
  assert.equal(list.status, 200); assert.ok(list.body.sources.some((s) => s.id === qa.id));
  assert.equal((await agent("POST", `/knowledge/sources/${qa.id}/sync`, { wait: true })).status, 200);
});

test("the analyzer adds the company website only when the owner runs it", async () => {
  await owner("PATCH", "/onboarding/company", { companyName: "Acme", productName: "Books", description: "Invoices for small firms", websiteUrl: "https://acme.invalid/" });
  const sites = () => db.all("knowledgeSources").filter((s) => s.type === "website").length;
  const r = await agent("POST", "/training/analyze", {});
  assert.equal(r.status, 200, "an agent can still run the analysis"); assert.equal(sites(), 0);
  assert.match(JSON.stringify(r.body), /only the account owner can add/i);
  assert.equal((await owner("POST", "/training/analyze", {})).status, 200); assert.equal(sites(), 1);
});

test("the owner can still edit and delete", async () => {
  assert.equal((await owner("PATCH", `/knowledge/sources/${qa.id}`, { answer: "Yes, within 45 days.", wait: true })).status, 200);
  assert.equal((await owner("DELETE", `/knowledge/sources/${qa.id}`)).status, 200);
  assert.equal(db.get("knowledgeSources", { id: qa.id }) ?? null, null);
});

test("the Knowledge page draws the add form, Delete and schedule controls for the owner only", async () => {
  const html = await readFile(new URL("../public/admin.html", import.meta.url), "utf8");
  assert.ok(/id="knAddPanel" hidden/.test(html));
  assert.ok(/kn\.owner \? `[^`]*data-role="del"/.test(html));
  assert.ok(/kn\.owner && \(s\.type === "website"/.test(html));
});
