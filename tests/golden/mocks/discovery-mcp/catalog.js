// Discovery mock: the 60 hidden tools behind execute_tool (10 real + list_organizations + 49 Zoho Books-like decoys),
// shared by both layouts ("search": plain names; "catalog": BooksDemo_<name>, grouped into 3 features).
// Hidden tools take Zoho-style containers: query_params (organization_id, filters), path_variables (ids), body (fields).

import { TOOLS as FLAT_TOOLS, callTool as flatCall } from "../flat-mcp/tools.js";

// "catalog" layout: one product; every hidden tool is listed as <PRODUCT>_<name> and sits in one feature
export const PRODUCT = "BooksDemo";
export const FEATURES = [
  { name: "contacts", description: "Customers, contact persons, groups and addresses" },
  { name: "invoices", description: "Invoices, estimates, credit notes, payments and sales orders" },
  { name: "settings", description: "Organization, vendors, items, expenses, taxes and other settings" },
];
const INVOICE_WORDS = /invoice|estimate|credit|payment|sales_order/;
export const featureOf = (name) => (/contact/.test(name) && !INVOICE_WORDS.test(name) ? "contacts" : INVOICE_WORDS.test(name) ? "invoices" : "settings");

export const ORGANIZATION = { organization_id: "60012345", name: "Golden Discovery Co", currency_code: "INR", is_default_org: true };

const READ = { readOnlyHint: true, destructiveHint: false };
const WRITE = { readOnlyHint: false, destructiveHint: false };
const DESTRUCTIVE = { readOnlyHint: false, destructiveHint: true };
const ORG_PROP = { organization_id: { type: "string", description: "ID of the organization" } };
const ID_KEYS = new Set(["contact_id", "invoice_number"]);

const obj = (properties, required = []) => ({ type: "object", properties, required, additionalProperties: false });
const ok = (data) => ({ content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data });
const fail = (message) => ({ content: [{ type: "text", text: message }], isError: true });

// Zoho-style schema: required ids → path_variables (create_*: body), read filters → query_params, write fields → body;
// org always in query_params
function containerSchema({ name, props = {}, required = [], read }) {
  const pick = (keep) => Object.fromEntries(Object.entries(props).filter(([k]) => keep(k)));
  const req = (p) => required.filter((k) => k in p);
  const isId = (k) => ID_KEYS.has(k) || k.endsWith("_id");
  const path = name.startsWith("create_") ? {} : pick((k) => isId(k) && required.includes(k));
  const rest = pick((k) => !(k in path));
  const query = { ...ORG_PROP, ...(read ? rest : {}) };
  const properties = { query_params: obj(query, ["organization_id", ...req(read ? rest : {})]) };
  const top = ["query_params"];
  if (Object.keys(path).length) { properties.path_variables = obj(path, req(path)); if (req(path).length) top.push("path_variables"); }
  if (!read && Object.keys(rest).length) { properties.body = obj(rest, req(rest)); if (req(rest).length) top.push("body"); }
  return obj(properties, top);
}

const flatten = (args) => ({ ...(args.path_variables || {}), ...(args.query_params || {}), ...(args.body || {}) });

// [name, description, kind (r | w | d), business props (Zoho-like)]
const DECOYS = [
  ["create_contact_person", "Create a contact person under an existing contact.", "w", { contact_id: "Parent contact id", first_name: "First name", email: "Email" }],
  ["update_contact_person", "Update a contact person of a contact.", "w", { contact_person_id: "Contact person id", email: "Email", phone: "Phone" }],
  ["delete_contact_person", "Delete a contact person.", "d", { contact_person_id: "Contact person id" }],
  ["list_contact_persons", "List the contact persons of a contact.", "r", { contact_id: "Contact id" }],
  ["get_contact_person", "Get a contact person's details.", "r", { contact_person_id: "Contact person id" }],
  ["list_contact_groups", "List contact groups.", "r", {}],
  ["create_contact_group", "Create a contact group.", "w", { group_name: "Group name" }],
  ["get_contact_address", "Get the billing and shipping address of a contact.", "r", { contact_id: "Contact id" }],
  ["update_contact_address", "Update an additional address of a contact.", "w", { contact_id: "Contact id", address: "Street address", city: "City" }],
  ["list_contact_addresses", "List all additional addresses of a contact.", "r", { contact_id: "Contact id" }],
  ["mark_contact_as_active", "Mark a contact as active.", "w", { contact_id: "Contact id" }],
  ["mark_contact_as_inactive", "Mark a contact as inactive.", "w", { contact_id: "Contact id" }],
  ["email_contact_statement", "Email a statement of account to a contact.", "w", { contact_id: "Contact id", to_mail_ids: "Recipient emails" }],
  ["list_contact_comments", "List the comments and history of a contact.", "r", { contact_id: "Contact id" }],
  ["enable_contact_portal", "Enable client portal access for a contact.", "w", { contact_id: "Contact id" }],
  ["create_recurring_invoice", "Create a recurring invoice profile.", "w", { customer_id: "Customer id", recurrence_name: "Profile name", amount: "Amount" }],
  ["list_recurring_invoices", "List recurring invoice profiles.", "r", {}],
  ["mark_invoice_as_sent", "Mark a draft invoice as sent.", "w", { invoice_id: "Invoice id" }],
  ["mark_invoice_as_void", "Void an invoice.", "w", { invoice_id: "Invoice id" }],
  ["email_invoice", "Email an invoice to the customer.", "w", { invoice_id: "Invoice id", to_mail_ids: "Recipient emails" }],
  ["list_invoice_payments", "List the payments recorded against an invoice.", "r", { invoice_id: "Invoice id" }],
  ["list_invoice_comments", "List the comments and history of an invoice.", "r", { invoice_id: "Invoice id" }],
  ["create_invoice_comment", "Add a comment to an invoice.", "w", { invoice_id: "Invoice id", description: "Comment text" }],
  ["get_invoice_attachment", "Get the file attached to an invoice.", "r", { invoice_id: "Invoice id" }],
  ["list_invoice_templates", "List invoice PDF templates.", "r", {}],
  ["update_invoice_template", "Change the PDF template of an invoice.", "w", { invoice_id: "Invoice id", template_id: "Template id" }],
  ["delete_invoice", "Delete an invoice.", "d", { invoice_id: "Invoice id" }],
  ["approve_invoice", "Approve an invoice that is pending approval.", "w", { invoice_id: "Invoice id" }],
  ["submit_invoice_for_approval", "Submit a draft invoice for approval.", "w", { invoice_id: "Invoice id" }],
  ["apply_credits_to_invoice", "Apply customer credits to an invoice.", "w", { invoice_id: "Invoice id", amount_applied: "Amount" }],
  ["list_estimates", "List estimates (quotes).", "r", { customer_id: "Customer id" }],
  ["create_estimate", "Create an estimate (quote) for a customer.", "w", { customer_id: "Customer id", amount: "Amount" }],
  ["list_sales_orders", "List sales orders.", "r", { customer_id: "Customer id" }],
  ["create_sales_order", "Create a sales order for a customer.", "w", { customer_id: "Customer id", amount: "Amount" }],
  ["list_credit_notes", "List credit notes.", "r", { customer_id: "Customer id" }],
  ["create_credit_note", "Create a credit note for a customer.", "w", { customer_id: "Customer id", amount: "Amount" }],
  ["list_customer_payments", "List payments received from customers.", "r", { customer_id: "Customer id" }],
  ["get_customer_payment", "Get a customer payment's details.", "r", { payment_id: "Payment id" }],
  ["list_vendors", "List vendors (suppliers).", "r", {}],
  ["create_vendor", "Create a vendor (supplier).", "w", { vendor_name: "Vendor name", email: "Email" }],
  ["list_bills", "List vendor bills.", "r", { vendor_id: "Vendor id" }],
  ["create_bill", "Create a vendor bill.", "w", { vendor_id: "Vendor id", amount: "Amount" }],
  ["list_items", "List products and services sold.", "r", {}],
  ["create_item", "Create a product or service item.", "w", { name: "Item name", rate: "Price" }],
  ["list_expenses", "List expenses.", "r", {}],
  ["create_expense", "Record an expense.", "w", { account_id: "Expense account id", amount: "Amount" }],
  ["list_projects", "List projects.", "r", { customer_id: "Customer id" }],
  ["list_taxes", "List tax rates.", "r", {}],
  ["list_currencies", "List currencies enabled for the organization.", "r", {}],
];

const decoyTool = ([name, description, kind, fields]) => {
  const props = Object.fromEntries(Object.entries(fields).map(([k, d]) => [k, k === "amount" || k === "rate" || k === "amount_applied" ? { type: "number", description: d } : { type: "string", description: d }]));
  const read = kind === "r";
  // Writes require every field; reads require only the path ids
  const required = read ? Object.keys(props).filter((k) => k.endsWith("_id") && !["customer_id", "vendor_id"].includes(k)) : Object.keys(props);
  return {
    name, description,
    annotations: kind === "r" ? READ : kind === "d" ? DESTRUCTIVE : WRITE,
    inputSchema: containerSchema({ name, props, required, read }),
    run: (args) => read ? ok({ [name.replace(/^(list|get)_/, "")]: [], count: 0 }) : ok({ message: `${name.replace(/_/g, " ")}: done`, ...flatten(args) }),
  };
};

const realTool = (t) => {
  const read = t.annotations.readOnlyHint;
  return {
    name: t.name, description: t.description, annotations: t.annotations,
    inputSchema: containerSchema({ name: t.name, props: t.inputSchema.properties, required: t.inputSchema.required || [], read }),
    run: (args, store) => {
      const { organization_id, ...rest } = flatten(args);
      return flatCall(store, t.name, rest);
    },
  };
};

const contextTool = {
  name: "list_organizations",
  description: "List the organizations the signed-in user belongs to.",
  annotations: READ,
  inputSchema: obj({}),
  noOrg: true,
  run: () => ok({ organizations: [ORGANIZATION] }),
};

export const HIDDEN_TOOLS = [...FLAT_TOOLS.map(realTool), contextTool, ...DECOYS.map(decoyTool)];
export const REAL_TOOLS = FLAT_TOOLS.map((t) => t.name);

// Hidden tool by the name a layout shows: "search" = plain name, "catalog" = <PRODUCT>_<name> (plain name not found)
export function findHidden(name, layout = "search") {
  const prefix = layout === "catalog" ? `${PRODUCT}_` : "";
  if (typeof name !== "string" || !name.startsWith(prefix)) return null;
  return HIDDEN_TOOLS.find((x) => x.name === name.slice(prefix.length)) || null;
}

// Run one hidden tool: org + container checks first, then the handler. → { tool, out, business } (business args for the log)
export function runHidden(store, name, args, layout = "search") {
  const t = findHidden(name, layout);
  const hint = layout === "catalog" ? "Use list_tools to find available tools." : "Use search_tools to find available tools.";
  if (!t) return { tool: null, out: fail(`Tool '${name}' not found. ${hint}`), business: {} };
  const a = args && typeof args === "object" && !Array.isArray(args) ? args : {};
  const { organization_id, ...business } = flatten(a);
  if (!t.noOrg) {
    const org = a.query_params?.organization_id;
    if (org === undefined || org === "") return { tool: t, out: fail("organization_id is required in query_params."), business };
    if (String(org) !== ORGANIZATION.organization_id) return { tool: t, out: fail(`Invalid value passed for organization_id: ${org}.`), business };
  }
  const missing = [];
  for (const box of t.inputSchema.required || []) {
    const sch = t.inputSchema.properties[box];
    if (!a[box] || typeof a[box] !== "object") { missing.push(box); continue; }
    for (const k of sch.required || []) if (a[box][k] === undefined || a[box][k] === "") missing.push(`${box}.${k}`);
  }
  if (missing.length) return { tool: t, out: fail(`Missing required field: ${missing.join(", ")}`), business };
  return { tool: t, out: t.run(a, store), business };
}
