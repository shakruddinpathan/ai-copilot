// Onboarding assistant: a setup health checklist (done / missing / failing), plain-English
// explanations of failures that ask for exactly what is needed, per-step retry, and a chat helper.
import * as setup from "./onboarding.js";
import { hasIdentitySecret } from "./widget.js";

const ref = (id) => setup.stepRef(id);

const WHERE_KEY = {
  apiKey: "API keys are usually under Settings → API, Developer settings or Integrations in your product's admin dashboard.",
  bearer: "Tokens are usually created under Settings → API or Developer settings, sometimes called a personal access token.",
  oauth: "The client ID and secret are usually under Developer settings → OAuth apps (or Apps / Integrations).",
  basic: "Use the username and password of a service account that is allowed to call your API.",
  none: "API keys or tokens are usually under Settings → API, Developer settings or Integrations in your product's admin dashboard.",
};
const NETWORK = /fetch failed|ENOTFOUND|ECONNREFUSED|EAI_AGAIN|getaddrinfo|Timed out|timeout|certificate|Invalid URL/i;
const NO_SPEC = /No OpenAPI|Couldn't load an OpenAPI|No entities found/i;
const MISSING_KEY = /(key|token|password|secret).*(is )?required|required.*(key|token)|Give an access token/i;
const AMBIGUOUS = /^(type|status|kind|code|flag|level|tier|mode|state|category|class|grade|stage)$|(_code|_flag|_ref|_type|Code|Flag|Ref|Type)$/;

// Turn an error (HTTP status and/or message) into a simple explanation and one clear ask
export function diagnose({ status, message = "", authType = "none", path = "" } = {}) {
  const where = WHERE_KEY[authType] || WHERE_KEY.none;
  const at = path ? ` (${path})` : "";
  if (MISSING_KEY.test(message) || (status === 401 && authType === "none"))
    return { kind: "missing_key", title: "API key or token is missing", explain: `Your API asked for a key or token${at}, but none is saved yet.`, ask: `Please paste your API key or token in ${ref("connect")}. ${where}`, step: "connect" };
  if (status === 401)
    return { kind: "invalid_key", title: "API key is invalid or expired", explain: `Your API rejected the saved key${at}. It may be mistyped, revoked or expired.`, ask: `Please create a new API key and paste it in ${ref("connect")}. ${where}`, step: "connect" };
  if (status === 403)
    return { kind: "forbidden", title: "Key lacks access to this endpoint", explain: `The key works, but it isn't allowed to read ${path || "this endpoint"}.`, ask: `Please give this key read permission for that endpoint, or paste a different key that has it in ${ref("connect")}.`, step: "connect" };
  if (NO_SPEC.test(message))
    return { kind: "no_spec", title: "No API spec found", explain: "I couldn't find a description of your API, so I don't know which endpoints exist.", ask: `Please upload your OpenAPI/Swagger file (JSON or YAML) in ${ref("connect")}, or send a list of your main endpoints, e.g. “GET /api/orders — list orders”.`, step: "connect" };
  if (status === 404 || NETWORK.test(message))
    return { kind: "bad_url", title: "API address looks wrong", explain: status === 404 ? `Your server answered “not found”${at}. The base URL may be missing a part like /api or /v1.` : "I couldn't reach your API at the saved address.", ask: `Please confirm your API base URL (for example https://api.yourcompany.com/v1) and update it in ${ref("connect")}.`, step: "connect" };
  if (status >= 500)
    return { kind: "server_error", title: "Your API returned an error", explain: `Your server had a problem answering${at} (HTTP ${status}).`, ask: "Please check that the API is running, then press Retry.", step: null };
  return { kind: "other", title: "Something went wrong", explain: message || `Request failed${status ? ` (HTTP ${status})` : ""}.`, ask: "Please check the details in this step and press Retry.", step: null };
}

// ---- Issue tracking: the last failure per step, cleared on success ----
const issuesOf = (db) => setup.getState(db).issues || {};
function setIssue(db, step, issue) {
  const issues = { ...issuesOf(db) };
  if (issue) issues[step] = { ...issue, at: new Date().toISOString() }; else delete issues[step];
  db.upsert("onboarding", {}, { issues });
}
// Failure history for the timing report: unlike `issues`, a later success doesn't clear it
function countFailure(db, step, message) {
  const failures = { ...setup.getState(db).failures };
  const at = new Date().toISOString();
  failures[step] = { count: (failures[step]?.count || 0) + 1, firstAt: failures[step]?.firstAt || at, lastAt: at, lastMessage: String(message).slice(0, 300) };
  db.upsert("onboarding", {}, { failures });
}
export async function track(db, step, fn) {
  try { const r = await fn(); setIssue(db, step, null); return r; }
  catch (e) {
    const fromMsg = Number(/HTTP (\d{3})/.exec(e.message)?.[1]) || undefined;
    setIssue(db, step, { status: e.status === 422 || e.status === 502 || e.status === 500 ? fromMsg : e.status, message: e.message });
    countFailure(db, step, e.message);
    throw e;
  }
}

// Fields or enum values the copilot can't explain on its own
export function unclearFields(manifest, review = {}) {
  const out = [];
  for (const [key, e] of Object.entries(manifest.entities || {})) {
    const notes = review.entities?.[key]?.fields || {};
    for (const [name, f] of Object.entries(e.fields || {})) {
      if (f.readOnly || f.description || notes[name]) continue;
      if (f.enum?.length || AMBIGUOUS.test(name)) out.push({ entity: key, field: name, enum: f.enum || null });
    }
  }
  return out;
}

// ---- Health checklist ----
export function checklist(db, manifest) {
  const s = setup.getState(db);
  const steps = setup.publicState(db, manifest).steps;
  const conn = s.connection || {};
  const issues = s.issues || {};
  const authType = conn.authType || "none";
  const item = (id, step, label, status, extra = {}) => ({ id, step, label, status, retry: RETRY.has(id), ...extra });
  const fail = (id, step, label, issue) => item(id, step, label, "failing", { ...diagnose({ ...issue, authType }), lastError: issue.message || `HTTP ${issue.status}` });
  const list = [];

  list.push(steps.company ? item("company", "company", "Company details", "done")
    : item("company", "company", "Company details", "missing", { explain: "I need your company and product name.", ask: `Please fill in your company name and product name in ${ref("company")}.` }));

  // MCP-only company: the MCP server is the source; the API-only items don't apply
  const servers = db.all("mcpConnections");
  if (!conn.baseUrl && servers.length) {
    const ok = servers.filter((c) => c.status === "connected");
    const broken = servers.find((c) => c.status === "error");
    if (ok.length) list.push(item("mcp-connect", "mcp", "MCP server connection", "done"));
    else if (broken) list.push(item("mcp-connect", "mcp", "MCP server connection", "failing", { title: `${broken.name} couldn't be reached`, explain: broken.lastError || "The last test failed.", ask: `Open ${ref("mcp")}, check the URL and sign-in, then press Test.` }));
    else list.push(item("mcp-connect", "mcp", "MCP server connection", "missing", { explain: "Your MCP server hasn't been tested yet.", ask: `Open ${ref("mcp")} and press Test.` }));
    const ready = setup.mcpReady(db).length > 0;
    const pending = ok.find((c) => c.featuresPending);
    list.push(ready ? item("mcp-tools", "mcp", "MCP tools", "done")
      : item("mcp-tools", "mcp", "MCP tools", "missing", pending
        ? { explain: `${pending.name} has many tools, so nothing is imported until you choose which features to use.`, ask: `Open ${ref("mcp")} and pick the features to import.` }
        : { explain: "No tools have been imported from your MCP server yet.", ask: `Open ${ref("mcp")} and press Test to sync its tools.` }));
    pushTests(list, s, issues, item, fail, authType);
  } else {
    if (!conn.baseUrl) list.push(item("connect", "connect", "API connection", "missing", { explain: "I don't know where your API lives yet.", ask: `Please enter your API base URL in ${ref("connect")} (for example https://api.yourcompany.com/v1), or connect an MCP server in ${ref("mcp")}.` }));
    else if (issues.connect) list.push(fail("connect", "connect", "API connection", issues.connect));
    else list.push(item("connect", "connect", "API connection", "done"));

    const hasSpec = !!(conn.specText || conn.specUrl);
    if (steps.discover) list.push(item("discover", "discover", "API spec and discovery", "done"));
    else if (issues.discover) list.push(fail("discover", "discover", "API spec and discovery", issues.discover));
    else list.push(item("discover", "discover", "API spec and discovery", "missing", hasSpec || !conn.baseUrl
      ? { explain: "I haven't read your API spec yet.", ask: `Press Retry (or run discovery in ${ref("discover")}) and I'll read it.` }
      : { ...diagnose({ message: "No OpenAPI" }), explain: "I'll look for a spec at the usual addresses. If none is there, I'll need it from you." }));

    pushTests(list, s, issues, item, fail, authType);
  }

  // Review of API entities and fields: only for an API source
  const unclear = conn.baseUrl ? unclearFields(manifest, s.review) : [];
  if (!conn.baseUrl && servers.length) { /* nothing to review: MCP tools are approved under AI Actions */ }
  else if (!steps.review) list.push(item("review", "review", "Review entities and fields", "missing", { explain: "Please confirm what the copilot may use.", ask: `Open ${ref("review")} and save the review.`, unclear }));
  else if (unclear.length) {
    const u = unclear[0];
    list.push(item("review", "review", "Review entities and fields", "missing", { explain: `I'm not sure what “${u.entity}.${u.field}” means${u.enum ? ` (values: ${u.enum.join(", ")})` : ""}.`, ask: `Please describe ${u.enum ? "what each value means" : "this field"} in one sentence.`, unclear }));
  } else list.push(item("review", "review", "Review entities and fields", "done"));
  return finish(list, steps, issues, item, fail);
}

function pushTests(list, s, issues, item, fail, authType) {
  const t = s.tests;
  if (!t) list.push(item("test", "test", "Connection tests", "missing", { explain: "I haven't tested your endpoints yet.", ask: "Press Retry to run safe, read-only checks." }));
  else if (t.failed) {
    const first = t.results.find((r) => r.status === "failed");
    list.push(fail("test", "test", "Connection tests", { status: first.httpStatus, message: first.error, path: first.path || `${first.entity} › ${first.action}` }));
    list.at(-1).failed = t.results.filter((r) => r.status === "failed").map((r) => ({ path: r.path || `${r.entity} › ${r.action}`, httpStatus: r.httpStatus ?? null, ...diagnose({ status: r.httpStatus, message: r.error, authType, path: r.path }) }));
  } else if (issues.test) list.push(fail("test", "test", "Connection tests", issues.test));
  else list.push(item("test", "test", "Connection tests", t.passed ? "done" : "missing", t.passed ? {} : { explain: "No endpoint could be checked.", ask: "Please send a list of your main read endpoints." }));
}

function finish(list, steps, issues, item, fail) {
  list.push(steps.actions ? item("actions", "actions", "Approve actions", "done")
    : item("actions", "actions", "Approve actions", "missing", { explain: "Reading is on, but changes (like marking an invoice paid) stay off until you turn them on.", ask: `Open ${ref("actions")} and turn on the changes your users need, or continue with read-only.` }));
  if (issues.permissions) list.push(fail("permissions", "permissions", "User permissions", issues.permissions));
  else list.push(steps.permissions ? item("permissions", "permissions", "User permissions", "done")
    : item("permissions", "permissions", "User permissions", "missing", { explain: "I don't know who is signed in yet, so every visitor is anonymous and actions ask them to sign in.", ask: `In ${ref("permissions")}, choose a signed token from your server (recommended), your /me endpoint, or a role map.` }));

  list.push(steps.playground ? item("playground", "playground", "Try it out", "done") : item("playground", "playground", "Try it out", "missing", { explain: "Try a few questions before going live.", ask: `Send a message in ${ref("playground")}.` }));
  list.push(steps.live ? item("live", "live", "Go live", "done") : item("live", "live", "Go live", "missing", { explain: "Your copilot isn't on your website yet.", ask: `Generate the embed snippet in ${ref("live")} and add it to your site.` }));
  return list;
}

export function summary(list) {
  const next = list.find((i) => i.status === "failing") || list.find((i) => i.status === "missing");
  const done = list.filter((i) => i.status === "done").length;
  if (!next) return { done, total: list.length, next: null, message: "Everything is set up. Your copilot is live." };
  return { done, total: list.length, next: next.id, message: `${next.status === "failing" ? `${next.title}. ` : ""}${next.explain} ${next.ask}`.trim() };
}

// ---- Retry one step ----
export const RETRY = new Set(["connect", "discover", "test", "permissions"]);
export async function retry(db, manifest, effective, step) {
  if (!RETRY.has(step)) throw new setup.SetupError(422, "This step has no automatic check. Open it in the wizard instead.");
  if (step === "connect") await track(db, "connect", () => probe(db, effective));
  if (step === "discover") await track(db, "discover", () => setup.discover(db));
  if (step === "test") await track(db, "test", () => setup.runTests(db, manifest));
  if (step === "permissions") await track(db, "permissions", async () => {
    // Signed tokens: nothing to call, but the widget secret must exist
    if (setup.getState(db).permissions?.mode === "token") {
      if (!hasIdentitySecret(db)) throw Object.assign(new Error(`No widget secret yet. Create it in ${ref("permissions")}.`), { status: 422 });
      return;
    }
    const u = await setup.checkCurrentUser(db, effective);
    if (!u.authenticated) throw Object.assign(new Error("Current-user endpoint rejected the credentials"), { status: 401 });
  });
}

// Reachability + auth check: one GET to a known endpoint (or the base URL)
async function probe(db, manifest) {
  const http = await setup.readOnlyHttp(db);
  const list = Object.values(manifest.entities || {}).map((e) => e.actions?.list).find((a) => a?.method === "GET" && !/\{/.test(a.path));
  const p = setup.getState(db).permissions?.meEndpoint || manifest.auth?.meEndpoint || list?.path || "/";
  const res = await http("GET", p);
  const known = p !== "/";
  if (res.status === 401 || res.status === 403 || (known && res.status === 404))
    throw Object.assign(new Error(`HTTP ${res.status} from ${p}`), { status: res.status });
}

// ---- Chat ----
export async function chat(db, list, message, model) {
  const s = summary(list);
  const facts = list.map((i) => `- ${i.label}: ${i.status}${i.explain ? ` — ${i.explain} ${i.ask || ""}` : ""}`).join("\n");
  const system = `You are a friendly onboarding assistant helping a company connect its product to an AI copilot. Use short, plain English, no jargon. Only use the setup status below. When something is failing or missing, explain it simply and ask for exactly what is needed.\n\nSetup status:\n${facts}`;
  const text = String(message || "").trim().slice(0, 2000);
  if (!text || !model) return { reply: s.message };
  try {
    const r = await model([{ role: "system", content: system }, { role: "user", content: text }], []);
    return { reply: String(r?.content || "").trim() || s.message };
  } catch { return { reply: s.message }; }
}

// Save the company's description of an unclear field into the review overrides
export function describeField(db, manifest, { entity, field, text }) {
  const desc = String(text || "").trim().slice(0, 300);
  if (!manifest.entities?.[entity]?.fields?.[field]) throw new setup.SetupError(404, "Unknown field");
  if (!desc) throw new setup.SetupError(422, "Please write a short description");
  const review = structuredClone(setup.getState(db).review || { entities: {} });
  const e = (review.entities[entity] ||= { enabled: true, label: "", actions: {}, fields: {} });
  e.fields = { ...e.fields, [field]: desc };
  db.upsert("onboarding", {}, { review });
  return { entity, field, description: desc };
}
