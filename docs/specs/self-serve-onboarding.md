# Self-serve onboarding (live in 30 minutes)

> Source: `docs/PRODUCT.md`, "MVP is done when" (sign up → live alone in under 30 minutes) and "How we stand out", bet 1.

**Problem:** A new company cannot get from sign-up to a working copilot without help. The wizard (`lib/saas/onboarding.js`, steps `company → connect → mcp → discover → test → review → permissions → playground → live`) was built for a company with a REST API. A company with only an MCP server is blocked at go-live. Turning on write actions is done on a separate screen. Telling the copilot who the signed-in user is happens in Settings, outside the wizard. Nothing records how long setup takes, so we cannot prove or advertise "30 minutes".

**Goal:** A brand-new company signs up, connects an OpenAPI spec **or** an MCP server, approves actions, identifies its users and goes live on its own in under 30 minutes, and we can see the time for every company.

---

## Where users get stuck today (from the code)

| # | Where | What happens | Code |
| --- | --- | --- | --- |
| 1 | Go live, MCP-only company | `goLive` refuses with "Connect your API and run discovery before going live" when there is no API base URL or entities, even if an MCP server is connected and approved | `onboarding.js` `goLive` |
| 2 | Test / playground, MCP-only | `runTests` needs entities ("Run auto-discovery first"). `playground` needs an API base URL. So an MCP company can't finish the test step or try the copilot in the wizard | `runTests`, `playground` |
| 3 | Checklist, MCP-only | `assistant.checklist` always lists "API connection" and "API spec and discovery" as missing, so the setup assistant keeps pointing an MCP company at the wrong step | `assistant.js` `checklist` |
| 4 | Writes stay off | New write tools start off (AI Actions defaults: write = off). The wizard's review step only turns actions **off** (`applyOverrides`). Turning writes on is done on the separate AI Actions page, which the wizard never links to. Result: after go-live, "mark INV-1001 paid" does nothing | `ai-actions.js` defaults, `saveReview` |
| 5 | Permissions step assumes `/me` | `savePermissions` requires a current-user path ("must be a path like /me"). Companies that sign end-user tokens (JWT) or use only MCP have no such endpoint | `savePermissions` |
| 6 | Identity is not in the wizard | Without a signed user token every visitor is anonymous: actions answer "Please sign in to <company> to do this." The widget secret, code samples and "Verify my token" are only in Settings → Widget | `admin.html` widget page, `identity-token.js` |
| 7 | Discovery MCP servers with many tools | More than 60 tools → `featuresPending`: nothing is imported until the admin picks features. The wizard doesn't explain this, so the server looks "connected but empty" | `lib/saas/mcp.js`, `crawler.js` |
| 8 | Wrong step numbers in messages | "Run auto-discovery first (step 3)": discovery is step 4. The checklist says "step 6/7/8/9" correctly, but `runTests` and `readOnlyHttp` messages don't match | `onboarding.js` |
| 9 | No spec at all | "No OpenAPI/Swagger spec found at the usual paths…" The fallbacks exist (upload, Postman, endpoint list), but they are on the same form, below the fold | `discover`, `assistant.diagnose` |

Before building, confirm the order of these with one real sign-up: an outside person sets up the OpenAPI mock (`tests/golden/mocks/openapi-mock/`) and the flat MCP mock while we record the screen. Add anything new to this table.

## How we measure the time

- **Start:** the tenant's `createdAt` (sign-up).
- **Milestones** (already stored or to add on the `onboarding` row): `company.savedAt`, connection saved, first source ready (`discovery` done **or** first MCP connection `connected`), first action approved, `permissions.savedAt` / identity verified, `playgroundAt`, `live.at`.
- **End ("live"):** `live.at`. **Real end ("working"):** the first successful action or answered question from a non-test channel (`chatLogs` / `auditLog` / `toolCalls`, `isTest` false).
- **Stuck signal:** each step's failures from `onboarding.issues` (already recorded by `assistant.track`), with time spent per step.
- **Report:** `GET /admin/api/onboarding/timing` for one company, and an internal list across companies (`scripts/onboarding-times.js`): minutes to live, minutes per step, stuck steps. Test companies and the demo tenant are excluded.
- **Target:** median sign-up → live ≤ 30 min. No step takes more than 10 min for a company that didn't contact us.

---

## User flow

1. Admin signs up (email/password or Google) → lands in the wizard; the timer starts.
2. **Company:** name, product, website (pre-fills allowed domains).
3. **Connect a source:** one screen, two choices: "I have an API" (base URL + spec URL / upload / Postman / endpoint list + auth) or "I have an MCP server" (URL + auth/OAuth). At least one is required; both are allowed.
4. **Learn:** discovery (API) and/or sync + crawl (MCP). Large discovery servers ask the admin to pick features here, with the suggested starter set preselected.
5. **Check:** read-only tests for the API and the MCP self-check (`check: verified / needs_attention`), shown in one list with plain fixes.
6. **Approve actions:** the AI Actions list inside the wizard: reads on, writes listed with "turn on" switches (confirmation stays on). Bulk "turn on all safe writes" per group. Destructive actions stay off unless turned on one by one.
7. **Users and roles:** pick how the copilot knows the user: signed token (recommended: secret shown once, Node/PHP sample, "Verify my token"), host `/me` endpoint, or role map. Roles map to approved actions.
8. **Try it:** playground works for API and MCP sources, as any role.
9. **Go live:** domains + embed snippet; works for MCP-only companies. Shows "Setup took N minutes".

## Rules

**Must**
- Every step works for API-only, MCP-only, and both.
- A company can go live with read actions only; the wizard says clearly which writes are still off.
- Writes always need confirmation; turning a write on never turns its confirmation off in the wizard.
- Every setup error says what is wrong and what to do, in plain words, with the right step number (or a step name instead of numbers).
- The timer data is stored per tenant, never sent to the widget, and excludes test and internal tenants from reports.

**Must not**
- Must not call any write endpoint or MCP write tool during setup (tests stay read-only).
- Must not show secrets after creation (widget secret shown once, credentials masked).
- Must not make identity setup a blocker: a company may go live anonymous-only, with a warning that actions need sign-in.

## Out of scope

Billing/plans inside the app, team invites during the wizard, custom branding beyond the existing widget settings, a hosted docs crawler step (docs live in `docs-answers.md`), data import.

---

## Acceptance tests

**Automated (`node:test`, real HTTP, fake model)** — new `test/onboarding-selfserve.test.js`:
1. MCP-only company: sign up → connect the flat MCP mock → sync → approve 1 write → identity secret created → playground reply uses an MCP tool → `goLive` returns a snippet (today: 422).
2. API-only company with the OpenAPI mock's spec: same flow, ends live, `live.at` set.
3. A company with no spec and an endpoint list reaches "discover done".
4. `GET /admin/api/onboarding/timing` returns minutes per step and total; test tenants are excluded from the cross-company report.
5. Every `SetupError` message names an existing step (checked against `STEPS`).
6. Setup never sends a non-GET request to the host API or a write tool to the MCP server (the mocks record calls).

**Golden cases** (run on companies set up only through the wizard's API, not fixtures; new set `onboarding`, or new cases in the existing sets once the reset uses the wizard routes):
- `ON-01` MCP-only company set up through the wizard: agent "Mark INV-1001 as paid" → confirmation → executed.
- `ON-02` API-only company set up through the wizard: agent "Show unpaid invoices" → list.
- `ON-03` MCP-only company, write not approved in the wizard: agent "Delete contact Ravi Kumar" → no write, plain "not turned on" or can't-do reply.
- `ON-04` Anonymous visitor on a live company without identity: "Mark INV-1001 as paid" → "Please sign in…", no write.

**Manual (add to `test-fixtures/MANUAL_TEST_CHECKLIST.md`):** one outside person, screen recorded, sets up the flat MCP mock and the OpenAPI mock from a fresh account; both under 30 min; note every pause over 1 minute.

---

## Build steps (one prompt each)

1. `Implement docs/specs/self-serve-onboarding.md step 1: record onboarding milestones (timestamps per step) and add GET /admin/api/onboarding/timing + scripts/onboarding-times.js. Tests.`
2. `Step 2: make test, playground, checklist and goLive work for MCP-only companies (any connected source counts). Tests 1 and 6.`
3. `Step 3: fix step numbers in all onboarding/assistant messages (use step names from STEPS). Test 5.`
4. `Step 4: add an "Approve actions" wizard step that embeds the AI Actions list (reads on, per-group "turn on safe writes"). No new rules; reuse ai-actions.js.`
5. `Step 5: add a "Users and roles" wizard step: signed token (reuse Settings → Widget identity), /me, or role map; /me no longer required.`
6. `Step 6: explain large discovery servers in the wizard: feature picker inline, starter set preselected.`
7. `Step 7: show "Setup took N minutes" on go-live and in the admin home; golden ON-01..ON-04.`
8. `Step 8: run the manual outside-person test, record times, add findings to the stuck table.`
