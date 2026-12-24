import { expect, test } from "vitest";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { button, click, openPage, sent, server, type } from "../test-utils";

const action = (id, more) => ({ id, label: id, module: "Contacts", source: "openapi", sourceRef: `GET /${id}`, risk: "read", enabled: false, requiresConfirmation: false, allowedRoles: [], reviewState: "approved", ...more });
const LIST = [action("list-contacts"), action("delete-contact", { risk: "destructive", requiresConfirmation: true, confirmationLocked: true }), action("odd-tool", { module: "Zeta", source: "mcp", suspicious: true })];
const view = (actions = LIST, more) => ({ actions, modules: ["Contacts", "Zeta"], roles: ["admin", "sales"], trainingActions: null, ...more });
const sw = (name) => screen.getByRole("switch", { name });
const flip = (a, change) => view(LIST.map((x) => (x.id === a ? { ...x, ...change } : x)), { changed: [a] });

test("a switch is saved at once; when the server refuses, it stays as it was and the reason is shown", async () => {
  server.replies["GET /ai-actions"] = view();
  server.replies["PATCH /ai-actions"] = (b) => (b.enabled ? flip("list-contacts", { enabled: true }) : [403, { error: "Only the account owner can change actions." }]);
  openPage("ai-actions");
  await screen.findByText("list-contacts");
  fireEvent.click(sw("Enabled: list-contacts"));
  await waitFor(() => expect(sw("Enabled: list-contacts").getAttribute("aria-checked")).toBe("true"));
  expect(sent("PATCH /ai-actions")).toEqual([{ ids: ["list-contacts"], enabled: true }]);
  await waitFor(() => expect(sw("Enabled: list-contacts").disabled).toBe(false));
  fireEvent.click(sw("Enabled: list-contacts"));
  await screen.findByText("Only the account owner can change actions.");
  expect(sw("Enabled: list-contacts").getAttribute("aria-checked")).toBe("true");
  expect(sw("Asks first: delete-contact").disabled).toBe(true); // locked
  expect(screen.queryByRole("switch", { name: "Anonymous visitors: delete-contact" })).toBeNull();
});

test("a flagged tool asks before it is turned on", async () => {
  server.replies["GET /ai-actions"] = view(); server.replies["PATCH /ai-actions"] = flip("odd-tool", { enabled: true });
  openPage("ai-actions");
  await screen.findByText("odd-tool");
  fireEvent.click(sw("Enabled: odd-tool"));
  fireEvent.click(button("Cancel", within(await screen.findByRole("alertdialog"))));
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  expect(sent("PATCH /ai-actions")).toHaveLength(0);
  fireEvent.click(sw("Enabled: odd-tool"));
  fireEvent.click(button("Turn on anyway", within(await screen.findByRole("alertdialog"))));
  await waitFor(() => expect(sent("PATCH /ai-actions")).toEqual([{ ids: ["odd-tool"], enabled: true, acknowledgeWarning: true }]));
});

test("roles: ticked and typed ones are saved together", async () => {
  server.replies["GET /ai-actions"] = view(); server.replies["PATCH /ai-actions"] = flip("list-contacts", { allowedRoles: ["sales", "ops"] });
  openPage("ai-actions");
  await screen.findByText("list-contacts");
  click("Allowed roles: list-contacts");
  fireEvent.click(await screen.findByRole("checkbox", { name: "sales" })); type("Other roles", "ops, sales , "); click("Save roles");
  await waitFor(() => expect(button("Allowed roles: list-contacts").textContent).toBe("sales, ops"));
  expect(sent("PATCH /ai-actions")).toEqual([{ ids: ["list-contacts"], allowedRoles: ["sales", "ops"] }]);
});

test("filters narrow the list; a bulk change is confirmed first", async () => {
  server.replies["GET /ai-actions"] = view(); server.replies["POST /ai-actions/bulk"] = view(LIST, { changed: [] });
  openPage("ai-actions");
  await screen.findByText("Showing 3 of 3 actions · 0 on");
  type("Risk", "destructive");
  await screen.findByText("Showing 1 of 3 actions · 0 on");
  type("Search actions", "nothing like it");
  await screen.findByText("No actions match these filters.");
  click("Disable all destructive actions"); fireEvent.click(button("Apply", within(await screen.findByRole("alertdialog"))));
  await screen.findByText("Nothing to change.");
  expect(sent("POST /ai-actions/bulk")).toEqual([{ op: "disable-destructive" }]);
});

test("an agent sees everything read-only", async () => {
  server.replies["GET /ai-actions"] = view();
  openPage("ai-actions", "agent");
  await screen.findByText("list-contacts");
  expect(screen.getAllByRole("switch").every((s) => s.disabled)).toBe(true);
  expect(screen.queryByRole("button", { name: /all read actions/ })).toBeNull();
  click("Allowed roles: list-contacts");
  expect((await screen.findByRole("checkbox", { name: "sales" })).disabled).toBe(true);
  expect(screen.queryByRole("button", { name: "Save roles" })).toBeNull();
});
