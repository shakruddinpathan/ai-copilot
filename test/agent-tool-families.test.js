// Agent tool families: the generic API tools are sent only to companies with an API source; MCP tools only when
// the company has an MCP connection (ctx.mcp). A generic tool the model calls anyway never reaches runTool.
// Nothing can do the request → an honest "can't do" turn (cannot_do tool, or "not sure" to a request to act).
import { test } from "node:test";
import assert from "node:assert/strict";
import { handleMessage, buildSystemPrompt, isActionRequest, CANNOT_DO } from "../lib/copilot/agent.js";

const MCP_DEF = { type: "function", function: { name: "books__list_contacts", description: "List contacts", parameters: { type: "object", properties: {} } } };
const fakeMcp = () => ({ select: async () => [], defs: () => [MCP_DEF], isMcp: (n) => n.includes("__"), notes: () => [], sourceQuestion: () => null,
  run: async () => ({ data: { tool_result: { data: "[]" } } }) });
function ctxOf({ apiSource, mcp = null, model }) {
  return { apiSource, mcp, model, manifest: { app: { name: "Acme" }, entities: {} }, user: { authenticated: true, id: "u1", name: "Uma", permissions: ["*"] },
    audit: { log: async () => {} } };
}

test("no API source: no generic API tools; only the MCP tools are sent", async () => {
  let sent = [];
  const model = async (_m, tools) => { sent = tools.map((t) => t.function.name); return { content: "ok" }; };
  await handleMessage({ session: { history: [] }, message: "list contacts", ctx: ctxOf({ apiSource: false, mcp: fakeMcp(), model }) });
  assert.deepEqual(sent, ["books__list_contacts", CANNOT_DO]);
  assert.doesNotMatch(buildSystemPrompt(ctxOf({ apiSource: false, mcp: fakeMcp(), model })), /What this user may do/);
});

test("API source without MCP: generic tools only; with both: both families", async () => {
  let sent = [];
  const model = async (_m, tools) => { sent = tools.map((t) => t.function.name); return { content: "ok" }; };
  await handleMessage({ session: { history: [] }, message: "hi", ctx: ctxOf({ apiSource: true, model }) });
  assert.ok(sent.includes("search_records") && !sent.some((n) => n.includes("__")));
  await handleMessage({ session: { history: [] }, message: "hi", ctx: ctxOf({ apiSource: true, mcp: fakeMcp(), model }) });
  assert.ok(sent.includes("search_records") && sent.includes("books__list_contacts"));
});

test("a generic tool called without an API source is refused back to the model, never run", async () => {
  let step = 0, seen = null;
  const model = async (messages) => {
    if (step++ === 0) return { content: "", tool_calls: [{ id: "c1", function: { name: "create_record", arguments: { entity: "invoice", data: {} } } }] };
    seen = messages.at(-1);
    return { content: "Sorry." };
  };
  const out = await handleMessage({ session: { history: [] }, message: "create an invoice", ctx: ctxOf({ apiSource: false, mcp: fakeMcp(), model }) });
  assert.equal(seen.role, "tool");
  assert.match(seen.content, /no tool called create_record/);
  assert.equal(out.reply, "Sorry.");
});

test("cannot_do: the model's call becomes an honest reply plus a summary for the handoff", async () => {
  const model = async () => ({ content: "", tool_calls: [{ id: "c1", function: { name: CANNOT_DO, arguments: { summary: "Export all data to Excel and email it" } } }] });
  const out = await handleMessage({ session: { history: [] }, message: "Export all our data to Excel and email it to me", ctx: { ...ctxOf({ apiSource: false, mcp: fakeMcp(), model }), tenant: { name: "Acme" } } });
  assert.equal(out.reply, "Sorry, I can't do that here: it isn't something I'm able to do in Acme.");
  assert.deepEqual(out.cannotDo, { summary: "Export all data to Excel and email it" });
});

test("'not sure' to a request to act (no tool tried) is a can't-do; to a question it becomes the not-found reply with a handoff offer (step 8)", async () => {
  const model = async () => ({ content: "I'm not sure about that." });
  const act = await handleMessage({ session: { history: [] }, message: "Run payroll for November", ctx: ctxOf({ apiSource: false, mcp: fakeMcp(), model }) });
  assert.match(act.reply, /^Sorry, I can't do that here/);
  assert.deepEqual(act.cannotDo, { summary: "Run payroll for November" });
  const ask = await handleMessage({ session: { history: [] }, message: "What is your refund policy?", ctx: ctxOf({ apiSource: false, mcp: fakeMcp(), model }) });
  assert.equal(ask.reply, "I couldn't find that in Acme's help docs. Want me to connect you with the team?");
  assert.equal(ask.cannotDo, undefined); assert.equal(ask.handoffOffered, true);
});

test("action requests vs questions", () => {
  for (const t of ["Export all our data to an Excel file", "Please run payroll", "Can you email the report?", "INV-1001 ko paid kar do", "Delete the contact Ravi"]) assert.ok(isActionRequest(t), t);
  for (const t of ["How much is the Pro plan?", "Refund policy?", "Pricing for pro plan", "Tell me about Acme", ""]) assert.ok(!isActionRequest(t), t);
});
