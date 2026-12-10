# CLAUDE.md

## Product
- Multi-tenant SaaS: companies embed an AI chat widget in their own app.
- The copilot discovers the host's API (OpenAPI/Postman/code scan) and acts on records via generic tools, under the end user's own permissions.
- Includes an admin panel (onboarding wizard, knowledge base, training, inbox/handoff, analytics) and a bundled demo "Ad Panel" host app.
- Product plan, roadmap and rules: see docs/PRODUCT.md. Read it before planning any feature.

## Stack
- Node.js >=20, plain ESM (`"type": "module"`), `node:http` server, no framework, no bundler.
- Frontend: vanilla HTML/JS/CSS in `public/` (widget uses Shadow DOM).
- DB: Postgres (Neon) via `pg` ^8; tests use `@electric-sql/pglite` (in-memory Postgres).
- AI: Ollama locally (`qwen2.5:7b`); Groq in production (`openai/gpt-oss-120b`, OpenAI-compatible). All calls via `lib/ai/provider.js`.
- Auth: admin email/password + session cookie (`cp_admin`), Google OAuth; widget uses site key `X-Copilot-Key`; end users via a signed HS256 JWT (`window.CopilotSettings = { userToken }` → `X-Copilot-User-Token`, `lib/saas/identity-token.js`), else host's `/me` (unless enforced), legacy HMAC `X-Copilot-Identity`, else anonymous.
- Hosting: Vercel (one serverless function `api/index.js`, static `public/`, daily cron). Deps: `dotenv`, `pg`, `@vercel/functions`, `@modelcontextprotocol/client` (MCP SDK v2), `yaml` (YAML specs). Dev: `@electric-sql/pglite`, `@modelcontextprotocol/server` (mock MCP server for tests).

## Folder map
- `server.js` — `createApp()`: all HTTP routing (static, `/copilot/*`, `/admin/api/*`, demo API, `/auth/*`, `/cron/*`).
- `api/index.js` — Vercel entry; wraps `createApp()`. `vercel.json` — rewrites, headers, cron.
- `lib/ai/provider.js` — `chat()` / `embed()` for Ollama and Groq; `AIError`.
- `lib/copilot/discovery.js`, `parsers.js` — scan host project/spec → `.copilot/manifest.json`; `parseSpec()` gives a clean `SpecError` (422) for invalid specs; follows `$ref` chains, merges allOf/oneOf, skips deprecated endpoints.
- `lib/copilot/spec-import.js` — Postman / endpoint list → OpenAPI.
- `lib/copilot/agent.js` — chat runtime: system prompt, model loop, tool calls, confirmations.
- `lib/copilot/tools.js` — 7 generic tools + capability list per user.
- `lib/copilot/intent.js` — intent check: one JSON-only model call (any language) before tool calling → `{ is_action_request, best_capability_id, confidence }` over the user's capabilities + role-denied ones (API `ctx.apiDenied`, MCP `intentCandidates`); null on failure.
- `lib/copilot/mcp-runtime.js` — MCP tools in chat: per-message top-15 selection, permission check (enabled/role/plan), arg validation, confirm cards, untrusted results (8 KB cap), friendly errors, `toolCalls` audit.
- `lib/copilot/grounding.js` — write grounding: required business values must come from the user's messages (₹8,000 = 8000), a lookup result or a schema default, else asked for (English/Hinglish). Creates check required fields; `update_record`, `run_action` (action fields, required ones asked for) and MCP update/action tools check every value they send (references/record ids excluded).
- `lib/copilot/records.js` — resolves records from user words, value normalization, host HTTP client.
- `lib/copilot/permissions.js` — host user + permissions via `/me` or role map.
- `lib/copilot/audit.js` — per-tenant audit log.
- `lib/saas/admin-api.js` — all `/admin/api/*` routes (route string dispatch).
- `lib/saas/onboarding.js` — setup wizard steps (company → connect → mcp → discover → test → review → permissions → playground → live).
- `lib/saas/onboarding-timing.js` — setup milestones (`onboarding.milestones`, first time only: company, connection, source ready, first write approved, identity, playground, live, working), `timingFor` (`GET /admin/api/onboarding/timing`) and `timingReport` across companies (internal + demo left out).
- `lib/saas/mcp.js` — MCP connections per company: input validation, admin view, add/edit/remove; `connectionHealth` (24h error rate/latency from `toolCalls`), `pingConnection`, `toolDetail` + `tryTool` (admin debugger), `resyncDue` (cron); delegates server calls to `lib/mcp/service.js`.
- `lib/mcp/service.js` — `createMcpService(db)`: `testConnection`, `syncCapabilities`, `callTool`, `readResource`, `startOAuth`; `finishOAuth(store, query)`. Official SDK, connect per call, SSE fallback.
- `lib/mcp/` (others) — `errors.js` (typed `McpServiceError`), `oauth.js` (stored OAuth / client-credentials providers, CIMD), `catalog.js` (tool sync + diff, risk classification, capability normalization), `untrusted.js` (prompt-injection scan/strip for server text), `classify.js` (meta-tool roles from names/descriptions/schemas; style from roles via `styleOf`: flat = no executor, discovery = executor + (almost) only meta-tools, hybrid = executor + business tools; LLM once if unsure, never overrides sure roles; `CLASSIFY_VERSION`; `wrapCall` for the executor), `crawler.js` (generic discovery crawl: catalog → lister → schema, results parsed from structuredContent / JSON in text / markdown or plain lists (`resultData`), root listers (no required params) first, args filled only from earlier steps (id/key field preferred) or the admin's context values; schema examples / AI only as a last resort (`guessed` in the log, never for a param a listing tool provides); "not registered / not found" → the entry's other format, then other branches continue; each product/feature crawled, pagination, limits, step log with result shape), `grouping.js` (entity groups from tool names: shared prefix + verb dropped, plural merged, sub-entities join parents, leftovers "Other"; `verbRank`/`byVerb` = list, get, create, update first), `params.js` (business/reference/internal params; container objects (path_variables, query_params, body… = names made only of container words) are flattened and each inner field classified, `assemble` rebuilds the nesting + internal fills), `schema.js` (JSON Schema → model tool schema, arg validation), `connection-store.js` (encrypted row access), `guarded-fetch.js` (SSRF-safe fetch for the SDK), `secrets.js`, `redact.js`, `url-guard.js`.
- `lib/saas/training.js` — analyzer (`analyze()`), company profile, training questions, handoff rules.
- `lib/saas/plans.js` — company plans (`tenant.plan`, set via `store.setTenantPlan`); `planAllowsTool()`.
- `lib/saas/ai-actions.js` — AI Actions screen: per-capability enabled / requires confirmation / allowed roles (API rows in `aiActionSettings`, MCP on `mcpTools`), risk defaults, bulk ops, audit; `applyAiActions()` filters the runtime manifest per user.
- `lib/saas/mcp-learning.js` — MCP as analyzer source: unified capability list (openapi + mcp, MCP-preferred duplicates), resources → knowledge (type `mcp`), prompts → workflows, unsure-tool questions.
- `lib/saas/assistant.js` — onboarding helper: diagnose errors, checklist, retries.
- `lib/saas/knowledge.js` — knowledge sources (website/docs/file/qa), crawl, chunk, embed, search, sync scheduler.
- `lib/saas/inbox.js` — conversations, human handoff, SSE hub.
- `lib/saas/widget.js` — widget settings, page rules, widget secret (encrypted), legacy HMAC identity.
- `lib/saas/identity-token.js` — end-user JWTs: client tokens (company widget secret, ≤24h, optional `company_id`), test-page tokens (`issueTestToken`, key derived from the master key, 1h, `is_test`); role → permissions from the role map.
- `lib/saas/store.js` — in-memory tenant-scoped store API (`store.tenant(id)`).
- `lib/saas/pg-store.js` — Postgres persistence (load/pull/flush), `SQL_TABLES` map; `connectPg` sets connect/query timeouts and turns timeouts and dropped connections into `DbError` (503, `kind`: connect_timeout | query_timeout | connection_lost); idle-connection errors are logged, never crash the process.
- `lib/saas/migrations.js` — migration runner (advisory lock, `schema_migrations`).
- `lib/saas/db-guard.js` — production guard: migrations / demo seed refuse a `DATABASE_URL` matching `PRODUCTION_DATABASE_URL` (same host w/o `-pooler`, port, db) unless `ALLOW_PROD_MIGRATIONS=true`; used by `createApp`, `scripts/migrate.js`, `scripts/seed.js`.
- `lib/saas/*` (others) — auth, google-auth, secrets (encryption), rate-limit, domains, security-headers, mailer, password-reset, analytics, ai-settings, background.
- `lib/panel-api.js`, `lib/panel-models.js`, `lib/demo-seed.js`, `openapi.json` — demo host app (copilot never imports these).
- `migrations/NNN_name.sql` — DB schema.
- `public/copilot-widget.js` — embeddable widget. `public/admin.html` — admin panel. `index.html`/`demo.html`/`test.html`/`ui.*` — demo pages.
- `scripts/` — `discover.js`, `migrate.js`, `seed.js`, `e2e.js` (live model scenarios), `onboarding-times.js` (setup times; sets the tenant `internal` flag).
- `test/*.test.js` — `node:test` suites.
- `test-fixtures/openapi/` — spec fixtures (small, big = `generate-big.mjs`, complex, broken, swagger2); `test-fixtures/MANUAL_TEST_CHECKLIST.md`. Discovery skips `test-fixtures/`.
- `.copilot/` — generated manifest + audit log; `.copilot/data/` local key (gitignored).
- MCP client (outbound to company MCP servers): `lib/mcp/`. No MCP server exposed by this repo.

## Commands
- Install: `npm install`
- Dev: `npm start` (http://localhost:3000); Vercel-like: `vercel dev`
- Build: `npm run build` (discover + `node --check` on all files)
- Test: `npm test` (`node --test "test/**/*.test.js"`, Node from `.nvmrc`); live model: `npm run test:e2e`
- Golden suite: `npm run golden` (3 runs, real model, `.env.golden`); `-- --runs 1` for a quick check; `-- --validate` (schema only, no model); `npm run selftest` (golden checks/report + flat and discovery mocks, both layouts)
- Git hooks: `npm run hooks:install` once per clone (sets `core.hooksPath` to `.githooks/`); `pre-push` runs `npm test` + `npm run golden -- --validate`. Bypass only in an emergency with `git push --no-verify` (CI runs the same checks).
- CI: `.github/workflows/ci.yml` on every push and PR: `npm ci`, `npm test`, golden `--validate`, golden checks/report self-tests, flat mock + discovery mock (search, catalog) self-tests; any failure fails the build. No secrets, no model calls.
- Release: follow `RELEASE.md`.
- Lint: none configured (`npm run build` is the syntax check)
- Migrate / seed: `npm run migrate`, `npm run seed`
- Setup times: `npm run onboarding:times -- [--since <date>] [--json]`; `--set-internal <slug>` / `--unset-internal <slug>` (leave a company out of the report)
- Discover: `npm run discover -- --root <dir> --print`
- MCP crawl debug: `npm run mcp:crawl -- <connectionId> [--save] [--no-model]` (classify + crawl the real connection, print steps; dry run unless `--save`)
- Deploy: push to Vercel (build = `npm run build`); set env in Vercel project settings.

## Env variable names
- Core: `DATABASE_URL` (locally a Neon **dev branch**, never production), `PRODUCTION_DATABASE_URL` + `ALLOW_PROD_MIGRATIONS` (guard, see Rules), `COPILOT_ENCRYPTION_KEY`, `MCP_ENCRYPTION_KEY`, `PUBLIC_URL`, `PORT`, `TRUST_PROXY`, `CRON_SECRET`, `NODE_ENV`
- AI: `AI_PROVIDER` (the only switch: `ollama` default, or `groq`), `GROQ_API_KEY`, `GROQ_MODEL`, `OLLAMA_URL` (older name `OLLAMA_BASE_URL` still read), `OLLAMA_MODEL` (default `qwen2.5:7b`), `OLLAMA_API_KEY`, `EMBED_MODEL`, `AI_TIMEOUT_MS`. `.env` is loaded by `lib/load-env.js`, the first import of `server.js`; shell variables win and are warned about.
- Auth: `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`
- Mail: `SMTP_URL`, `SMTP_FROM`
- Demo: `SEED_DEMO`, `DEMO_KEY`, `DEMO_EMAIL`, `DEMO_PASSWORD`
- Host: `HOST_PROJECT_DIR`, `API_BASE_URL`, `DATA_DIR`, `ALLOW_LOCAL_MCP` (dev only: allow http://localhost MCP servers), `MCP_DEBUG` (1/0: masked MCP request log; on by default in dev)
- Tuning: `PG_POOL_MAX`, `PG_CONNECT_TIMEOUT_MS` (default 10000), `PG_QUERY_TIMEOUT_MS` (default 30000; server `statement_timeout` + client `query_timeout`, also applies to migrations), `SSE_MAX_MS`, `RL_*` (rate limits)

## Conventions
- camelCase functions/vars, UPPER_SNAKE constants, kebab-case filenames; named exports only.
- Each file starts with a 1–3 line comment saying what it does.
- Module errors: `class XError extends Error` with `.status` (e.g. `SetupError`, `KnowledgeError`); routes map them to `fail(status, message)`, rethrow anything else.
- Never leak internals: JSON `{ error }` to clients; detail only in dev.
- Admin routes: in `admin-api.js`, `if (route === "METHOD /path")` returning `ok(body)` / `fail(status, msg)`.
- Copilot/public routes: in `server.js` `createApp` handler via `req.method` + `url.pathname`.
- Data access: always `store.tenant(id)` → `db.get/all/insert/update/remove(table, where)`; no raw SQL in feature code.
- New table: add to `TABLES` (store.js), `SQL_TABLES` (pg-store.js) and a new `migrations/NNN_*.sql` (tenant_id in PK).
- Tests: `node:test` + `node:assert/strict`; `createApp({ pgClient: new PGlite(), model: fakeModel, dataDir: tmp })`, `app.listen(0, "127.0.0.1")` (every test server binds 127.0.0.1: a server on all interfaces can lose `127.0.0.1:<port>` to another process's bind on macOS, which made tests flaky), hit real HTTP with `fetch`. No live AI in unit tests.

## Key flows
- Onboarding: admin signs up → wizard in `onboarding.js` saves company, API connection, discovers manifest, runs read-only tests, review/permissions, playground, go-live (embed snippet + site key). Each step's first time and failure count are recorded for the setup-time report. Tenant `internal` is set only by a server script (and golden reset), never through an API.
- Analyzer: `training.analyze()` re-discovers API, crawls website/docs into knowledge, asks model for a company profile → admin confirms and answers training questions.
- Chat runtime: widget POST `/copilot/chat` → tenant from key → user from host `/me` → `agent.handleMessage` loops model ↔ tools (max 8 steps); writes pause for confirmation, then call host API and audit. Only the tool families the company has are sent: generic API tools need an API source (`ctx.apiSource` = manifest has entities), MCP tools a connection.
- Intent check (agent.js `intentFor`, signed-in users, `ctx.intentModel` = the real model; injected fake models opt in via `createApp({ intentModel })`): confidence ≥ 0.7 and the best capability is role-denied → "You don't have permission to <action>. Ask an admin…" before the model; an action request with no capability → can't-do + handoff. Word checks (`isActionRequest`, `deniedAction`) run only when the intent call fails. Provider `chat(messages, tools, { json: true })` = JSON mode.
- Permissions: server checks every tool call against user's permissions + training restrictions + AI Actions (disabled / role-limited actions removed from the manifest per user); never trusts the model.
- AI Actions defaults: read = on, no confirmation; write = off, confirm; destructive/unknown/flagged = off, confirmation locked. `action.confirm` drives the runtime: writes with `confirm: false` run at once (`autoRun`), reads with `confirm: true` pause (`pending.kind: "tool"`). Changes: `PATCH /admin/api/ai-actions`, `POST /admin/api/ai-actions/bulk`; each change → `auditLog` row `kind: "ai-action"` (from → to, who). Demo seed turns demo writes on. Anonymous users get no tools.
- End-user identity: client backend signs `{ user_id, email, name, role, exp }` with the widget secret (Settings → Widget identity: masked secret shown once on create/rotate, Node/PHP samples, "Verify my token" = `POST /admin/api/widget/identity/verify`). Rejected tokens → 401/403 with the reason, `identityFailPerIp` rate limit. Test page (`/test.html`): admin session → `GET/POST /admin/api/test-identity` → test token; requests with a test token and no site key resolve the company from the token (own origin only); channel `test`, conversations/chat logs `isTest`, excluded from analytics. `/demo` gets its token from `GET /demo-identity` (signed server-side for the panel user). No token = anonymous: knowledge answers + API read actions with AI Actions `allowAnonymous` (company service credentials); anything else → "Please sign in to <company> to do this."
- Handoff: upset user / asks for human / AI unsure / nothing can do it → `inbox.handoff` → admin inbox (SSE) + email. "Nothing can do it": signed-in users get a built-in `cannot_do` tool (agent.js), and a "not sure" reply to an action request (`isActionRequest`) with no tool tried counts too → honest "Sorry, I can't do that here…" + reason `ai_cannot_do` + `handoffSummary` (inbox side panel, email).
- MCP: wizard step "Connect MCP server" (optional) → `lib/saas/mcp.js` → `lib/mcp/service.js`. URL + auth config (incl. OAuth tokens) encrypted; UI sees host + ****; errors typed + redacted. Test syncs tools/resources/prompts into the DB (chat never calls tools/list); new read tools start on (AI Actions defaults); other new and all changed tools start `enabled=false`, `requiresConfirmation=true`. OAuth: `POST /admin/api/onboarding/mcp/:id/oauth` → vendor → `GET /auth/mcp/callback` (state-verified, no cookie); CIMD at `/mcp/client-metadata.json` when `PUBLIC_URL` is https. Only read-only calls are retried. The server URL is stored and fetched byte for byte (never rebuilt; `*`/masked values rejected or ignored). Protocol mode per connection (`auto`/`legacy`/`modern`): auto probes `server/discover`, any handshake failure → fresh client with the legacy `initialize`; the era that worked is saved (`protocolEra`) and used next time. Optional lists (resources/templates/prompts) answering -32601 count as empty. Last request (masked path, status) on the row → health view.
- MCP in chat: `server.js` builds `ctx.mcp` (createMcpRuntime) for signed-in users; agent adds `ctx.mcp.defs()` (aliases `server__tool`, unique even for shared names; `aliasMap`) per message; model 400/422 → `simplify()` schemas then drop MCP tools. Writes → `pending.kind: "mcp"`, run only with `confirm: true` (button); updates reply with what changed ("Phone updated to 9123456780 for Ravi Kumar", values from the result when it echoes them); a write that exists but the user's role may not run (action words + object match, `deniedAction`) → "You don't have permission to <action>. Ask an admin…" before the model; results reach the model as `{ tool_result: { notice, data, truncated } }`; every call → `toolCalls` row. API actions duplicated by an available MCP tool are hidden. Admin preview has no MCP tools.
- MCP tool resolution (any server, nothing vendor-specific): sync → `classify.js` decides style (executor = tool-name param + arguments object; lister/schema/catalog/context roles; unsure → model once, cached by tool-list hash; admin overrides/confirms via `PATCH /admin/api/onboarding/mcp/:id` `{ style (auto|flat|discovery|hybrid) | roles | confirmStyle | context }`; Edit form "Server style"; "Re-run discovery" = `POST .../mcp/:id/discover` (drops a non-admin classification, re-syncs). Connections saved by an older `CLASSIFY_VERSION` are cleaned up on the admin list/health views (`cleanupMetaTools`: meta-tools → internal, `needsResync`). Discovery/hybrid → `crawler.js` `crawlStages` (depth 6, 20 s/call; progress `GET .../mcp/:id/crawl`, steps on `conn.crawl`): stage 1 = products › features + tool counts (`conn.catalog.features`, with frames + listed names); a product listing >20 tools without features, or a feature >60, is split into entity groups (`grouping.js`; `parent` = the split frame, stage 2 seeds it once with an allow-list name → group); stage 2 = tools of `conn.selectedFeatures` only, ≤150 per feature (`conn.featureLimits[key]` raises it; `cut` when fewer were imported). ≤60 tools in all → imported whole; larger → `featuresPending` until the admin picks (`POST .../mcp/:id/features` `{ features, limits? }`, suggested starter set from common records + company profile). Admin list groups tools by `groupOf` (product › feature / "Server tools"), 25 per page, bulk per group `POST .../mcp/:id/tools/bulk` `{ group, action: approve_read | turn_off }` (flagged tools skipped). Registry = `mcpTools`: meta-tools `internal` (never approved, never sent), discovered tools `origin: discovered` + `via` (executor route) + product/group; partial crawl keeps old discovered rows. Inside the sync session: context tools (org/account/workspace/me, no required params; discovered ones via `isContextTool` in service.js, product-prefixed names too, e.g. `BooksDemo_list_organizations`; `looksLikeContext` also pulls them from unchosen features) called once → `conn.context` (+ admin `contextOverrides`); several values → `conn.contextChoices`, admin picks once (PATCH `context`), then `POST .../mcp/:id/recheck` re-runs the self-check (needs_attention names the exact missing path); admin view `fields` = business only, `lookups` = references, `params` per tool, self-check of reads (`check`: verified / needs_attention / skipped / not_run). Chat: model sees business fields + references by name only; runtime looks references up via a list/search capability (entity's own lister → the record the field's text names, e.g. "Contact id of the customer" → contacts → a lister whose description names it) (several → user picks by name, `session.mcpChoices`), fills internal from context/defaults/earlier results, validates (one retry via the model, then a plain message); `service.callTool` routes `via` tools through the executor. Source question ("X in <service> or X in <app>?") only for discovery/hybrid servers, skipped when the user names the service. Contract tests: `test/mcp-contract.test.js`.
- MCP learning: every sync scans tool/schema/resource/prompt text with `untrusted.js` (flagged → `suspicious`, stripped, off; enabling needs `acknowledgeWarning`). Risk: annotations → name/description → `unknown` (= destructive). Changed `schemaHash` → off + `reviewState: changed` + `lastSyncDiff` on the connection; admin approves via `PATCH /admin/api/onboarding/mcp/:id/tools/:toolId`. After the session, `onSync` reads ≤50 text resources (≤20 KB) into a knowledge source; `analyze()` re-syncs MCP and adds MCP tools/workflows + `tool:<id>` interview questions.

## Rules for working here
- Read only files needed for the task; use this map and `grep` first; never scan the whole project.
- Never read `node_modules`, `.next`, `dist`, `build`, `coverage`, lock files or migration history unless asked.
- Small, focused edits; never rewrite a whole file when a small edit works.
- Do not re-read a file you just edited.
- After a task: list files changed + one line each. No long explanations.
- Ask before adding any dependency.
- Every bug fixed gets a golden case or unit test first. Never edit a golden case to make it pass unless the spec changed. Before every release run: npm run golden (3 runs) — no release if any case is below 3/3 or any CRITICAL.
- Databases: work locally against a Neon dev branch (`DATABASE_URL` in `.env`); put the production URL in `PRODUCTION_DATABASE_URL` so the server, `npm run migrate` and `npm run seed` refuse it. Override only on purpose with `ALLOW_PROD_MIGRATIONS=true` (Vercel production: leave `PRODUCTION_DATABASE_URL` unset or set the override).
- `npm run build` / discovery rewrite `.copilot/manifest.json` only when its content changes (time/hash-only changes are not written).
- Update CLAUDE.md when structure or a key flow changes.
- MCP hardening (vendor-neutral): up to 2000 tools synced (paginated; extra → `toolsCapped`/`toolsSkipped`); tool embeddings built after sync (`embedTools`). Results: text + structuredContent shown; image/audio/blob/resource_link summarised, unknown blocks skipped. Missing required args → plain-language question (`needs_input`). A tool the server no longer has → `TOOL_GONE` + `needsResync`; `/cron/knowledge` re-syncs flagged or >20h-old servers. Sanitized server `instructions` go to the analyzer inside `<untrusted>`.
- Admin "MCP servers" page (`#/mcp-servers`): Health (`GET /admin/api/onboarding/mcp/health`; Re-sync = `/test`, Test = `/ping`, Reconnect = `/oauth`), Try a tool (`GET .../tools/:toolId`, `POST .../tools/:toolId/try`; reads run at once, others need `confirmHash`; logged as `channel: admin-try`), generic Setup guide.
