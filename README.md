# AI Copilot: A Chat Assistant for Any SaaS Panel

This project is **free** and runs entirely on your laptop:
- **Ollama** with the **Qwen 2.5 (7b)** model
- **Node.js** (no npm packages to install)

It includes a demo ad panel (advertisers, publishers, campaigns, invoices) with a chat panel on the right. Type "Create a campaign named Diwali Sale for Acme Shoes" and the AI creates the campaign for you.

**Key idea:** the AI's tools are not hardcoded. The AI reads the panel's API file (`openapi.json`) and works out what it can do on its own. Point it at another company's API file and it will work with that API instead.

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

# 4. Run the full copilot
node server.js
```

Then open **http://localhost:3000** in your browser.

Try the example commands in the chat panel or type your own. The tables on the left update immediately, and the chat shows each tool the AI ran.

---

## Files

| File | Purpose |
|---|---|
| `lib/copilot/discovery.js` + `parsers.js` | Scans the host project (routes, NestJS controllers, OpenAPI, Mongoose/Sequelize/Prisma models, zod/Joi/yup schemas, enums, role maps) and writes `.copilot/manifest.json` |
| `lib/copilot/tools.js` | The 7 generic tools: `get_capabilities`, `search_records`, `get_record`, `create_record`, `update_record`, `delete_record`, `run_action` |
| `lib/copilot/records.js` | Finds the exact record from the user's words ("1023", "Summer Sale", "latest unpaid") and maps words to valid values ("settled" → `paid`) |
| `lib/copilot/permissions.js` | Reads the user's permissions through the host's own auth (`/me` endpoint or role map) and checks every action |
| `lib/copilot/agent.js` | Model loop, confirmations, multi-step requests |
| `lib/copilot/audit.js` | Logs every action to `.copilot/audit.log` |
| `lib/panel-api.js`, `lib/panel-models.js`, `openapi.json` | The demo host SaaS (its own auth, roles and validation). The copilot never imports these |
| `server.js` | Demo app + copilot endpoints under `/copilot/*` |
| `scripts/discover.js`, `scripts/e2e.js`, `test/` | Manifest CLI, live-model scenarios, unit/integration tests |

---

## How It Works

1. **Discovery** (on startup, or `npm run discover`): the project is scanned and a manifest lists every entity, its fields (type, required, enum values, read-only), relations, actions (CRUD + custom actions such as `mark_paid`) and the permission each action needs. The manifest is rebuilt only when project files change.
2. **Per request**: the user's credentials are forwarded to the host's `/me` endpoint to get their permissions. The AI only sees what this user is allowed to do.
3. **Tools**: the AI calls generic tools with the user's own words. The server resolves the record, normalizes values, asks one short question if anything is ambiguous or missing, and checks permissions (never trusting the AI).
4. **Confirmation**: every create/update/delete/action is shown as a summary first; deletes need "confirm delete". Confirmed actions go through the host API (which validates again) and are audited.

---

## Using It with Another SaaS

```bash
HOST_PROJECT_DIR=../their-saas  API_BASE_URL=https://api.their-saas.com  npm start
```

Run `npm run discover -- --root ../their-saas --print` to see what was detected.

---

## Commands and Settings

| Command | Purpose |
|---|---|
| `npm start` | Run the demo + copilot at http://localhost:3000 (switch users in the top bar) |
| `npm run discover` | Regenerate the manifest |
| `npm run build` | Discover + syntax check |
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
| `HOST_PROJECT_DIR` | this folder | Project to discover |
| `API_BASE_URL` | this server | Host API that confirmed actions are sent to |
| `DATA_DIR` | `.copilot/data` | Local development only: holds `master.key` when `COPILOT_ENCRYPTION_KEY` is not set. All app data is in Postgres. |
| `SEED_DEMO` | on | Set to `0` to skip the demo tenant (login `demo@example.com` / `demo-password`, widget key `pk_demo_local`) |
| `DEMO_KEY`, `DEMO_EMAIL`, `DEMO_PASSWORD` | see above | Override the demo tenant's credentials |

**Multi-tenant:** companies sign up at **/admin**. Each tenant's widget sends its key as `X-Copilot-Key`; every `/copilot/*` and `/admin/api/*` request is resolved to one tenant, and data is only read through `store.tenant(id)`.

## Troubleshooting

- **"The AI assistant is unavailable right now"** (server log says "is Ollama running?"): open the Ollama app or run `ollama serve` in a terminal.
- **"model not found"**: run `ollama pull qwen2.5:7b`.
- **The AI chats but doesn't run tools**: be explicit, e.g. "Create a campaign named X for advertiser Y". Small models sometimes miss; you can also try `llama3.1:8b`.
- **Replies are slow**: the 7b model can take 10–30 seconds on a CPU. For faster replies, run `OLLAMA_MODEL=qwen2.5:3b node server.js`, or use Groq: `AI_PROVIDER=groq GROQ_API_KEY=... node server.js`.

## Deploy to Vercel

- `api/index.js` runs the same app as `server.js` as one serverless function; `vercel.json` routes `/copilot/*`, `/admin/api/*`, the demo API and cron to it and serves `public/` as static files.
- Storage: all data is in Postgres (`DATABASE_URL`, e.g. Neon), one table per entity with `tenant_id` (see `migrations/`). Run `npm run migrate` and `npm run seed` once per database; the app also applies pending migrations on startup.
- Environment variables: see `.env.example`.
- `COPILOT_ENCRYPTION_KEY` must be the same everywhere that uses the same database (locally and on Vercel), or stored credentials cannot be decrypted.
- Local check: `vercel dev` (reads `.env`).
