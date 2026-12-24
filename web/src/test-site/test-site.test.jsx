// Test website: starts with the first company and role, passes the token the way a client's site does, and keeps it fresh.
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import { click, sent, server, type } from "@/test-utils";
import { TestSite } from "./test-site";

const OPTIONS = { companies: [{ id: "t1", name: "Acme Books", roles: ["admin", "viewer"] }], admin: { name: "Asha", email: "asha@acme.test" } };
let mount, setUserToken, n;
beforeEach(() => {
  n = 0; setUserToken = vi.fn(); mount = vi.fn(() => ({ setUserToken }));
  window.CopilotWidget = { mount };
  server.replies["GET /test-identity"] = OPTIONS;
  server.replies["POST /test-identity"] = (b) => ({ userToken: `token-${++n}`, role: b.role || null, company: { id: "t1", name: "Acme Books" }, expiresIn: 3600 });
});
afterEach(() => { for (const k of ["CopilotWidget", "copilot", "CopilotSettings"]) delete window[k]; });

test("starts by itself, then switches role on the same widget", async () => {
  render(<TestSite />);
  await screen.findByText(/Testing as admin in Acme Books/);
  expect(sent("POST /test-identity")).toEqual([{ companyId: "t1", role: "admin", userName: "Asha", userEmail: "asha@acme.test" }]);
  expect(mount).toHaveBeenCalledWith(expect.objectContaining({ endpoint: "/copilot", userToken: "token-1", title: "Acme Books Copilot", storageKey: "copilot-test" }));
  expect(window.CopilotSettings).toEqual({ userToken: "token-1" });
  type("Role", "viewer"); click("Use this identity");
  await screen.findByText(/Testing as viewer in Acme Books/);
  expect(setUserToken).toHaveBeenCalledWith("token-2"); expect(mount).toHaveBeenCalledTimes(1);
});

test("a fresh token is fetched before the old one expires, for the identity in use and not a half-edited one", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  render(<TestSite />);
  await screen.findByText(/Testing as admin/);
  type("Role", "viewer");
  await act(() => vi.advanceTimersByTimeAsync(3300 * 1000));
  await waitFor(() => expect(setUserToken).toHaveBeenCalledWith("token-2"));
  expect(sent("POST /test-identity")[1].role).toBe("admin");
});

test("not logged in: a link to the admin panel, no widget", async () => {
  server.replies["GET /test-identity"] = [401, { error: "Not logged in" }];
  render(<TestSite />);
  expect((await screen.findByRole("link", { name: "Open the admin panel" })).getAttribute("href")).toBe("/admin");
  expect(mount).not.toHaveBeenCalled();
});

test("a refused identity shows why and drops the banner", async () => {
  render(<TestSite />);
  await screen.findByText(/Testing as admin/);
  server.replies["POST /test-identity"] = [422, { error: 'Unknown role "x".' }];
  click("Use this identity");
  expect((await screen.findByRole("alert")).textContent).toBe('Unknown role "x".');
  expect(screen.queryByText(/Testing as/)).toBeNull();
});

test("a company without roles can still be tested", async () => {
  server.replies["GET /test-identity"] = { companies: [{ id: "t1", name: "Acme Books", roles: [] }] };
  render(<TestSite />);
  await screen.findByText(/Testing as a signed-in user with no role/);
  expect(screen.getByText("No roles yet")).toBeTruthy();
});
