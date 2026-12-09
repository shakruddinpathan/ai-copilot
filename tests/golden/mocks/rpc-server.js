// Golden mocks: shared hand-rolled MCP JSON-RPC over streamable HTTP (plain JSON responses, 2025 protocol, no sessions).
// POST /mcp = MCP; POST /__reset = reset(); GET /__calls = calls(). server/discover, resources/*, prompts/* → -32601.

import http from "node:http";

const PROTOCOL = "2025-06-18";

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (c) => { data += c; if (data.length > 1e6) reject(new Error("body too large")); });
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

// opts: { name, tools: [{ name, … }], call(name, args) → MCP tool result, reset(), calls() }
function handleRpc(opts, msg) {
  const result = (r) => ({ jsonrpc: "2.0", id: msg.id, result: r });
  const error = (code, message) => ({ jsonrpc: "2.0", id: msg?.id ?? null, error: { code, message } });
  if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") return error(-32600, "Invalid request");
  if (msg.id === undefined) return null; // notification (notifications/initialized etc.)
  switch (msg.method) {
    case "initialize": return result({ protocolVersion: PROTOCOL, capabilities: { tools: { listChanged: false } }, serverInfo: { name: opts.name, version: "1.0.0" } });
    case "ping": return result({});
    case "tools/list": return result({ tools: opts.tools });
    case "tools/call": {
      const name = msg.params?.name;
      if (!opts.tools.some((t) => t.name === name)) return error(-32602, `Unknown tool: ${name}`);
      return result(opts.call(name, msg.params?.arguments || {}));
    }
    default: return error(-32601, "Method not found");
  }
}

// → { url, port, stop(), reset(), calls() }
export async function startMockServer(opts, { port = 0, host = "127.0.0.1" } = {}) {
  const server = http.createServer(async (req, res) => {
    const json = (status, body) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
    const path = new URL(req.url, "http://x").pathname;
    try {
      if (req.method === "POST" && path === "/__reset") { opts.reset(); return json(200, { ok: true }); }
      if (req.method === "GET" && path === "/__calls") return json(200, opts.calls());
      if (path !== "/mcp") return json(404, { error: "not found" });
      if (req.method === "DELETE") return json(200, {}); // session end: nothing to clean up
      if (req.method !== "POST") { res.writeHead(405, { allow: "POST" }); return res.end(); }
      let msg;
      try { msg = JSON.parse(await readBody(req)); } catch { return json(400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }); }
      const out = Array.isArray(msg) ? msg.map((m) => handleRpc(opts, m)).filter(Boolean) : handleRpc(opts, msg);
      if (!out || (Array.isArray(out) && !out.length)) { res.writeHead(202); return res.end(); }
      return json(200, out);
    } catch (e) {
      return json(500, { error: e.message });
    }
  });
  await new Promise((resolve) => server.listen(port, host, resolve));
  const actual = server.address().port;
  return {
    port: actual,
    url: `http://localhost:${actual}/mcp`,
    reset: () => opts.reset(),
    calls: () => opts.calls(),
    stop: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); }),
  };
}

// Standalone run helper: node <server>.js --port N
export function portArg(fallback) {
  const i = process.argv.indexOf("--port");
  return i > 0 ? Number(process.argv[i + 1]) : fallback;
}
