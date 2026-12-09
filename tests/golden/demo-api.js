// Local host API for golden-demo-company: the exported demo panel API (handlePanelApi) over the golden company's
// own tables, so the app's /api/* (always the real Demo tenant) is never used. Logs every request for checks.

import http from "node:http";
import { handlePanelApi } from "../../lib/panel-api.js";

// getDb() → the golden demo company's tenant db (looked up per request: the company is re-created on reset)
// → { url, port, calls(), clear(), stop() }
export async function startDemoApi(getDb, { port = 0, host = "127.0.0.1" } = {}) {
  let log = [];
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    let raw = "";
    for await (const chunk of req) raw += chunk;
    let body = {};
    try { body = raw.trim() ? JSON.parse(raw) : {}; } catch { body = {}; }
    const out = handlePanelApi(getDb(), req.method, url.pathname, body, req.headers, Object.fromEntries(url.searchParams)) || { status: 404, body: { error: "Not found" } };
    log.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), ...(req.method !== "GET" && { body }), status: out.status, at: new Date().toISOString() });
    res.writeHead(out.status, { "Content-Type": "application/json", ...(out.headers || {}) });
    res.end(JSON.stringify(out.body ?? null));
  });
  await new Promise((resolve) => server.listen(port, host, resolve));
  const actual = server.address().port;
  return {
    port: actual,
    url: `http://${host}:${actual}`,
    calls: () => structuredClone(log),
    clear: () => { log = []; },
    stop: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); }),
  };
}
