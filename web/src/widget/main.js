/*! CopilotWidget: embeddable AI chat widget. */
// Built by scripts/build-web.js into one file, /copilot-widget.js: Preact inside, Shadow DOM, nothing leaks into the page.
//
// One-tag embed (from the admin panel's Setup → Go live):
//   <script src="https://YOUR-COPILOT-HOST/copilot-widget.js" data-site-key="pk_..." async></script>
//   Auto-mounts with the tenant's name, colour, logo, position, launcher icon and page rules. The instance is window.copilot.
//
// By hand:
//   const copilot = CopilotWidget.mount({
//     endpoint: "/copilot",                       // POST {endpoint}/chat, {endpoint}/reset
//     apiKey: "pk_...",                           // tenant widget key from the admin panel
//     headers: () => ({ Authorization: "Bearer …" }),
//     examples: ["What can you do?", "…"],
//     brandColor: "#6d28d9",
//     onReply: (data) => {},                      // after every AI reply
//     welcome: async () => "Hi! I can help with …" // optional dynamic welcome text
//   });
//   copilot.open(); copilot.close(); copilot.reset();
//
// Identity (signed-in users; anonymous visitors only get knowledge answers and lookups the admin allowed):
//   window.CopilotSettings = { userToken: "<JWT from your server>" };   // before the install snippet
//   userToken = HS256 JWT signed on YOUR server with the widget secret: { user_id, email, name, role, exp (≤ 24 h) }.
//   After login/logout in a single-page app: copilot.setUserToken(token) / copilot.setUserToken(null).
//
// Theme: follows <html data-theme="dark|light"> if present, else prefers-color-scheme. Override: opts.theme = "light" | "dark".
import { CopilotWidget } from "./element";
import { autoMount } from "./embed";

const script = document.currentScript; // null once this script has finished running
if (!customElements.get("copilot-widget")) {
  customElements.define("copilot-widget", CopilotWidget);
  window.CopilotWidget = {
    mount(opts) {
      const el = document.createElement("copilot-widget");
      document.body.appendChild(el);
      return el.configure(opts);
    },
  };
  if (script?.dataset.siteKey) autoMount(script);
}
