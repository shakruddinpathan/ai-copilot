// Vercel serverless entry: every dynamic route (see vercel.json) is handled by the same app as server.js.
// The app is created once per function instance and reused across requests.
import { createApp } from "../server.js";
import { logAiConfig } from "../lib/ai/provider.js";

let app;

export default async function handler(req, res) {
  // vercel.json rewrites pass the original path as ?__path=…, in case the platform hands us the rewritten URL
  const url = new URL(req.url, "http://x");
  const original = url.searchParams.get("__path");
  url.searchParams.delete("__vp"); // the rewrite's path segment, which Vercel also appends as a query parameter
  if (original !== null) {
    url.searchParams.delete("__path");
    req.url = (original.startsWith("/") ? original : "/" + original) + url.search;
  } else req.url = url.pathname + url.search;
  if (!app) logAiConfig();
  app ||= createApp().catch((e) => { app = null; throw e; });
  return (await app).handler(req, res);
}
