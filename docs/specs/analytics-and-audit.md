# Analytics and audit

> Source: `docs/PRODUCT.md`, MVP table ("Basic analytics: questions, success rate, failures"; "Action approval, roles, confirmation, audit log"), "How we stand out" bet 3 (intent radar) and "Making the product mature" (audit log of every action).

**Problem:** A company pays only if it can see that the copilot answers questions and gets work done, and it trusts the copilot only if it can see every action it took. What we have today covers the API side and conversations, but not MCP actions, not failures, and not the "what did users want that we couldn't do" view (intent radar). The audit log is stored but there is no screen to read it.

**Goal:** One Analytics page shows questions, success rate, actions and failures for **all** sources, plus a v1 intent radar. One Audit page shows every action (who, what, when, result) with filters and export.

---

## What exists today (from the code)

| Area | Exists | Where |
| --- | --- | --- |
| Conversations, AI-resolved rate, handoff rate, in progress | Yes, per date range, daily series, test channels excluded | `lib/saas/analytics.js` `compute`, `GET /admin/api/analytics`, Analytics page |
| Handoff reasons | Yes (`user_asked`, `user_upset`, `ai_unsure`, `ai_failed`, `ai_cannot_do` …) | `inbox.HANDOFF_REASONS` |
| Top questions, unanswered questions | Yes; questions grouped by exact text (case/punctuation only); "unanswered" = `chatLogs.unanswered` flag, or the English `UNSURE` regex on older rows | `analytics.js` |
| Actions performed | **API only**: confirmed writes in `auditLog` (`kind: copilot`, status `success`). **MCP writes are not counted**: they are logged in `toolCalls` | `analytics.js`, `mcp-runtime.js` `log` |
| Failures | **Not shown.** Data exists: `auditLog` status `error` / `denied` / `cannot_do` (API + agent), `toolCalls` status / `errorType` (MCP: `TIMEOUT`, `AUTH_FAILED`, `TOOL_ERROR` …) | — |
| Intent radar | **Not built.** Partial signals: unanswered questions, `cannot_do` rows with a summary, `ai_cannot_do` handoffs, role denials | — |
| Copilot audit log (actions) | Stored per tenant: every tool call (`agent.js` → `auditLog`, with `durationMs`), confirmations / cancels; MCP calls in `toolCalls` (args redacted) | `lib/copilot/audit.js`, `mcp-runtime.js` |
| Admin audit log (setup changes) | Every non-GET admin request (`kind: setup`, actor, fields, secrets redacted); AI Actions changes (`kind: ai-action`, from → to) with a history view | `admin-api.js`, `ai-actions.js` |
| Audit screen | **No.** `GET /admin/api/audit` returns the last 200 raw rows; no filters, paging, export, or MCP rows | `admin-api.js` |
| Retention | **None.** `auditLog`, `toolCalls`, `chatLogs` grow forever, and the store loads all rows into memory | `store.js`, `pg-store.js` |
| MCP health | 24h error rate / latency per connection from `toolCalls` | `lib/saas/mcp.js` `connectionHealth` |

## Gaps → what to build

1. **One action event stream.** Analytics and Audit read both `auditLog` (API, agent) and `toolCalls` (MCP) through one function `actionEvents(db, range)` → `{ time, user, role, channel, source: api|mcp, capability, kind: read|write, status: ok|denied|error|cancelled|pending|cannot_do, errorType, durationMs, conversationId }`. No new table.
2. **Success rate.** Per conversation: *resolved by AI* (existing) **and** per request: *task success* = a write ran ok, or a read returned data, or a docs answer with a source, divided by all requests that weren't small talk.
3. **Failures panel.** Counts and top items: tool errors by `errorType`, denials (role / disabled / anonymous), can't-do, unanswered, timeouts; each row links to the conversation.
4. **Intent radar v1.** Store the intent per user message (from the intent check, see `lib/copilot/intent.js`: `isAction`, `capabilityId`, `confidence`) on the `chatLogs` row. Radar = requests grouped by capability (most asked), plus **"wanted but not possible"**: action requests with no capability (`cannot_do` summaries), grouped by similar wording (normalized text + shared key words; no clustering model in v1), with counts and example messages. Each group gets one-click links: "turn on an action" (when a disabled/role-limited capability matches) or "add an answer" (Knowledge Q&A).
5. **Audit page.** `#/audit`: filters (date, user, source, capability, status, channel), 50 per page, row details (arguments redacted, result status, duration), CSV export of the filtered rows, setup + AI Actions changes in a second tab.
6. **Retention.** Default 180 days for `chatLogs`, `toolCalls`, copilot `auditLog` rows, deleted by the daily cron; setup/AI-action audit rows kept 2 years. Setting per company (shorter only). Needed for DPDP and for memory/latency (see `response-time.md`).
7. **Question grouping.** Group top/unanswered questions by normalized text **and** by intent capability, so "show unpaid invoices" and "unpaid invoices dikhao" land together.

---

## User flow

1. Admin opens Analytics: date range → summary cards (conversations, AI-resolved %, task success %, actions done, failures, handoffs), daily chart, top actions (API + MCP), failures panel, intent radar, unanswered questions.
2. Admin clicks a radar group "Export to Excel — 14 requests" → sees example messages → "Can't be done today" with actions: turn on a matching capability, add a Q&A answer, or mark "won't do".
3. Admin opens Audit → filters "status = denied, last 7 days" → opens a row → sees who, what, when, result, and the conversation link → exports CSV.

## Rules

**Must**
- Test channels (`playground`, `preview`, `test`, `admin-try`) and `isTest` rows never count in analytics; the audit page shows them with a "test" label.
- Every action (read or write, API or MCP, allowed or denied) appears in the audit page with who / what / when / result.
- Arguments shown in the audit are the redacted ones; secrets never appear.
- Every query is tenant-scoped (`store.tenant(id)`).
- Numbers on the Analytics page match a direct count over the same rows (tested).

**Must not**
- Must not add a second log table for MCP; read the existing ones.
- Must not store raw user messages longer than the retention period.
- Must not let an admin edit or delete single audit rows (retention deletes by age only).

## Out of scope

Per-user dashboards for end users, export to BI tools, real-time charts, LLM-based clustering of intents (v2), billing usage metering (track tokens in `response-time.md` first), cross-company internal analytics.

---

## Acceptance tests

**Automated (`node:test`, PGlite, fake model; extend `test/analytics.test.js`, new `test/audit.test.js`):**
1. An MCP write confirmed in chat counts in `summary.actions` and `topActions` (today: 0).
2. Failures panel: one `TOOL_ERROR`, one role denial, one `cannot_do`, one unanswered question → each counted once, with conversation links.
3. Intent radar: 3 can't-do requests with similar wording → one group of 3 with examples; requests matched to a capability → counted under that capability.
4. Test channels and `isTest` rows are excluded from every number.
5. Audit API: filters by status / user / source, paging, CSV export; MCP rows included; arguments redacted (a `password` arg shows `[redacted]`).
6. Retention cron deletes copilot rows older than 180 days, keeps setup rows, and is tenant-scoped.

**Golden checks** (no new conversations needed; add a post-run check to the runner): after each golden run, the company's analytics show the run's writes as actions, denials as failures (`DC-09`, `FM-09`, `DM-09`, `FM-11`, `DM-11`, `DC-11`) and can't-dos in the radar (`DM-10`, `FM-10`). New check key `expect.analytics: { action | denial | cannot_do }` on those cases.

**Manual:** after one day of a pilot, the admin can answer from the screens alone: "how many tasks did the copilot do?", "what failed?", "what do users want that it can't do?".

---

## Build steps (one prompt each)

1. `Implement docs/specs/analytics-and-audit.md step 1: actionEvents(db, range) over auditLog + toolCalls; analytics actions/topActions use it (MCP writes counted). Test 1.`
2. `Step 2: failures panel + task success rate in compute() and the Analytics page. Tests 2 and 4.`
3. `Step 3: store the intent check result on chatLogs; intent radar v1 (capability counts + "wanted but not possible" groups with examples). Test 3.`
4. `Step 4: GET /admin/api/audit with filters, paging, CSV; #/audit page with Actions and Setup tabs. Test 5.`
5. `Step 5: retention in /cron/knowledge (180 days copilot rows, 2 years setup), company setting (shorter only). Test 6.`
6. `Step 6: golden expect.analytics check on the permission and can't-do cases.`
