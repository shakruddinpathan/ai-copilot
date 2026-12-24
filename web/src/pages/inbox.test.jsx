import { beforeEach, expect, test, vi } from "vitest";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { button, click, openPage, sent, server, type } from "../test-utils";

const AT = "2026-12-01T10:00:00Z";
let conv, messages, stream;
class FakeStream { // EventSource isn't in jsdom
  constructor(url) { this.url = url; this.on = {}; stream = this; }
  addEventListener(name, fn) { this.on[name] = fn; }
  close() { this.closed = true; }
}
beforeEach(() => {
  vi.stubGlobal("EventSource", FakeStream);
  conv = { id: "c1", userName: "Ravi", userEmail: "ravi@x.test", status: "waiting", unread: 2, preview: "Need help", lastMessageAt: AT, assigneeId: null, handoffReason: "no_docs_answer", handoffAt: AT, handoffSummary: "<b>wants</b> a refund" };
  messages = [{ id: "m1", role: "user", text: "<img src=x>", createdAt: AT }, { id: "m2", role: "ai", text: "Not sure.", createdAt: AT, sources: [{ title: "FAQ" }] }];
  Object.assign(server.replies, {
    "GET /team": [{ id: "a1", name: "Asha", role: "owner" }, { id: "a2", name: "Gita", role: "agent" }],
    "GET /inbox": () => ({ counts: { open: 0, waiting: 1, resolved: 4, closed: 0, all: 5 }, conversations: [{ ...conv }] }),
    "GET /inbox/c1": () => { conv = { ...conv, unread: 0 }; return { conversation: { ...conv }, messages: [...messages] }; },
  });
});
const listCalls = () => server.calls.filter(([k]) => k === "GET /inbox").map(([, , path]) => path);

test("a conversation opens from its link, shows user text as plain text, and a reply goes out once", async () => {
  server.replies["POST /inbox/c1/reply"] = ({ text }) => { const m = { id: "m3", role: "agent", authorName: "Asha", text, createdAt: AT }; messages.push(m); conv.status = "human"; return m; };
  openPage("inbox/c1");
  await screen.findByText("<img src=x>");
  screen.getByText("<b>wants</b> a refund"); screen.getByText("Docs didn't answer it"); screen.getByText("Source: FAQ");
  screen.getByText(/pauses the AI/);
  await waitFor(() => expect(screen.queryByLabelText("2 unread")).toBeNull()); // opening it marked it as read
  type("Reply", "  I can help. ");
  fireEvent.keyDown(screen.getByLabelText("Reply"), { key: "Enter", ctrlKey: true });
  await screen.findByText("I can help.");
  expect(sent("POST /inbox/c1/reply")).toEqual([{ text: "I can help." }]);
  expect(screen.getByLabelText("Reply").value).toBe("");
  expect(screen.queryByText(/pauses the AI/)).toBeNull();
});

test("a failed reply keeps the text; a note goes to the team only", async () => {
  server.replies["POST /inbox/c1/reply"] = [400, { error: "This conversation is closed. Reopen it to reply." }];
  server.replies["POST /inbox/c1/note"] = ({ text }) => { messages.push({ id: "n1", role: "note", authorName: "Asha", text, createdAt: AT }); return {}; };
  openPage("inbox/c1");
  await screen.findByLabelText("Reply");
  type("Reply", "Hello"); click("Send reply");
  await screen.findByText(/Reopen it to reply/);
  expect(screen.getByLabelText("Reply").value).toBe("Hello");
  click("Internal note"); click("Add note");
  await screen.findByText(/Internal note · Asha/);
  expect(sent("POST /inbox/c1/note")).toEqual([{ text: "Hello" }]);
});

test("a live event loads the list and the open conversation again; leaving closes the stream", async () => {
  openPage("inbox/c1");
  await screen.findByText("Not sure.");
  expect(stream.url).toBe("/admin/api/inbox/stream");
  messages.push({ id: "m9", role: "user", text: "Anyone there?", createdAt: AT });
  act(() => { stream.on.message(); stream.on.conversation(); });
  await screen.findByText("Anyone there?");
  act(() => stream.on.open()); // the first connection: nothing missed
  const before = listCalls().length;
  messages.push({ id: "m10", role: "user", text: "Missed while offline", createdAt: AT });
  act(() => stream.on.open()); // reconnected: catch up
  await screen.findByText("Missed while offline");
  expect(listCalls().length).toBeGreaterThan(before);
  act(() => { location.hash = "#/setup"; });
  await waitFor(() => expect(stream.closed).toBe(true));
});

test("filters, search, assignee and status", async () => {
  server.replies["PATCH /inbox/c1"] = (b) => { Object.assign(conv, b); return conv; };
  openPage("inbox");
  fireEvent.click(await screen.findByRole("button", { name: /Ravi/ }));
  await screen.findByLabelText("Assignee");
  expect(location.hash).toBe("#/inbox/c1");
  fireEvent.click(button(/^AI resolved/)); type("Search conversations", " refund "); fireEvent.click(screen.getByLabelText("Assigned to me"));
  await waitFor(() => expect(listCalls().at(-1)).toBe("/inbox?status=resolved&assignee=me&q=refund"));
  type("Assignee", "a2"); await waitFor(() => expect(sent("PATCH /inbox/c1")).toEqual([{ assigneeId: "a2" }]));
  await waitFor(() => expect(button("Close conversation").disabled).toBe(false));
  click("Close conversation"); await screen.findByRole("button", { name: "Reopen" });
  expect(screen.queryByRole("button", { name: "Hand back to AI" })).toBeNull();
});

test("only the owner can add a teammate", async () => {
  server.replies["POST /team"] = [409, { error: "That email is already used." }];
  const view = openPage("inbox");
  type(await screen.findByLabelText("Temporary password") && "Email", "g@x.test"); type("Temporary password", "password-9"); click("Add");
  await screen.findByText("That email is already used.");
  expect(sent("POST /team")).toEqual([{ name: "", email: "g@x.test", password: "password-9" }]);
  view.unmount(); openPage("inbox", "agent");
  await screen.findByText("Gita"); expect(screen.queryByText("Add a teammate")).toBeNull();
});
