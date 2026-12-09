// Context tools among discovered tools, in any layout: plain or product-prefixed names, no required parameters.
import { test } from "node:test";
import assert from "node:assert/strict";
import { isContextTool } from "../lib/mcp/service.js";

const none = { type: "object", properties: {} };
test("context tools are found with or without a product prefix; business tools and tools needing input are not", () => {
  assert.ok(isContextTool({ name: "list_organizations", inputSchema: none }));
  assert.ok(isContextTool({ name: "BooksDemo_list_organizations", product: "BooksDemo", inputSchema: none }));
  assert.ok(isContextTool({ name: "BooksDemo_list_organizations", product: "Books Demo", inputSchema: none }));
  assert.ok(isContextTool({ name: "crm_get_current_user", product: "CRM", inputSchema: none }));
  assert.ok(!isContextTool({ name: "BooksDemo_list_contacts", product: "BooksDemo", inputSchema: none }));
  assert.ok(!isContextTool({ name: "BooksDemo_get_organization_settings", product: "BooksDemo", inputSchema: none }));
  assert.ok(!isContextTool({ name: "BooksDemo_get_organization", product: "BooksDemo", inputSchema: { type: "object", properties: { organization_id: { type: "string" } }, required: ["organization_id"] } }));
});
