// Discovery MCP mock (Zoho-style), two layouts over the same 60 hidden tools, store and organization_id rules:
// "search" (default) = search_tools / get_tool_schema / execute_tool; "catalog" = list_products › get_features ›
// list_tools › get_schema › execute_tool with BooksDemo_<name> tools. POST /__reset, GET /__calls. Standalone: --port, --layout

import { fileURLToPath } from "node:url";
import { startMockServer, portArg } from "../rpc-server.js";
import { createStore } from "../flat-mcp/store.js";
import { HIDDEN_TOOLS, PRODUCT, FEATURES, featureOf, findHidden, runHidden } from "./catalog.js";

export const LAYOUTS = ["search", "catalog"];
const READ = { readOnlyHint: true, destructiveHint: false };
const obj = (properties, required = []) => ({ type: "object", properties, required });
const ok = (data) => ({ content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data });
const fail = (message) => ({ content: [{ type: "text", text: message }], isError: true });

const EXECUTE = (hint) => ({ name: "execute_tool", title: "Execute tool",
  description: `Execute a tool by name with its arguments (as described by ${hint}).`,
  inputSchema: obj({ tool_name: { type: "string", description: "Exact tool name" }, arguments: { type: "object", description: "The tool's arguments" } }, ["tool_name", "arguments"]) });

export const META_TOOLS = [
  { name: "search_tools", title: "Search tools", annotations: READ,
    description: "Search the available tools by keyword. Returns tool names and descriptions. An empty query lists every tool.",
    inputSchema: obj({ query: { type: "string", description: "Keywords, e.g. 'list invoices'" } }, ["query"]) },
  { name: "get_tool_schema", title: "Get tool schema", annotations: READ,
    description: "Returns the input schema of a tool by name. Call this before execute_tool.",
    inputSchema: obj({ tool_name: { type: "string", description: "Exact tool name from search_tools" } }, ["tool_name"]) },
  EXECUTE("get_tool_schema"),
];

export const CATALOG_META_TOOLS = [
  { name: "list_products", title: "List products", annotations: READ,
    description: "Step 1: list the products (services) available on this server.",
    inputSchema: obj({}) },
  { name: "get_features", title: "Get features", annotations: READ,
    description: "Step 2: list the features of a product, with their tool counts.",
    inputSchema: obj({ service_name: { type: "string", description: "Product service_name from list_products" } }, ["service_name"]) },
  { name: "list_tools", title: "List tools", annotations: READ,
    description: "Step 3: list the tools of a product.",
    // The example is deliberately wrong: a crawler must take service_name from list_products, not guess it
    inputSchema: obj({ query_params: obj({ service_name: { type: "string", description: "Product service_name", examples: ["CRMDemo"] } }, ["service_name"]) }, ["query_params"]) },
  { name: "get_schema", title: "Get schema", annotations: READ,
    description: "Step 4: returns the input schema of a tool by its full name. Call this before execute_tool.",
    inputSchema: obj({ tool_name: { type: "string", description: "Full tool name from list_tools, e.g. BooksDemo_list_contacts" } }, ["tool_name"]) },
  EXECUTE("get_schema"),
];

const words = (s) => String(s || "").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).map((w) => w.replace(/s$/, ""));

// Keyword search over name + description; ranked by matched words, then catalog order. Empty query = all tools.
export function searchTools(query) {
  const q = words(query);
  const all = HIDDEN_TOOLS.map((t, i) => ({ t, i, score: q.length ? q.filter((w) => words(`${t.name} ${t.description}`).includes(w)).length : 1 }));
  const hits = all.filter((x) => x.score > 0).sort((a, b) => b.score - a.score || a.i - b.i);
  return hits.map(({ t }) => ({ name: t.name, description: t.description }));
}

const notRegistered = (s) => fail(`${s === undefined || s === "" ? "service_name" : `'${s}'`} is not registered on this server.`);
const full = (t) => `${PRODUCT}_${t.name}`;

// Meta-tool handlers per layout: (args) → MCP result. execute_tool is shared (below).
function metaHandlers(layout) {
  const schemaOf = (name) => {
    const t = findHidden(name, layout);
    return t ? ok({ name: layout === "catalog" ? full(t) : t.name, description: t.description, inputSchema: t.inputSchema, annotations: t.annotations })
      : fail(`Tool '${name}' not found. Use ${layout === "catalog" ? "list_tools" : "search_tools"} to find available tools.`);
  };
  if (layout === "search") return {
    search_tools: (a) => { const tools = searchTools(a.query); return ok({ tools, count: tools.length }); },
    get_tool_schema: (a) => schemaOf(a.tool_name),
  };
  return {
    list_products: () => ok({ products: [{ service_name: PRODUCT, display_name: "Books Demo", description: "Invoicing and contacts" }] }),
    get_features: (a) => a.service_name !== PRODUCT ? notRegistered(a.service_name)
      : ok({ service_name: PRODUCT, features: FEATURES.map((f) => ({ ...f, tool_count: HIDDEN_TOOLS.filter((t) => featureOf(t.name) === f.name).length })) }),
    list_tools: (a) => {
      const s = a.query_params?.service_name;
      if (s !== PRODUCT) return notRegistered(s);
      const tools = HIDDEN_TOOLS.map((t) => ({ name: full(t), description: t.description, feature: featureOf(t.name) }));
      return ok({ service_name: PRODUCT, tools, count: tools.length });
    },
    get_schema: (a) => schemaOf(a.tool_name),
  };
}

// → { url, port, layout, stop(), reset(), calls() }
export async function startDiscoveryMcp({ port = 0, host, layout = "search" } = {}) {
  if (!LAYOUTS.includes(layout)) throw new Error(`layout must be one of: ${LAYOUTS.join(", ")}`);
  const store = createStore();
  const meta = metaHandlers(layout);
  const log = (entry) => store.state.calls.push({ ...entry, at: new Date().toISOString() });
  const mock = await startMockServer({
    name: "golden-discovery-mcp",
    tools: layout === "catalog" ? CATALOG_META_TOOLS : META_TOOLS,
    call(name, args) {
      if (meta[name]) {
        const out = meta[name](args);
        log({ name, tool: name, via: null, args, ok: !out.isError });
        return out;
      }
      // execute_tool. Log name = plain hidden name (same in both layouts), tool = the name the client sent
      if (typeof args.tool_name !== "string" || !args.tool_name) { log({ name, tool: name, via: null, args, ok: false }); return fail("tool_name is required."); }
      const { tool, out, business } = runHidden(store, args.tool_name, args.arguments, layout);
      log({ name: tool ? tool.name : args.tool_name, tool: args.tool_name, via: "execute_tool", args: business, raw: args.arguments ?? null, ok: !out.isError });
      return out;
    },
    reset: () => store.reset(),
    calls: () => store.calls(),
  }, { port, host });
  return { ...mock, layout };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const i = process.argv.indexOf("--layout");
  const mock = await startDiscoveryMcp({ port: portArg(4102), layout: i > 0 ? process.argv[i + 1] : "search" });
  console.log(`Discovery MCP mock (${mock.layout}) on ${mock.url} (POST /__reset, GET /__calls)`);
}
