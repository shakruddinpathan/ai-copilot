// The wizard: steps, saving, owner and agent, the assistant, the playground and going live. (MCP servers: mcp.test.jsx)
import { beforeEach, expect, test } from "vitest";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { readStart } from "../../app";
import { button, click, openPage, sent, server, type } from "../../test-utils";
import { defaultRoles } from "./permissions";

const ENTITIES = { invoices: { actions: { list: { method: "GET", path: "/invoices", permission: "inv:read" }, create: { method: "POST", path: "/invoices", permission: "inv:write" } }, fields: { status: { type: "string", enum: ["paid", "unpaid"], description: "State" } } } };
const HELP = { message: "Let's connect your API.", done: 1, total: 9, checklist: [{ id: "company", step: "company", label: "Company details", status: "done" }, { id: "connect", step: "connect", label: "API connection", status: "missing", explain: "No URL yet.", ask: "Please add it." }, { id: "test", step: "test", label: "Tests", status: "failing", retry: true, title: "Key refused", failed: [] }] };
let w;
const steps = (...done) => Object.fromEntries(["company", "connect", "mcp", "discover", "test", "review", "actions", "permissions", "playground", "live"].map((s) => [s, done.includes(s)]));
beforeEach(() => {
  w = { company: {}, connection: { baseUrl: "", specUrl: "", endpointsText: "", authType: "none", credentials: {} }, discovery: null, tests: null, review: { entities: {} }, permissions: null, identity: { secret: false }, live: null, allowedDomains: ["acme.test"], setupMinutes: null, sources: { api: true }, steps: steps(), manifest: { entities: ENTITIES }, effective: { entities: ENTITIES }, training: { ready: true, items: [] } };
  Object.assign(server.replies, { "GET /onboarding": () => structuredClone(w), "GET /onboarding/assistant": HELP, "GET /ai-actions": { actions: [] }, "GET /onboarding/mcp": [], "GET /widget/identity": { configured: false, enforced: false, roles: [], companyId: "co" } });
});
const alerted = async (text) => screen.findByText(text);

test("opens at the first open step; saving goes to the next one with a message, and browser Back works", async () => {
  server.replies["PATCH /onboarding/company"] = () => { w.steps.company = true; return {}; };
  openPage("setup");
  expect((await screen.findByLabelText("Company name")).value).toBe("Acme Books"); // from sign-up
  await waitFor(() => expect(location.hash).toBe("#/setup/company"));
  type("Product name", "Ledger"); click("Save and continue");
  await alerted("Company details saved."); await screen.findByLabelText("API base URL");
  expect(sent("PATCH /onboarding/company")).toEqual([{ companyName: "Acme Books", productName: "Ledger", websiteUrl: "", description: "" }]);
  expect(location.hash).toBe("#/setup/connect"); screen.getByText("1 of 10 steps done");
  act(() => history.back());
  await screen.findByLabelText("Product name"); expect(screen.queryByText("Company details saved.")).toBeNull();
});

test("a refused save stays on the step and keeps what was typed", async () => {
  server.replies["PATCH /onboarding/company"] = [422, { error: "Enter your product name." }];
  openPage("setup/company");
  await screen.findByLabelText("Website URL"); type("Website URL", "https://x.test"); click("Save and continue");
  await alerted("Enter your product name.");
  expect(screen.getByLabelText("Website URL").value).toBe("https://x.test"); expect(button("Save and continue").disabled).toBe(false);
});

test("connect: secrets are never filled in, only sent when typed; no URL skips to MCP without saving", async () => {
  openPage("setup/connect");
  await screen.findByLabelText("API base URL"); click("Save and continue");
  await alerted("No API for now. Connect your MCP server next."); expect(sent("PATCH /onboarding/connection")).toHaveLength(0);
  w.connection = { ...w.connection, baseUrl: "https://api.test", authType: "apiKey", credentials: { headerName: "X-Key", apiKey: "••••9999" }, hasSpecFile: true, specName: "old.json" };
  server.replies["PATCH /onboarding/connection"] = {};
  server.replies["POST /onboarding/mcp/done"] = {}; click("Continue"); await screen.findByText("Run discovery");
  fireEvent.click(screen.getByRole("button", { name: /Connect API/ }));
  const secret = await screen.findByLabelText("API key"); expect(secret.value).toBe(""); expect(secret.placeholder).toBe("••••9999 saved, leave empty to keep");
  click("Remove"); type("Header name", "X-Api"); click("Save and continue");
  await waitFor(() => expect(sent("PATCH /onboarding/connection")).toEqual([{ baseUrl: "https://api.test", specUrl: "", endpointsText: "", authType: "apiKey", credentials: { headerName: "X-Api", apiKey: "" }, removeSpecFile: true }]));
});

test("failed tests must be confirmed before going on", async () => {
  w.tests = { passed: 1, failed: 2, at: "2026-12-01T10:00:00Z", results: [{ entity: "invoices", action: "list", method: "GET", path: "/invoices", status: "failed", httpStatus: 401, error: "Unauthorized" }] };
  openPage("setup/test");
  await screen.findByText("Unauthorized"); click("Continue");
  click("Cancel", within(await screen.findByRole("alertdialog")));
  await alerted("Fix the failed checks, then run the tests again."); expect(location.hash).toBe("#/setup/test");
  click("Continue"); click("Continue", within(await screen.findByRole("alertdialog")));
  await screen.findByLabelText("Display name for invoices");
});

test("review sends every entity, action and description", async () => {
  w.review.entities = { invoices: { actions: { create: false }, fields: { status: "Old" } } };
  server.replies["PUT /onboarding/review"] = {};
  openPage("setup/review");
  await screen.findByLabelText("Display name for invoices"); type("Display name for invoices", "Bills"); type("Description of invoices.status", "Paid or not");
  click("Save and continue"); await alerted("Review saved.");
  expect(sent("PUT /onboarding/review")).toEqual([{ entities: { invoices: { enabled: true, label: "Bills", actions: { list: true, create: false }, fields: { status: "Paid or not" } } } }]);
});

test("approve actions: safe ones per group, a delete only after confirming; the rest is named as off", async () => {
  const act1 = { id: "a1", label: "Create invoice", module: "Invoices", risk: "write", enabled: false }, del = { id: "a2", label: "Delete invoice", module: "Invoices", risk: "destructive", confirmationLocked: true, enabled: false };
  server.replies["GET /ai-actions"] = () => ({ actions: [{ ...act1 }, { ...del }, { id: "a3", label: "List", module: "Invoices", risk: "read", enabled: true }] });
  server.replies["POST /ai-actions/bulk"] = () => { act1.enabled = true; return {}; }; server.replies["PATCH /ai-actions"] = () => { del.enabled = true; return {}; }; server.replies["POST /onboarding/actions/done"] = {};
  openPage("setup/actions");
  fireEvent.click(await screen.findByRole("button", { name: "Turn on 1 safe change" }));
  await screen.findByRole("button", { name: "Turn off: Create invoice" });
  expect(sent("POST /ai-actions/bulk")).toEqual([{ op: "enable-safe-writes", module: "Invoices" }]);
  await waitFor(() => expect(button("Turn on: Delete invoice").disabled).toBe(false));
  click("Turn on: Delete invoice"); const dialog = await screen.findByRole("alertdialog"); expect(sent("PATCH /ai-actions")).toHaveLength(0);
  click("Cancel", within(dialog)); await waitFor(() => expect(button("Continue").disabled).toBe(false)); expect(sent("PATCH /ai-actions")).toHaveLength(0);
  click("Continue"); await alerted(/1 change is still off; you can turn it on later/);
});

test("roles: found in the API, edited, and sent with the chosen way to sign in", async () => {
  expect(defaultRoles(w)).toEqual({ admin: ["invoices:list", "invoices:create"], viewer: ["invoices:list"] });
  w.manifest.auth = { roles: { boss: ["*"], clerk: ["inv:read"] }, meEndpoint: "/me" };
  server.replies["PUT /onboarding/permissions"] = {};
  openPage("setup/permissions");
  await screen.findByText("Create secret"); // signed token: the widget secret is right here
  fireEvent.click(screen.getByRole("radio", { name: /roles mapped here/ }));
  fireEvent.click(screen.getByLabelText("clerk may invoices:create")); click("Remove role boss");
  type("New role name", "support"); fireEvent.keyDown(screen.getByLabelText("New role name"), { key: "Enter" });
  screen.getByLabelText("support may invoices:list"); expect(sent("PUT /onboarding/permissions")).toHaveLength(0);
  click("Save and continue"); await alerted("Saved. Try it out in the playground.");
  expect(sent("PUT /onboarding/permissions")).toEqual([{ mode: "roles", meEndpoint: "/me", roleField: "role", permissionsField: "permissions", roles: { clerk: ["invoices:list", "invoices:create"], support: [] } }]);
});

test("playground: a change runs only after Confirm, as the chosen role", async () => {
  w.permissions = { mode: "token", roles: { clerk: [] } };
  server.replies["POST /onboarding/playground"] = ({ confirm }) => (confirm ? { reply: "Created." } : { reply: "Create it?", pending: { id: 1 } });
  openPage("setup/playground");
  await screen.findByLabelText("Test as"); type("Test as", "clerk"); type("Message", "new invoice"); click("Send");
  await screen.findByText("Create it?"); click("Confirm"); await screen.findByText("Created.");
  expect(sent("POST /onboarding/playground")).toEqual([{ message: "new invoice", asRole: "clerk" }, { message: "", confirm: true, asRole: "clerk" }]);
  expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
  expect(server.calls.filter(([k]) => k === "GET /onboarding/assistant").length).toBeGreaterThan(1); // "Try it out" is checked again
});

test("go live: blocked until training is done, then the snippet stays while the panel is open", async () => {
  w.steps = steps("connect", "discover"); w.training = { ready: false, items: [{ label: "Human handoff set", required: true, done: false }] };
  const view = openPage("setup/live");
  expect((await screen.findByRole("button", { name: "Go live and generate snippet" })).disabled).toBe(true); screen.getByText("Training: Human handoff set"); screen.getByText(/No sign-in set up/);
  view.unmount(); w.training.ready = true;
  server.replies["POST /onboarding/go-live"] = () => { w.live = { at: "2026-12-01T10:00:00Z", keyPrefix: "pk_ab" }; return { snippet: '<script data-site-key="pk_FULL"></script>', setupMinutes: 65, warnings: ["Visitors are anonymous."] }; };
  openPage("setup/live"); type(await screen.findByLabelText("Allowed website domains") && "Allowed website domains", "b.test"); click("Go live and generate snippet");
  await alerted("Your copilot is live. Setup took 1 h 5 min. Add the snippet to your site. Visitors are anonymous.");
  screen.getByText('"pk_FULL"'); expect(sent("POST /onboarding/go-live")).toEqual([{ allowedDomains: "b.test" }]);
  fireEvent.click(screen.getByRole("button", { name: "Back" })); await screen.findByLabelText("Message");
  fireEvent.click(screen.getByRole("button", { name: /Go live/ })); await screen.findByText('"pk_FULL"');
});

test("agent: owner steps can be looked at and passed, never saved", async () => {
  openPage("setup/review", "agent");
  await alerted(/Only the account owner can change this step/);
  expect(screen.getByLabelText("Display name for invoices").closest("fieldset").disabled).toBe(true);
  click("Next"); await screen.findByText("No actions yet. Connect your API or an MCP server first.");
  expect(server.calls.filter(([k]) => !k.startsWith("GET"))).toEqual([]);
});

test.each(["connect", "review", "permissions", "actions", "live"])("agent: %s is locked, as on the server", async (step) => {
  openPage(`setup/${step}`, "agent");
  await alerted(/Only the account owner can change this step/);
  expect([...document.querySelectorAll("main input, main select, main textarea")].filter((e) => !e.closest("fieldset:disabled") && !e.disabled && !e.closest('[aria-label*="ssistant"], aside')).map((e) => e.outerHTML)).toEqual([]);
});

test("assistant: opens a step, retries a check, answers a question", async () => {
  server.replies["POST /onboarding/assistant/retry"] = { ...HELP, message: "Still refused." };
  server.replies["POST /onboarding/assistant"] = { ...HELP, reply: "The key is wrong." };
  openPage("setup/company");
  fireEvent.click(await screen.findByRole("button", { name: "Retry: Tests" })); await screen.findByText("Still refused.");
  expect(sent("POST /onboarding/assistant/retry")).toEqual([{ step: "test" }]);
  await waitFor(() => expect(button("Ask").disabled).toBe(false));
  type("Ask the setup assistant", "Why?"); click("Ask"); await screen.findByText("The key is wrong.");
  click("Open: API connection"); await screen.findByLabelText("API base URL");
});

test("links from the demo and back from an MCP sign-in open the MCP step once", async () => {
  history.replaceState(null, "", "/admin?start=api"); expect(readStart().view).toBe("signup"); expect(location.search + location.hash).toBe("#/setup/connect");
  history.replaceState(null, "", "/admin?mcp=error#/setup"); readStart(); expect(location.search + location.hash).toBe("#/setup/mcp?signin=error");
  openPage("setup/mcp?signin=error");
  await alerted(/Signing in to the MCP server didn't work/); await waitFor(() => expect(location.hash).toBe("#/setup/mcp"));
});
