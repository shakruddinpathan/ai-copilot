import test from "node:test";
import assert from "node:assert/strict";
import { chat, toOpenAI } from "../lib/ai/provider.js";

const withEnv = async (vars, fn) => {
  const old = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try { return await fn(); } finally { for (const [k, v] of Object.entries(old)) v === undefined ? delete process.env[k] : (process.env[k] = v); }
};
const mockFetch = async (responses, fn) => {
  const real = globalThis.fetch; const calls = [];
  globalThis.fetch = async (url, init) => { calls.push({ url, body: JSON.parse(init.body) }); const r = responses.shift(); return new Response(JSON.stringify(r.body), { status: r.status, headers: r.headers }); };
  try { await fn(); } finally { globalThis.fetch = real; }
  return calls;
};

test("toOpenAI pairs tool results with call ids and stringifies arguments", () => {
  const out = toOpenAI([
    { role: "user", content: "hi" },
    { role: "assistant", content: "", tool_calls: [{ function: { name: "update_record", arguments: { entity: "invoice" } } }] },
    { role: "tool", tool_name: "update_record", content: "{}" },
    { role: "tool", tool_name: "x", content: "orphan" },
  ]);
  assert.equal(out[1].tool_calls[0].function.arguments, '{"entity":"invoice"}');
  assert.equal(out[2].tool_call_id, out[1].tool_calls[0].id);
  assert.equal(out[3].role, "user");
});

test("groq: missing key gives a friendly error", async () => {
  await withEnv({ AI_PROVIDER: "groq", GROQ_API_KEY: "" }, async () => {
    await assert.rejects(chat([{ role: "user", content: "hi" }]), (e) => e.aiError && /isn't configured/.test(e.message) && !/GROQ/.test(e.message));
  });
});

test("groq: retries once on 429, normalizes tool calls", async () => {
  await withEnv({ AI_PROVIDER: "groq", GROQ_API_KEY: "k" }, async () => {
    let msg;
    const calls = await mockFetch([
      { status: 429, body: { error: "rate" }, headers: { "retry-after": "0.01" } },
      { status: 200, body: { choices: [{ message: { content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "list_records", arguments: '{"entity":"invoice"}' } }] } }] } },
    ], async () => { msg = await chat([{ role: "user", content: "x" }], [{ type: "function", function: { name: "list_records" } }]); });
    assert.equal(calls.length, 2);
    assert.deepEqual(msg.tool_calls[0].function.arguments, { entity: "invoice" });
    assert.equal(msg.tool_calls[0].id, "c1");
  });
});

test("groq: persistent 429 gives a friendly busy message", async () => {
  await withEnv({ AI_PROVIDER: "groq", GROQ_API_KEY: "k" }, async () => {
    const r = { status: 429, body: {}, headers: { "retry-after": "0.01" } };
    await mockFetch([r, { ...r }], async () => {
      await assert.rejects(chat([{ role: "user", content: "x" }]), (e) => e.aiError && /busy/.test(e.message));
    });
  });
});
