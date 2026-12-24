import { expect, test, vi } from "vitest";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { button, click, openPage, sent, server, type } from "../test-utils";

const site = (more) => ({ id: "s1", type: "website", name: "acme.test", urls: ["https://acme.test/"], status: "ready", chunkCount: 3, schedule: "weekly", lastSyncedAt: "2026-12-20T10:00:00Z", ...more });
const view = (...sources) => ({ totals: { sources: sources.length, ready: 1, chunks: 3, failed: 0 }, sources });

test("the owner adds a website and deletes a source after confirming", async () => {
  server.replies["GET /knowledge"] = view(site());
  server.replies["POST /knowledge/sources"] = [201, {}]; server.replies["DELETE /knowledge/sources/s1"] = {};
  openPage("knowledge");
  await screen.findByText("acme.test");
  type("Website URL", "https://new.test"); type("Max pages", "10"); type("Re-sync automatically", "daily"); click("Add source");
  await screen.findByText(/Source added\. Crawling now/);
  expect(sent("POST /knowledge/sources")).toEqual([{ type: "website", urls: ["https://new.test"], maxPages: 10, schedule: "daily" }]);
  expect(screen.getByLabelText("Website URL").value).toBe("");

  click("Delete"); fireEvent.click(button("Cancel", within(await screen.findByRole("alertdialog"))));
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  expect(sent("DELETE /knowledge/sources/s1")).toHaveLength(0);
  click("Delete"); fireEvent.click(button("Delete", within(await screen.findByRole("alertdialog"))));
  await waitFor(() => expect(sent("DELETE /knowledge/sources/s1")).toHaveLength(1));
});

test("an agent can look and re-sync, nothing else", async () => {
  const flagged = [{ key: "p1", title: "Page", url: "https://acme.test/p", flags: ["ai-directive"] }];
  server.replies["GET /knowledge"] = view(site({ flaggedPages: flagged, flaggedCount: 1 }));
  server.replies["POST /knowledge/sources/s1/sync"] = {};
  openPage("knowledge", "agent");
  await screen.findByText("acme.test");
  for (const name of ["Delete", "Add source", "Ask", "Mark as OK"]) expect(screen.queryByRole("button", { name, hidden: true }), name).toBeNull();
  expect(screen.queryByLabelText(/Auto re-sync/)).toBeNull();
  screen.getByText(/Only the account owner can add/);
  click("Re-sync");
  await waitFor(() => expect(sent("POST /knowledge/sources/s1/sync")).toHaveLength(1));
});

test("the owner marks a flagged page OK; only http(s) addresses become links", async () => {
  server.replies["GET /knowledge"] = view(site({ flaggedCount: 1, flaggedPages: [{ key: "p1", title: "Odd page", url: "javascript:alert(1)", flags: ["ai-directive"] }] }));
  server.replies["POST /knowledge/sources/s1/flagged"] = {};
  openPage("knowledge");
  await screen.findByText(/looked like instructions to the AI/);
  expect(screen.getByText(/Odd page/).closest("a")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Mark as OK", hidden: true }));
  await waitFor(() => expect(sent("POST /knowledge/sources/s1/flagged")).toEqual([{ key: "p1", ok: true }]));
});

test("while a source is indexing the page keeps asking, also after an error, and stops when it is ready", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const answers = [view(site({ status: "indexing", progress: { done: 1, total: 9 } })), [503, { error: "Busy" }], view(site())];
  server.replies["GET /knowledge"] = () => answers[Math.min(sent("GET /knowledge").length, 3) - 1];
  openPage("knowledge");
  await screen.findByText("1/9 passages");
  await act(() => vi.advanceTimersByTimeAsync(3100)); screen.getByText("Busy"); screen.getByText("acme.test");
  await act(() => vi.advanceTimersByTimeAsync(3100)); screen.getByText("Ready", { selector: "span" });
  await act(() => vi.advanceTimersByTimeAsync(9500));
  expect(sent("GET /knowledge")).toHaveLength(3);
});

test("a test question shows the answer, its sources and what was left out", async () => {
  server.replies["GET /knowledge"] = view();
  const h = { title: "Refunds", sourceName: "s", section: "", sourceType: "qa", similarity: 0.7, rank: 0.1, coverage: 0.5, fused: 0.03, text: "30 days", passedBy: "similarity" };
  server.replies["POST /knowledge/test"] = { answer: { reply: "Within 30 days [1].", sources: [{ n: 1, title: "Refunds" }] }, intent: { kind: "question", rewrite: "refund time" }, hits: [{ ...h, n: 1 }], nearMisses: [{ ...h, title: "Shipping", missReason: "floor" }], thresholds: { similarity: 0.4, coverage: 0.3 } };
  openPage("knowledge");
  await screen.findByText(/No sources yet/);
  type("Question", "Refund kab tak?");
  click("Ask");
  await screen.findByText("Within 30 days [1].");
  screen.getByText("Sources: [1] Refunds"); screen.getByText(/also searched: “refund time”/); screen.getByText(/not similar enough \(needs 0\.4\).*\(needs 30%\)/);
});
