// For page tests: opens the whole panel at #/<page>, signed in, against a fake /admin/api.
import { afterEach, beforeEach, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { App } from "./app";
import { forgetKept } from "@/lib/hooks";

globalThis.ResizeObserver ||= class { observe() {} unobserve() {} disconnect() {} }; // not in jsdom; Radix needs it

// replies["GET /path"] = data | [status, data] | (body, path) => either. calls = [["POST /path", body], …]
export const server = { replies: {}, calls: [] };
export const sent = (key) => server.calls.filter(([k]) => k === key).map(([, body]) => body);

beforeEach(() => {
  server.replies = {}; server.calls = []; forgetKept();
  vi.stubGlobal("fetch", async (url, { method, headers, body }) => {
    const path = url.replace("/admin/api", ""), key = `${method} ${path.split("?")[0]}`;
    if (method !== "GET" && headers["Content-Type"] !== "application/json") return new Response(JSON.stringify({ error: "Use application/json" }), { status: 415 }); // the server's own rule
    server.calls.push([key, body && JSON.parse(body), path]);
    let r = server.replies[key];
    if (typeof r === "function") r = r(body && JSON.parse(body), path);
    if (r === undefined) r = [404, { error: `No reply for ${key}` }];
    const [status, data] = Array.isArray(r) && typeof r[0] === "number" ? r : [200, r];
    return new Response(JSON.stringify(data), { status });
  });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); });

export function openPage(page, role = "owner") {
  server.replies["GET /me"] = { tenant: { name: "Acme Books" }, admin: { name: "Asha", email: "asha@acme.test", role } };
  history.replaceState(null, "", `/admin-next#/${page}`);
  return render(<App start={{ view: "login" }} />);
}
export const button = (name, scope = screen) => scope.getByRole("button", { name });
export const click = (name, scope) => fireEvent.click(button(name, scope));
export const type = (label, value) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
