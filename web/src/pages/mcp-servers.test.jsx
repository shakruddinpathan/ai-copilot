import { beforeEach, expect, test, vi } from "vitest";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { button, click, openPage, sent, server, type } from "../test-utils";
import { goTo } from "./mcp-servers";

const CONN = { id: "m1", name: "Zeta CRM", status: "connected", serverUrl: "https://zeta.test/****", authType: "oauth", authStatus: "signed in", transport: "streamable_http", enabledTools: 1, toolCount: 2, calls24h: 4, errorRate24h: 0.125, avgLatencyMs24h: 80, errorsByType24h: { TIMEOUT: 1 }, checks: { verified: 1 }, crawl: { status: "done", found: 2, steps: [{ tool: "list", args: { q: 1 }, result: "2 tools", ms: 9 }] } };
const TOOLS = [{ id: "t2", name: "list_deals", riskLevel: "read", enabled: true }, { id: "t1", name: "create_deal", riskLevel: "write", enabled: false }];
const TOOL = { id: "t1", name: "create_deal", riskLevel: "write", write: true, enabled: false, inputSchema: {}, modelSchema: {}, example: { title: "A" } };
beforeEach(() => Object.assign(server.replies, { "GET /onboarding/mcp/health": [CONN], "GET /onboarding/mcp": [{ ...CONN, tools: TOOLS }], "GET /onboarding/mcp/m1/tools/t1": TOOL, "GET /onboarding/mcp/m1/tools/t2": { ...TOOL, id: "t2", name: "list_deals", riskLevel: "read", write: false, enabled: true } }));

test("health shows the numbers; actions run and show their error; reconnect goes to the vendor", async () => {
  Object.assign(server.replies, { "POST /onboarding/mcp/m1/test": {}, "POST /onboarding/mcp/m1/ping": [502, { error: "The server didn't answer in time." }], "POST /onboarding/mcp/m1/oauth": { authorizationUrl: "https://zeta.test/login" } });
  openPage("mcp-servers");
  await screen.findByText("12.5%"); screen.getByText("Errors: TIMEOUT × 1"); screen.getByText("Crawl steps (1)");
  click("Re-sync"); await screen.findByText("Re-synced");
  await waitFor(() => expect(button("Test connection").disabled).toBe(false));
  click("Test connection"); await screen.findByText("The server didn't answer in time.");
  const go = vi.spyOn(goTo, "url").mockImplementation(() => {});
  click("Reconnect"); await waitFor(() => expect(go).toHaveBeenCalledWith("https://zeta.test/login"));
  expect(sent("POST /onboarding/mcp/m1/oauth")).toEqual([{ reconnect: true }]);
});

test("agent: no OAuth reconnect, and no running a tool that may change data", async () => {
  const view = openPage("mcp-servers", "agent");
  await screen.findByText("Zeta CRM"); expect(screen.queryByRole("button", { name: "Reconnect" })).toBeNull();
  view.unmount(); openPage("mcp-servers/try", "agent");
  expect((await screen.findByRole("button", { name: "Review and run" })).disabled).toBe(true);
  screen.getByText(/Only the account owner can run/);
  type("Tool", "t2"); expect((await screen.findByRole("button", { name: "Run" })).disabled).toBe(false);
});

test("a write runs only after confirming exactly these arguments", async () => {
  server.replies["POST /onboarding/mcp/m1/tools/t1/try"] = ({ confirmHash, args }) => (confirmHash ? { ok: true, durationMs: 12, raw: { made: args.title } } : { needsConfirmation: true, summary: "Create deal A", details: [{ label: "Title", value: "A" }], confirmHash: "h1" });
  openPage("mcp-servers/try");
  fireEvent.click(await screen.findByRole("button", { name: "Review and run" }));
  await screen.findByText("Create deal A");
  type("Arguments (JSON)", '{"title":"B"}'); // edited: the confirmation no longer fits
  expect(screen.queryByRole("button", { name: "Confirm and run" })).toBeNull();
  click("Review and run"); fireEvent.click(await screen.findByRole("button", { name: "Confirm and run" }));
  await screen.findByText(/Done/); screen.getByText(/"made": "B"/);
  expect(sent("POST /onboarding/mcp/m1/tools/t1/try").at(-1)).toEqual({ args: { title: "B" }, confirmHash: "h1" });
});

test("bad JSON never reaches the server; a tool's error is shown", async () => {
  server.replies["POST /onboarding/mcp/m1/tools/t1/try"] = { ok: false, durationMs: 5, error: { type: "TOOL_ERROR", message: "No such deal" } };
  openPage("mcp-servers/try");
  await screen.findByLabelText("Arguments (JSON)");
  type("Arguments (JSON)", "{oops"); click("Review and run"); screen.getByText("Arguments aren't valid JSON.");
  expect(sent("POST /onboarding/mcp/m1/tools/t1/try")).toHaveLength(0);
  type("Arguments (JSON)", "{}"); click("Review and run"); await screen.findByText(/TOOL_ERROR: No such deal/);
});

test("no servers yet: a way to Setup and the guide", async () => {
  server.replies["GET /onboarding/mcp/health"] = [];
  openPage("mcp-servers");
  fireEvent.click(await screen.findByRole("link", { name: "setup guide" }));
  await screen.findByText("What each error means"); screen.getByText("TOOL_GONE");
});
