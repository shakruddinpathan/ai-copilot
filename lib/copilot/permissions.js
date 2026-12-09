// Uses the host project's own auth: forwards the user's credentials to the discovered "me" endpoint
// and reads permissions (or expands roles via the discovered role map).

export function hostHeaders(reqHeaders = {}) {
  const h = {};
  for (const k of ["authorization", "cookie", "x-api-key"]) if (reqHeaders[k]) h[k] = reqHeaders[k];
  return h;
}

export async function getCurrentUser({ manifest, http }) {
  const { auth } = manifest;
  if (!auth.detected) return { id: "anonymous", name: "User", permissions: ["*"], authenticated: true };
  if (!auth.meEndpoint) return { id: "anonymous", name: "User", permissions: [], authenticated: false };
  const res = await http("GET", auth.meEndpoint);
  if (!res.ok || typeof res.data !== "object") return { id: "anonymous", name: "Guest", permissions: [], authenticated: false };
  const me = res.data.user || res.data.data || res.data;
  const at = (o, f) => String(f).split(".").reduce((v, k) => v?.[k], o);
  let perms = auth.roleField ? null : auth.permissionFields.map((f) => at(me, f)).find(Array.isArray);
  if (!perms) {
    const roles = (auth.roleField ? [at(me, auth.roleField)].flat() : [me.role, ...(Array.isArray(me.roles) ? me.roles : [])]).filter(Boolean).map((r) => (typeof r === "string" ? r : r.name));
    perms = roles.flatMap((r) => auth.roles[r] || []);
  }
  return { id: me.id ?? me._id ?? me.email, name: me.name || me.email || "User", role: auth.roleField ? at(me, auth.roleField) : me.role, permissions: perms, authenticated: true };
}

// Wildcard-aware match: "*", "invoices:*", "*:read"
export function can(user, action, manifest) {
  // No verified identity: only actions the admin opened to anonymous visitors (marked by applyAiActions)
  if (!user?.authenticated) return action.anonymous === true;
  if (!action.permission) return true;
  const sep = manifest.auth.separator || ":";
  const need = action.permission.split(sep);
  return user.permissions.some((g) => {
    const p = String(g).split(sep);
    if (p.length === 1 && p[0] === "*") return true;
    return p.length === need.length && p.every((s, i) => s === "*" || s === need[i]);
  });
}

const VERB = { list: "view", read: "view", create: "create", update: "update", delete: "delete" };
export function deniedMessage(entity, actionName) {
  const a = entity.actions[actionName];
  const verb = a?.kind === "custom" ? a.label : VERB[actionName] || actionName;
  return `You don't have permission to ${verb} ${entity.plural.replace(/[_-]/g, " ")}. If you need this, ask an admin on your team to give you access.`;
}

// Manifest filtered to what this user may do
export function allowedCapabilities(manifest, user) {
  const out = {};
  for (const [key, e] of Object.entries(manifest.entities)) {
    const allowed = Object.keys(e.actions).filter((n) => can(user, e.actions[n], manifest));
    const denied = Object.keys(e.actions).filter((n) => !allowed.includes(n));
    out[key] = { allowed, denied };
  }
  return out;
}
