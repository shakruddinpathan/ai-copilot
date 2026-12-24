// Sign-in pages and the shell of the admin panel, against a fake /admin/api.
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { App, readStart } from "./app";

const ME = { tenant: { name: "Acme Books" }, admin: { name: "Asha", email: "asha@acme.test", role: "owner" } };
let calls, replies;
const type = (label, value) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const click = (name) => fireEvent.click(screen.getByRole("button", { name }));
const open = (path) => { history.replaceState(null, "", path); return render(<App start={readStart()} />); };

beforeEach(() => {
  calls = []; replies = { "GET /me": [401, { error: "Not signed in" }] };
  vi.stubGlobal("fetch", async (url, { method, body }) => {
    const key = `${method} ${url.replace("/admin/api", "")}`;
    calls.push([key, body && JSON.parse(body)]);
    const [status, data] = replies[key] || [404, { error: `No reply for ${key}` }];
    return new Response(JSON.stringify(data), { status });
  });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

test("a visitor logs in and sees Setup with every page in the sidebar", async () => {
  replies["POST /login"] = [200, ME];
  open("/admin-next");
  await screen.findByRole("heading", { name: "Log in" });
  type("Work email", "asha@acme.test"); type("Password", "password-1"); click("Log in");
  await screen.findByRole("heading", { name: "Setup" });
  expect(calls.find(([k]) => k === "POST /login")).toEqual(["POST /login", { email: "asha@acme.test", password: "password-1" }]);
  expect(screen.getAllByRole("link").map((a) => a.textContent)).toEqual(expect.arrayContaining(["Setup", "Training", "AI Actions", "MCP servers", "Knowledge", "AI Settings", "Inbox", "Analytics", "Widget"]));
  expect(location.hash).toBe("#/setup");
});

test("wrong values are explained next to the field and nothing is sent", async () => {
  open("/admin-next");
  await screen.findByRole("heading", { name: "Log in" });
  type("Work email", "asha"); type("Password", "short"); click("Log in");
  screen.getByText("Enter a valid email address."); screen.getByText("Password must be at least 8 characters.");
  expect(document.activeElement).toBe(screen.getByLabelText("Work email"));
  expect(calls.map(([k]) => k)).toEqual(["GET /me"]);
});

test("a refused login shows the server's reason and the form can be sent again", async () => {
  replies["POST /login"] = [401, { error: "Wrong email or password" }];
  open("/admin-next");
  await screen.findByRole("heading", { name: "Log in" });
  type("Work email", "asha@acme.test"); type("Password", "password-1"); click("Log in");
  expect((await screen.findByRole("alert")).textContent).toBe("Wrong email or password");
  expect(screen.getByRole("button", { name: "Log in" }).disabled).toBe(false);
});

test("the demo page's link opens sign-up; the company name is sent", async () => {
  replies["POST /signup"] = [200, ME];
  open("/admin-next?start=mcp");
  await screen.findByRole("heading", { name: "Create your account" });
  expect(location.search + location.hash).toBe("#/setup/mcp"); // kept through sign-up
  type("Company name", "Acme Books"); type("Your name", "Asha"); type("Work email", "asha@acme.test"); type("Password", "password-1"); click("Create account");
  await screen.findByRole("heading", { name: "Setup" });
  expect(calls.find(([k]) => k === "POST /signup")[1]).toEqual({ company: "Acme Books", name: "Asha", email: "asha@acme.test", password: "password-1" });
});

test("a Google error is shown and leaves the address bar; an unknown code gets the general text", async () => {
  open("/admin-next?auth_error=cancelled");
  expect((await screen.findByRole("alert")).textContent).toMatch(/cancelled/);
  expect(location.search).toBe("");
  cleanup();
  open("/admin-next?auth_error=constructor");
  expect((await screen.findByRole("alert")).textContent).toMatch(/couldn't sign you in with Google/);
});

test("a reset link: the token leaves the address bar, the new password is saved, then log in", async () => {
  replies["POST /password/reset"] = [200, { ok: true }];
  open("/admin-next/reset-password#token=secret-token");
  expect(location.href).not.toMatch(/secret-token|reset-password/);
  type("New password", "password-2"); type("Confirm new password", "password-3"); click("Set new password");
  screen.getByText("The passwords don't match.");
  type("Confirm new password", "password-2"); click("Set new password");
  await screen.findByText(/Your password was changed/);
  expect(calls).toEqual([["POST /password/reset", { token: "secret-token", password: "password-2" }]]);
});

test("a reset link without a token asks for a new link", async () => {
  replies["POST /password/forgot"] = [200, { message: "Check your email." }];
  open("/admin-next/reset-password");
  expect(screen.getByRole("alert").textContent).toMatch(/invalid or has expired/);
  type("Work email", "asha@acme.test"); click("Send reset link");
  await screen.findByText("Check your email.");
  expect(screen.queryByRole("alert")).toBeNull();
});

test("signed in: the address picks the page, the theme is saved, log out returns to log in", async () => {
  replies["GET /me"] = [200, ME]; replies["POST /logout"] = [200, { ok: true }];
  open("/admin-next#/training");
  await screen.findByRole("heading", { name: "Training" });
  await waitFor(() => expect(document.title).toBe("Training · Copilot Admin"));
  click(/Switch to dark mode/);
  expect(document.documentElement.dataset.theme).toBe("dark"); expect(localStorage.getItem("theme")).toBe("dark");
  fireEvent.keyDown(screen.getByRole("button", { name: "Account menu" }), { key: "Enter" });
  fireEvent.click(await screen.findByRole("menuitem", { name: "Log out" }));
  await screen.findByRole("heading", { name: "Log in" });
  expect(calls.at(-1)[0]).toBe("POST /logout");
});
