import { beforeEach, expect, test } from "vitest";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { button, click, openPage, sent, server, type } from "../test-utils";
import { previewHtml } from "./widget";

const SETTINGS = { assistantName: "Bookie", avatarUrl: "", welcomeMessage: "Hi", brandColor: "#112233", logoUrl: "", position: "right", launcherIcon: "chat", launcherImageUrl: "", showOn: "all", pagePatterns: [], allowedDomains: ["acme.test"], debugMode: "off", tone: "friendly", apiBaseUrl: "https://x" };
const IDENTITY = { configured: true, masked: "cws_••••1234", enforced: false, defaultRole: "", roles: ["admin", "viewer"], companyId: "co_1" };
const KEY = { id: "k1", prefix: "ck_live_ab", name: "Website", createdAt: "2026-12-01T10:00:00Z" };
beforeEach(() => Object.assign(server.replies, { "GET /settings": SETTINGS, "GET /widget/identity": IDENTITY, "GET /api-keys": [KEY, { ...KEY, id: "k0", prefix: "ck_old", revokedAt: "2026-12-02" }] }));

test("the look is previewed at once and saved with only this page's settings", async () => {
  server.replies["PATCH /settings"] = (b) => ({ ...SETTINGS, ...b, allowedDomains: ["acme.test", "b.test"] });
  openPage("widget");
  await screen.findByLabelText("Brand color");
  type("Brand color", "#ff0000"); fireEvent.click(screen.getByRole("radio", { name: "Bottom left" }));
  type("Show the widget on", "only"); type("Page paths", "/docs/*\n\n /app "); type("Allowed website domains", "acme.test, b.test");
  screen.getByText("Unsaved changes");
  await waitFor(() => expect(screen.getByTitle("Widget preview").getAttribute("srcdoc")).toContain('"brandColor":"#ff0000"'));
  expect(sent("PATCH /settings")).toHaveLength(0);
  click("Save"); await screen.findByText(/picks up the changes/);
  expect(sent("PATCH /settings")).toEqual([{ brandColor: "#ff0000", logoUrl: "", position: "left", launcherIcon: "chat", launcherImageUrl: "", showOn: "only", pagePatterns: ["/docs/*", "/app"], allowedDomains: "acme.test, b.test" }]);
  expect(screen.queryByText("Unsaved changes")).toBeNull();
});

test("a setting can't break out of the preview's script; a half-typed color isn't used", () => {
  const html = previewHtml({ ...SETTINGS, welcomeMessage: "</script><script>alert(1)</script>" }, { ...SETTINGS, brandColor: "#12" }, true);
  expect(html).not.toContain("<script>alert"); expect(html).toContain('"brandColor":"#112233"'); expect(html).toContain("w.open()");
  expect(previewHtml(SETTINGS, SETTINGS, false)).not.toContain("w.open()");
});

test("owner: a new site key is shown once, in the snippet, and gone when revoked", async () => {
  let keys = [KEY];
  Object.assign(server.replies, { "GET /api-keys": () => keys, "POST /api-keys": () => { keys = [KEY, { ...KEY, id: "k2", prefix: "ck_live_cd" }]; return { id: "k2", key: "ck_live_FULL" }; }, "DELETE /api-keys/k2": () => { keys = [KEY]; return {}; } });
  openPage("widget");
  fireEvent.click(await screen.findByRole("button", { name: "Create a site key" }));
  await screen.findByText('"ck_live_FULL"');
  await waitFor(() => expect(screen.getAllByRole("button", { name: "Revoke" })[1].disabled).toBe(false));
  fireEvent.click(screen.getAllByRole("button", { name: "Revoke" })[1]);
  click("Revoke", within(await screen.findByRole("alertdialog")));
  await waitFor(() => expect(sent("DELETE /api-keys/k2")).toHaveLength(1));
  await screen.findByText('"YOUR_SITE_KEY"');
});

test("owner: rotating the secret asks first and shows it once; signed tokens can be required and checked", async () => {
  Object.assign(server.replies, { "POST /widget/identity/secret": { secret: "cws_FULL" }, "PATCH /settings": SETTINGS, "POST /widget/identity/verify": { valid: false, error: "The token has expired." } });
  openPage("widget");
  fireEvent.click(await screen.findByRole("button", { name: "Rotate" }));
  expect(sent("POST /widget/identity/secret")).toHaveLength(0);
  click("Rotate", within(await screen.findByRole("alertdialog")));
  await screen.findByText("cws_FULL"); expect(sent("POST /widget/identity/secret")).toEqual([{ rotate: true }]);
  await waitFor(() => expect(screen.getByLabelText(/Require a signed token/).disabled).toBe(false));
  fireEvent.click(screen.getByLabelText(/Require a signed token/));
  await waitFor(() => expect(sent("PATCH /settings")).toEqual([{ identityEnforced: true, identityDefaultRole: "" }]));
  type("Paste a token your server made", " abc "); click("Verify");
  await screen.findByText("Rejected: The token has expired."); expect(sent("POST /widget/identity/verify")).toEqual([{ token: "abc" }]);
});

test("agent: no buttons for site keys or the secret; without a secret, tokens can't be required", async () => {
  server.replies["GET /widget/identity"] = { ...IDENTITY, configured: false, masked: null };
  openPage("widget", "agent");
  await screen.findByText("Not created yet"); await screen.findByText(/ck_live_ab/);
  expect(screen.queryByText(/ck_old/)).toBeNull();
  for (const name of ["Create a site key", "Revoke", "Rotate", "Create secret"]) expect(screen.queryByRole("button", { name })).toBeNull();
  expect(screen.getByLabelText(/Require a signed token/).disabled).toBe(true);
});

test("a refused debug mode change goes back to the saved value", async () => {
  server.replies["PATCH /settings"] = [500, { error: "Something went wrong" }];
  openPage("widget");
  fireEvent.change(await screen.findByLabelText("Show raw tool calls in the widget"), { target: { value: "on" } });
  await screen.findByText("Something went wrong");
  expect(screen.getByLabelText("Show raw tool calls in the widget").value).toBe("off");
  expect(sent("PATCH /settings")).toEqual([{ debugMode: "on" }]); expect(button("Save")).toBeTruthy();
});
