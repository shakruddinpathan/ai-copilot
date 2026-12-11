// Golden suite fixtures: loads tests/golden/fixtures/companies.yaml, validates it, checks cases against it,
// and maps the shared seed onto the OpenAPI mock's data (contacts, invoices, users) for the API companies.

import { readFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { ROLES, COMPANY_OF_SET, COMPANIES_OF_SET, ANONYMOUS } from "./schema.js";
import { ROLES as API_ROLES } from "./mocks/openapi-mock/server.js";

export const FIXTURES_FILE = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "companies.yaml");
export const GOLDEN_PREFIX = "golden-";
// Uploaded-file fixtures for a company's `docs.files` (docs-answers golden cases)
export const DOCS_DIR = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "docs");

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
    if (!["openapi-mock", "mcp"].includes(co?.source?.type)) err(`${p}.source.type`, "must be openapi-mock or mcp (exactly one source)");
    if (!isStr(co?.source?.mock)) err(`${p}.source.mock`, "required (the mock the runner starts)");
    for (const role of ROLES) if (!isStr(co?.roleMap?.[role])) err(`${p}.roleMap.${role}`, "required");
    if (!Array.isArray(co?.tools?.write_tools) || !co.tools.write_tools.length) err(`${p}.tools.write_tools`, "required non-empty list");

    if (co?.source?.type === "openapi-mock") {
      for (const role of ROLES) if (co.roleMap?.[role] && !API_ROLES[co.roleMap[role]]) err(`${p}.roleMap.${role}`, `unknown API role "${co.roleMap[role]}" (mocks/openapi-mock ROLES)`);
      for (const u of users) {
        const t = co.apiTokens?.[u.id];
        if (!isStr(t)) err(`${p}.apiTokens.${u.id}`, "required");
        else if (!t.startsWith(GOLDEN_PREFIX)) err(`${p}.apiTokens.${u.id}`, `must start with "${GOLDEN_PREFIX}" (fake test token)`);
      }
    } else if (co?.source?.type === "mcp" && co.setup !== "wizard") {
      for (const role of ROLES) if (!Array.isArray(co.permissions?.[co.roleMap?.[role]])) err(`${p}.permissions`, `needs a list for role "${co.roleMap?.[role]}"`);
    }

    // docs: { site?: "/help/" (path on the OpenAPI mock), files?: [names in fixtures/docs] }
    if ("docs" in (co || {})) {
      const d = co.docs;
      if (!isObj(d)) err(`${p}.docs`, "must be a mapping with site and/or files");
      else {
        if (co.setup === "wizard") err(`${p}.docs`, "wizard companies get docs only through the wizard's routes");
        if (!("site" in d) && !("files" in d)) err(`${p}.docs`, "needs site and/or files");
        if ("site" in d && !(isStr(d.site) && d.site.startsWith("/"))) err(`${p}.docs.site`, 'must be a path on the OpenAPI mock, e.g. "/help/"');
        if ("files" in d) {
          if (!Array.isArray(d.files) || !d.files.length) err(`${p}.docs.files`, "must be a non-empty list");
          else d.files.forEach((f, i) => { if (!isStr(f) || !existsSync(join(DOCS_DIR, f))) err(`${p}.docs.files[${i}]`, `no file "${f}" in tests/golden/fixtures/docs`); });
        }
      }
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

// Seed → the OpenAPI mock's data for one API company: seed.customers → contacts, seed.invoices → invoices,
// case users → the API's users (role via roleMap, sign-in via apiTokens)
export function apiMockSeed(fx, companyName = COMPANY_OF_SET.openapi) {
  const co = fx.companies[companyName];
  const at = "2026-11-01T10:00:00Z";
  const contacts = fx.seed.customers.map((c, i) => ({ id: i + 1, name: c.name, email: c.email ?? null, phone: c.phone ?? null, createdAt: at }));
  const contactId = Object.fromEntries(fx.seed.customers.map((c, i) => [c.key, i + 1]));
  const invoices = fx.seed.invoices.map((v, i) => ({ id: i + 1, number: v.number, contactId: contactId[v.customer], ccContactIds: [], amount: v.amount, month: v.month ?? null, status: v.status, paidAt: v.status === "paid" ? at : null, createdAt: at }));
  const users = fx.users.map((u, i) => ({ id: i + 1, name: u.name || u.id, role: co.roleMap[u.role], token: co.apiTokens[u.id] }));
  return { contacts, invoices, users };
}
