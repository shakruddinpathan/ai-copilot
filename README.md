# AI Copilot: A Chat Assistant for Any SaaS Panel

This project is **free** and runs entirely on your laptop:
- **Ollama** with the **Qwen 2.5 (7b)** model
- **Node.js** (no npm packages to install)

Companies sign up at `/admin`, connect their own API (an OpenAPI spec, Postman collection or endpoint list) or an MCP server, and embed the chat widget in their app. Users then ask in plain words ("Mark INV-1001 as paid") and the copilot does it with their own permissions, after they confirm.

**Key idea:** the AI's tools are not hardcoded. The copilot reads the company's API description or MCP tool list and works out what it can do on its own. The public demo (`/demo`) is exactly that: connect your MCP server or upload your OpenAPI spec.

---

## Getting Started

**Requirements:** Node.js 18 or later, and Ollama installed.

```bash
# 1. Download the model (one time, about 5 GB)
ollama pull qwen2.5:7b

# 2. Go to the project folder
cd ai-copilot

# 3. Step 1: talk to the AI directly from Node
node step1-chat.mjs

# 4. Build the pages, then run the full copilot
npm run build
node server.js
```

Then open **http://localhost:3000/demo** in your browser and connect an MCP server or upload an OpenAPI spec (see "Trying It Locally" below). The setup wizard ends in a playground where you can chat with your own API.

---

## Files

| File | Purpose |
|---|---|
| `lib/copilot/discovery.js` + `parsers.js` | Builds the capability manifest from an OpenAPI spec, or by scanning a host project (routes, NestJS controllers, Mongoose/Sequelize/Prisma models, zod/Joi/yup schemas, enums, role maps) |
| `lib/copilot/tools.js` | The 7 generic tools: `get_capabilities`, `search_records`, `get_record`, `create_record`, `update_record`, `delete_record`, `run_action` |
| `lib/copilot/records.js` | Finds the exact record from the user's words ("1001", "Acme Pvt Ltd", "latest unpaid") and maps words to valid values ("settled" → `paid`) |
| `lib/copilot/permissions.js` | Reads the user's permissions through the host's own auth (`/me` endpoint or role map) and checks every action |
| `lib/copilot/agent.js` | Model loop, confirmations, multi-step requests |
| `lib/copilot/audit.js` | Logs every action to `.copilot/audit.log` |
| `server.js` | Landing, demo and admin pages, the admin API and the copilot endpoints under `/copilot/*` |
| `tests/golden/mocks/openapi-mock/` | Test-only contacts + invoices REST API with its own `openapi.json` (golden suite, unit tests, `npm run test:e2e`). Run it alone with `node tests/golden/mocks/openapi-mock/server.js` |
| `scripts/discover.js`, `scripts/e2e.js`, `test/` | Code-scan CLI, live-model scenarios, unit/integration tests |

---

## How It Works

1. **Discovery** (setup wizard → Auto-discovery): the company's spec is read and a manifest lists every entity, its fields (type, required, enum values, read-only), relations, actions (CRUD + custom actions such as `mark_paid`) and the permission each action needs. MCP servers are synced the same way (tools, risk, schemas).
2. **Per request**: the user's credentials are forwarded to the host's `/me` endpoint to get their permissions. The AI only sees what this user is allowed to do.
3. **Tools**: the AI calls generic tools with the user's own words. The server resolves the record, normalizes values, asks one short question if anything is ambiguous or missing, and checks permissions (never trusting the AI).
4. **Confirmation**: every create/update/delete/action is shown as a summary first; deletes need "confirm delete". Confirmed actions go through the host API (which validates again) and are audited.

---

## Trying It Locally

1. `npm run build`, then `npm start`, open http://localhost:3000/demo and pick "Upload an OpenAPI spec" (or "Connect an MCP server").
2. No API of your own at hand? Start the test API in another terminal: `node tests/golden/mocks/openapi-mock/server.js` (port 4103). In the wizard use base URL `http://127.0.0.1:4103`, bearer token `admin-token`, and upload `tests/golden/mocks/openapi-mock/openapi.json`.

To see what code-scan discovery finds in a project without a spec: `npm run discover -- --root ../their-saas --print`.

---

## Commands and Settings

| Command | Purpose |
|---|---|
| `npm start` | Run the app at http://localhost:3000 (`/demo`, `/admin`) |
| `npm run discover` | Scan a project folder and print its manifest (`-- --root <dir> --print`) |
| `npm run build` | Syntax check + frontend build (run it once before `npm start`) |
| `npm test` | Deterministic tests (no model needed) |
| `npm run test:e2e` | Live scenarios with the configured model (`AI_PROVIDER`) |

| Env variable | Default | Purpose |
|---|---|---|
| `AI_PROVIDER` | `ollama` (`groq` if `GROQ_API_KEY` is set) | `ollama` or `groq`; all calls go through `lib/ai/provider.js` |
| `OLLAMA_BASE_URL` | `http://localhost:11434` | Where Ollama is running (old name `OLLAMA_URL` still works) |
| `OLLAMA_MODEL` | `qwen2.5:7b` | Ollama model (old name `MODEL` still works) |
| `GROQ_API_KEY` | – | Groq key (server-side only) |
| `GROQ_MODEL` | `llama-3.3-70b-versatile` | Groq model |
| `PORT` | `3000` | Server port |
| `HOST_PROJECT_DIR` | current folder | Default `--root` for `npm run discover` |
| `DATA_DIR` | `.copilot/data` | Local development only: holds `master.key` when `COPILOT_ENCRYPTION_KEY` is not set. All app data is in Postgres. |

**Multi-tenant:** companies sign up at **/admin**. Each tenant's widget sends its key as `X-Copilot-Key`; every `/copilot/*` and `/admin/api/*` request is resolved to one tenant, and data is only read through `store.tenant(id)`.

## Troubleshooting

- **"The AI assistant is unavailable right now"** (server log says "is Ollama running?"): open the Ollama app or run `ollama serve` in a terminal.
- **"model not found"**: run `ollama pull qwen2.5:7b`.
- **The AI chats but doesn't run tools**: be explicit, e.g. "Create an invoice for Acme Pvt Ltd for ₹8,000". Small models sometimes miss; you can also try `llama3.1:8b`.
- **Replies are slow**: the 7b model can take 10–30 seconds on a CPU. For faster replies, run `OLLAMA_MODEL=qwen2.5:3b node server.js`, or use Groq: `AI_PROVIDER=groq GROQ_API_KEY=... node server.js`.

## Deploy to Vercel

- `api/index.js` runs the same app as `server.js` as one serverless function; `vercel.json` routes `/copilot/*`, `/admin/api/*`, `/auth/*` and cron to it and serves `public/` as static files.
- Storage: all data is in Postgres (`DATABASE_URL`, e.g. Neon), one table per entity with `tenant_id` (see `migrations/`). Run `npm run migrate` once per database; the app also applies pending migrations on startup.
- Environment variables: see `.env.example`.
- `COPILOT_ENCRYPTION_KEY` must be the same everywhere that uses the same database (locally and on Vercel), or stored credentials cannot be decrypted.
- Local check: `vercel dev` (reads `.env`).
