import test from "node:test";
import assert from "node:assert/strict";
import { chat, toOpenAI, aiConfig, logAiConfig } from "../lib/ai/provider.js";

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

test("AI_PROVIDER is the only switch: a Groq key or NODE_ENV never selects Groq; OLLAMA_URL / OLLAMA_MODEL are used", async () => {
  const unset = { AI_PROVIDER: "", OLLAMA_URL: "", OLLAMA_BASE_URL: "", OLLAMA_MODEL: "" };
  await withEnv({ ...unset, GROQ_API_KEY: "gsk_test", NODE_ENV: "production" }, () => {
    assert.deepEqual([aiConfig().provider, aiConfig().model, aiConfig().baseUrl], ["ollama", "qwen2.5:7b", "http://localhost:11434"]);
  });
  await withEnv({ ...unset, AI_PROVIDER: "ollama", GROQ_API_KEY: "gsk_test", OLLAMA_URL: "http://gpu-box:11434/", OLLAMA_MODEL: "llama3.1:8b" }, async () => {
    assert.deepEqual([aiConfig().provider, aiConfig().model, aiConfig().baseUrl], ["ollama", "llama3.1:8b", "http://gpu-box:11434"]);
    const calls = await mockFetch([{ status: 200, body: { message: { role: "assistant", content: "hi" } } }], () => chat([{ role: "user", content: "x" }]));
    assert.equal(calls[0].url, "http://gpu-box:11434/api/chat", "Ollama is called, never Groq");
  });
  await withEnv({ ...unset, AI_PROVIDER: "Groq", GROQ_API_KEY: "gsk_test" }, () => assert.equal(aiConfig().provider, "groq"));
  const lines = [], errors = [];
  await withEnv({ ...unset, AI_PROVIDER: "openai" }, () => logAiConfig((l) => lines.push(l), (l) => errors.push(l)));
  assert.equal(lines[0], "AI provider: ollama · model: qwen2.5:7b");
  assert.match(lines[1], /^Embeddings: /); // embedder line (test/embeddings.test.js covers it)
  assert.match(errors[0], /AI_PROVIDER="openai" is not one of ollama, groq/);
});

test("a provider that echoes the API key in its error body never gets the key logged or shown", async () => {
  const key = "gsk_live_SECRET_abc123";
  const logged = [];
  const orig = console.error;
  console.error = (...a) => logged.push(a.join(" "));
  try {
    await withEnv({ AI_PROVIDER: "groq", GROQ_API_KEY: key }, async () => {
      for (const status of [401, 500]) {
        let err;
        await mockFetch([{ status, body: { error: { message: `Invalid key Bearer ${key}`, echo: key } } }], async () => { err = await chat([{ role: "user", content: "x" }]).catch((e) => e); });
        assert.ok(err?.aiError, `status ${status} → AIError`);
        assert.ok(!String(err.message).includes(key));
      }
    });
  } finally { console.error = orig; }
  assert.equal(logged.length, 2);
  assert.ok(logged.every((l) => !l.includes(key) && l.includes("****")), logged.join("\n"));
});

test("the connection dying while the reply body is read is an AIError (timeout / unreachable), never a raw error", async () => {
  const real = globalThis.fetch, was = process.env.AI_PROVIDER;
  process.env.AI_PROVIDER = "ollama";
  try {
    for (const [err, code] of [[new DOMException("aborted due to timeout", "TimeoutError"), "timeout"], [new TypeError("terminated"), "unreachable"]]) {
      globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => { throw err; } });
      await assert.rejects(chat([{ role: "user", content: "x" }]), (e) => e.aiError === true && e.code === code, code);
    }
  } finally { globalThis.fetch = real; if (was == null) delete process.env.AI_PROVIDER; else process.env.AI_PROVIDER = was; }
});
