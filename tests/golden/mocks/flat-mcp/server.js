// Flat MCP mock server: the 10 business tools listed directly, over the shared JSON-RPC layer (../rpc-server.js).
// POST /mcp = MCP; POST /__reset = reseed + clear log; GET /__calls = tools/call log. Standalone: node server.js --port 4101

import { fileURLToPath } from "node:url";
import { startMockServer, portArg } from "../rpc-server.js";
import { createStore } from "./store.js";
import { TOOLS, callTool } from "./tools.js";

// → { url, port, stop(), reset(), calls() }
export async function startFlatMcp({ port = 0, host } = {}) {
  const store = createStore();
  return startMockServer({
    name: "golden-flat-mcp",
    tools: TOOLS,
    call(name, args) {
      const out = callTool(store, name, args);
      store.state.calls.push({ name, args, at: new Date().toISOString(), ok: !out.isError });
      return out;
    },
    reset: () => store.reset(),
    calls: () => store.calls(),
  }, { port, host });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const mock = await startFlatMcp({ port: portArg(4101) });
  console.log(`Flat MCP mock on ${mock.url} (POST /__reset, GET /__calls)`);
}
