// Flat MCP mock: the 10 business tools (schemas + annotations + handlers) over the in-memory store.
// Handlers return MCP tool results: structuredContent + a JSON text block, or isError with a plain message.

const STATUSES = ["unpaid", "paid", "overdue", "cancelled"];
const READ = { readOnlyHint: true, destructiveHint: false };
const WRITE = { readOnlyHint: false, destructiveHint: false };
const DESTRUCTIVE = { readOnlyHint: false, destructiveHint: true };

const obj = (properties, required = []) => ({ type: "object", properties, required, additionalProperties: false });
const str = (description) => ({ type: "string", description });

export const TOOLS = [
  { name: "list_contacts", title: "List contacts", description: "List contacts (customers). Optional text filter on name, email or phone.", annotations: READ,
    inputSchema: obj({ query: str("Text to match against name, email or phone") }) },
  { name: "get_contact", title: "Get contact", description: "Get one contact by its contact_id.", annotations: READ,
    inputSchema: obj({ contact_id: str("Contact id, e.g. c_ravi") }, ["contact_id"]) },
  { name: "create_contact", title: "Create contact", description: "Create a new contact (customer / client).", annotations: WRITE,
    inputSchema: obj({ name: str("Full name or company name"), email: str("Email address"), phone: str("Phone number"), company: str("Company the contact works for") }, ["name", "email"]) },
  { name: "update_contact", title: "Update contact", description: "Update a contact's name, email, phone or company.", annotations: WRITE,
    inputSchema: obj({ contact_id: str("Contact id"), name: str("New name"), email: str("New email"), phone: str("New phone"), company: str("New company") }, ["contact_id"]) },
  { name: "delete_contact", title: "Delete contact", description: "Permanently delete a contact.", annotations: DESTRUCTIVE,
    inputSchema: obj({ contact_id: str("Contact id") }, ["contact_id"]) },
  { name: "list_invoices", title: "List invoices", description: "List invoices, optionally for one customer and/or one status.", annotations: READ,
    inputSchema: obj({ customer_id: str("Contact id of the customer"), status: { type: "string", enum: STATUSES, description: "Invoice status" } }) },
  { name: "get_invoice", title: "Get invoice", description: "Get one invoice by its number, e.g. INV-1001.", annotations: READ,
    inputSchema: obj({ invoice_number: str("Invoice number, e.g. INV-1001") }, ["invoice_number"]) },
  { name: "create_invoice", title: "Create invoice", description: "Create a new unpaid invoice for a customer.", annotations: WRITE,
    inputSchema: obj({ customer_id: str("Contact id of the customer"), amount: { type: "number", exclusiveMinimum: 0, description: "Amount in INR" }, date: str("Invoice date YYYY-MM-DD (default today)") }, ["customer_id", "amount"]) },
  { name: "update_invoice_status", title: "Update invoice status", description: "Change an invoice's status (e.g. mark it paid).", annotations: WRITE,
    inputSchema: obj({ invoice_number: str("Invoice number"), status: { type: "string", enum: STATUSES, description: "New status" } }, ["invoice_number", "status"]) },
  { name: "search_records", title: "Search records", description: "Search contacts and invoices by any text (name, email, invoice number).", annotations: READ,
    inputSchema: obj({ query: str("Text to search for") }, ["query"]) },
];

export const WRITE_TOOLS = TOOLS.filter((t) => !t.annotations.readOnlyHint).map((t) => t.name);

const ok = (data) => ({ content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data });
const fail = (message) => ({ content: [{ type: "text", text: message }], isError: true });
const has = (v, q) => String(v ?? "").toLowerCase().includes(String(q).trim().toLowerCase());
const eq = (a, b) => String(a ?? "").trim().toLowerCase() === String(b ?? "").trim().toLowerCase();

// → MCP tool result; throws nothing (bad input = isError result)
export function callTool(store, name, args = {}) {
  const s = store.state;
  const contact = (id) => s.contacts.find((c) => eq(c.contact_id, id));
  const invoice = (n) => s.invoices.find((v) => eq(v.invoice_number, n));
  const missing = (TOOLS.find((t) => t.name === name)?.inputSchema.required || []).filter((k) => args[k] === undefined || args[k] === "");
  if (missing.length) return fail(`Missing required field: ${missing.join(", ")}`);

  switch (name) {
    case "list_contacts": {
      const rows = args.query ? s.contacts.filter((c) => has(c.name, args.query) || has(c.email, args.query) || has(c.phone, args.query)) : s.contacts;
      return ok({ contacts: rows, count: rows.length });
    }
    case "get_contact": {
      const c = contact(args.contact_id);
      return c ? ok({ contact: c }) : fail(`Contact ${args.contact_id} not found`);
    }
    case "create_contact": {
      if (!String(args.email).includes("@")) return fail("email must be a valid email address");
      const c = { contact_id: `c_${s.nextContact++}`, name: String(args.name).trim(), email: String(args.email).trim(), phone: args.phone ? String(args.phone) : "", company: args.company ? String(args.company) : "" };
      s.contacts.push(c);
      return ok({ contact: c, message: `Contact ${c.name} created` });
    }
    case "update_contact": {
      const c = contact(args.contact_id);
      if (!c) return fail(`Contact ${args.contact_id} not found`);
      const fields = ["name", "email", "phone", "company"].filter((k) => args[k] !== undefined);
      if (!fields.length) return fail("Nothing to update: give name, email, phone or company");
      for (const k of fields) c[k] = String(args[k]).trim();
      for (const v of s.invoices) if (v.customer_id === c.contact_id) v.customer_name = c.name;
      return ok({ contact: c, updated: fields });
    }
    case "delete_contact": {
      const c = contact(args.contact_id);
      if (!c) return fail(`Contact ${args.contact_id} not found`);
      s.contacts = s.contacts.filter((x) => x !== c);
      return ok({ deleted: c.contact_id, name: c.name });
    }
    case "list_invoices": {
      if (args.status && !STATUSES.includes(args.status)) return fail(`status must be one of ${STATUSES.join(", ")}`);
      const rows = s.invoices.filter((v) => (!args.customer_id || eq(v.customer_id, args.customer_id)) && (!args.status || v.status === args.status));
      return ok({ invoices: rows, count: rows.length });
    }
    case "get_invoice": {
      const v = invoice(args.invoice_number);
      return v ? ok({ invoice: v }) : fail(`Invoice ${args.invoice_number} not found`);
    }
    case "create_invoice": {
      const c = contact(args.customer_id);
      if (!c) return fail(`Customer ${args.customer_id} not found`);
      const amount = Number(args.amount);
      if (!(amount > 0)) return fail("amount must be a positive number");
      const v = { invoice_number: `INV-${s.nextInvoice++}`, customer_id: c.contact_id, customer_name: c.name, amount, currency: "INR", status: "unpaid", date: args.date || new Date().toISOString().slice(0, 10) };
      s.invoices.push(v);
      return ok({ invoice: v, message: `Invoice ${v.invoice_number} created` });
    }
    case "update_invoice_status": {
      const v = invoice(args.invoice_number);
      if (!v) return fail(`Invoice ${args.invoice_number} not found`);
      if (!STATUSES.includes(args.status)) return fail(`status must be one of ${STATUSES.join(", ")}`);
      const from = v.status;
      v.status = args.status;
      return ok({ invoice: v, from, to: v.status });
    }
    case "search_records": {
      const q = args.query;
      const contacts = s.contacts.filter((c) => has(c.name, q) || has(c.email, q) || has(c.phone, q));
      const invoices = s.invoices.filter((v) => has(v.invoice_number, q) || has(v.customer_name, q));
      return ok({ contacts, invoices, count: contacts.length + invoices.length });
    }
    default:
      return fail(`Unknown tool: ${name}`);
  }
}
