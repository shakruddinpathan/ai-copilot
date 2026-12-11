// Golden suite case schema: hand-rolled validator for one parsed case YAML.
// validateCase(obj, file) → [{ path, message }]; empty array = valid.

export const SETS = { DC: "openapi", FM: "flat-mcp", DM: "discovery-mock", ON: "onboarding" };
// The fixture-built sets: one company each
export const COMPANY_OF_SET = { openapi: "golden-openapi-co", "flat-mcp": "golden-flat-mcp-co", "discovery-mock": "golden-discovery-co" };
// Every set's companies. "onboarding" companies are built only through the setup wizard's own routes (reset.js).
export const COMPANIES_OF_SET = { ...Object.fromEntries(Object.entries(COMPANY_OF_SET).map(([s, c]) => [s, [c]])), onboarding: ["golden-onboarding-mcp", "golden-onboarding-api"] };
// Companies whose source is the OpenAPI mock (a REST API): their writes show in the API log, not an MCP mock log
export const API_COMPANIES = new Set(["golden-openapi-co", "golden-onboarding-api"]);
export const isApiCase = (c) => API_COMPANIES.has(c.company || COMPANY_OF_SET[c.set]);
export const ROLES = ["admin", "agent", "viewer"];
// A visitor with no sign-in at all (no token): user: { id: anonymous, role: anonymous }
export const ANONYMOUS = "anonymous";
export const TAGS = ["list", "create", "update", "write", "missing-field", "permission", "handoff", "hinglish", "synonym", "confirm-decline", "onboarding", "anonymous", "docs"];
export const CASES_PER_SET = 11;
// Cases per set: the core 11 + docs-answers cases (docs/specs/docs-answers.md)
export const CASE_TARGET = { openapi: CASES_PER_SET + 10, "flat-mcp": CASES_PER_SET + 3, "discovery-mock": CASES_PER_SET + 1, onboarding: 4 };
// Discovery mock layouts (tests/golden/mocks/discovery-mcp); `layout` is only for discovery-mock cases, default "search"
export const LAYOUTS = ["search", "catalog"];
export const MIN_CATALOG_CASES = 3;

const ID_RE = /^(DC|FM|DM|ON)-\d{2}$/;
const TOP_KEYS = ["id", "title", "set", "company", "layout", "user", "tags", "turns", "expect", "notes"];
const USER_KEYS = ["id", "role"];
const EXPECT_KEYS = ["tool_calls", "exact", "no_tool_calls", "confirmation_asked", "write_executed", "handoff", "reply", "asks_for", "sources", "not_sources", "no_sources", "handoff_offered"];
const CALL_KEYS = ["name", "args", "executed"];
const REPLY_KEYS = ["contains_any", "not_contains"];

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isStr = (v) => typeof v === "string" && v.trim() !== "";
const isScalar = (v) => typeof v === "string" || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v));

export function validateCase(obj, file = "") {
  const errors = [];
  const err = (path, message) => errors.push({ path, message });
  const unknownKeys = (o, allowed, path) => {
    for (const k of Object.keys(o)) if (!allowed.includes(k)) err(path ? `${path}.${k}` : k, `unknown key (allowed: ${allowed.join(", ")})`);
  };
  const strList = (v, path, { nonEmpty = false } = {}) => {
    if (!Array.isArray(v)) return err(path, "must be a list of strings");
    if (nonEmpty && v.length === 0) err(path, "must not be empty");
    v.forEach((s, i) => { if (!isStr(s)) err(`${path}[${i}]`, "must be a non-empty string"); });
  };
  const bool = (o, key, path) => {
    if (key in o && typeof o[key] !== "boolean") err(`${path}.${key}`, "must be true or false");
  };

  if (!isObj(obj)) return [{ path: "", message: "case must be a YAML mapping" }];
  unknownKeys(obj, TOP_KEYS, "");

  // id, set, company
  if (!isStr(obj.id) || !ID_RE.test(obj.id)) err("id", "must look like DC-01, FM-01, DM-01 or ON-01");
  const setNames = Object.values(SETS);
  if (!setNames.includes(obj.set)) err("set", `must be one of: ${setNames.join(", ")}`);
  else if (ID_RE.test(obj.id ?? "") && SETS[obj.id.slice(0, 2)] !== obj.set) err("id", `prefix ${obj.id.slice(0, 2)} does not match set "${obj.set}"`);
  if (!isStr(obj.company)) err("company", "required string");
  else if (setNames.includes(obj.set) && !COMPANIES_OF_SET[obj.set].includes(obj.company)) err("company", `set "${obj.set}" must use company ${COMPANIES_OF_SET[obj.set].map((c) => `"${c}"`).join(" or ")}`);
  if (!isStr(obj.title)) err("title", "required string");
  if ("layout" in obj) {
    if (!LAYOUTS.includes(obj.layout)) err("layout", `must be one of: ${LAYOUTS.join(", ")}`);
    else if (obj.set !== "discovery-mock") err("layout", 'only discovery-mock cases have a layout');
  }
  if (file && isStr(obj.id)) {
    const base = file.split(/[\\/]/).pop();
    if (!base.startsWith(`${obj.id}-`)) err("id", `file name "${base}" must start with "${obj.id}-"`);
  }

  // user
  if (!isObj(obj.user)) err("user", "required mapping with id and role");
  else {
    unknownKeys(obj.user, USER_KEYS, "user");
    if (!isStr(obj.user.id)) err("user.id", "required string");
    if (obj.user.role === ANONYMOUS) { if (obj.user.id !== ANONYMOUS) err("user.id", `an anonymous visitor has id "${ANONYMOUS}"`); }
    else if (!ROLES.includes(obj.user.role)) err("user.role", `must be one of: ${[...ROLES, ANONYMOUS].join(", ")}`);
  }

  // tags, turns, notes
  if ("tags" in obj) {
    strList(obj.tags, "tags");
    if (Array.isArray(obj.tags)) obj.tags.forEach((t, i) => { if (isStr(t) && !TAGS.includes(t)) err(`tags[${i}]`, `unknown tag "${t}" (allowed: ${TAGS.join(", ")})`); });
  }
  if (!("turns" in obj)) err("turns", "required list of user messages");
  else strList(obj.turns, "turns", { nonEmpty: true });
  if ("notes" in obj && typeof obj.notes !== "string") err("notes", "must be a string");

  // expect
  const ex = obj.expect;
  if (!isObj(ex)) { err("expect", "required mapping"); return errors; }
  unknownKeys(ex, EXPECT_KEYS, "expect");
  if (!Object.keys(ex).some((k) => EXPECT_KEYS.includes(k))) err("expect", "must contain at least one check");

  if ("tool_calls" in ex) {
    if (!Array.isArray(ex.tool_calls)) err("expect.tool_calls", "must be a list");
    else ex.tool_calls.forEach((c, i) => {
      const p = `expect.tool_calls[${i}]`;
      if (!isObj(c)) return err(p, "must be a mapping with name");
      unknownKeys(c, CALL_KEYS, p);
      if (!isStr(c.name)) err(`${p}.name`, "required string");
      if ("args" in c) {
        if (!isObj(c.args)) err(`${p}.args`, "must be a mapping");
        else for (const [k, v] of Object.entries(c.args)) if (!isScalar(v)) err(`${p}.args.${k}`, "must be a string, number or boolean");
      }
      bool(c, "executed", p);
    });
  }
  bool(ex, "exact", "expect");
  if ("exact" in ex && !("tool_calls" in ex)) err("expect.exact", "needs expect.tool_calls");
  if ("no_tool_calls" in ex) strList(ex.no_tool_calls, "expect.no_tool_calls");
  for (const k of ["confirmation_asked", "write_executed", "handoff", "no_sources", "handoff_offered"]) bool(ex, k, "expect");
  // Docs answers: fragments of a cited source's title, url or source name (last turn)
  if ("sources" in ex) strList(ex.sources, "expect.sources", { nonEmpty: true });
  if ("not_sources" in ex) strList(ex.not_sources, "expect.not_sources", { nonEmpty: true });
  if (ex.no_sources === true && ("sources" in ex)) err("expect.no_sources", "cannot be combined with expect.sources");
  if ("asks_for" in ex) strList(ex.asks_for, "expect.asks_for", { nonEmpty: true });
  if ("reply" in ex) {
    if (!isObj(ex.reply)) err("expect.reply", "must be a mapping");
    else {
      unknownKeys(ex.reply, REPLY_KEYS, "expect.reply");
      if ("contains_any" in ex.reply) strList(ex.reply.contains_any, "expect.reply.contains_any", { nonEmpty: true });
      if ("not_contains" in ex.reply) strList(ex.reply.not_contains, "expect.reply.not_contains");
    }
  }
  return errors;
}
