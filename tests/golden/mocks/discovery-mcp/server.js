// Discovery MCP mock (Zoho-style): lists only search_tools, get_tool_schema, execute_tool; 60 hidden tools behind them.
// Shared store with the flat mock (same seed). POST /__reset, GET /__calls. Standalone: node server.js --port 4102

import { fileURLToPath } from "node:url";
import { startMockServer, portArg } from "../rpc-server.js";
import { createStore } from "../flat-mcp/store.js";
import { HIDDEN_TOOLS, runHidden } from "./catalog.js";

const READ = { readOnlyHint: true, destructiveHint: false };
const obj = (properties, required = []) => ({ type: "object", properties, required });
const ok = (data) => ({ content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data });
const fail = (message) => ({ content: [{ type: "text", text: message }], isError: true });

export const META_TOOLS = [
  { name: "search_tools", title: "Search tools", annotations: READ,
    description: "Search the available tools by keyword. Returns tool names and descriptions. An empty query lists every tool.",
    inputSchema: obj({ query: { type: "string", description: "Keywords, e.g. 'list invoices'" } }, ["query"]) },
  { name: "get_tool_schema", title: "Get tool schema", annotations: READ,
    description: "Returns the input schema of a tool by name. Call this before execute_tool.",
    inputSchema: obj({ tool_name: { type: "string", description: "Exact tool name from search_tools" } }, ["tool_name"]) },
  { name: "execute_tool", title: "Execute tool",
    description: "Execute a tool by name with its arguments (as described by get_tool_schema).",
    inputSchema: obj({ tool_name: { type: "string", description: "Exact tool name" }, arguments: { type: "object", description: "The tool's arguments" } }, ["tool_name", "arguments"]) },
];

const words = (s) => String(s || "").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).map((w) => w.replace(/s$/, ""));

// Keyword search over name + description; ranked by matched words, then catalog order. Empty query = all tools.
export function searchTools(query) {
  const q = words(query);
  const all = HIDDEN_TOOLS.map((t, i) => ({ t, i, score: q.length ? q.filter((w) => words(`${t.name} ${t.description}`).includes(w)).length : 1 }));
  const hits = all.filter((x) => x.score > 0).sort((a, b) => b.score - a.score || a.i - b.i);
  return hits.map(({ t }) => ({ name: t.name, description: t.description }));
}

// → { url, port, stop(), reset(), calls() }
export async function startDiscoveryMcp({ port = 0, host } = {}) {
  const store = createStore();
  const log = (entry) => store.state.calls.push({ ...entry, at: new Date().toISOString() });
  return startMockServer({
    name: "golden-discovery-mcp",
    tools: META_TOOLS,
    call(name, args) {
      if (name === "search_tools") {
        const tools = searchTools(args.query);
        log({ name, via: null, args, ok: true });
        return ok({ tools, count: tools.length });
      }
      if (name === "get_tool_schema") {
        const t = HIDDEN_TOOLS.find((x) => x.name === args.tool_name);
        log({ name, via: null, args, ok: !!t });
        return t ? ok({ name: t.name, description: t.description, inputSchema: t.inputSchema, annotations: t.annotations })
          : fail(`Tool '${args.tool_name}' not found. Use search_tools to find available tools.`);
      }
      // execute_tool
      if (typeof args.tool_name !== "string" || !args.tool_name) { log({ name, via: null, args, ok: false }); return fail("tool_name is required."); }
      const { out, business } = runHidden(store, args.tool_name, args.arguments);
      log({ name: args.tool_name, via: "execute_tool", args: business, raw: args.arguments ?? null, ok: !out.isError });
      return out;
    },
    reset: () => store.reset(),
    calls: () => store.calls(),
  }, { port, host });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const mock = await startDiscoveryMcp({ port: portArg(4102) });
  console.log(`Discovery MCP mock on ${mock.url} (POST /__reset, GET /__calls)`);
}
