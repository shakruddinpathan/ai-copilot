// Golden suite fixtures: loads tests/golden/fixtures/companies.yaml, validates it, checks cases against it,
// and maps the shared seed onto the golden Demo Company's panel tables (used by the runner in step 6).

import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { ROLES, COMPANY_OF_SET, COMPANIES_OF_SET, ANONYMOUS } from "./schema.js";
import { ROLE_PERMISSIONS } from "../../lib/panel-api.js";

export const FIXTURES_FILE = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "companies.yaml");
export const GOLDEN_PREFIX = "golden-";

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isStr = (v) => typeof v === "string" && v.trim() !== "";

export function loadFixtures(file = FIXTURES_FILE) {
  const fixtures = YAML.parse(readFileSync(file, "utf8"));
  return { fixtures, errors: validateFixtures(fixtures) };
}

// → [{ path, message }]; empty = valid
export function validateFixtures(fx) {
  const errors = [];
  const err = (path, message) => errors.push({ path, message });
  if (!isObj(fx)) return [{ path: "", message: "fixtures must be a YAML mapping" }];

  // seed
  const customers = fx.seed?.customers;
  const keys = new Set();
  if (!Array.isArray(customers) || !customers.length) err("seed.customers", "required non-empty list");
  else customers.forEach((c, i) => {
    if (!isStr(c?.key) || !isStr(c?.name)) err(`seed.customers[${i}]`, "needs key and name");
    else if (keys.has(c.key)) err(`seed.customers[${i}].key`, `duplicate key "${c.key}"`);
    else keys.add(c.key);
  });
  const numbers = new Set();
  if (!Array.isArray(fx.seed?.invoices)) err("seed.invoices", "required list");
  else fx.seed.invoices.forEach((v, i) => {
    const p = `seed.invoices[${i}]`;
    if (!/^INV-\d+$/.test(v?.number ?? "")) err(`${p}.number`, "must look like INV-1001");
    else if (numbers.has(v.number)) err(`${p}.number`, `duplicate ${v.number}`);
    else numbers.add(v.number);
    if (!keys.has(v?.customer)) err(`${p}.customer`, `unknown customer "${v?.customer}"`);
    if (!(typeof v?.amount === "number" && v.amount > 0)) err(`${p}.amount`, "must be a positive number");
    if (!["unpaid", "paid", "overdue", "cancelled"].includes(v?.status)) err(`${p}.status`, "must be unpaid, paid, overdue or cancelled");
  });

  // users: exactly one per case role
  const users = Array.isArray(fx.users) ? fx.users : [];
  if (!users.length) err("users", "required list");
  for (const role of ROLES) if (users.filter((u) => u?.role === role).length !== 1) err("users", `needs exactly one user with role "${role}"`);
  users.forEach((u, i) => { if (!isStr(u?.id) || !ROLES.includes(u?.role)) err(`users[${i}]`, `needs id and role (${ROLES.join(", ")})`); });

  // companies: one per set, golden-only, test-only, single source
  const companies = isObj(fx.companies) ? fx.companies : {};
  if (!isObj(fx.companies)) err("companies", "required mapping");
  for (const [set, names] of Object.entries(COMPANIES_OF_SET)) for (const name of names) {
    if (!companies[name]) err("companies", `missing company "${name}" for set "${set}"`);
    else if (companies[name].set !== set) err(`companies.${name}.set`, `must be "${set}"`);
  }
  for (const [name, co] of Object.entries(companies)) {
    const p = `companies.${name}`;
    if (!name.startsWith(GOLDEN_PREFIX)) err(p, `company names must start with "${GOLDEN_PREFIX}" (never a real company)`);
    if (co?.isTest !== true) err(`${p}.isTest`, "must be true");
    if ("setup" in (co || {}) && co.setup !== "wizard") err(`${p}.setup`, 'must be "wizard" (built through the setup wizard\'s routes) or left out');
    if (!isStr(co?.name)) err(`${p}.name`, "required string");
    if (!["demo-api", "mcp"].includes(co?.source?.type)) err(`${p}.source.type`, "must be demo-api or mcp (exactly one source)");
    if (co?.source?.type === "mcp" && !isStr(co.source.mock)) err(`${p}.source.mock`, "required for an MCP company");
    for (const role of ROLES) if (!isStr(co?.roleMap?.[role])) err(`${p}.roleMap.${role}`, "required");
    if (!Array.isArray(co?.tools?.write_tools) || !co.tools.write_tools.length) err(`${p}.tools.write_tools`, "required non-empty list");

    if (co?.source?.type === "demo-api") {
      for (const role of ROLES) if (co.roleMap?.[role] && !ROLE_PERMISSIONS[co.roleMap[role]]) err(`${p}.roleMap.${role}`, `unknown demo panel role "${co.roleMap[role]}"`);
      for (const u of users) {
        const t = co.panelTokens?.[u.id];
        if (!isStr(t)) err(`${p}.panelTokens.${u.id}`, "required");
        else if (!t.startsWith(GOLDEN_PREFIX)) err(`${p}.panelTokens.${u.id}`, `must start with "${GOLDEN_PREFIX}" (fake test token)`);
      }
      const pubs = new Set((co.extraSeed?.publishers || []).map((x) => x.key));
      (co.extraSeed?.campaigns || []).forEach((c, i) => {
        if (!keys.has(c.advertiser)) err(`${p}.extraSeed.campaigns[${i}].advertiser`, `unknown customer "${c.advertiser}"`);
        for (const k of c.publishers || []) if (!pubs.has(k)) err(`${p}.extraSeed.campaigns[${i}].publishers`, `unknown publisher "${k}"`);
      });
    } else if (co?.source?.type === "mcp" && co.setup !== "wizard") {
      for (const role of ROLES) if (!Array.isArray(co.permissions?.[co.roleMap?.[role]])) err(`${p}.permissions`, `needs a list for role "${co.roleMap?.[role]}"`);
    }
  }
  return errors;
}

// A case's company and user must exist in the fixtures → [{ path, message }]
export function checkCaseFixtures(c, fx) {
  const errors = [];
  if (!fx?.companies?.[c.company]) errors.push({ path: "company", message: `no fixture company "${c.company}"` });
  if (c.user?.role === ANONYMOUS) return errors;
  const u = (fx?.users || []).find((x) => x.id === c.user?.id);
  if (!u) errors.push({ path: "user.id", message: `no fixture user "${c.user?.id}"` });
  else if (u.role !== c.user.role) errors.push({ path: "user.role", message: `fixture user ${u.id} has role "${u.role}", not "${c.user.role}"` });
  return errors;
}

// Seed → the golden Demo Company's panel tables (same row shape as lib/demo-seed.js DEMO_PANEL)
export function demoPanelRows(fx, companyName = COMPANY_OF_SET["demo-company"]) {
  const co = fx.companies[companyName];
  const at = "2026-11-01T10:00:00Z";
  const advertisers = fx.seed.customers.map((c, i) => ({ id: i + 1, name: c.name, email: c.email ?? null, createdAt: at }));
  const advId = Object.fromEntries(fx.seed.customers.map((c, i) => [c.key, i + 1]));
  const publishers = (co.extraSeed?.publishers || []).map((x, i) => ({ id: i + 1, name: x.name, email: x.email ?? null, website: x.website ?? null, status: x.status || "pending", createdAt: at }));
  const pubId = Object.fromEntries((co.extraSeed?.publishers || []).map((x, i) => [x.key, i + 1]));
  const campaigns = (co.extraSeed?.campaigns || []).map((x, i) => ({ id: i + 1, name: x.name, advertiserId: advId[x.advertiser], publisherIds: (x.publishers || []).map((k) => pubId[k]), payout: x.payout ?? 0, status: x.status || "active", createdAt: at }));
  const invoices = fx.seed.invoices.map((v, i) => ({ id: i + 1, number: v.number, advertiserId: advId[v.customer], amount: v.amount, month: v.month ?? null, status: v.status, paidAt: v.status === "paid" ? at : null, createdAt: at }));
  const panelUsers = fx.users.map((u, i) => ({ id: i + 1, name: u.name || u.id, role: co.roleMap[u.role], token: co.panelTokens[u.id] }));
  return { panelUsers, advertisers, publishers, campaigns, invoices };
}
