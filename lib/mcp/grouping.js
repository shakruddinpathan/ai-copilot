// Groups tools by the entity in their names when a server gives no features ("acme_get_contact_person",
// "list_contacts", "mark_invoice_as_sent" → contact_person, contact, invoice): drop the prefix all names share
// (and the product's own words), drop the verb, keep the noun up to a joining word, singular. Small groups join a
// bigger group with the same first word; what's left goes to "Other". Also: verb order for importing / listing.
import { nameWords, singular } from "./catalog.js";

const VERBS = new Set(["get", "list", "create", "update", "delete", "remove", "mark", "email", "send", "add", "fetch", "search", "find", "retrieve", "void", "approve", "submit", "cancel", "enable", "disable", "activate", "deactivate", "inactivate", "upload", "download", "import", "export", "apply", "convert", "clone", "copy", "set", "bulk", "refresh", "sync", "post", "put", "patch", "read", "view", "show", "attach", "detach", "associate", "dissociate", "assign", "unassign", "archive", "unarchive", "restore", "merge", "move", "write", "open", "close", "reopen", "reject", "accept", "start", "stop", "pause", "resume", "run", "execute", "generate", "calculate", "validate", "verify", "check", "change", "edit", "modify", "upsert", "reset", "invite", "share", "print", "preview", "publish", "unpublish", "lock", "unlock", "link", "unlink", "count", "query", "lookup", "describe", "fetchall", "getall", "listall", "new", "save", "write", "record", "issue", "refund", "pay", "receive", "deliver", "track", "notify", "remind", "schedule", "complete", "duplicate"]);
// Joining words end the noun ("mark_invoice_as_sent" → invoice; "mark_as_sent" has none); fillers are skipped
const STOPS = new Set(["as", "by", "for", "to", "from", "with", "of", "in", "on", "using", "and", "or", "into", "via", "at"]);
const FILLERS = new Set(["all", "a", "an", "the", "my"]);
const RANK = [["list", "search", "find", "query", "lookup", "listall", "getall", "fetchall"], ["get", "read", "fetch", "retrieve", "view", "show", "describe"], ["create", "add", "new"], ["update", "edit", "modify", "upsert", "set", "patch", "change"]];

// Import / display order: list, get, create, update, then the rest (by the first verb in the name)
export function verbRank(name) {
  for (const w of nameWords(name)) { const i = RANK.findIndex((r) => r.includes(w)); if (i >= 0) return i; if (VERBS.has(w)) return RANK.length; }
  return RANK.length;
}
// Stable: the server's order is kept within one rank
export const byVerb = (list, nameOf = (x) => x.name) => list.map((x, i) => [x, verbRank(nameOf(x)), i]).sort((a, b) => a[1] - b[1] || a[2] - b[2]).map(([x]) => x);

// Leading words every (or nearly every) name shares: a product prefix like "acme_books_"
function sharedPrefix(tokenLists) {
  const out = [];
  for (let i = 0; i < 4; i++) {
    const at = new Map();
    for (const t of tokenLists) if (t.length > i + 1) at.set(t[i], (at.get(t[i]) || 0) + 1);
    const [w, n] = [...at].sort((a, b) => b[1] - a[1])[0] || [];
    if (!w || VERBS.has(w) || n < tokenLists.length * 0.9) break;
    out.push(w);
  }
  return out;
}

// The entity of one name, or "" (tokens: nameWords of the name; drop: prefix + product words to remove)
export function entityOf(tokens, drop = new Set()) {
  let i = 0;
  while (i < tokens.length && drop.has(tokens[i])) i++;
  const rest = tokens.slice(i);
  const out = [];
  let started = false;
  for (const w of rest) {
    if (!started && (VERBS.has(w) || drop.has(w))) continue; // leading verbs ("bulk_delete_…")
    if (FILLERS.has(w)) continue;
    if (STOPS.has(w)) break;
    if (started && VERBS.has(w)) break; // "invoice_mark_sent" → invoice
    started = true;
    out.push(w);
  }
  const e = out.slice(0, 3);
  if (e.length) e[e.length - 1] = singular(e.at(-1)); // plural / singular merge on the noun ("sales_orders" → sales_order)
  return e.join("_");
}
const pluralWord = (w) => (/(s|x|ch|sh)$/.test(w) ? `${w}es` : /[^aeiou]y$/.test(w) ? `${w.slice(0, -1)}ies` : `${w}s`);
export const entityLabel = (e) => { const ws = e.split("_"); ws[ws.length - 1] = pluralWord(ws.at(-1)); const s = ws.join(" "); return s[0].toUpperCase() + s.slice(1); };

// names: [{ name, … }] → [{ entity, label, names: [...] (verb order) }], largest first, "Other" last. product:
// the product's label (its words are dropped from names). subMax: smaller sub-entities join their parent entity;
// minGroup: smaller groups go to "Other".
export function groupByEntity(names, { product = "", minGroup = 2, subMax = 10 } = {}) {
  const toks = names.map((n) => nameWords(n.name));
  const drop = new Set([...sharedPrefix(toks), ...nameWords(product)]);
  const groups = new Map();
  names.forEach((n, i) => { const e = entityOf(toks[i], drop) || "other"; if (!groups.has(e)) groups.set(e, []); groups.get(e).push(n); });
  const move = (from, into) => { if (!groups.has(into)) groups.set(into, []); groups.get(into).push(...groups.get(from)); groups.delete(from); };
  // A sub-entity ("invoice_comment", "contact_person_template") joins the longest group its name starts with,
  // unless it is big enough to stand alone ("contact_person" next to "contact")
  for (const e of [...groups.keys()].sort((a, b) => b.split("_").length - a.split("_").length)) {
    const ws = e.split("_");
    if (e === "other" || ws.length < 2 || groups.get(e).length >= subMax) continue;
    for (let k = ws.length - 1; k >= 1; k--) {
      const head = [...ws.slice(0, k - 1), singular(ws[k - 1])].join("_");
      if (groups.has(head)) { move(e, head); break; }
    }
  }
  for (const [e, list] of [...groups]) if (e !== "other" && list.length < minGroup) move(e, "other"); // leftovers
  return [...groups].map(([entity, list]) => ({ entity, label: entity === "other" ? "Other" : entityLabel(entity), names: byVerb(list) }))
    .sort((a, b) => (a.entity === "other") - (b.entity === "other") || b.names.length - a.names.length || a.label.localeCompare(b.label));
}

// A tool that, by its name, lists or gets the account the calls run in: "list_organizations", "get_current_user",
// "whoami", "acme_get_workspaces". Imported with any chosen group so the context can be found.
const CTX_MAIN = new Set(["organization", "organisation", "org", "workspace", "tenant", "account", "me", "whoami", "current"]);
const CTX_ALL = new Set([...CTX_MAIN, "user", "self", "my", "profile", "info", "detail", "all", "default"]);
const CTX_VERBS = new Set(["list", "get", "fetch", "retrieve", "show", "read", "view", "whoami", "me"]);
export function looksLikeContext(name, product = "") {
  const drop = new Set(nameWords(product));
  const ws = nameWords(name).filter((w) => !drop.has(w)).map(singular);
  const v = ws.findIndex((w) => VERBS.has(w) || CTX_VERBS.has(w));
  if (v < 0 && !ws.includes("whoami")) return false;
  if (v >= 0 && !CTX_VERBS.has(ws[v])) return false;
  const rest = ws.slice(v + 1);
  return rest.length > 0 && rest.length <= 3 && rest.every((w) => CTX_ALL.has(w)) && rest.some((w) => CTX_MAIN.has(w)) || ws.at(-1) === "whoami";
}
