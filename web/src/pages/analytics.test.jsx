import { expect, test } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import { button, click, openPage, sent, server, type } from "../test-utils";

const Q = { key: "k1", question: "Refund for order 1234?", reason: "no_docs_answer", count: 2, lastAskedAt: "2026-12-20T10:00:00Z", personal: ["record"], state: "open" };
const report = (questions = [Q]) => ({
  summary: { conversations: 7, inProgress: 1, aiResolutionRate: 50, aiResolved: 3, handoffRate: 25, handoffs: 2, actions: 4, unanswered: 2, questions: 9 },
  daily: [{ date: "2026-12-19", conversations: 3, aiResolved: 1, handoffs: 1, actions: 1, unanswered: 1 }, { date: "2026-12-20", conversations: 4, aiResolved: 2, handoffs: 1, actions: 3, unanswered: 1 }],
  topQuestions: [{ question: "Refunds?", count: 3 }], handoffReasons: [], topActions: [], unansweredQuestions: questions,
});

test("the owner answers a question; personal data needs a second click, and an edit is checked again", async () => {
  server.replies["GET /analytics"] = report();
  server.replies["POST /analytics/answers"] = (b) => (b.acknowledgePersonalData ? { ok: true } : [409, { error: "x", personalData: { question: ["record"], answer: ["email"] } }]);
  openPage("analytics");
  await screen.findByText("Refund for order 1234?");
  click("Add answer");
  expect(screen.getByRole("alert").textContent).toMatch(/an order or invoice number/);
  type("Answer", "Write to a@b.test"); click("Save as Q&A");
  await waitFor(() => button("Save anyway"));
  expect(screen.getByRole("alert").textContent).toMatch(/an order or invoice number and an email address/);
  type("Question (you can reword it)", "Refund?"); // edited: checked again, not saved over the warning
  click("Save as Q&A");
  await waitFor(() => click("Save anyway"));
  await screen.findByText(/Answer added\. The copilot/);
  expect(sent("POST /analytics/answers").map((b) => b.acknowledgePersonalData)).toEqual([undefined, undefined, true]);
  expect(sent("POST /analytics/answers")[2]).toEqual({ key: "k1", question: "Refund?", answer: "Write to a@b.test", acknowledgePersonalData: true });
  await waitFor(() => expect(sent("GET /analytics")).toHaveLength(2));
});

test("an agent sees the questions but can't add answers", async () => {
  server.replies["GET /analytics"] = report();
  openPage("analytics", "agent");
  await screen.findByText("Refund for order 1234?");
  expect(screen.queryByRole("button", { name: "Add answer" })).toBeNull();
});

test("a period asks the server again; its error is shown and the last report stays", async () => {
  let n = 0;
  server.replies["GET /analytics"] = () => (n++ ? [400, { error: "Choose at most 366 days." }] : report([]));
  openPage("analytics");
  await screen.findByText("Nothing unanswered in this period.");
  click("Last 7 days");
  expect((await screen.findByRole("alert")).textContent).toBe("Choose at most 366 days.");
  const p = new URLSearchParams(server.calls.at(-1)[2].split("?")[1]);
  expect((Date.parse(p.get("to")) - Date.parse(p.get("from"))) / 86_400_000).toBe(6);
  screen.getByText("Total conversations");
});
