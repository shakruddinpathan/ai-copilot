// The embeddable widget, as a customer's page uses it: chat, confirmations, handoff, identity, the one-tag embed.
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { waitFor } from "@testing-library/react";
import { autoMount, pageRule } from "./embed";

vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {} }));
await import("./main");

let replies, calls, streams, n = 0;
beforeEach(() => {
  replies = {}; calls = []; streams = []; sessionStorage.clear(); localStorage.clear();
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {} }));
  vi.stubGlobal("fetch", vi.fn(async (url, { headers, body } = {}) => {
    const path = String(url).replace(/^.*\/copilot/, "").split("?")[0];
    calls.push([path, body && JSON.parse(body), headers]);
    const r = await (typeof replies[path] === "function" ? replies[path]() : replies[path]);
    if (r instanceof Error) throw r;
    return r instanceof Response ? r : Response.json(r ?? {});
  }));
  vi.stubGlobal("EventSource", class { constructor(url) { this.url = url; this.on = {}; streams.push(this); } addEventListener(t, f) { this.on[t] = (d) => f({ data: JSON.stringify(d) }); } close() { this.closed = true; } });
});
afterEach(() => { document.querySelectorAll("copilot-widget").forEach((e) => e.remove()); delete window.copilot; vi.useRealTimers(); });

const mount = (o = {}) => window.CopilotWidget.mount({ storageKey: `t${++n}`, title: "Acme Copilot", ...o });
const all = (w, s) => [...w.shadowRoot.querySelectorAll(s)];
const texts = (w, s = ".bubble:not(.typing)") => all(w, s).map((e) => e.textContent);
const press = (w, name) => all(w, "button").find((b) => b.textContent === name || b.getAttribute("aria-label") === name).click();
const typeIn = (w, v) => { const t = all(w, "textarea")[0]; t.value = v; t.dispatchEvent(new Event("input", { bubbles: true })); return t; };
const jwt = (p) => `h.${btoa(JSON.stringify(p))}.s`;

test("opens, closes with Escape, and remembers that it was seen", () => {
  const w = mount({ examples: ["What can you do?"], hint: "Beta" });
  expect(w.hasAttribute("data-unread")).toBe(true); expect(w.isOpen).toBe(false);
  press(w, "Open Acme Copilot chat");
  expect(w.isOpen).toBe(true); expect(w.hasAttribute("data-unread")).toBe(false);
  expect(all(w, ".panel")[0].getAttribute("aria-hidden")).toBe("false"); expect(texts(w, ".hint")).toEqual(["Beta"]);
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
  expect(w.isOpen).toBe(false); expect(all(w, ".launcher")[0].getAttribute("aria-label")).toBe("Open Acme Copilot chat");
  expect(mount({ storageKey: `t${n}` }).hasAttribute("data-seen")).toBe(true);
});

test("Enter sends; Shift+Enter and input-method Enter don't; a reply shows its sources, only pages as links", async () => {
  replies["/chat"] = { reply: "<b>30 days</b> [1]", sources: [{ title: "Refunds", url: "https://acme.test/refunds" }, { title: "Bad", url: "javascript:alert(1)" }, { fileName: "guide.md", section: "Pay", sourceType: "file", url: "https://x.test" }] };
  const onReply = vi.fn(), w = mount({ apiKey: "pk_1", onReply }), send = all(w, ".send")[0];
  expect(send.disabled).toBe(true);
  const box = typeIn(w, " Refunds? "); expect(send.disabled).toBe(false);
  const enter = (o) => box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...o }));
  enter({ shiftKey: true }); enter({ isComposing: true }); expect(calls).toEqual([]);
  enter(); expect(box.value).toBe(""); expect(all(w, ".typing")).toHaveLength(1); expect(send.disabled).toBe(true);
  await waitFor(() => expect(texts(w)).toEqual(["Refunds?", "<b>30 days</b> [1]"]));
  expect(calls[0][1]).toEqual({ message: "Refunds?", sessionId: w.sessionId, stream: true }); expect(calls[0][2]["X-Copilot-Key"]).toBe("pk_1");
  expect(texts(w, ".srcs")).toEqual(["Sources: Refunds, Bad, guide.md › Pay"]);
  expect(all(w, ".srcs a").map((a) => a.href)).toEqual(["https://acme.test/refunds"]);
  expect(all(w, ".typing")).toHaveLength(0); expect(w.hasAttribute("data-unread")).toBe(true); expect(onReply).toHaveBeenCalledOnce();
});

test("streamed status lines show while it works, even when a line arrives in two pieces", async () => {
  let out; const enc = new TextEncoder();
  replies["/chat"] = () => new Response(new ReadableStream({ start: (c) => { out = c; } }), { headers: { "content-type": "application/x-ndjson" } });
  const w = mount(); w.send("Pay it");
  await waitFor(() => expect(out).toBeTruthy());
  out.enqueue(enc.encode('{"status":"Updating invoice…"}\n{"result":{"rep'));
  await waitFor(() => expect(texts(w, ".status-line")).toEqual(["Updating invoice…"]));
  out.enqueue(enc.encode('ly":"Done."}}\n')); out.close();
  await waitFor(() => expect(texts(w)).toEqual(["Pay it", "Done."]));
});

test.each([
  [{}, "Confirm", { message: "yes", confirm: true }],
  [{ destructive: true }, "Confirm delete", { message: "confirm delete", confirm: true }],
  [{ requireButton: true, details: [{ label: "Name", value: "<i>Ravi</i>" }] }, "Confirm", { message: "Confirm", confirm: true }],
  [{}, "Cancel", { message: "no", confirm: false }],
])("a change waits for a button: %j, %s", async (pending, name, body) => {
  replies["/chat"] = { reply: "Sure?", pending };
  const w = mount(); w.send("Do it");
  await waitFor(() => expect(all(w, ".chips.confirm")).toHaveLength(1));
  expect(texts(w, "dd")).toEqual(pending.details ? ["<i>Ravi</i>"] : []);
  replies["/chat"] = { reply: "Ok" }; press(w, name);
  expect(all(w, ".confirm")).toHaveLength(0);
  await waitFor(() => expect(texts(w).at(-1)).toBe("Ok"));
  expect(calls[1][1]).toMatchObject(body);
});

test("errors: too fast, the server's own message, no connection; the box works again", async () => {
  const w = mount();
  for (const [r, text] of [[new Response("{}", { status: 429 }), /too fast/], [{ error: "Quota used up" }, /^Quota used up$/], [new Error("net"), /couldn't connect/]]) {
    replies["/chat"] = r; await w.send("Hi");
    expect(texts(w, ".err").at(-1)).toMatch(text); expect(w.busy).toBe(false);
  }
});

test("a person takes over: offered, accepted, live messages once, then back to the AI", async () => {
  replies["/chat"] = { reply: "Not in our docs.", handoffOffered: true };
  replies["/handoff"] = { reply: "The team will answer here.", handoff: { conversationId: "c1", token: "tk", status: "waiting" } };
  const at = "2026-12-24T10:00:00.000Z";
  replies["/messages"] = { status: "waiting", messages: [{ id: "m1", role: "agent", authorName: "Gita", text: "Hello!", createdAt: at }] };
  const w = mount({ apiKey: "pk_1" }); await w.send("Offline mode?");
  press(w, "Talk to a person");
  await waitFor(() => expect(streams).toHaveLength(1));
  expect(texts(w, "[data-status]")).toEqual(["Waiting for the team…"]);
  expect(streams[0].url).toBe("/copilot/events?conversationId=c1&token=tk&key=pk_1");
  await streams[0].onopen();
  streams[0].on.message({ id: "m1", role: "agent", text: "Hello!", createdAt: at });
  streams[0].on.agent_joined({ name: "Gita" });
  expect(texts(w).slice(-2)).toEqual(["The team will answer here.", "Hello!"]); expect(texts(w, ".who-label")).toEqual(["Gita"]);
  expect(texts(w, "[data-status]")).toEqual(["Gita from the team"]);
  streams[0].on.status({ status: "closed" });
  expect(streams[0].closed).toBe(true); expect(texts(w, "[data-status]")).toEqual(["Online"]);
});

test("the offer can be refused; a failed handoff call asks in the chat, a refused one says why", async () => {
  replies["/chat"] = { reply: "?", handoffOffered: true };
  const w = mount(); await w.send("Hm"); press(w, "No thanks"); expect(all(w, ".confirm")).toHaveLength(0);
  replies["/handoff"] = Response.json({ error: "Too many requests." }, { status: 429 }); await w.talkToPerson();
  expect(texts(w).at(-1)).toBe("Too many requests.");
  replies["/handoff"] = new Error("net"); await w.talkToPerson();
  expect(calls.at(-1)[1].message).toBe("I'd like to talk to a person");
});

test("a page reload keeps the conversation; another user never sees it", async () => {
  replies["/chat"] = { reply: "Yours", debug: { actions: [{ tool: "get", args: {}, ok: true }] } };
  const a = jwt({ user_id: "a" }), w = mount({ userToken: a }); await w.send("Mine");
  expect(texts(w, ".act")).toEqual(["get({})"]);
  const again = mount({ storageKey: `t${--n + 1}`, userToken: a });
  expect(texts(again)).toEqual(["Mine", "Yours"]); expect(again.sessionId).toBe(w.sessionId); expect(all(again, ".act")).toHaveLength(0);
  const other = mount({ storageKey: `t${--n + 1}`, userToken: jwt({ user_id: "b" }) });
  expect(texts(other)).toEqual([]); expect(other.sessionId).not.toBe(w.sessionId);
});

test("signing in as someone else while a reply is on its way: the reply is dropped, not shown to them", async () => {
  let answer; replies["/chat"] = () => new Promise((ok) => { answer = ok; });
  const w = mount({ userToken: jwt({ user_id: "a" }) }), sent = w.send("My salary?");
  await waitFor(() => expect(answer).toBeTruthy());
  w.setUserToken(jwt({ user_id: "b" })); answer({ reply: "Secret of a", pending: {} }); await sent;
  expect(texts(w)).toEqual([]); expect(all(w, ".confirm, .typing")).toHaveLength(0); expect(all(w, ".welcome")).toHaveLength(1); expect(w.busy).toBe(false);
  expect(sessionStorage.getItem(w.key("history"))).toBe("[]");
});

test("who is asking goes along: the signed token, else the older identity, plus the site's own headers", () => {
  const w = mount({ headers: () => ({ Authorization: "Bearer x" }) });
  w.identify({ id: 7, name: "Zoë", hash: "h" });
  expect(JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(w.headers()["X-Copilot-Identity"]), (c) => c.charCodeAt(0))))).toEqual({ id: 7, name: "Zoë", hash: "h" });
  w.setUserToken(jwt({ user_id: "a" }));
  expect(w.headers()).toMatchObject({ Authorization: "Bearer x", "X-Copilot-User-Token": jwt({ user_id: "a" }) }); expect(w.headers()["X-Copilot-Identity"]).toBeUndefined();
});

test("reset, own welcome text, preview without requests, theme, only safe images", async () => {
  const w = mount({ welcome: async () => "Namaste!", avatarUrl: "javascript:x", launcherIcon: "custom", launcherImageUrl: "https://acme.test/i.png", position: "left", theme: "dark" });
  await waitFor(() => expect(texts(w, ".wtext")).toEqual(["Namaste!"]));
  expect(all(w, "img").map((i) => i.src)).toEqual(["https://acme.test/i.png"]); expect(w.dataset.position).toBe("left"); expect(w.hasAttribute("data-dark")).toBe(true);
  await w.send("Hi"); await w.reset(); expect(texts(w)).toEqual([]); expect(calls.at(-1)[0]).toBe("/reset");
  calls.length = 0; vi.useFakeTimers();
  const p = mount({ preview: true, examples: ["Plans?"] }); press(p, "Plans?"); vi.advanceTimersByTime(500);
  expect(texts(p)).toEqual(["Plans?", "This is a preview. Answers appear here on your website."]); expect(calls).toEqual([]);
});

test("one-tag embed: the company's settings and the page's token are used, on the chosen pages only", async () => {
  vi.useFakeTimers({ toFake: ["setInterval"] });
  history.replaceState(null, "", "/pricing/a");
  replies["/config"] = { title: "Books", welcome: "Hello", position: "left", showOn: "except", pagePatterns: ["/checkout*"] };
  window.CopilotSettings = { userToken: jwt({ user_id: "a" }) };
  autoMount({ src: "https://copilot.test/copilot-widget.js", dataset: { siteKey: "pk_1234567890" } });
  await waitFor(() => expect(window.copilot).toBeTruthy());
  delete window.CopilotSettings;
  expect(fetch.mock.calls[0][0]).toBe("https://copilot.test/copilot/config");
  expect(window.copilot.opts).toMatchObject({ endpoint: "https://copilot.test/copilot", apiKey: "pk_1234567890", storageKey: "copilot-pk_1234567", title: "Books", greeting: "Hello", userToken: jwt({ user_id: "a" }) });
  window.copilot.open(); expect(window.copilot.style.display).toBe("");
  history.pushState(null, "", "/checkout/pay"); vi.advanceTimersByTime(1000);
  expect(window.copilot.style.display).toBe("none"); expect(window.copilot.isOpen).toBe(false);
  history.replaceState(null, "", "/");
});

test("reduced motion: the message box's height isn't animated, or it stays tall after sending several lines", () => {
  const css = readFileSync("web/src/widget/widget.css", "utf8"); // jsdom has no layout, so the rule itself is checked
  expect(css.slice(css.indexOf("prefers-reduced-motion"))).toMatch(/textarea \{ transition: none !important; \}/);
});

test("on a phone the chat fills the screen, also when it sits on the left", () => {
  const css = readFileSync("web/src/widget/widget.css", "utf8"), left = css.indexOf(':host([data-position="left"]) .panel'), phone = css.indexOf(":host([data-position]) .panel { inset: 0; }");
  expect(left).toBeGreaterThan(0); expect(phone).toBeGreaterThan(css.indexOf("max-width: 639px")); expect(phone).toBeGreaterThan(left); // same weight: the later rule wins
});

test("page rules", () => {
  expect(pageRule({})("/x")).toBe(true); expect(pageRule({ showOn: "all", pagePatterns: ["/a"] })("/x")).toBe(true);
  const only = pageRule({ showOn: "only", pagePatterns: ["/docs/*", "/a.b"] });
  expect(["/docs/x", "/a.b/", "/a-b", "/x/docs/"].map(only)).toEqual([true, true, false, false]);
});
