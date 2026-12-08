// Company plans: what each plan lets the copilot do. A tenant's plan is tenant.plan (no plan = DEFAULT_PLAN).
// Checked before every MCP tool call, next to "tool enabled" and "user's role allowed".
import { effectiveRisk } from "../mcp/catalog.js";

export const DEFAULT_PLAN = "standard";
export const PLANS = {
  free: { label: "Free", mcpTools: true, mcpWrites: false },
  standard: { label: "Standard", mcpTools: true, mcpWrites: true },
  enterprise: { label: "Enterprise", mcpTools: true, mcpWrites: true },
};
export const planOf = (tenant) => PLANS[tenant?.plan] || PLANS[DEFAULT_PLAN];

// { ok, reason } for calling one MCP tool of this risk level
export function planAllowsTool(tenant, risk) {
  const p = planOf(tenant);
  if (!p.mcpTools) return { ok: false, reason: `Connected tools aren't included in the ${p.label} plan.` };
  if (effectiveRisk(risk) !== "read" && !p.mcpWrites) return { ok: false, reason: `Actions that change data through connected tools aren't included in the ${p.label} plan.` };
  return { ok: true };
}
