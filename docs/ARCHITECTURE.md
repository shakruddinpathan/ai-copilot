# AI Copilot — Architecture Audit

Dec 9, 2026 · read-only audit of the working tree (incl. uncommitted changes) against [PRODUCT.md](PRODUCT.md).
Sizes are line counts; many files use long lines, so bytes are given where it matters.

## 1. Overview

1. A multi-tenant Node.js service (`server.js`, one Vercel function `api/index.js`) that serves an embeddable chat widget (`web/src/widget/`, served as `/copilot-widget.js`) and an admin panel (React, `web/`, built into `public/app/`).
2. A company onboards in a wizard (`lib/saas/onboarding.js`): connects a REST API (OpenAPI/Postman → `lib/copilot/discovery.js`, `parsers.js`, `spec-import.js`) and/or MCP servers (`lib/mcp/*`), approves actions (`lib/saas/ai-actions.js`) and goes live with a site key.
3. End users chat; the agent loop (`lib/copilot/agent.js`) lets an LLM (Groq or Ollama via `lib/ai/provider.js`) call 7 generic API tools (`lib/copilot/tools.js`) and selected MCP tools (`lib/copilot/mcp-runtime.js`), with permission checks and confirmation before writes.
4. Knowledge answers come from crawled website/docs/Q&A (`lib/saas/knowledge.js`); unresolved chats hand off to a human inbox (`lib/saas/inbox.js`) with email.
5. All data is in Postgres (Neon) as JSON rows per tenant, but is loaded fully into process memory and synced per request (`lib/saas/pg-store.js`). (The demo "Ad Panel" host app that used to be bundled in the same server was removed on 2026-12-11; see "Vendor- / demo-specific code" below.)

## 2. Folder and module map

| Path | Job |
|---|---|
| `server.js` (387 lines, 31 KB) | `createApp()`: static files, cron, MCP OAuth callback, admin API dispatch, `/copilot/*` (site key, CORS, rate limits, identity, chat orchestration, handoff decisions, chat logs) |
| `api/index.js` | Vercel entry wrapping `createApp()` |
| `vercel.json` | Rewrites, CSP/security headers, daily cron `/cron/knowledge` |
| `lib/load-env.js` | `.env` loading (first import of `server.js`) |
| `lib/ai/provider.js` | `chat()` / `embed()` for Ollama and Groq, timeout + one 429 retry, `AIError` |
| `lib/copilot/agent.js` | System prompt, model ↔ tool loop (max 8 steps), confirmation handling, source citation |
| `lib/copilot/tools.js` | 7 generic API tools, capability list per user, pending/execute, follow-ups |
| `lib/copilot/records.js` | Host HTTP client (`createHttp`), record resolution from user words, value normalisation |
| `lib/copilot/permissions.js` | Host user + permissions via `/me` or role map |
| `lib/copilot/discovery.js`, `parsers.js`, `spec-import.js` | Scan project/spec → manifest; Postman/endpoint list → OpenAPI |
| `lib/copilot/mcp-runtime.js` (546 lines, 38 KB) | MCP tools in chat: top-15 selection, permission check, param assembly, reference lookup, confirm cards, untrusted results, `toolCalls` audit |
| `lib/copilot/audit.js` | Tenant audit logger |
| `lib/mcp/service.js` (531, 37 KB) | MCP client: connect per call, protocol fallback, sync (tools/resources/prompts), context + self-check, `callTool`, OAuth |
| `lib/mcp/crawler.js` (630, 44 KB) | Discovery crawl for meta-tool servers (two stages, entity split) |
| `lib/mcp/classify.js`, `grouping.js`, `params.js`, `schema.js`, `catalog.js` | Server style + meta-tool roles; entity groups; business/reference/internal params; JSON Schema → model schema; sync diff + risk |
| `lib/mcp/untrusted.js`, `redact.js`, `errors.js`, `secrets.js`, `oauth.js`, `guarded-fetch.js`, `url-guard.js`, `connection-store.js` | Injection scan, redaction, typed errors, AES-GCM secrets, OAuth providers, SSRF-safe fetch |
| `lib/saas/admin-api.js` (394, 28 KB) | ~56 admin routes by string match, admin rate limits, audit of every write |
| `lib/saas/mcp.js` (562, 39 KB) | MCP connections for admins: validation, public view, health, tool approval, features/bulk, try-a-tool, cron re-sync |
| `lib/saas/onboarding.js` (382, 23 KB) | Wizard steps, API connection + credentials, discover, read-only tests, playground, go-live |
| `lib/saas/training.js` (424, 31 KB) | Analyzer, company profile, training questions, handoff rules, manifest restriction |
| `lib/saas/ai-actions.js`, `plans.js` | Per-action enabled/confirm/roles; plan gating |
| `lib/saas/mcp-learning.js` | MCP tools/resources/prompts → capabilities, knowledge, workflows |
| `lib/saas/knowledge.js` | Sources, crawler, chunking, embeddings, hybrid search, scheduler |
| `lib/saas/inbox.js` | Conversations, handoff, SSE hub (memory or polling) |
| `lib/saas/widget.js`, `identity-token.js` | Widget settings, legacy HMAC identity, HS256 JWT end-user tokens, test tokens |
| `lib/saas/store.js`, `pg-store.js`, `migrations.js` | Tenant-scoped in-memory store; Postgres load/pull/flush; migration runner |
| `lib/saas/auth.js`, `google-auth.js`, `password-reset.js`, `secrets.js`, `rate-limit.js`, `domains.js`, `security-headers.js`, `mailer.js`, `analytics.js`, `ai-settings.js`, `assistant.js`, `background.js` | Admin auth, OAuth, encryption, Postgres rate limiter, allowed domains, headers, SMTP, analytics, persona settings, setup helper, `waitUntil` |
| `web/src/` (`app.jsx`, `pages/`, `components/`, `lib/`) | Admin panel (React, Vite, Tailwind, shadcn/ui), served at `/admin` |
| `web/src/widget/` | Shadow-DOM widget (Preact), built into one script |
| `web/` (`src/site/`, `src/test-site/`), `scripts/build-web.js` | React landing, public demo (connect an MCP server / upload an OpenAPI spec → sign-up) and test page, built into `public/app/` |
| `migrations/001–007` | Schema |
| `scripts/` | `discover`, `migrate`, `e2e` (live model, OpenAPI mock), `mcp-crawl` |
| `step1-chat.mjs` | Leftover provider smoke script (`npm run step1`) |
| `test/` (35 files, 264 tests) | `node:test` + PGlite + mock MCP servers |
| `test-fixtures/` | OpenAPI fixtures + manual checklist |
| `.copilot/manifest.json` | Local output of `npm run discover` (gitignored) |

## 3. Architecture diagram

```mermaid
flowchart LR
  subgraph Browser
    W[Widget<br/>copilot-widget.js]
    A[Admin SPA<br/>admin.html]
    D[Demo page / test page]
  end
  subgraph Server["Node server (server.js → api/index.js on Vercel)"]
    R[Router createApp]
    AA[Admin API<br/>admin-api.js]
    ON[Onboarding + Analyzer<br/>onboarding.js, training.js,<br/>discovery.js, parsers.js]
    KN[Knowledge<br/>knowledge.js]
    IB[Inbox + SSE<br/>inbox.js]
    AG[Chat runtime<br/>agent.js, tools.js, records.js]
    MR[MCP runtime<br/>mcp-runtime.js, params.js]
    MS[MCP client + crawler<br/>service.js, crawler.js,<br/>classify.js, grouping.js]
    PERM[Permissions<br/>permissions.js, ai-actions.js,<br/>identity-token.js, widget.js]
    ST[Store<br/>store.js in-memory cache]
  end
  LLM[(Groq / Ollama<br/>provider.js)]
  PG[(Postgres / Neon<br/>JSON rows per tenant)]
  HOST[(Company REST API)]
  MCPS[(Company MCP servers)]
  WEB[(Websites / docs)]
  SMTP[(SMTP)]
  G[(Google OAuth)]

  W -- site key + user token --> R
  A -- cookie --> R
  D --> R
  R --> AA --> ON & KN & IB & MS
  R --> AG
  AG --> PERM
  AG --> MR --> MS
  AG -- createHttp --> HOST
  ON -- spec/tests --> HOST
  MS -- guarded fetch --> MCPS
  KN --> WEB
  AG & ON & KN & MS --> LLM
  IB --> SMTP
  AA --> G
  AA & AG & MS & IB & KN --> ST
  ST -- load / pull / flush --> PG
```

## 4. Data model

Every table except `tenants` has `PRIMARY KEY (tenant_id, id)`, `tenant_id REFERENCES tenants ON DELETE CASCADE`, a `data json` column holding the whole row, `deleted` (soft delete) and `updated_at` (sync cursor) (`migrations/001_init.sql`, `005_mcp.sql`). Columns other than these are generated from `data` (e.g. `mcp_connections.status`). Relations between rows are by ids inside `data`; there are **no foreign keys between business tables** and **no row-level security**.

| Table (store name) | Key contents | Relations | Scoped |
|---|---|---|---|
| tenants | name, slug, plan, internal | — | is the company |
| admins / admin_sessions | email, role (owner/agent), scrypt hash / session token hash | session → admin | yes |
| api_keys | hashed site key, allowedDomains, revokedAt | — | yes |
| settings | assistant persona, widget, apiBaseUrl, identity secret (encrypted), debug | — | yes |
| manifests | discovered API manifest (entities, actions, auth roles) | — | yes |
| onboarding | wizard state, API connection + encrypted credentials | — | yes |
| ai_action_settings | per API action: enabled, confirm, roles, allowAnonymous | → manifest action | yes |
| company_profiles / training_answers | analyzer profile; interview answers | — | yes |
| knowledge_sources / knowledge_chunks | sources; chunk text + embedding vector | chunk → source | yes |
| conversations / messages | inbox threads, status, assignee; messages | message → conversation | yes |
| chat_sessions | agent state per tenant:user:session (history, pending) | — | yes |
| chat_logs | user/assistant turns, actions, unanswered | → conversation | yes |
| audit_log | setup changes, AI action changes, tool calls (who/what/result) | → admin | yes |
| tool_calls (007) | MCP call log: tool, status, ms, redacted args | → mcp connection | yes |
| mcp_connections (005) | encrypted URL + auth, style, roles, context, catalog, crawl log, health | — | yes |
| mcp_tools (005) | tool schema, risk, enabled, params, check, origin/via, group | → connection | yes |
| emails | outbound email log | — | yes |
| password_resets, rate_limits (003) | raw SQL tables outside the store | reset → tenant | resets yes; rate limits keyed by string |

Runtime model (`lib/saas/pg-store.js`): on cold start **all non-deleted rows of all tenants** are loaded into memory; every request runs `pull()` (a 26-table `UNION ALL` on `updated_at`) and `flush()` before the response ends. Last write wins per row.

## 5. Main flows

**Onboarding** — `public/admin.html` wizard → `POST/PATCH /admin/api/onboarding/*` (`lib/saas/admin-api.js:271-311`) → `lib/saas/onboarding.js`: company → connection (`saveConnection`, credentials encrypted with `lib/saas/secrets.js`) → MCP (optional, `lib/saas/mcp.js`) → discover → read-only tests (`runTests`) → review → permissions → playground → go-live (site key, embed snippet). `lib/saas/assistant.js` tracks errors and offers retries.

**OpenAPI analysis** — `onboarding.discover` / `training.analyze()` → `lib/copilot/parsers.js` `parseSpec()` (YAML/JSON, `$ref`, allOf/oneOf, skip deprecated; `SpecError` 422) or `spec-import.js` (Postman/endpoint list) → `discovery.js` builds entities, fields, actions, auth roles → `manifests` row. `training.analyze` also crawls website/docs (`knowledge.js`), re-syncs MCP, asks the model for a company profile and training questions.

**MCP connect + discovery** — `POST /admin/api/onboarding/mcp` → `lib/saas/mcp.js` validates (`lib/mcp/url-guard.js`), encrypts → `POST .../test` → `lib/mcp/service.js` `syncCapabilities`: connect (auto/legacy/modern), list tools/resources/prompts (≤2000) → `classify.js` style + roles → for discovery/hybrid `crawler.js` `crawlStages` (stage 1 catalog → admin picks features → stage 2 tools) → `catalog.js` diff + risk + `untrusted.js` scan → context tools called, `params.js` classifies fields, self-check of reads → `mcp_tools` rows (reads on, writes off) → `mcp-learning.js` resources → knowledge.

**Chat request → tool call → result** — widget `POST /copilot/chat` (`server.js:304`) → site key + allowed domain + rate limit (`server.js:250-279`) → `context()` resolves user (`server.js:124-170`), manifest filtered by training + AI Actions, MCP runtime built → inbox conversation + handoff check → `agent.handleMessage` (`lib/copilot/agent.js:154`) → `loop()` sends system prompt + tools to `provider.chat` → tool call: API tool `tools.runTool` → `records.js` resolves record → `createHttp` to host API; MCP tool `mcp-runtime.run` → `params.assemble` + reference `lookup` → `service.callTool` → result wrapped as untrusted → back to model → reply; `chat_logs`, `audit_log`, `tool_calls` written; session saved.

**Permissions and confirmation** — layers: (1) `training.restrictManifest` (allowed actions), (2) `ai-actions.applyAiActions` (enabled/roles per user, anonymous reads), (3) `tools.runTool` checks user permissions per entity/action (`tools.js:73-82`), (4) `mcp-runtime` checks enabled/role/plan/risk, (5) writes return `pending` (`tools.js:197`, `mcp-runtime` `pending.kind: "mcp"`), executed only on yes/Confirm (`agent.js:154+`, MCP and destructive need the button), `autoRun` when the admin turned confirmation off.

**Widget identity** — client backend signs HS256 JWT with the widget secret (`lib/saas/identity-token.js`), widget sends `X-Copilot-User-Token` → `verifyUserToken` (signature, exp ≤24 h, company) → role → permissions from manifest role map. Fallbacks: legacy HMAC `X-Copilot-Identity` (`lib/saas/widget.js:95`), host `/me` with forwarded credentials (`permissions.js`), else anonymous. Test page: `issueTestToken` (1 h, `is_test`). Demo: `/demo-identity` signs for the panel user (`server.js:225`).

## 6. Feature inventory

Status from code + automated tests; nothing was run against a live model or real vendor server in this audit.

| Feature | Status | Evidence | Notes |
|---|---|---|---|
| Embeddable widget (launcher, modal) | works | `web/src/widget/`, `test/widget.test.js` | UI not covered by automated browser tests |
| Embed snippet + site key + allowed domains | works | `server.js:250-272`, `test/tenancy.test.js`, `test/security.test.js` | |
| 9-step onboarding + setup assistant + checklist | works | `onboarding.js`, `assistant.js`, `test/onboarding.test.js`, `test/assistant.test.js` | 30-minute target not measured |
| OpenAPI analyzer | works | `parsers.js`, `discovery.js`, `test/fixtures-openapi.test.js`, `test/discovery.test.js` | |
| Postman / endpoint list import | works | `spec-import.js`, `test/spec-import.test.js` | |
| MCP flat servers | works | `service.js`, `mcp-runtime.js`, `test/mcp-service.test.js`, `test/mcp-runtime.test.js` | Mock servers only |
| MCP auth types (none/url key/bearer/headers/OAuth/client credentials) | works (mock) | `lib/mcp/oauth.js`, `test/mcp-oauth.test.js` | Real vendor OAuth untested in CI |
| MCP protocol fallback (auto/legacy/modern, SSE) | works (mock) | `service.js:84-151`, `test/mcp-url-protocol.test.js` | |
| MCP discovery crawler + entity grouping | partial | `crawler.js`, `grouping.js`, `test/mcp-discovery-style.test.js`, `test/mcp-large-server.test.js`, `test/mcp-entity-groups.test.js` | Heuristic; last real-vendor run guessed params before fixes; uncommitted |
| MCP container params, context, reference lookup | works (mock) | `params.js`, `service.js`, `test/mcp-context-refs.test.js` | Added today; uncommitted |
| Admin approval of actions (AI Actions) | works | `ai-actions.js`, `test/ai-actions.test.js` | |
| User permissions / roles | works | `permissions.js`, `tools.js:73-82`, `test/copilot.test.js` | Role map comes from the manifest |
| Confirmation before writes | works | `tools.js:197`, `agent.js:154`, `test/mcp-runtime.test.js` | Admin can switch confirmation off per action (`autoRun`), contradicting "writes always ask" |
| Audit log | works | `audit.js`, `admin-api.js:78-90`, `tool_calls` | No export/retention |
| Multi-tenant isolation | partial | `store.js` scoping, `test/tenancy.test.js` | App-level only; no RLS; whole DB in each process |
| Widget identity tokens + test page | works | `identity-token.js`, `test/identity.test.js` | Legacy HMAC path still active |
| Groq / Ollama switch | works | `provider.js`, `test/ai-provider.test.js` | Groq has no embeddings → keyword-only knowledge search in production |
| Deployed on Vercel + Neon | unknown | `vercel.json`, `api/index.js` | Not verified here |
| Docs / help-center Q&A with sources | partial | `knowledge.js`, `agent.js:253`, `test/knowledge.test.js` | Embeddings only with Ollama; crawler SSRF guard is hostname-only |
| Human handoff (email + summary) | works | `inbox.js`, `server.js:333-345`, `test/inbox.test.js` | Upset / wants-human detection is English regex |
| Basic analytics | works | `analytics.js`, `test/analytics.test.js` | No token/cost tracking |
| Hindi / Hinglish | **broken / missing** | `agent.js:69` "Always reply in English only" | Only `lakh`/₹ parsing in `records.js:198` |
| Record lookup by name | works | `records.js`, `mcp-runtime.js:402` | |
| Smart field filling | works (MCP) | `params.js`, `service.js` | API side fills only path ids |
| Action preview | works | `mcp-runtime.js:141`, `tools.js` pending summaries | |
| Golden conversation suite (`npm run golden`) | missing | no `tests/golden/`, no script | MVP gate |
| Live e2e script | **broken** | `scripts/e2e.js:11` sends no `X-Copilot-Key` / `Origin` → 401 at `server.js:267` | Not run in CI |
| Streaming replies | partial | `server.js:318` NDJSON status lines | No token streaming |
| Billing / plans | partial (out of MVP) | `plans.js` | Set by ops only |

## 7. Problems

### Hacks, patches, duplicated logic
- **Two action runtimes**: API tools (`tools.js` + `records.js`) and MCP tools (`mcp-runtime.js` + `params.js`) each implement record lookup, arg validation, confirmation summaries, permission checks and audit. Fixes land in one and not the other (e.g. container/context filling exists only for MCP).
- **Five permission layers** (`training.restrictManifest`, `applyAiActions`, `tools.runTool`, `mcp-runtime` checks, `hideDuplicates`) composed in `server.js:124-170`; hard to reason about which wins.
- **Two SSRF guards**: hostname regex `PRIVATE_HOST` in `onboarding.js:34` (no DNS check, follows redirects) vs DNS-aware `lib/mcp/url-guard.js` + `guarded-fetch.js`. `PATCH /settings apiBaseUrl` only checks a regex (`admin-api.js:184`). Knowledge crawl (`knowledge.js:156`) follows redirects to any host.
- **Two encryption modules and keys**: `lib/saas/secrets.js` (`COPILOT_ENCRYPTION_KEY`) and `lib/mcp/secrets.js` (`MCP_ENCRYPTION_KEY`).
- **Three identity paths** (JWT, legacy HMAC, host `/me`) in `server.js:139-160` and `web/src/widget/element.js` (`headers()`).
- **Helpers copied across files**: `norm` ×3, `words` ×8, `singular` ×2, `humanize` ×2, `cap` ×4, `isObj`, `mask`, `sleep`/`deadline` (see `grep "const words"`).
- **Heuristic stacks from patch-by-patch fixes**: `classify.js` and `crawler.js` carry many regexes (`LISTS_DESC`, `STEP_DESC`, `GROUP_LIKE`, `STATUS_WORDS`, `CONTAINER_WORDS`) each added for one failure; `CLASSIFY_VERSION` bumps and `cleanupMetaTools` migrate stored data on read.
- Model fallback that retries with simplified schemas, then drops MCP tools (`agent.js:88-97`) hides real schema problems.

### Vendor- / demo-specific code in the generic product
**Demo items resolved 2026-12-11** (branch `remove-demo-panel`): the panel routes, tables (migration `008_drop_demo_panel` drops them; the old demo tenant is kept but marked `internal` with its site keys revoked), seeding, default credentials, `tenant.demo` behaviour, discover-in-build and the demo prompt example are gone. Spec support is tested against `tests/golden/mocks/openapi-mock/` (test-only). Findings below are kept as the original audit record.
- The demo host app is wired into the production router: `/panel-data`, `/demo-users` (returns the panel users' static bearer tokens), `/demo-identity`, `/openapi.json` (`server.js:191-239`).
- Demo tables are in the core `TABLES` list and SQL map (`store.js:8-9`, `pg-store.js:17`).
- Demo tenant is seeded on every start unless `SEED_DEMO=0`, with default admin `demo@example.com` / `demo-password` if env vars are unset (`demo-seed.js:40`, `server.js:74`).
- `tenant.demo` changes behaviour: API base URL falls back to the app itself (`server.js:130`), own host allowed for the site key (`server.js:270`).
- `npm run build` runs `discover` and rewrites `.copilot/manifest.json` for the demo app.
- Prompt examples use demo entities (`agent.js:50` "advertiserId": "Acme Shoes"); comments mention a vendor (`crawler.js:174`). Not behaviour-changing.
- PRODUCT.md notes the vendor MCP server was attached to the Demo Company, mixing sources in one tenant.

### Large files / functions doing too much
- `public/admin.html` — 221 KB single file, all screens + inline JS; no modules, no tests (resolved 2026-12-24: React panel in `web/`, with tests).
- `server.js` `createApp` — routing, CORS, identity, chat orchestration, handoff decision, logging, demo app in one closure; the `/copilot/chat` block alone (`server.js:304-352`) mixes 6 concerns.
- `lib/mcp/crawler.js` (44 KB), `lib/saas/mcp.js` (39 KB), `lib/copilot/mcp-runtime.js` (38 KB), `lib/mcp/service.js` (37 KB) — each > 500 dense lines.
- `lib/saas/admin-api.js` — ~56 string-matched routes in one function.
- `lib/saas/training.js` — analyzer, profile, interview, handoff rules and manifest restriction together.

### Dead or unused code
- `step1-chat.mjs` + `npm run step1` (early smoke script).
- `agent.js:19` `ollamaModel`, `agent.js:31` `SIGN_IN_REPLY` — exported, used nowhere else.
- Legacy HMAC identity (`widget.parseIdentity/verifyIdentity`) — kept for compatibility; candidate for removal once JWT is the only path.
- `scripts/e2e.js` — not runnable as written (no site key).

### Missing error handling, timeouts, logging
- **Host API calls have no timeout** (`records.js:10`): a slow company API holds the chat until the 60 s function limit.
- `store.flush()` failure is logged and the response still succeeds (`server.js:372`) → silent data loss.
- No error monitoring / alerting; logging is `console.*` without request ids or tenant ids (except the `[copilot]` line, which logs raw tool args incl. personal data, `server.js:312`).
- Background work (`background.js`) swallows errors to the console.
- Concurrent chat requests for one session (two instances) overwrite each other's session (last write wins).
- No per-tenant token/cost accounting; Groq rate limits surface only as generic AI errors.

## 8. Security and multi-tenant check (PRODUCT.md "Making the product mature")

| Item | Result | Evidence |
|---|---|---|
| Golden suite on every push, release blocked | **fail** | no suite, no CI config in repo |
| Clear errors + retries for timeouts, rate limits, outages | partial → **fail** | AI: timeout + 1 retry (`provider.js:45-52`); MCP: deadlines, read retries; host API: no timeout (`records.js:10`) |
| Error monitoring + uptime check | **fail** | nothing found |
| Separate DBs local/staging/prod | unknown | env-driven only (`DATABASE_URL`) |
| Every query scoped by company | pass (app level) | `store.tenant()` filters + stamps `tenantId` (`store.js:22-60`) |
| Row-level security second guard | **fail** | no RLS in migrations; whole multi-tenant dataset loaded into each process |
| Secrets encrypted at rest | pass | AES-256-GCM (`lib/saas/secrets.js:39`, `lib/mcp/secrets.js:29`) |
| Secrets never logged / never sent to browser | pass (with caveat) | masked views (`onboarding.js:44`, `mcp/redact.js`); `[copilot]` log prints tool args (`server.js:312`) |
| Signed user identity for the widget | pass | `identity-token.js`; legacy HMAC + host `/me` still accepted unless `identityEnforced` |
| Roles enforced on every action | pass (end users) / partial (admins) | `tools.js:73-82`, `mcp-runtime`; admin role `agent` can change settings, MCP, AI actions — only team + widget secret are owner-only (`admin-api.js:151,218`) |
| Prompt-injection defences | pass | `untrusted.js`, results wrapped + 8 KB cap, flagged tools off |
| Rate limits per company and per user | partial | per site key / IP / day (`server.js:274`), admin per IP/email; none per end user or per tenant AI spend |
| Audit log: who, what, when, result | pass | `audit_log`, `tool_calls`, `admin-api.js:78-90` |
| SSRF protection (implied by secure) | partial | MCP: DNS-aware guard; API base URL + knowledge crawl: hostname regex in production only, redirects followed |
| Default credentials in production | **risk / unknown** | demo admin `demo-password` unless `DEMO_PASSWORD` set; `/demo-users` exposes panel tokens (resolved 2026-12-11: demo seeding and routes removed) |
| Privacy policy, DPA, DPDP Act | **fail** | not in repo |
| Data deletion on request, retention period | **fail** | no tenant/user deletion or retention jobs; `chat_logs`, `messages`, `tool_calls` grow forever |
| Reply < 6 s, streaming | unknown / partial | no measurement; NDJSON status only |
| Token use per conversation tracked | **fail** | no `usage` captured in `provider.js` |
| Setup guide / FAQ / video | partial | in-app MCP setup guide; no docs for companies |
| Support email, changelog | **fail** | no `CHANGELOG.md` |

## 9. Tests

- **Covered (264 tests, 35 files, all passing)**: tenancy + security headers + rate limits (`tenancy`, `security`, `hardening`), admin auth / Google OAuth / password reset, onboarding + assistant, OpenAPI fixtures + spec import, chat runtime with scripted model (`copilot`), AI Actions, identity tokens, widget settings, knowledge, inbox/handoff, analytics, pg-store sync, the whole MCP layer (service, OAuth, URL guard, redaction, secrets, hardening, runtime, contract, discovery style, large servers, entity groups, context refs).
- **Only mock-based**: every chat test uses a scripted fake model (no real LLM behaviour: tool choice, argument quality, Groq limits). Every MCP test uses an in-process JSON-RPC mock; no recorded real-server fixtures. Knowledge tests do not use real embeddings.
- **Not covered**: widget UI behaviour in a browser; Vercel multi-instance behaviour (pull/flush races, polling hub); `api/index.js`; cron route end to end with real time; `scripts/e2e.js` (broken); performance (6 s target); Hindi/Hinglish; golden conversations.
- **Possibly flaky (time-based)**: files using real timers/`Date.now`: `mcp-service`, `mcp-hardening`, `mcp-discovery-style`, `identity`, `inbox`, `knowledge`, `pg-store`, `google-auth`. None failed in the runs this session; full suite takes ~minutes because each file boots PGlite + migrations.
- **Coverage gap by design**: tests assert implementation details (crawl step order, exact args), which makes heuristic changes expensive.

## 10. Recommendation

### Per module

| Module | Verdict | Why | Size |
|---|---|---|---|
| `lib/ai/provider.js` | KEEP | Small, clear; add usage/token capture | S |
| `lib/copilot/discovery.js`, `parsers.js`, `spec-import.js` | KEEP | Tested, focused | S |
| `lib/copilot/agent.js` | REFACTOR | Split prompt building, loop, confirmation; remove English-only rule | M |
| `lib/copilot/tools.js`, `records.js` | REFACTOR | Merge with MCP into one action pipeline; add timeouts + SSRF guard to `createHttp` | M |
| `lib/copilot/mcp-runtime.js` | REFACTOR | Becomes the MCP adapter of the shared action pipeline | M |
| `lib/copilot/permissions.js`, `lib/saas/ai-actions.js`, `training.restrictManifest` | REFACTOR | One policy function: (user, action) → allow/deny/confirm | M |
| `lib/mcp/service.js`, `oauth.js`, `errors.js`, `secrets.js`, `url-guard.js`, `guarded-fetch.js`, `redact.js`, `untrusted.js`, `schema.js`, `catalog.js` | KEEP | Solid, well tested; share url-guard and secrets with the rest | S |
| `lib/mcp/classify.js`, `crawler.js`, `grouping.js` | REFACTOR (freeze) | Works on mocks, heuristic-heavy; freeze behind recorded real-server fixtures before more fixes (PRODUCT.md: "Basic") | M |
| `lib/mcp/params.js` | KEEP | Generalise to API actions too | S |
| `lib/saas/store.js` + `pg-store.js` | **REBUILD** | Full-DB-in-memory + per-request UNION pull does not scale and has no RLS or row locking; move to per-request tenant-scoped SQL behind the same `db.get/all/insert/update/remove` API | L |
| `server.js` | REFACTOR | Split into routers (static, copilot, admin, demo, cron) + a chat service | M |
| `lib/saas/admin-api.js` | REFACTOR | Route table per area; enforce admin roles centrally | M |
| `lib/saas/mcp.js`, `onboarding.js`, `training.js` | REFACTOR | Split view-model building from actions | M |
| `lib/saas/knowledge.js` | REFACTOR | Use shared SSRF fetch; embeddings provider for production (Groq has none) | S |
| `lib/saas/inbox.js`, `analytics.js`, `widget.js`, `identity-token.js`, `auth.js`, `google-auth.js`, `password-reset.js`, `rate-limit.js`, `plans.js` | KEEP | Focused and tested; drop legacy HMAC later | S |
| `lib/panel-api.js`, `panel-models.js`, `demo-seed.js` | REFACTOR | Done 2026-12-11: removed from the product (no separate demo host; tests use the OpenAPI mock) | — |
| `public/admin.html` | REBUILD (gradually) | 221 KB inline SPA; split into per-screen ES modules (no bundler needed) (done 2026-12-24 as a React app in `web/`) | L |
| `public/copilot-widget.js` | KEEP | Focused; add browser smoke test (2026-12-24: rewritten in Preact in `web/src/widget/`, with tests) | S |
| `scripts/e2e.js`, `step1-chat.mjs` | REBUILD / delete | Replace with the golden suite runner | S |

### Target architecture

```
public/            widget/ , admin/ (one ES module per screen)
api/index.js       Vercel entry → http/router.js
lib/http/          router.js, copilot-routes.js, admin-routes/*.js, cron.js, middleware (site key, CORS, rate limit, identity)
lib/identity/      end-user token, admin auth, sessions, roles (owner/admin/agent) checked in middleware
lib/policy/        decide(user, action) → deny | allow | confirm   (training + AI Actions + roles + plan, one place)
lib/actions/       one pipeline: select → assemble args (params.js) → lookup references → policy → preview/confirm → execute → audit
  adapters/http.js   company REST API (timeouts, guarded fetch)
  adapters/mcp.js    MCP (service.js)
lib/agent/         prompt.js, loop.js, confirm.js (model only decides intent + business args)
lib/mcp/           client, oauth, discovery (classify/crawler/grouping), catalog — unchanged boundaries
lib/knowledge/     sources, crawl (guarded fetch), search, embeddings provider
lib/inbox/, lib/analytics/
lib/data/          repo API per table, tenant-scoped SQL per request, RLS (SET app.tenant_id), migrations
lib/shared/        text utils (norm, words, singular), url-guard, secrets, errors, logger
tests/golden/      YAML conversations + npm run golden (real provider, 3 retries, pass rate)
```

Boundaries: `http` → services only; services → `data` only through the repo API; `actions` never talks to the model; `agent` never calls adapters directly.

### Order of work (each step keeps the app working)

1. **Commit and baseline.** Commit the current uncommitted MCP work in small commits; fix `scripts/e2e.js` or replace it with `npm run golden` (PRODUCT.md week 1) so there is a pass-rate baseline. (S)
2. **Close the urgent safety gaps.** Timeout + shared `url-guard`/guarded fetch for `createHttp`, `apiBaseUrl` and the knowledge crawler; refuse default demo credentials and skip demo seeding when `NODE_ENV=production` unless explicitly enabled; fail the response (or retry) when `store.flush()` fails; add an error monitor. (S)
3. **Move the demo out.** *(Done 2026-12-11: the panel was removed instead of moved.)* Demo routes/tables/seed into `demo/` with its own entry; production router has no demo paths; a new tenant has no demo data. Golden suite still green. (M)
4. **One policy function.** Extract `decide(user, action)` used by both runtimes; delete the duplicated checks one by one with tests unchanged. (M)
5. **One action pipeline.** Run API tools through `params.js`-style assembly + reference lookup + preview, with HTTP and MCP adapters; remove duplicated lookup/summary code. (M)
6. **Language.** Remove "English only"; reply in the user's language; Hinglish golden cases; multilingual handoff words. (S)
7. **Data layer.** Introduce the repo API backed by per-request SQL for one table group at a time (start with `chat_logs`, `tool_calls`, `messages`, `knowledge_chunks`, the largest), add RLS, keep the in-memory store for the rest until migrated. (L)
8. **Split `server.js` and `admin-api.js`** into routers with central admin-role checks. (M)
9. **Admin UI modules.** Extract screens from `admin.html` one at a time, starting with MCP servers. Add a browser smoke test. (L) (Done 2026-12-24 for all screens, in React; the browser smoke test is still open.)
10. **Maturity items.** Token usage per conversation, retention + deletion jobs, per-user rate limits, changelog, privacy docs. (M)
