// The wizard's MCP step: add, edit, test, groups to import, tool approval, context, owner and agent.
import { beforeEach, expect, test, vi } from "vitest";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { button, click, openPage, sent, server, type } from "../../test-utils";
import { goTo, toolTitle } from "@/lib/mcp";

const STEPS = Object.fromEntries(["company", "connect", "mcp", "discover", "test", "review", "actions", "permissions", "playground", "live"].map((s) => [s, false]));
const tool = (id, extra) => ({ id, name: id, riskLevel: "read", enabled: false, reviewState: "new", description: `About ${id}`, ...extra });
let conn;
beforeEach(() => {
  conn = { id: "m1", name: "Zeta", status: "connected", serverUrl: "zeta.test/****", transport: "streamable_http", authType: "none", tools: [], lastSyncedAt: "2026-12-01T10:00:00Z", style: "flat", context: { org: "1" } };
  Object.assign(server.replies, { "GET /onboarding": { connection: {}, steps: STEPS, manifest: { entities: {} }, sources: {} }, "GET /onboarding/assistant": { message: "", done: 0, total: 0, checklist: [] }, "GET /onboarding/mcp": () => [structuredClone(conn)] });
});
const idle = () => waitFor(() => expect(button("Continue").disabled).toBe(false));

test("add a server: only the chosen sign-in's fields are sent; the step waits for the open form", async () => {
  server.replies["GET /onboarding/mcp"] = []; server.replies["POST /onboarding/mcp"] = { id: "m2", name: "Billing" };
  openPage("setup/mcp");
  fireEvent.click(await screen.findByRole("button", { name: "Add MCP server" })); click("Continue");
  await screen.findByText(/Save or cancel the MCP server/); expect(sent("POST /onboarding/mcp/done")).toHaveLength(0); await idle();
  type("Name", "Billing"); type("Server URL", " https://b.test/mcp "); type("Authentication", "custom_headers");
  type("Header 1 name", "X-Key"); type("Header 1 value", "s3cret"); click("Add header"); type("Header 2 name", "X-Org"); type("Header 2 value", "7");
  click("Add server"); await screen.findByText("Billing saved. Press Test connection to check it.");
  expect(sent("POST /onboarding/mcp")).toEqual([{ name: "Billing", transport: "streamable_http", protocolMode: "auto", authType: "custom_headers", auth: { headers: [{ name: "X-Key", value: "s3cret" }, { name: "X-Org", value: "7" }] }, toolTimeoutMs: 25000, serverUrl: "https://b.test/mcp" }]);
});

test("edit: the saved URL and secret are kept unless typed; a new style is applied at once", async () => {
  Object.assign(conn, { authType: "bearer", auth: { saved: ["token"] } });
  Object.assign(server.replies, { "PATCH /onboarding/mcp/m1": { id: "m1", name: "Zeta" }, "POST /onboarding/mcp/m1/discover": {} });
  openPage("setup/mcp");
  fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
  expect(screen.getByLabelText("Bearer token").value).toBe(""); expect(screen.getByLabelText("Server URL").value).toBe("");
  const form = screen.getByRole("form", { name: "Edit Zeta" }); fireEvent.change(within(form).getByLabelText("Server style"), { target: { value: "hybrid" } }); click("Save", within(form));
  await screen.findByText(/Zeta saved/); const [body] = sent("PATCH /onboarding/mcp/m1");
  expect(body).toMatchObject({ auth: { token: "" }, style: "hybrid" }); expect(body).not.toHaveProperty("serverUrl"); expect(sent("POST /onboarding/mcp/m1/discover")).toHaveLength(1);
});

test("a failed test shows its error and loads the server's own state again", async () => {
  server.replies["POST /onboarding/mcp/m1/test"] = () => { Object.assign(conn, { status: "error", errorType: "AUTH_FAILED", lastError: "Key refused" }); return [502, { error: "Could not connect" }]; };
  openPage("setup/mcp"); fireEvent.click(await screen.findByRole("button", { name: "Test connection" }));
  await screen.findByText("Could not connect"); await screen.findByText("Key refused"); screen.getByText("Sign-in failed");
});

test("a large server: the suggested groups are imported, or the ones picked", async () => {
  Object.assign(conn, { featuresPending: true, features: [{ key: "a", product: "Books", group: "Invoices", count: 200, limit: 150, suggested: true }, { key: "b", product: "Books", group: "Taxes", count: 5 }, { key: "c", product: "CRM", group: "Deals", count: 7 }] });
  server.replies["POST /onboarding/mcp/m1/features"] = () => ({ name: "Zeta", tools: [], summary: { tools: 157, features: 2, approved: 60 } });
  openPage("setup/mcp");
  await screen.findByText("1 group selected · about 150 tools"); type("Search groups of Zeta", "deal");
  expect(screen.queryByLabelText("Taxes")).toBeNull(); fireEvent.click(screen.getByLabelText("Deals")); type("Search groups of Zeta", "");
  screen.getByText("2 groups selected · about 157 tools"); click("Import tools");
  await screen.findByText("Zeta: 157 tools in 2 features · 60 approved."); expect(sent("POST /onboarding/mcp/m1/features")).toEqual([{ features: ["a", "c"] }]);
  await idle(); click("Clear"); click("Import tools"); await screen.findByText("Pick at least one group."); expect(sent("POST /onboarding/mcp/m1/features")).toHaveLength(1);
});

test("tools: filtered, paged, approved in bulk; a flagged one needs an extra yes", async () => {
  conn.tools = [...Array.from({ length: 30 }, (_, i) => tool(`list_${String(i).padStart(2, "0")}`, { feature: "Books › Lists" })), tool("evil", { riskLevel: "write", suspicious: true, warning: "Looks like instructions", feature: "Other" })];
  Object.assign(server.replies, { "PATCH /onboarding/mcp/m1/tools/evil": {}, "POST /onboarding/mcp/m1/tools/bulk": { changed: 30, skipped: 0 } });
  openPage("setup/mcp"); await screen.findByText("Looks like instructions");
  expect(screen.queryByText("List 25")).toBeNull(); click("Next"); screen.getByText("List 25"); screen.getByText("26–30 of 30");
  click("Approve all Read (30)"); await screen.findByText("30 tools approved."); expect(sent("POST /onboarding/mcp/m1/tools/bulk")).toEqual([{ group: "Books › Lists", action: "approve_read" }]);
  type("Filter by status", "flagged"); expect(screen.queryByText("List 25")).toBeNull(); await idle();
  click("Approve: Evil"); const dialog = await screen.findByRole("alertdialog"); expect(sent("PATCH /onboarding/mcp/m1/tools/evil")).toHaveLength(0);
  click("Turn on anyway", within(dialog)); await waitFor(() => expect(sent("PATCH /onboarding/mcp/m1/tools/evil")).toEqual([{ enabled: true, acknowledgeWarning: true }]));
});

test("several organizations: one is picked and the checks run again", async () => {
  Object.assign(conn, { contextOverrides: { region: "eu" }, contextChoices: [{ key: "org_id", label: "organization", options: [{ value: "1", label: "Acme" }, { value: "2", label: "Beta" }] }] });
  Object.assign(server.replies, { "PATCH /onboarding/mcp/m1": {}, "POST /onboarding/mcp/m1/recheck": {} });
  openPage("setup/mcp"); fireEvent.change(await screen.findByLabelText("organization"), { target: { value: "2" } }); click("Use this organization");
  await waitFor(() => expect(sent("POST /onboarding/mcp/m1/recheck")).toHaveLength(1)); expect(sent("PATCH /onboarding/mcp/m1")).toEqual([{ context: { region: "eu", org_id: "2" } }]);
  await idle(); type(/^Your values/, "region = us\nbad line\nurl=a=b"); click("Save context");
  await waitFor(() => expect(sent("PATCH /onboarding/mcp/m1")[1]).toEqual({ context: { region: "us", url: "a=b" } }));
});

test("OAuth goes to the vendor; only http(s) addresses are opened", async () => {
  Object.assign(conn, { authType: "oauth", auth: {}, status: "pending", lastSyncedAt: null });
  const go = vi.spyOn(goTo, "url").mockImplementation(() => {}); server.replies["POST /onboarding/mcp/m1/oauth"] = { authorizationUrl: "javascript:alert(1)" };
  openPage("setup/mcp"); fireEvent.click(await screen.findByRole("button", { name: "Connect" })); await idle(); expect(go).not.toHaveBeenCalled(); expect(button("Test connection").disabled).toBe(true);
  server.replies["POST /onboarding/mcp/m1/oauth"] = { authorizationUrl: "https://v.test/login" }; click("Connect"); await waitFor(() => expect(go).toHaveBeenCalledWith("https://v.test/login"));
});

test("agent: may look, test and re-run discovery, nothing else", async () => {
  Object.assign(conn, { authType: "oauth", auth: { signedIn: true }, tools: [tool("list_x")], features: [{ key: "a", group: "Invoices", count: 2, selected: true, cut: true, imported: 1 }] });
  openPage("setup/mcp", "agent"); expect((await screen.findByRole("button", { name: "Test connection" })).disabled).toBe(false); button("Re-run discovery");
  for (const name of ["Edit", "Remove", "Sign in again", "Add MCP server", "Import tools", "Import the rest", "Save context", /^Approve(:| all)/, /^Select/]) expect(screen.queryByRole("button", { name })).toBeNull();
  expect(screen.getByLabelText("Server style").disabled).toBe(true); expect(screen.getByLabelText("Invoices").disabled).toBe(true);
});

test("tool names become readable titles", () => {
  expect(toolTitle({ name: "ZohoBooks_get_contact_person" })).toBe("Get contact person"); expect(toolTitle({ name: "zeta_listDeals" }, { name: "Zeta" })).toBe("List deals"); expect(toolTitle({ name: "x", title: "Nice" })).toBe("Nice");
});
