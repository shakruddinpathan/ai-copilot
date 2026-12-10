# Response time under 6 seconds

> Source: `docs/PRODUCT.md`, "MVP is done when" (average reply under 6 seconds on the production model) and "Making the product mature" → Performance and cost.

**Problem:** Users leave a chat that feels slow, and a copilot that takes 15 seconds to mark an invoice paid isn't faster than clicking. We have no timing per step. The only numbers are the golden runner's per-turn `ms`, and those come from **local Ollama** (`qwen2.5:7b`), not the production model (Groq `openai/gpt-oss-120b`). No golden run has used Groq yet.

**Goal:** Average reply time under 6 s (p90 under 10 s) on the production model across the golden conversations, with per-step timings recorded so we know where the time goes.

---

## Today's numbers

From the last full golden run (2026-12-09 18:15, Ollama local, 1 run, 45 turns, before the intent check was added):

| Set | Turns | Avg | p50 | p90 | Max |
| --- | --- | --- | --- | --- | --- |
| demo-company (API) | 15 | 4.1 s | 4.3 s | 5.7 s | 6.6 s |
| flat-mcp | 15 | 5.7 s | 5.0 s | 7.5 s | 16.3 s |
| discovery-mock | 15 | 7.8 s | 7.8 s | 10.9 s | 13.0 s |
| **All** | 45 | **5.9 s** | 4.6 s | 10.6 s | 16.3 s |

These are whole-turn times only. Per-step times don't exist yet: step 1 below measures them, on Groq, and replaces this table.

## Where the time goes (one chat message, from the code)

| # | Step | What it costs | Code |
| --- | --- | --- | --- |
| 1 | `store.pull()` | one Postgres round trip per request (serverless) | `server.js` handler, `pg-store.js` |
| 2 | Rate limit | Postgres round trip(s) per request | `rate-limit.js` |
| 3 | Identity | JWT check is fast; without a token, an HTTP call to the host's `/me` | `server.js`, `permissions.js` |
| 4 | Context | `applyAiActions` clones the manifest; MCP runtime built; `apiDeniedFor` clones it again | `server.js` `context` |
| 5 | Knowledge search | query embedding (local, or an Ollama call if `EMBED_MODEL`) + cosine over **every** chunk in memory | `knowledge.js` `search` |
| 6 | MCP tool selection | query embedding + up to 64 tool embeddings on a cold server; scoring every tool | `mcp-runtime.js` `select` |
| 7 | **Intent check (new)** | one extra model call before tool calling (hardening part 1) | `agent.js` `intentFor` |
| 8 | Model loop | usually 2 calls for a lookup (tool call, then the answer), up to 8; long system prompt + up to 15 MCP tool schemas + 7 generic tools | `agent.js` `loop` |
| 9 | Tool calls | host API HTTP; **MCP connects per call** (handshake, maybe a `server/discover` probe, SSE fallback), reference lookups add list calls, discovery servers go through the executor | `lib/mcp/service.js` `session` |
| 10 | Groq limits | free tier 8,000 tokens/min → 429 → retry waits | `provider.js` `post` |
| 11 | `store.flush()` | the response waits for all writes (chat logs, audit, tool calls, conversation) | `server.js` `res.end` wrapper |

## What to speed up (in order of expected gain; confirm with step 1's numbers before building)

1. **Fewer model calls per turn.** Run the intent check on a small, fast model (`GROQ_INTENT_MODEL`, e.g. an 8B instant model) and skip it when the turn is a confirmation, a choice from a list, or an answer to a question the copilot just asked. When the intent picks one capability with high confidence, send only that tool (plus its reference listers) to the model: smaller prompt, fewer wrong turns.
2. **Reuse the MCP connection within a message.** One connected client for all calls of one chat turn (lookups + the call), instead of a fresh handshake per call.
3. **Run independent steps in parallel.** Knowledge search, MCP selection and the `/me` call don't depend on each other.
4. **Smaller prompts.** Leave out the knowledge block when the intent is an action with no knowledge hit; trim the capability list to entities that match the intent; cache the system prompt per company + role.
5. **Production model plan.** Move off Groq's free tier before the first customer (429 waits); record tokens per turn.
6. **Stream the reply.** The widget already shows NDJSON status lines (`stream: true`); stream the final reply's text too, so the first words show within ~1 s. (Perceived speed: doesn't change the measured average.)
7. **Cheaper storage per request.** Flush only changed rows (already) but move non-critical rows (chat logs, tool-call logs) to `waitUntil` after the response; add retention (see `analytics-and-audit.md`) so memory and search over all chunks stay small.

## User flow

1. User sends a message. Within 1 s the widget shows a status line ("Looking up invoices…").
2. Reads and docs answers finish within 6 s on average; a write shows its confirmation card within 6 s; after Confirm, the result shows within 4 s.
3. Admin (and the golden report) can see, for any turn, the time per step.

## Rules

**Must**
- Measure on the production provider (`--provider groq`) with the production model; Ollama numbers are only for comparison.
- Every chat turn records `timing: { pull, identity, context, knowledge, select, intent, model: [ms per call], tools: [ms per call], flush, total }` on its `chatLogs` row. In dev, it's also sent in a `Server-Timing` header; never in the JSON body for widgets.
- Speed changes must not reduce the golden pass rate. Run the full suite before and after each change.
- Writes keep their confirmation and permission checks; no step is skipped for speed.

**Must not**
- Must not cache tool results or records across users or companies.
- Must not retry write calls to hide slowness (existing rule: only reads are retried).
- Must not lower the model's quality settings without a golden run showing no loss.

## Out of scope

Running our own model, GPU hosting, a CDN for the widget script (already static), multi-region deployment, proactive pre-fetching.

---

## Acceptance tests

**Automated (`node:test`, fake model with fixed delays):**
1. A chat turn stores `timing` with every step and `total` ≈ the measured wall time (±50 ms).
2. Knowledge search, MCP selection and `/me` run in parallel: with each faked at 300 ms, the pre-model phase takes < 450 ms.
3. One MCP connection per chat turn: a turn with a reference lookup + a write makes one `connect` on the mock server (today: one per call).
4. The intent check is skipped for "yes"/"no", list choices, and answers to the copilot's own question (fake intent model not called).

**Golden:**
- The report prints avg / p50 / p90 reply time per set and overall, and per-step averages from `timing` (new columns in `tests/golden/report.js`).
- New runner flag `--max-avg-ms 6000`: exit 1 when the average turn time is above it (used for the MVP gate with `--provider groq --runs 3`).
- No new conversations needed: all 33 cases count. Add `DC-14` (raise `CASES_PER_SET` or make it a per-set minimum) "Show my last 5 invoices and their status" (one read, long result) as the slow-read reference case.

**Manual:** 10 messages in the real widget on the deployed Vercel app with Groq; note the time to the first status line and to the full reply.

---

## Build steps (one prompt each)

1. `Implement docs/specs/response-time.md step 1: per-step timing on each chat turn (chatLogs.timing, Server-Timing in dev) + golden report columns (avg/p50/p90 per set, per-step averages). Then run npm run golden -- --provider groq --runs 1 and replace "Today's numbers" with the result. Tests 1.`
2. `Step 2: --max-avg-ms flag in the golden runner.`
3. `Step 3: skip the intent check for confirmations, list choices and answers to the copilot's question; optional GROQ_INTENT_MODEL. Test 4; golden before/after.`
4. `Step 4: run knowledge search, MCP selection and /me in parallel. Test 2.`
5. `Step 5: one MCP client per chat turn (lib/mcp/service.js). Test 3; golden before/after.`
6. `Step 6: send only the intent's capability (+ its reference listers) when confidence is high; golden before/after.`
7. `Step 7: stream the final reply text over the existing NDJSON channel; widget renders it as it arrives.`
8. `Step 8: re-measure on Groq (--runs 3), update the table, decide on the paid Groq tier.`
