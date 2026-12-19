// Intent check (lib/copilot/intent.js) in the agent: a role-limited capability → "no permission" before the model runs;
// an action nothing can do → can't-do + handoff summary; an unusable intent reply → the word-based checks are used.
import { test } from "node:test";
import assert from "node:assert/strict";
import { handleMessage, CANNOT_DO } from "../lib/copilot/agent.js";
import { parseIntent, apiCandidates, IntentError } from "../lib/copilot/intent.js";

const CANDS = [
  { id: "billing__list_invoices", allowed: true, action: "list invoice", toolId: "t1", toolName: "list_invoices", text: "List invoices" },
  { id: "billing__update_invoice_status", allowed: false, action: "update invoice status", toolId: "t2", toolName: "update_invoice_status", text: "Update invoice status" },
];
function fakeMcp({ deniedWords = null } = {}) {
  const denials = [];
  return { denials, select: async () => [], defs: () => [], isMcp: (n) => n.includes("__"), notes: () => [], sourceQuestion: () => null,
    intentCandidates: () => CANDS,
    denyCapability: (c) => { denials.push(c.toolName); return { tool: c.toolName, reply: `You don't have permission to ${c.action}. Ask an admin on your team if you need this.` }; },
    deniedAction: () => deniedWords };
}
const ctxOf = ({ mcp, intent, model = async () => ({ content: "model ran" }) }) => ({
  apiSource: false, mcp, model, intentModel: async (_m, tools, opts) => { assert.deepEqual(tools, []); assert.equal(opts.json, true); return { content: typeof intent === "string" ? intent : JSON.stringify(intent) }; },
  manifest: { app: { name: "Acme" }, entities: {} }, tenant: { name: "Acme" }, user: { authenticated: true, id: "u1", name: "Vee", role: "viewer" }, audit: { log: async () => {} } });

test("a capability the user's role may not use → 'no permission' before the model runs (any language)", async () => {
  let modelRan = false;
  const mcp = fakeMcp();
  for (const message of ["Mark INV-1001 as paid", "INV-1001 ko paid mark kar do", "Marca INV-1001 como pagada"]) {
    const out = await handleMessage({ session: { history: [] }, message, ctx: ctxOf({ mcp, model: async () => { modelRan = true; return { content: "x" }; },
      intent: { is_action_request: true, best_capability_id: "billing__update_invoice_status", confidence: 0.9 } }) });
    assert.equal(out.denied, true, message);
    assert.equal(out.reply, "You don't have permission to update invoice status. Ask an admin on your team if you need this.");
  }
  assert.equal(modelRan, false);
  assert.deepEqual(mcp.denials, ["update_invoice_status", "update_invoice_status", "update_invoice_status"]);
});

test("an action request with no matching capability → honest can't-do + handoff summary", async () => {
  const out = await handleMessage({ session: { history: [] }, message: "Lance la paie de novembre", ctx: ctxOf({ mcp: fakeMcp(), intent: { is_action_request: true, best_capability_id: null, confidence: 0.9 } }) });
  assert.match(out.reply, /^Sorry, I can't do that here/);
  assert.deepEqual(out.cannotDo, { summary: "Lance la paie de novembre" });
  assert.equal(out.actions[0].tool, CANNOT_DO);
});

test("allowed capability, low confidence or a question → the model runs as usual", async () => {
  for (const intent of [{ is_action_request: false, best_capability_id: "billing__list_invoices", confidence: 0.9 },
    { is_action_request: true, best_capability_id: null, confidence: 0.4 },
    { is_action_request: true, best_capability_id: "billing__update_invoice_status", confidence: 0.3 }]) {
    const out = await handleMessage({ session: { history: [] }, message: "show unpaid invoices", ctx: ctxOf({ mcp: fakeMcp(), intent }) });
    assert.equal(out.reply, "model ran", JSON.stringify(intent));
  }
});

test("intent call fails or answers badly → word-based fallback (deniedAction) is used", async () => {
  const words = { tool: "delete_contact", reply: "You don't have permission to delete contact. Ask an admin on your team if you need this." };
  for (const intent of ["not json", { is_action_request: true, best_capability_id: "made_up", confidence: 1 }]) {
    const out = await handleMessage({ session: { history: [] }, message: "Delete the contact Ravi", ctx: ctxOf({ mcp: fakeMcp({ deniedWords: words }), intent }) });
    assert.equal(out.reply, words.reply);
  }
  // With a working intent check the word list is not consulted
  const out = await handleMessage({ session: { history: [] }, message: "Delete the contact Ravi", ctx: ctxOf({ mcp: fakeMcp({ deniedWords: words }), intent: { kind: "lookup", is_action_request: false, best_capability_id: null, confidence: 0.9 } }) });
  assert.equal(out.reply, "model ran");
});

test("parseIntent / apiCandidates", () => {
  assert.throws(() => parseIntent("{}", CANDS), IntentError);
  assert.deepEqual(parseIntent('Sure: {"is_action_request": true, "best_capability_id": "none", "confidence": 2}', CANDS), { isAction: true, kind: "action", rewrite: null, language: null, capabilityId: null, capability: null, confidence: 1 });
  const manifest = { entities: { invoice: { label: "invoice", actions: { list: { kind: "list" }, mark_paid: { kind: "custom", description: "Mark an invoice paid" } } } } };
  const c = apiCandidates(manifest, [{ entity: "invoice", action: "mark_paid", phrase: "mark paid (invoice)" }]);
  assert.deepEqual(c.map((x) => [x.id, x.allowed]), [["api:invoice.list", true], ["api:invoice.mark_paid", false]]);
});

test("real MCP runtime: a role-limited tool is a deny candidate; the reply uses the tool's own words (status, not 'statu')", async () => {
  const { createMcpRuntime } = await import("../lib/copilot/mcp-runtime.js");
  const rows = {
    mcpConnections: [{ id: "c1", name: "Books", createdAt: "2026-01-01T00:00:00Z" }],
    mcpTools: [
      { id: "t1", connectionId: "c1", name: "BooksDemo_update_invoice_status", product: "BooksDemo", title: "", description: "Change an invoice's status", enabled: true, allowedRoles: ["admin"], riskLevel: "write",
        capability: { kind: "update", verb: "update", words: ["invoice", "statu"] }, inputSchema: { type: "object", properties: {} } },
      { id: "t2", connectionId: "c1", name: "BooksDemo_list_invoices", product: "BooksDemo", description: "List invoices", enabled: true, allowedRoles: [], riskLevel: "read",
        capability: { kind: "list", verb: "list", words: ["invoice"] }, inputSchema: { type: "object", properties: {} } },
    ],
    toolCalls: [],
  };
  const match = (r, where = {}) => Object.entries(where).every(([k, v]) => r[k] === v);
  const db = { all: (t, w) => (rows[t] || []).filter((r) => match(r, w)), get: (t, w) => (rows[t] || []).find((r) => match(r, w)) || null,
    insert: (t, r) => { (rows[t] ||= []).push(r); return r; }, update: (t, w, patch) => { for (const r of rows[t] || []) if (match(r, w)) Object.assign(r, patch); } };
  const rt = createMcpRuntime({ db, tenant: { name: "Acme", plan: "pro" }, user: { id: "v1", authenticated: true, role: "viewer" }, service: {} });
  await rt.select("Mark INV-1001 as paid: update invoices status");
  const cands = rt.intentCandidates();
  const denied = cands.find((c) => !c.allowed);
  assert.equal(denied?.toolName, "BooksDemo_update_invoice_status");
  assert.ok(cands.some((c) => c.allowed && c.toolName === "BooksDemo_list_invoices"));
  assert.equal(rt.denyCapability(denied).reply, "You don't have permission to update invoice status. Ask an admin on your team if you need this.");
  assert.equal(rows.toolCalls.at(-1).status, "denied");
});

test("a new request that starts with cancel / stop / no / ok is still checked (intent, can't-do); only a short yes/no reply skips it", async () => {
  const notSure = async () => ({ content: "I'm not sure about that." });
  // Intent check runs: an action nothing can do → can't-do with THIS request as the summary
  let intentCalls = 0;
  const ctx = (intent) => { const c = ctxOf({ mcp: fakeMcp(), intent, model: notSure }); const im = c.intentModel; c.intentModel = async (...a) => { intentCalls++; return im(...a); }; return c; };
  for (const message of ["Cancel my subscription now", "Stop the payroll run for November", "No, export them all to Excel instead"]) {
    const out = await handleMessage({ session: { history: [], lastRequest: "show unpaid invoices" }, message, ctx: ctx({ is_action_request: true, best_capability_id: null, confidence: 0.9 }) });
    assert.deepEqual(out.cannotDo, { summary: message }, message);
  }
  assert.equal(intentCalls, 3);
  // Intent call fails: the word fallback judges THIS message, not the previous request
  const out = await handleMessage({ session: { history: [], lastRequest: "show unpaid invoices" }, message: "Stop the payroll run for November", ctx: ctx("not json") });
  assert.deepEqual(out.cannotDo, { summary: "Stop the payroll run for November" });
  // Short replies are not new requests: no intent call, lastRequest kept
  intentCalls = 0;
  for (const message of ["no", "ok thanks", "yes please do"]) {
    const session = { history: [], lastRequest: "show unpaid invoices" };
    await handleMessage({ session, message, ctx: ctx({ is_action_request: false, best_capability_id: null, confidence: 0.9 }) });
    assert.equal(session.lastRequest, "show unpaid invoices", message);
  }
  assert.equal(intentCalls, 0);
});
