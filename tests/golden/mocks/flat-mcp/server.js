// Flat MCP mock server: hand-rolled JSON-RPC over streamable HTTP (plain JSON responses, 2025 protocol, no sessions).
// POST /mcp = MCP; POST /__reset = reseed + clear log; GET /__calls = tools/call log. Standalone: node server.js --port 4101

import http from "node:http";
import { fileURLToPath } from "node:url";
import { createStore } from "./store.js";
import { TOOLS, callTool } from "./tools.js";

const PROTOCOL = "2025-06-18";
const SERVER_INFO = { name: "golden-flat-mcp", version: "1.0.0" };

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (c) => { data += c; if (data.length > 1e6) reject(new Error("body too large")); });
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

function handleRpc(store, msg) {
  const result = (r) => ({ jsonrpc: "2.0", id: msg.id, result: r });
  const error = (code, message) => ({ jsonrpc: "2.0", id: msg.id ?? null, error: { code, message } });
  if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") return error(-32600, "Invalid request");
  if (msg.id === undefined) return null; // notification (notifications/initialized etc.)
  switch (msg.method) {
    case "initialize": return result({ protocolVersion: PROTOCOL, capabilities: { tools: { listChanged: false } }, serverInfo: SERVER_INFO });
    case "ping": return result({});
    case "tools/list": return result({ tools: TOOLS });
    case "tools/call": {
      const name = msg.params?.name, args = msg.params?.arguments || {};
      if (!TOOLS.some((t) => t.name === name)) return error(-32602, `Unknown tool: ${name}`);
      const out = callTool(store, name, args);
      store.state.calls.push({ name, args, at: new Date().toISOString(), ok: !out.isError });
      return result(out);
    }
    default: return error(-32601, "Method not found"); // server/discover, resources/*, prompts/*
  }
}

// → { url, port, stop(), reset(), calls() }
export async function startFlatMcp({ port = 0, host = "127.0.0.1" } = {}) {
  const store = createStore();
  const server = http.createServer(async (req, res) => {
    const json = (status, body) => { res.writeHead(status, { "content-type": "application/json" }); res.end(body === undefined ? "" : JSON.stringify(body)); };
    const path = new URL(req.url, "http://x").pathname;
    try {
      if (req.method === "POST" && path === "/__reset") { store.reset(); return json(200, { ok: true }); }
      if (req.method === "GET" && path === "/__calls") return json(200, store.calls());
      if (path !== "/mcp") return json(404, { error: "not found" });
      if (req.method === "DELETE") return json(200, {}); // session end: nothing to clean up
      if (req.method !== "POST") { res.writeHead(405, { allow: "POST" }); return res.end(); }
      let msg;
      try { msg = JSON.parse(await readBody(req)); } catch { return json(400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }); }
      if (Array.isArray(msg)) {
        const out = msg.map((m) => handleRpc(store, m)).filter(Boolean);
        return out.length ? json(200, out) : (res.writeHead(202), res.end());
      }
      const out = handleRpc(store, msg);
      return out ? json(200, out) : (res.writeHead(202), res.end());
    } catch (e) {
      return json(500, { error: e.message });
    }
  });
  await new Promise((resolve) => server.listen(port, host, resolve));
  const actual = server.address().port;
  return {
    port: actual,
    url: `http://localhost:${actual}/mcp`,
    reset: () => store.reset(),
    calls: () => store.calls(),
    stop: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); }),
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const i = process.argv.indexOf("--port");
  const mock = await startFlatMcp({ port: i > 0 ? Number(process.argv[i + 1]) : 4101 });
  console.log(`Flat MCP mock on ${mock.url} (POST /__reset, GET /__calls)`);
}
