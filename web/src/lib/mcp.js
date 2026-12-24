// What the panel calls things on an MCP server, and small helpers for its tools and connections.
import { api } from "@/lib/api";

export const MCP_RISK = { read: "Read", write: "Write", destructive: "Destructive", unknown: "Unknown (treated as destructive)" };
export const MCP_TRANSPORTS = [["streamable_http", "Streamable HTTP"], ["sse_legacy", "SSE (legacy)"]];
export const MCP_STYLES = [["flat", "Flat (tools are listed directly)"], ["discovery", "Discovery (tools are found through meta-tools)"], ["hybrid", "Hybrid (both)"]];
// Sign-in types → fields [key, label, placeholder, secret]
export const MCP_AUTH = {
  none: { label: "None", fields: [] },
  url_key: { label: "API key in the URL", fields: [], hint: "The key is part of the server URL. The URL is stored encrypted and shown only as host + ****." },
  bearer: { label: "Bearer token", fields: [["token", "Bearer token", "", true]] },
  custom_headers: { label: "Custom headers", fields: [] },
  oauth: { label: "OAuth (sign in)", fields: [["scope", "Scope (optional)"], ["clientId", "Client ID (optional)"], ["clientSecret", "Client secret (optional)", "", true]], hint: "After saving, press Connect to sign in at the vendor. Leave the client ID empty unless the vendor gave you one: we register automatically." },
  client_credentials: { label: "OAuth client credentials", fields: [["clientId", "Client ID"], ["clientSecret", "Client secret", "", true], ["issuer", "Authorization server (issuer URL, recommended)", "https://auth.example.com"]], hint: "Machine-to-machine sign-in. The authorization server is discovered from the MCP server; set the issuer so the secret is only ever sent there." },
};

export const goTo = { url: (url) => { window.location.assign(url); } }; // leaves the panel; replaced in tests

// "ZohoBooks_get_contact_person" → "Get contact person" (the raw name is shown next to it)
const norm = (v) => String(v || "").toLowerCase().replace(/[^a-z0-9]/g, "");
export function toolTitle(tool, conn) {
  if (tool.title) return tool.title;
  let parts = String(tool.name).split(/__|[.:/]/).pop().split("_").filter(Boolean);
  const head = parts[0] || "";
  if (parts.length > 1 && (/^[A-Z][a-z0-9]+(?:[A-Z][a-z0-9]*)+$/.test(head) || [tool.product, conn?.name].some((v) => v && norm(v) === norm(head)))) parts = parts.slice(1);
  const words = parts.join(" ").replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[-\s]+/g, " ").trim().toLowerCase();
  return words ? words[0].toUpperCase() + words.slice(1) : tool.name;
}
export function toolSummary(c) {
  const s = c.summary || { tools: c.tools.length, features: 1, approved: c.tools.filter((t) => t.enabled).length };
  return `${s.tools} tool${s.tools === 1 ? "" : "s"}${s.features > 1 ? ` in ${s.features} features` : ""} · ${s.approved} approved`;
}
// Large servers are crawled while we wait: report how many tools were found so far
export async function withCrawlProgress(id, onFound, work) {
  let done = false;
  const poll = setInterval(async () => {
    try { const { crawl } = await api("GET", `/onboarding/mcp/${id}/crawl`); if (!done && crawl?.status === "running") onFound(crawl.found || 0); } catch { /* the next one may work */ }
  }, 1500);
  try { return await work(); } finally { done = true; clearInterval(poll); }
}
