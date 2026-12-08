# CLAUDE.md

## Product
- Multi-tenant SaaS: companies embed an AI chat widget in their own app.
- The copilot discovers the host's API (OpenAPI/Postman/code scan) and acts on records via generic tools, under the end user's own permissions.
- Includes an admin panel (onboarding wizard, knowledge base, training, inbox/handoff, analytics) and a bundled demo "Ad Panel" host app.

## Stack
- Node.js >=20, plain ESM (`"type": "module"`), `node:http` server, no framework, no bundler.
- Frontend: vanilla HTML/JS/CSS in `public/` (widget uses Shadow DOM).
- DB: Postgres (Neon) via `pg` ^8; tests use `@electric-sql/pglite` (in-memory Postgres).
- AI: Ollama locally (`qwen2.5:7b`); Groq in production (`openai/gpt-oss-120b`, OpenAI-compatible). All calls via `lib/ai/provider.js`.
- Auth: admin email/password + session cookie (`cp_admin`), Google OAuth; widget uses site key `X-Copilot-Key`; end users via host's `/me` + optional HMAC identity.
- Hosting: Vercel (one serverless function `api/index.js`, static `public/`, daily cron). Deps: `dotenv`, `pg`, `@vercel/functions`, `@modelcontextprotocol/client` (MCP SDK v2), `yaml` (YAML specs). Dev: `@electric-sql/pglite`, `@modelcontextprotocol/server` (mock MCP server for tests).

## Folder map
- `server.js` — `createApp()`: all HTTP routing (static, `/copilot/*`, `/admin/api/*`, demo API, `/auth/*`, `/cron/*`).
- `api/index.js` — Vercel entry; wraps `createApp()`. `vercel.json` — rewrites, headers, cron.
- `lib/ai/provider.js` — `chat()` / `embed()` for Ollama and Groq; `AIError`.
- `lib/copilot/discovery.js`, `parsers.js` — scan host project/spec → `.copilot/manifest.json`; `parseSpec()` gives a clean `SpecError` (422) for invalid specs; follows `$ref` chains, merges allOf/oneOf, skips deprecated endpoints.
- `lib/copilot/spec-import.js` — Postman / endpoint list → OpenAPI.
- `lib/copilot/agent.js` — chat runtime: system prompt, model loop, tool calls, confirmations.
- `lib/copilot/tools.js` — 7 generic tools + capability list per user.
- `lib/copilot/mcp-runtime.js` — MCP tools in chat: per-message top-15 selection, permission check (enabled/role/plan), arg validation, confirm cards, untrusted results (8 KB cap), friendly errors, `toolCalls` audit.
- `lib/copilot/records.js` — resolves records from user words, value normalization, host HTTP client.
- `lib/copilot/permissions.js` — host user + permissions via `/me` or role map.
- `lib/copilot/audit.js` — per-tenant audit log.
- `lib/saas/admin-api.js` — all `/admin/api/*` routes (route string dispatch).
- `lib/saas/onboarding.js` — setup wizard steps (company → connect → mcp → discover → test → review → permissions → playground → live).
- `lib/saas/mcp.js` — MCP connections per company: input validation, admin view, add/edit/remove; `connectionHealth` (24h error rate/latency from `toolCalls`), `pingConnection`, `toolDetail` + `tryTool` (admin debugger), `resyncDue` (cron); delegates server calls to `lib/mcp/service.js`.
- `lib/mcp/service.js` — `createMcpService(db)`: `testConnection`, `syncCapabilities`, `callTool`, `readResource`, `startOAuth`; `finishOAuth(store, query)`. Official SDK, connect per call, SSE fallback.
- `lib/mcp/` (others) — `errors.js` (typed `McpServiceError`), `oauth.js` (stored OAuth / client-credentials providers, CIMD), `catalog.js` (tool sync + diff, risk classification, capability normalization), `untrusted.js` (prompt-injection scan/strip for server text), `schema.js` (JSON Schema → model tool schema, arg validation), `connection-store.js` (encrypted row access), `guarded-fetch.js` (SSRF-safe fetch for the SDK), `secrets.js`, `redact.js`, `url-guard.js`.
- `lib/saas/training.js` — analyzer (`analyze()`), company profile, training questions, handoff rules.
- `lib/saas/plans.js` — company plans (`tenant.plan`, set via `store.setTenantPlan`); `planAllowsTool()`.
- `lib/saas/ai-actions.js` — AI Actions screen: per-capability enabled / requires confirmation / allowed roles (API rows in `aiActionSettings`, MCP on `mcpTools`), risk defaults, bulk ops, audit; `applyAiActions()` filters the runtime manifest per user.
- `lib/saas/mcp-learning.js` — MCP as analyzer source: unified capability list (openapi + mcp, MCP-preferred duplicates), resources → knowledge (type `mcp`), prompts → workflows, unsure-tool questions.
- `lib/saas/assistant.js` — onboarding helper: diagnose errors, checklist, retries.
- `lib/saas/knowledge.js` — knowledge sources (website/docs/file/qa), crawl, chunk, embed, search, sync scheduler.
- `lib/saas/inbox.js` — conversations, human handoff, SSE hub.
- `lib/saas/widget.js` — widget settings, page rules, identity verification.
- `lib/saas/store.js` — in-memory tenant-scoped store API (`store.tenant(id)`).
- `lib/saas/pg-store.js` — Postgres persistence (load/pull/flush), `SQL_TABLES` map.
- `lib/saas/migrations.js` — migration runner (advisory lock, `schema_migrations`).
- `lib/saas/*` (others) — auth, google-auth, secrets (encryption), rate-limit, domains, security-headers, mailer, password-reset, analytics, ai-settings, background.
- `lib/panel-api.js`, `lib/panel-models.js`, `lib/demo-seed.js`, `openapi.json` — demo host app (copilot never imports these).
- `migrations/NNN_name.sql` — DB schema.
- `public/copilot-widget.js` — embeddable widget. `public/admin.html` — admin panel. `index.html`/`demo.html`/`test.html`/`ui.*` — demo pages.
- `scripts/` — `discover.js`, `migrate.js`, `seed.js`, `e2e.js` (live model scenarios).
- `test/*.test.js` — `node:test` suites.
- `test-fixtures/openapi/` — spec fixtures (small, big = `generate-big.mjs`, complex, broken, swagger2); `test-fixtures/MANUAL_TEST_CHECKLIST.md`. Discovery skips `test-fixtures/`.
- `.copilot/` — generated manifest + audit log; `.copilot/data/` local key (gitignored).
- MCP client (outbound to company MCP servers): `lib/mcp/`. No MCP server exposed by this repo.

## Commands
- Install: `npm install`
- Dev: `npm start` (http://localhost:3000); Vercel-like: `vercel dev`
- Build: `npm run build` (discover + `node --check` on all files)
- Test: `npm test`; live model: `npm run test:e2e`
- Lint: none configured (`npm run build` is the syntax check)
- Migrate / seed: `npm run migrate`, `npm run seed`
- Discover: `npm run discover -- --root <dir> --print`
- Deploy: push to Vercel (build = `npm run build`); set env in Vercel project settings.

## Env variable names
- Core: `DATABASE_URL`, `COPILOT_ENCRYPTION_KEY`, `MCP_ENCRYPTION_KEY`, `PUBLIC_URL`, `PORT`, `TRUST_PROXY`, `CRON_SECRET`, `NODE_ENV`
- AI: `AI_PROVIDER`, `GROQ_API_KEY`, `GROQ_MODEL`, `OLLAMA_BASE_URL`, `OLLAMA_MODEL`, `OLLAMA_API_KEY`, `EMBED_MODEL`, `AI_TIMEOUT_MS`
- Auth: `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`
- Mail: `SMTP_URL`, `SMTP_FROM`
- Demo: `SEED_DEMO`, `DEMO_KEY`, `DEMO_EMAIL`, `DEMO_PASSWORD`
- Host: `HOST_PROJECT_DIR`, `API_BASE_URL`, `DATA_DIR`, `ALLOW_LOCAL_MCP` (dev only: allow http://localhost MCP servers)
- Tuning: `PG_POOL_MAX`, `SSE_MAX_MS`, `RL_*` (rate limits)

## Conventions
- camelCase functions/vars, UPPER_SNAKE constants, kebab-case filenames; named exports only.
- Each file starts with a 1–3 line comment saying what it does.
- Module errors: `class XError extends Error` with `.status` (e.g. `SetupError`, `KnowledgeError`); routes map them to `fail(status, message)`, rethrow anything else.
- Never leak internals: JSON `{ error }` to clients; detail only in dev.
- Admin routes: in `admin-api.js`, `if (route === "METHOD /path")` returning `ok(body)` / `fail(status, msg)`.
- Copilot/public routes: in `server.js` `createApp` handler via `req.method` + `url.pathname`.
- Data access: always `store.tenant(id)` → `db.get/all/insert/update/remove(table, where)`; no raw SQL in feature code.
- New table: add to `TABLES` (store.js), `SQL_TABLES` (pg-store.js) and a new `migrations/NNN_*.sql` (tenant_id in PK).
- Tests: `node:test` + `node:assert/strict`; `createApp({ pgClient: new PGlite(), model: fakeModel, dataDir: tmp })`, `listen(0)`, hit real HTTP with `fetch`. No live AI in unit tests.

## Key flows
- Onboarding: admin signs up → wizard in `onboarding.js` saves company, API connection, discovers manifest, runs read-only tests, review/permissions, playground, go-live (embed snippet + site key).
- Analyzer: `training.analyze()` re-discovers API, crawls website/docs into knowledge, asks model for a company profile → admin confirms and answers training questions.
- Chat runtime: widget POST `/copilot/chat` → tenant from key → user from host `/me` → `agent.handleMessage` loops model ↔ tools (max 8 steps); writes pause for confirmation, then call host API and audit.
- Permissions: server checks every tool call against user's permissions + training restrictions + AI Actions (disabled / role-limited actions removed from the manifest per user); never trusts the model.
- AI Actions defaults: read = on, no confirmation; write = off, confirm; destructive/unknown/flagged = off, confirmation locked. `action.confirm` drives the runtime: writes with `confirm: false` run at once (`autoRun`), reads with `confirm: true` pause (`pending.kind: "tool"`). Changes: `PATCH /admin/api/ai-actions`, `POST /admin/api/ai-actions/bulk`; each change → `auditLog` row `kind: "ai-action"` (from → to, who). Demo seed turns demo writes on. Anonymous users get no tools.
- Handoff: upset user / asks for human / AI unsure → `inbox.handoff` → admin inbox (SSE) + email.
- MCP: wizard step "Connect MCP server" (optional) → `lib/saas/mcp.js` → `lib/mcp/service.js`. URL + auth config (incl. OAuth tokens) encrypted; UI sees host + ****; errors typed + redacted. Test syncs tools/resources/prompts into the DB (chat never calls tools/list); new read tools start on (AI Actions defaults); other new and all changed tools start `enabled=false`, `requiresConfirmation=true`. OAuth: `POST /admin/api/onboarding/mcp/:id/oauth` → vendor → `GET /auth/mcp/callback` (state-verified, no cookie); CIMD at `/mcp/client-metadata.json` when `PUBLIC_URL` is https. Only read-only calls are retried.
- MCP in chat: `server.js` builds `ctx.mcp` (createMcpRuntime) for signed-in users; agent adds `ctx.mcp.defs()` (aliases `server__tool`, unique even for shared names; `aliasMap`) per message; model 400/422 → `simplify()` schemas then drop MCP tools. Writes → `pending.kind: "mcp"`, run only with `confirm: true` (button); results reach the model as `{ tool_result: { notice, data, truncated } }`; every call → `toolCalls` row. API actions duplicated by an available MCP tool are hidden. Admin preview has no MCP tools.
- MCP learning: every sync scans tool/schema/resource/prompt text with `untrusted.js` (flagged → `suspicious`, stripped, off; enabling needs `acknowledgeWarning`). Risk: annotations → name/description → `unknown` (= destructive). Changed `schemaHash` → off + `reviewState: changed` + `lastSyncDiff` on the connection; admin approves via `PATCH /admin/api/onboarding/mcp/:id/tools/:toolId`. After the session, `onSync` reads ≤50 text resources (≤20 KB) into a knowledge source; `analyze()` re-syncs MCP and adds MCP tools/workflows + `tool:<id>` interview questions.

## Rules for working here
- Read only files needed for the task; use this map and `grep` first; never scan the whole project.
- Never read `node_modules`, `.next`, `dist`, `build`, `coverage`, lock files or migration history unless asked.
- Small, focused edits; never rewrite a whole file when a small edit works.
- Do not re-read a file you just edited.
- After a task: list files changed + one line each. No long explanations.
- Ask before adding any dependency.
- Update CLAUDE.md when structure or a key flow changes.
- MCP hardening (vendor-neutral): up to 2000 tools synced (paginated; extra → `toolsCapped`/`toolsSkipped`); tool embeddings built after sync (`embedTools`). Results: text + structuredContent shown; image/audio/blob/resource_link summarised, unknown blocks skipped. Missing required args → plain-language question (`needs_input`). A tool the server no longer has → `TOOL_GONE` + `needsResync`; `/cron/knowledge` re-syncs flagged or >20h-old servers. Sanitized server `instructions` go to the analyzer inside `<untrusted>`.
- Admin "MCP servers" page (`#/mcp-servers`): Health (`GET /admin/api/onboarding/mcp/health`; Re-sync = `/test`, Test = `/ping`, Reconnect = `/oauth`), Try a tool (`GET .../tools/:toolId`, `POST .../tools/:toolId/try`; reads run at once, others need `confirmHash`; logged as `channel: admin-try`), generic Setup guide.
