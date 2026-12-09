// Flat MCP mock: in-memory contacts + invoices seeded from tests/golden/fixtures/companies.yaml.
// reset() restores the seed and clears the call log; nothing is persisted.

import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";

const FIXTURES_FILE = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "fixtures", "companies.yaml");

export function createStore(file = FIXTURES_FILE) {
  const seed = YAML.parse(readFileSync(file, "utf8")).seed;
  const state = { contacts: [], invoices: [], calls: [], nextContact: 1, nextInvoice: 1 };

  function reset() {
    state.contacts = seed.customers.map((c) => ({ contact_id: `c_${c.key}`, name: c.name, email: c.email || "", phone: c.phone || "", company: "" }));
    state.invoices = seed.invoices.map((v) => {
      const c = state.contacts.find((x) => x.contact_id === `c_${v.customer}`);
      return { invoice_number: v.number, customer_id: c.contact_id, customer_name: c.name, amount: v.amount, currency: "INR", status: v.status, date: `${v.month}-01` };
    });
    state.calls = [];
    state.nextContact = state.contacts.length + 1;
    state.nextInvoice = Math.max(...state.invoices.map((v) => Number(v.invoice_number.slice(4)))) + 1;
  }

  reset();
  return { state, reset, calls: () => state.calls.slice() };
}
