// Company plans: what each plan lets the copilot do. A tenant's plan is tenant.plan (no plan = DEFAULT_PLAN).
// Checked before every MCP tool call, next to "tool enabled" and "user's role allowed".
import { effectiveRisk } from "../mcp/catalog.js";

export const DEFAULT_PLAN = "standard";
export const PLANS = {
  free: { label: "Free", mcpTools: true, mcpWrites: false, knowledgeSources: 3, knowledgeChunks: 500 },
  standard: { label: "Standard", mcpTools: true, mcpWrites: true, knowledgeSources: 10, knowledgeChunks: 3000 },
  enterprise: { label: "Enterprise", mcpTools: true, mcpWrites: true, knowledgeSources: 50, knowledgeChunks: 20000 },
};
export const planOf = (tenant) => PLANS[tenant?.plan] || PLANS[DEFAULT_PLAN];

// Knowledge limits: the tenant's own override (tenant.limits, set only by a server script, e.g. for a free pilot)
// wins over its plan. Sources = websites, docs and files; chunks = every passage, Q&A and MCP included.
export const LIMIT_KEYS = ["knowledgeSources", "knowledgeChunks"];
export function knowledgeLimits(tenant) {
  const plan = planOf(tenant), own = tenant?.limits || {};
  return { sources: own.knowledgeSources ?? plan.knowledgeSources, chunks: own.knowledgeChunks ?? plan.knowledgeChunks };
}

// { ok, reason } for calling one MCP tool of this risk level
export function planAllowsTool(tenant, risk) {
  const p = planOf(tenant);
  if (!p.mcpTools) return { ok: false, reason: `Connected tools aren't included in the ${p.label} plan.` };
  if (effectiveRisk(risk) !== "read" && !p.mcpWrites) return { ok: false, reason: `Actions that change data through connected tools aren't included in the ${p.label} plan.` };
  return { ok: true };
}
