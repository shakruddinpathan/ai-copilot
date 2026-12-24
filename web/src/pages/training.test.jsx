import { expect, test } from "vitest";
import { fireEvent, screen, within, waitFor } from "@testing-library/react";
import { button, click, openPage, sent, server, type } from "../test-utils";
import { answerText } from "./training";

const PROFILE = { summary: "Books", products: ["Ledger"], tasks: [], terminology: [{ term: "PO", meaning: "Purchase order" }], entities: [{ key: "contacts", label: "Contacts", description: "" }], formsAndActions: [], workflows: [] };
const SCAN = { api: { entities: 2, actions: 5 }, website: { chunks: 3 }, docs: { chunks: 0 }, files: { chunks: 1 }, usedAi: true, errors: ["Website could not be read"] };
const state = (q, extra = {}) => ({ readiness: { ready: false, items: [{ label: "Profile confirmed", done: false, required: true }] }, scan: SCAN, analyzedAt: "2026-12-01T10:00:00Z", questions: q, next: q.find((x) => !x.answer)?.id, progress: { answered: 0, total: q.length }, profile: PROFILE, confirmedAt: null, editedAt: null, ...extra });
const open = async (S) => { server.replies["GET /training"] = S; openPage("training"); await screen.findByText(/Training readiness/); };

test("a first scan fills the page; the profile is checked, edited and confirmed", async () => {
  const q = [{ id: "profile", type: "profile", ask: "Is this right?", required: true }];
  await open(state(q, { analyzedAt: null, scan: null, profile: null }));
  server.replies["POST /training/analyze"] = state(q);
  fireEvent.click(screen.getAllByRole("button", { name: "Scan my product" })[0]);
  await screen.findByText(/2 data types and 5 actions from your API, 3 website passages/); screen.getByText("Website could not be read");
  type("What your company does", "Bookkeeping"); type("Description of Contacts", "Customers");
  server.replies["PATCH /training/profile"] = state(q, { confirmedAt: "2026-12-01T11:00:00Z" });
  click("Confirm profile");
  await screen.findByText("Confirmed");
  expect(sent("PATCH /training/profile")).toEqual([{ summary: "Bookkeeping", products: "Ledger", tasks: "", terminology: "PO: Purchase order", entities: [{ key: "contacts", description: "Customers" }], confirm: true }]);
});

test("scanning again asks first when the profile was confirmed", async () => {
  await open(state([], { confirmedAt: "2026-12-01T11:00:00Z" }));
  click("Scan again"); const dialog = await screen.findByRole("alertdialog");
  click("Cancel", within(dialog));
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  expect(sent("POST /training/analyze")).toHaveLength(0);
});

test("locked options stay in the answer; a refused answer keeps the form; unsaved profile edits survive an answer", async () => {
  const multi = { id: "actions", type: "multi", ask: "What may I do?", options: [{ id: "answer", label: "Answer questions", locked: true }, { id: "create", label: "Create records" }] };
  const text = { id: "tone", type: "text", ask: "Anything else?" };
  await open(state([multi, text]));
  type("What your company does", "Half-written");
  fireEvent.click(screen.getByLabelText("Create records"));
  server.replies["PUT /training/answers/actions"] = [403, { error: "Only the account owner can turn actions on or off." }];
  click("Save answer"); await screen.findByText(/Only the account owner/);
  expect(screen.getByLabelText("Create records").getAttribute("aria-checked")).toBe("true");
  server.replies["PUT /training/answers/actions"] = (b) => state([{ ...multi, answer: b }, text]);
  click("Save answer"); await screen.findByLabelText("Your answer");
  expect(sent("PUT /training/answers/actions").at(-1)).toEqual({ value: ["answer", "create"] });
  expect(screen.getByLabelText("What your company does").value).toBe("Half-written");
  server.replies["PUT /training/answers/tone"] = state([multi, { ...text, answer: { skipped: true } }]);
  click("Skip"); await screen.findByText("Skipped");
  expect(sent("PUT /training/answers/tone")).toEqual([{ skip: true }]);
});

test("working hours: days and times, or 24/7; an earlier answer can be edited", async () => {
  const q = { id: "handoff", type: "handoff", ask: "Who takes over?", required: true };
  const value = { email: "a@x.test", hours: { days: [1, 2], from: "10:00", to: "18:00", timezone: "Asia/Kolkata" } };
  await open(state([{ ...q, answer: { value } }]));
  screen.getByText("Team Inbox · a@x.test — Mon, Tue 10:00–18:00 (Asia/Kolkata)");
  click("Edit: Who takes over?");
  server.replies["PUT /training/answers/handoff"] = state([q]);
  fireEvent.click(await screen.findByLabelText("Sun")); fireEvent.click(screen.getByLabelText("Tue")); type("From", "09:30");
  expect(screen.queryByRole("button", { name: "Skip" })).toBeNull();
  click("Save answer"); await screen.findByText("No answers yet.");
  expect(sent("PUT /training/answers/handoff")[0].value).toEqual({ email: "a@x.test", phone: "", whatsapp: "", hours: { days: [0, 1], from: "09:30", to: "18:00", timezone: "Asia/Kolkata" } });
  fireEvent.click(screen.getByLabelText("Our team is available 24/7")); click("Save answer");
  await waitFor(() => expect(sent("PUT /training/answers/handoff")[1]?.value.hours).toEqual({ always: true }));
});

test("a tool question sends purpose, audience and handoff", async () => {
  const q = { id: "tool:t1", type: "tool", ask: "What does it do?", tool: { name: "recalc", server: "Books", riskLevel: "unknown", suspicious: true }, options: [{ id: "all", label: "Everyone" }, { id: "none", label: "Nobody" }] };
  await open(state([q])); screen.getByText(/Unknown \(treated as destructive\)/);
  type("What is it for?", "Totals"); fireEvent.click(screen.getByRole("radio", { name: "Nobody" }));
  server.replies["PUT /training/answers/tool%3At1"] = state([q]); click("Save answer");
  await waitFor(() => expect(sent("PUT /training/answers/tool%3At1")).toEqual([{ value: { purpose: "Totals", audience: "none", handoff: "" } }]));
  expect(answerText({ ...q, answer: { value: { purpose: "Totals", audience: "none", handoff: "big ones" } } })).toBe("Totals — Nobody · hand over: big ones");
});
