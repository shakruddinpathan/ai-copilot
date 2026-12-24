import { expect, test } from "vitest";
import { fireEvent, screen } from "@testing-library/react";
import { button, click, openPage, sent, server, type } from "../test-utils";

const SETTINGS = { assistantName: "Bookie", avatarUrl: "", tone: "friendly", answerLength: "short", welcomeMessage: "", instructions: "", avoidTopics: ["legal advice"], handoffEnabled: true, handoffMessage: "", handoffEmails: [], apiBaseUrl: "https://x" };

test("changes are previewed before saving, saved as lists, and can be reverted", async () => {
  server.replies["GET /settings"] = SETTINGS;
  server.replies["POST /ai-settings/preview"] = { reply: "Hello!", sources: [{ title: "FAQ" }] };
  server.replies["PATCH /settings"] = (b) => ({ ...SETTINGS, ...b });
  openPage("ai-settings");
  await screen.findByText("Hi! I'm Bookie. How can I help?");
  expect(button("Revert").disabled).toBe(true);
  type("AI name", "Pagey"); fireEvent.click(screen.getByRole("radio", { name: /Formal/ }));
  type("Topics to avoid", "legal advice\n\n rivals "); type("Email these addresses on handoff", "a@x.test; b@x.test");
  screen.getByText("Unsaved changes"); screen.getByText("Hi! I'm Pagey. How can I help?");

  type("Preview message", "Hi"); click("Send");
  await screen.findByText("Hello!"); screen.getByText("Source: FAQ");
  expect(sent("POST /ai-settings/preview")[0]).toMatchObject({ message: "Hi", history: [], settings: { assistantName: "Pagey", tone: "formal" } });
  expect(sent("PATCH /settings")).toHaveLength(0);

  click("Save settings");
  await screen.findByText(/Saved\. All new messages/);
  const body = sent("PATCH /settings")[0];
  expect(body).toMatchObject({ assistantName: "Pagey", avoidTopics: ["legal advice", "rivals"], handoffEmails: ["a@x.test", "b@x.test"] });
  expect(body).not.toHaveProperty("apiBaseUrl"); // only this page's settings are sent (the API connection is the owner's)
  expect(screen.queryByText("Unsaved changes")).toBeNull();
  type("AI name", "Other"); click("Revert");
  expect(screen.getByLabelText("AI name").value).toBe("Pagey");
});

test("a refused save keeps what was typed; an image that is too large is refused", async () => {
  server.replies["GET /settings"] = SETTINGS;
  server.replies["PATCH /settings"] = [400, { error: "Handoff email is not valid" }];
  openPage("ai-settings");
  await screen.findByLabelText("AI name");
  type("Email these addresses on handoff", "nope"); click("Save settings");
  expect((await screen.findByRole("alert")).textContent).toBe("Handoff email is not valid");
  expect(screen.getByLabelText("Email these addresses on handoff").value).toBe("nope");
  fireEvent.change(screen.getByLabelText("Avatar image"), { target: { files: [new File([new Uint8Array(201 * 1024)], "a.png", { type: "image/png" })] } });
  await screen.findByText("Image is too large (max 200 KB).");
});
