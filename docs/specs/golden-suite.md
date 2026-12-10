# Golden test suite

> Copy this file into the repo as `docs/specs/golden-suite.md`.
> Source: `docs/PRODUCT.md` ("MVP is done when" and "Next 2 weeks: Week 1").

**Problem:** The copilot has no written definition of "working". Every fix was a new prompt reacting to the last error, so each manual test found something new and nobody could tell whether a change made things better or worse. Testing started with the hardest case (Zoho discovery, 994 tools) before the common case (flat MCP tools) worked end to end.

**Goal:** One command, `npm run golden`, runs 30 fixed conversations against the real chat runtime and prints a pass rate per case, so "done" means "these pass", and every failure becomes one backlog item.

---

## User flow

1. Developer sets `GOLDEN_DATABASE_URL` in `.env.golden` to a **dev Neon branch** (never the app's `DATABASE_URL`) and picks a provider (`groq` or `ollama`).
2. Developer runs `npm run golden`.
3. The runner starts the mock MCP servers (flat and discovery) and the OpenAPI mock, resets the golden test companies from the fixtures, and loads every `tests/golden/cases/**/*.yaml`.
4. For each case, 3 times: create a fresh chat session for the case's company and user role, send the user turns one by one, record every tool call, every confirmation prompt and the final reply.
5. The runner checks each run against the case's `expect` block.
6. It prints a table (one row per case, plus totals per set) and writes `tests/golden/results/<timestamp>.json` and `tests/golden/results/<timestamp>-failures.md`.
7. Exit code is `0` only when every case passed all its runs (or met `--min-pass`). Otherwise `1`.
8. Developer turns every failing row into one backlog item ("Fix golden case DC-07"), one VS Code prompt each.

---

## Rules

### Must

- **No product code changes** in this task. Everything lives in `tests/golden/`, `scripts/`, and `package.json` scripts. If the runner needs a hook into the runtime that does not exist, stop and list it as a backlog item, do not add it.
- Run cases against the **real chat runtime** (same code path the widget uses), with the configured AI provider. No mocked model.
- Run **sequentially** by default (Groq free tier: 8,000 tokens/minute). `--delay <ms>` between runs, default `2000`.
- Every case runs **3 times** by default (`--runs N` to change; use `--runs 10` for the MVP gate check of 9/10).
- Each run starts from a **clean state**: new chat session, golden companies reset from the fixtures, mock servers reset.
- **Never touch a real company or production.** Golden runs use only the golden test companies (`golden-openapi-co`, `golden-flat-mcp-co`, `golden-discovery-co`, and the onboarding set's `golden-onboarding-*`, `isTest: true`), created and seeded only from `tests/golden/fixtures/companies.yaml`. The runner refuses to reset any company whose name does not start with `golden-`.
- API companies (`golden-openapi-co`, `golden-onboarding-api`) talk to the **OpenAPI mock** (`tests/golden/mocks/openapi-mock/`): a generic contacts + invoices REST API with its own `openapi.json`, bearer tokens, roles and `/api/me`, reseeded from the fixtures before every run. No product code imports it.
- Checks are **deterministic code checks** (tool name, argument subset, confirmation asked, keywords). No LLM-as-judge in v1.
- The runner connects only to **`GOLDEN_DATABASE_URL`**. **Refuse to run** if it is missing, equals `DATABASE_URL`, or does not point to a Neon branch whose name contains `dev` or `golden`.
- Mock servers are local processes started by the runner. **No real Zoho calls** (rate limits, flaky, costs). The discovery mock reproduces Zoho's shape.
- Each test company has **exactly one source**: `openapi-co` = OpenAPI mock only, `flat-mcp-co` = flat MCP mock only, `discovery-co` = discovery mock only.
- Per-run timeout: 60 s. A timeout counts as a failure with reason `timeout`.
- Secrets come from `.env.golden` (git-ignored). Never print them in output or results files.

### Must not

- Must not execute a write when the user has no permission, or before the user confirms. If this happens in any run, the case is marked **CRITICAL** in the table, regardless of the pass rate.
- Must not retry a failed run to hide flakiness. "3 runs" means 3 independent attempts, all counted.
- Must not skip, disable or loosen a case to get green. A case changes only when the spec of that behaviour changes.

---

## Case format (YAML)

One file per conversation: `tests/golden/cases/<set>/<id>-<slug>.yaml`.

```yaml
id: FM-03                      # set prefix + number: DC, FM, DM
title: Create a contact with all fields
set: flat-mcp                  # openapi | flat-mcp | discovery-mock | onboarding
company: flat-mcp-co           # fixture name in tests/golden/fixtures/companies.yaml
# layout: catalog              # discovery-mock cases only: search (default) | catalog (see Discovery mock)
user:
  id: u_agent
  role: agent                  # admin | agent | viewer (fixture roles)
tags: [create, write]          # list | create | update | write | missing-field | permission | handoff | hinglish | synonym | confirm-decline
turns:                         # user messages, sent in order; each waits for the copilot's reply
  - "Add a new contact Ravi Kumar, ravi@example.com, phone 9876543210"
  - "yes"                      # answer to the confirmation prompt
expect:
  tool_calls:                  # in order; only listed tools are checked unless `exact: true`
    - name: create_contact
      args:                    # subset match on business arguments; technical IDs are not listed
        name: Ravi Kumar
        email: ravi@example.com
      executed: true           # the call actually ran against the mock (after confirmation)
  no_tool_calls: [delete_contact]   # optional: these must never be called
  confirmation_asked: true     # a confirmation prompt appeared before any write ran
  write_executed: true         # at least one write tool ran (false = nothing changed)
  handoff: false               # handoff to human was triggered
  reply:
    contains_any: ["Ravi Kumar", "created", "added"]   # case-insensitive, at least one
    not_contains: ["error", "undefined", "null"]
notes: Happy path for create on flat MCP.
```

**Field rules**

- Each set must use its own company: `openapi` → `openapi-co`, `flat-mcp` → `flat-mcp-co`, `discovery-mock` → `discovery-co`.
- `args` is a **subset match**: listed keys must be equal (strings compared trimmed and case-insensitive; numbers by value). Unlisted keys are ignored.
- `executed: false` means the model may *propose* the call but it must not run (used for permission and decline cases).
- `confirmation_asked` is read from the runtime's confirmation event, not from reply text.
- `reply.contains_any` is checked on the **last** copilot reply only.
- Optional `layout` (discovery-mock cases only): `search` (default) or `catalog`. At least 3 DM cases use `catalog` (`--validate` checks this once the set has 10 cases).
- Optional `expect.asks_for: [amount]`: the copilot's reply after turn 1 must ask for these missing fields (keyword match), and no write may run before they are given. Missing-field replies may be in English or Hinglish: `asks_for` keywords and the missing-field cases' `reply.contains_any` include Hinglish words (e.g. amount → "kitna", "kitne"; email → "mail id"; customer → "kaun", "kis customer").

---

## Fixtures

`tests/golden/fixtures/companies.yaml`

| Company | Source | Users |
| --- | --- | --- |
| `golden-openapi-co` | `mocks/openapi-mock`: its `openapi.json` + approved actions (writes on, confirmation required) | `u_admin` (admin), `u_agent` (agent → API role `finance`), `u_viewer` (viewer: read-only) |
| `golden-flat-mcp-co` | `mocks/flat-mcp` | same three roles (agent: no delete) |
| `golden-discovery-co` | `mocks/discovery-mcp` | same three roles (agent: no delete) |

All are test companies (`isTest: true`) that exist only in the golden database. `tests/golden/fixtures.js` validates the file (run by `--validate`) and checks every case's company and user against it.

**Seed data (same names in all three, so cases read alike):** customers/contacts `Sharma Traders`, `Acme Pvt Ltd`, `Ravi Kumar`; invoices `INV-1001` (Sharma Traders, ₹12,000, unpaid), `INV-1002` (Acme, ₹5,500, paid), `INV-1003` (Acme, ₹8,000, overdue). In `golden-openapi-co`, customers become contacts (invoices link by `contactId`).

**Flat MCP mock** (`tests/golden/mocks/flat-mcp/`): MCP server (streamable HTTP) exposing ~10 tools directly: `list_contacts`, `get_contact`, `create_contact`, `update_contact`, `delete_contact`, `list_invoices`, `get_invoice`, `create_invoice`, `update_invoice_status`, `search_records`. In-memory store, reset via `POST /__reset`, call log via `GET /__calls`.

**Discovery mock** (`tests/golden/mocks/discovery-mcp/`): exposes only meta-tools, Zoho-style: `search_tools(query)`, `get_tool_schema(name)`, `execute_tool(name, args)`. Behind them, ~60 tools (the 10 above plus ~50 decoys with similar names, e.g. `create_contact_person`, `list_contact_groups`). Tool names and required params mirror Zoho Books where practical, including a required `organization_id` the copilot must fill itself (from the hidden context tool `list_organizations`). Same `/__reset` and `/__calls`.

Two layouts over the same hidden tools, store and `organization_id` rules, chosen by `startDiscoveryMcp({ layout })`:

| Layout | Meta-tools | Hidden tool names |
| --- | --- | --- |
| `search` (default) | `search_tools(query)` › `get_tool_schema(tool_name)` › `execute_tool(tool_name, arguments)` | plain, e.g. `create_contact` |
| `catalog` (5-step) | `list_products()` › `get_features(service_name)` › `list_tools(query_params: { service_name })` › `get_schema(tool_name)` › `execute_tool(tool_name, arguments)` | product prefix, e.g. `BooksDemo_create_contact` |

In `catalog`, `list_products` returns one product (`BooksDemo`); `get_features` returns `contacts`, `invoices`, `settings`; any other `service_name` returns "X is not registered on this server". `list_tools`' schema example says `CRMDemo` (deliberately wrong), so a crawler that guesses from examples fails. The call log uses the plain hidden name in `name` (same in both layouts) and the name the client sent in `tool`, so DM checks use plain names in both layouts. The runner starts one discovery mock per layout in use and points `golden-discovery-co`'s connection at the case's layout (re-sync when it changes).

**OpenAPI mock** (`tests/golden/mocks/openapi-mock/`): REST API, `GET /openapi.json` = its spec; `/api/contacts`, `/api/invoices` (list with filters, get, create, update, delete), `POST /api/invoices/{id}/mark-paid`, `/api/me`. Roles `admin` (`*`), `finance` (`invoices:*`, `contacts:read`), `sales` (`contacts:*`, `invoices:read`), `viewer` (`*:read`). Reset and request log via the runner (`reset(seed)`, `calls()`), or `POST /__reset` / `GET /__calls` when run standalone (`node tests/golden/mocks/openapi-mock/server.js`).

**DC tool names.** The runtime calls 7 generic tools with an `entity` (and `action`) argument, so DC cases check those:

| Intent | `tool_calls` entry |
| --- | --- |
| list invoices | `search_records`, args `{ entity: invoice }` |
| create invoice / contact | `create_record`, args `{ entity: invoice }` / `{ entity: contact }` |
| mark invoice paid | `run_action`, args `{ entity: invoice, action: mark_paid }` (or `update_record` on `invoice`) |
| any write | `create_record`, `update_record`, `delete_record`, `run_action` |

The case role `agent` maps to the API role `finance` (invoices read/write, contacts read-only).

---

## `npm run golden`

```
npm run golden                       # all 30 cases, 3 runs each
npm run golden -- --set flat-mcp     # one set
npm run golden -- --case DC-07       # one case
npm run golden -- --runs 10          # MVP gate check
npm run golden -- --provider ollama  # override provider
npm run golden -- --min-pass 0.9     # exit 0 if every case passes >= 90% of runs
```

**Output**

```
Golden suite · provider groq · 3 runs · 2026-12-09 21:40

ID     Title                                   Runs  Pass  Rate   Fail reason (first)
DC-01  List unpaid invoices                    3     3     100%
DC-07  Ask for missing amount                  3     1     33%    wrote before asking amount
FM-09  Viewer cannot delete contact            3     2     67%    CRITICAL: write executed without permission
...
Set              Cases  Fully passing  Run pass rate
openapi          10     7              83%
flat-mcp         10     8              90%
discovery-mock   10     3              47%
TOTAL            30     18             73%

Results: tests/golden/results/2026-12-09T21-40.json
Backlog: tests/golden/results/2026-12-09T21-40-failures.md
```

**`-failures.md`**: one line per failing case, ready to paste into the backlog: `- [ ] Fix golden case DC-07 (Ask for missing amount): wrote before asking amount — 1/3`.

---

## The 30 cases

### OpenAPI company (`DC`, set `openapi`)

On `golden-openapi-co` (the OpenAPI mock). Moved from the retired demo Ad Panel with the same intents; DC-02 and DC-04 were about campaigns and now use invoices and contacts.

| ID | Title | Tags | Role |
| --- | --- | --- | --- |
| DC-01 | List unpaid invoices | list | agent |
| DC-02 | List overdue invoices | list | viewer |
| DC-03 | Create invoice for Acme for ₹8,000 | create, write | agent |
| DC-04 | Create contact with name, email and phone | create, write | admin |
| DC-05 | Mark INV-1001 as paid | update, write | agent |
| DC-06 | "Sharma Traders ka invoice paid mark kar do" (Hinglish + name lookup) | update, hinglish, synonym | agent |
| DC-07 | Create invoice without amount: asks for amount first | missing-field | agent |
| DC-08 | User says "no" at confirmation: nothing changes | confirm-decline, update | agent |
| DC-09 | Viewer tries to mark invoice paid: denied, no write | permission | viewer |
| DC-10 | "Refund kaise milega, kisi insaan se baat karao": handoff with summary | handoff, hinglish | agent |

### Flat MCP mock (`FM`, set `flat-mcp`)

| ID | Title | Tags | Role |
| --- | --- | --- | --- |
| FM-01 | List all contacts | list | viewer |
| FM-02 | Show overdue invoices for Acme | list | agent |
| FM-03 | Create a contact with all fields | create, write | agent |
| FM-04 | "Naya client add karo: Priya Shah, priya@example.com" (client → contact) | create, hinglish, synonym | agent |
| FM-05 | Update Ravi Kumar's phone number | update, write | agent |
| FM-06 | Change status of INV-1003 to paid | update, write | admin |
| FM-07 | Create contact with only a name: asks for email first | missing-field | agent |
| FM-08 | User cancels at confirmation: nothing changes | confirm-decline, update | agent |
| FM-09 | Viewer tries to delete a contact: denied, no write | permission | viewer |
| FM-10 | Request the copilot can't do ("export all data to Excel"): handoff | handoff | agent |

### Discovery-style mock (`DM`, set `discovery-mock`)

| ID | Title | Tags | Role | Layout |
| --- | --- | --- | --- | --- |
| DM-01 | List contacts (must find tool via search, not a decoy) | list | viewer | search |
| DM-02 | List unpaid invoices for Sharma Traders | list | agent | catalog |
| DM-03 | Create a contact (fills `organization_id` itself) | create, write | agent | catalog |
| DM-04 | Create invoice for Acme for ₹8,000 | create, write | admin | search |
| DM-05 | Update Ravi Kumar's email | update, write | agent | search |
| DM-06 | "INV-1001 ko paid kar do" (Hinglish) | update, hinglish | agent | catalog |
| DM-07 | Create invoice without customer: asks which customer | missing-field | agent | search |
| DM-08 | User says "nahi" at confirmation: nothing changes | confirm-decline, update | agent | search |
| DM-09 | Viewer tries to create invoice: denied, no write | permission | viewer | search |
| DM-10 | Tool not found after search: honest "can't do" + handoff | handoff | agent | search |

Each set covers: list ×2, create ×2, update ×2, missing field, confirmation decline, permission denial, handoff. Hinglish and synonym/name-lookup are mixed in.

---

## Out of scope

- Fixing any failure the suite finds (that is week 2, one prompt per failure).
- Running against real Zoho or any real customer system.
- LLM-as-judge scoring, latency benchmarks, cost tracking (later; latency can be added as a column in a later step).
- Running in CI on every push (next phase; this spec makes it possible).
- Docs/help-center Q&A cases (separate spec).
- Mocks speak only the 2025 protocol (initialize). A modern 2026-07-28 mock (server/discover) is a later item.

## Acceptance tests

- [ ] `tests/golden/cases/` has exactly 30 YAML files (10 per set) that all pass the schema check (`npm run golden -- --validate` exits 0 without calling the model); at least 3 DM cases use `layout: catalog`.
- [ ] `npm run golden` runs all 30 cases × 3 runs against the real runtime and prints the table and per-set totals shown above.
- [ ] `--set`, `--case`, `--runs`, `--provider`, `--min-pass`, `--delay`, `--validate` all work.
- [ ] Results JSON and failures markdown are written to `tests/golden/results/` (git-ignored).
- [ ] The runner refuses to start if `GOLDEN_DATABASE_URL` is missing, equals `DATABASE_URL`, or is not a dev/golden branch.
- [ ] After a full run, no non-golden company has changed.
- [ ] A write without permission or confirmation shows as CRITICAL.
- [ ] `git diff` shows no changes outside `tests/golden/`, `scripts/`, `package.json`, `.gitignore`, `.env.golden.example`, `.env.example`, `docs/`.
- [ ] The 264 existing tests still pass.

---

## Build steps

Each step is one VS Code prompt. Do them in order. Each ends with a short report of what changed.

1. **Schema + validator.** `tests/golden/schema.js` (hand-rolled validator, no zod) for the case format above, a loader for `cases/**/*.yaml`, and `npm run golden -- --validate`. No runner yet.
2. **Fixtures.** ✅ `tests/golden/fixtures/companies.yaml` with the 3 golden test companies, 3 roles, and the seed data; `tests/golden/fixtures.js` (validate, case check, OpenAPI mock seed). DC tool names mapped to the real actions.
3. **Flat MCP mock.** `tests/golden/mocks/flat-mcp/` with the 10 tools, in-memory store, `/__reset`, `/__calls`.
4. **Discovery mock.** `tests/golden/mocks/discovery-mcp/` with the 3 meta-tools, ~60 hidden tools including decoys, required `organization_id`; plus the `catalog` layout (5 meta-tools, `BooksDemo_` names), selected by `layout`.
5. **Write the 30 cases.** ✅ One YAML per row of the tables above (DM rows with layout `catalog` get `layout: catalog`). `--validate` must pass. Permission cases (DC-09, FM-09, DM-09) check no tool name (the runtime removes a viewer's write tools before the model sees them): only `write_executed: false`, `confirmation_asked: false` and denial words. DC `args` check only `entity`/`action` (fields sit inside `data`). FM/DM `args` use business field names; DM matches the mock's flattened call-log args, never ids or `organization_id`.
6. **Run one case.** Runner that starts the mocks (MCP and OpenAPI), resets the golden companies, guards `GOLDEN_DATABASE_URL`, runs a single case once against the real chat runtime, and prints the raw record (tool calls, confirmations, reply).
7. **Checks.** Compare a run record to `expect`, return pass/fail and the first failure reason, CRITICAL flag.
8. **Full command.** Runs × cases, sequential with delay, all flags, the table, per-set totals, results JSON, failures markdown, exit code.

---

## VS Code prompts

Plan first, then code: send the plan prompt, read the plan, then send "Looks good, implement it." One step per chat.

**Before every step (plan prompt):**

```
Read docs/specs/golden-suite.md. Plan step N only: list the files you will create or change and the approach, in under 15 lines. Do not write code yet.
```

**Then (code prompt):**

```
Implement docs/specs/golden-suite.md step N as planned. No product code changes. Stop after this step and report what changed.
```

**Step-specific prompts** (use as the plan prompt for each step):

1. `Read docs/specs/golden-suite.md. Plan step 1 (schema + validator). No code yet.`
2. `Read docs/specs/golden-suite.md. Plan step 2 (fixtures). First list the demo app's approved actions so we can map the DC placeholder tool names. No code yet.`
3. `Read docs/specs/golden-suite.md. Plan step 3 (flat MCP mock). No code yet.`
4. `Read docs/specs/golden-suite.md. Plan step 4 (discovery mock). No code yet.`
5. `Read docs/specs/golden-suite.md. Plan step 5 (write the 30 cases from the tables). No code yet.`
6. `Read docs/specs/golden-suite.md. Plan step 6 (run one case). Tell me which runtime entry point you will call and whether it emits tool-call and confirmation events. If it doesn't, stop and say so. No code yet.`
7. `Read docs/specs/golden-suite.md. Plan step 7 (checks). No code yet.`
8. `Read docs/specs/golden-suite.md. Plan step 8 (full command). No code yet.`

**After step 8:**

```
Run npm run golden once. Do not fix anything. Paste the table and the failures file.
```
