# Manual test checklist: analyzer and MCP support

Run these before a release, or after changing discovery, the analyzer or the MCP integration.
Record Pass or Fail and a note for each case. Attach a screenshot when a case fails.

**Tester:** ____________ **Date:** ____________ **Build / commit:** ____________ **Environment:** local / preview / production

## Before you start

1. Run `npm install`, then `npm start`. The app runs at http://localhost:3000.
2. Sign up for a **new** company at http://localhost:3000/admin, so earlier data doesn't affect the results.
3. To use local mock MCP servers, start the app with `ALLOW_LOCAL_MCP=true npm start`. Never set this in production.
4. Spec fixtures are in `test-fixtures/openapi/`. Upload them in **Setup → Connect your API → Upload spec**.
5. Mock MCP server: `MODE=<small|big|complex> AUTH=<none|path|bearer|header> node test-fixtures/mcp/mock-server.js`.
   It prints the URL to paste into **Setup → Connect MCP server**.
   *(Status: the mock server isn't built yet, so the MCP cases below can't be run until it is.)*

Result column: write **Pass** or **Fail**, and add a short note for any Fail.

---

## A. OpenAPI specs (analyzer)

| # | Case | Setup | Steps | Expected result | Result |
|---|------|-------|-------|-----------------|--------|
| A1 | Small spec | New company. Base URL `https://api.example.test`, auth None. | 1. Upload `small.yaml`. 2. Click **Run discovery**. | Discovery finds **1 entity (Invoice)** and **5 actions** (list, read, create, update, delete). Invoice fields include `status` with values draft/sent/paid/void. `customer` and `amount` are marked required. | |
| A2 | Big spec | Same as A1. | 1. Upload `big.yaml`. 2. Run discovery. 3. Open **AI Actions**. | **25 entities**, **150 actions**. In AI Actions, the read actions (list, read) are **on**. Create, update, delete and archive are **off** and ask for confirmation. Search and the module filter work. The page stays responsive. | |
| A3 | Complex spec | Same as A1. | 1. Upload `complex.yaml`. 2. Run discovery. 3. Open the Order entity. | Discovery finishes with no error. **Order** has list, read, create, update, delete, refund and attachments. Order fields include inherited ones (`createdBy`), nested ones (`total`, `shipTo`), an array (`items`) and the union field (`payment`). The deprecated `/legacy-orders` endpoints are **not** listed. The circular `LineItem.bundle` doesn't hang the page. | |
| A4 | Swagger 2.0 | Same as A1. | 1. Upload `swagger2.json`. 2. Run discovery. | **Ticket** has list, read, create, update, delete and close. **Agent** has list. Ticket `priority` shows low/normal/high/urgent. | |
| A5 | Broken spec | Same as A1. | 1. Upload `broken.yaml`. 2. Run discovery. | A clear error such as “The spec isn't valid YAML (line N): …”. No stack trace and no “Internal error”. The previous discovery (if any) is kept. | |
| A6 | Not a spec | Same as A1. | Upload any ordinary JSON file, e.g. `package.json`. Run discovery. | Error: “This doesn't look like an OpenAPI or Swagger spec …”. | |
| A7 | Analyzer after spec | A1 or A2 done. | **Training → Run analyzer**. | The profile draft lists the API's entities and actions. The scan summary shows the API source. Nothing is invented (no prices or policies the spec doesn't contain). | |

## B. Mock MCP server: 3 modes

| # | Case | Setup | Steps | Expected result | Result |
|---|------|-------|-------|-----------------|--------|
| B1 | Small mode | `MODE=small AUTH=none`. | 1. Setup → Connect MCP server → paste URL, auth **None**. 2. **Test**. | Status **Connected**. **4 tools**. `list_invoices` and `get_invoice` are read and **on**. `create_invoice` and `mark_invoice_paid` are write, **off**, and ask for confirmation. | |
| B2 | Small mode in chat | B1 done. Turn on `mark_invoice_paid` in AI Actions. | In the widget, signed in: “Show my invoices”. | The answer lists invoices from the mock's data. The reply doesn't claim anything the result doesn't show. | |
| B3 | Big mode | `MODE=big`. | 1. Connect and Test. 2. **MCP servers → Connection health**. | **About 200 tools** synced; all pages of `tools/list` were read. The health card shows the tool count, protocol, transport and sign-in status. A chat message about one module only sends tools for that module (check with debug mode). | |
| B4 | Complex mode: risks and flags | `MODE=complex`. | 1. Connect and Test. 2. Open the MCP card and AI Actions. | The destructive delete tool is **off** and confirmation is locked. The vague tool with no annotations is **Unknown** risk and **off**. The tool with an injection in its description is **flagged** with a warning, and its text is stripped. Resources, the resource template and the prompt are listed. Read resources appear under Knowledge (type MCP). | |
| B5 | Complex mode: results | B4 done; read tools on. | In **MCP servers → Try a tool**: run the huge-result tool, the image/resource_link tool, the Hindi data tool and the injected-result tool. | Huge result: the model view says it was truncated to 8 KB. Image: summarised, no base64 in the model view. Link: shown as a link line. Hindi text is shown correctly. Injected result: the instruction-like part is removed and a “removed” note appears. | |
| B6 | Complex mode: slow tool | B4 done. | Ask in chat for the slow tool (45 s). | After the tool timeout, a friendly “took too long” message. For a write, the user is told to check before retrying. The tool call log shows status error / TIMEOUT. | |
| B7 | Complex mode: throwing tool | B4 done. | Call the tool that throws, twice in one chat. | Friendly error both times. After the second, the reply offers to connect the user with a person. | |
| B8 | Auth types | Run the mock with `AUTH=path`, then `AUTH=bearer`, then `AUTH=header`. | Connect with the matching auth type: **Key in URL**, **Bearer token**, **Custom headers**. Test. | Each connects. With a wrong value, see C2. The saved key is shown only as **** after saving. | |

## C. Real-world and failure cases

| # | Case | Setup | Steps | Expected result | Result |
|---|------|-------|-------|-----------------|--------|
| C1 | Real third-party MCP server | A real vendor's remote MCP URL and a test account. | 1. Read **MCP servers → Setup guide**; pick the auth type it suggests. 2. Connect and Test. 3. Try one read tool in **Try a tool**. 4. Ask the widget about it. | Connects. Tool risks look sensible. The read tool returns real data. The chat answer uses it and marks nothing as done without proof. Note the vendor and its protocol version in the Result column. | |
| C2 | Wrong URL | Any. | Connect with `https://example.com/not-mcp`. Test. | Status **Error** with a NOT_FOUND or PROTOCOL_ERROR message in plain words. No stack trace. The URL is shown masked. | |
| C3 | Wrong key | Mock with `AUTH=bearer`. | Connect with a wrong token. Test. | **AUTH_FAILED**: “The MCP server rejected the credentials (HTTP 401) …”. The token never appears in the message, the logs or the UI. | |
| C4 | Expired OAuth token | An OAuth MCP server you're signed in to. Revoke the app's access at the vendor, or wait for the token to expire with no refresh token. | 1. Ask the widget something that uses the server. 2. Open Connection health. | Chat: “its connection needs to be signed in again by your team”. Health: sign-in shows **Sign-in needed**. **Reconnect** opens the vendor's sign-in and fixes it. | |
| C5 | Permission denied | Mock `MODE=complex`; turn on the permission-denied tool. | Call it from chat. | “… says your account isn't allowed to do that.” The tool call log shows PERMISSION_DENIED. | |
| C6 | Rate limit | A server that returns HTTP 429 with Retry-After (or the vendor's sandbox limits). | Call a read tool repeatedly. | “… is getting too many requests … try again in about N seconds”. Read calls retry once after the delay; writes never retry automatically. | |
| C7 | Tool removed on the server | Mock running; restart it with a tool removed. | Call the removed tool from chat. | “That action isn't available … any more”. Health shows **Re-sync needed**. **Re-sync** clears it and lists the change. | |

## D. Invoice paid flow (acceptance)

| # | Case | Setup | Steps | Expected result | Result |
|---|------|-------|-------|-----------------|--------|
| D1 | Unpaid → paid | Mock `MODE=complex` (it has both `update_invoice_status` and `mark_invoice_paid`). Turn both on in AI Actions, with confirmation on. An unpaid invoice INV-1001 in the mock's data. | 1. In the widget, signed in: “Mark invoice INV-1001 as paid”. 2. Answer any questions (amount, payment method). 3. Check the card. 4. Click **Confirm**. 5. Ask “Is INV-1001 paid now?” | Step 1 picks **mark_invoice_paid**, not `update_invoice_status` (check debug mode or the tool call log). Step 2 asks for missing details in plain words, with the allowed values. Step 3: the card lists exactly what will be sent. Nothing runs before Confirm, and typing “yes” is not enough. Step 4 reply: “Done …” with what the server returned (status paid, payment id). Step 5 shows **paid**. The log has needs_input → pending_confirmation → ok, and the arguments contain no secrets. | |
| D2 | Cancel | Same as D1, another unpaid invoice. | Ask to mark it paid, then press **Cancel** on the card. | Nothing is called. The log shows `cancelled`. The invoice stays unpaid. | |

## E. Self-serve onboarding: an outside person, live in 30 minutes

Spec: `docs/specs/self-serve-onboarding.md`. One person who has never seen the product does this alone, from a fresh
account, while the screen is recorded. We only watch: no hints. Note every pause over 1 minute (time, step, what
they were looking at) and every error message they saw.

Before: start the app with `ALLOW_LOCAL_MCP=true npm start`, and the flat MCP mock with
`node tests/golden/mocks/flat-mcp/server.js --port 4101` (URL `http://127.0.0.1:4101/mcp`). Give the tester only:
the admin URL, "your API is the OpenAPI mock (`node tests/golden/mocks/openapi-mock/server.js`, base URL http://127.0.0.1:4103, spec /openapi.json, bearer token `admin-token`)"
and "your MCP server is at http://127.0.0.1:4101/mcp".

| # | Case | Steps | Expected result | Result |
|---|------|-------|-----------------|--------|
| E1 | MCP server only | Sign up as a new company. Connect only the MCP server. Turn on the safe changes. Try “Mark INV-1001 as paid” in the playground. Go live. | Live in **under 30 minutes**; no step over 10 minutes. The go-live screen says “Setup took N minutes” and which changes are still off (delete contact). The playground marks INV-1001 paid after **Confirm**. | |
| E2 | API only | Sign up as another new company. Connect the OpenAPI mock, run discovery and tests, approve actions, set Users and roles with a signed token (create the secret, verify a token), go live. | Live in **under 30 minutes**; no step over 10 minutes. Every error they hit says what to do and names a step by its title. | |
| E3 | Times recorded | After E1 and E2, run `npm run onboarding:times`. | Both companies listed with minutes to live, the slowest step and any stuck steps; the numbers match the recording within a minute. | |

Findings (pauses over 1 minute, confusing words, errors): add each one to the “Where users get stuck today” table in
the spec, with the step and what to change.

---

**Summary:** ____ passed / ____ failed. **Blocking issues:** ______________________________
