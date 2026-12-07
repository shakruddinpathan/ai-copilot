// Work that continues after the response (knowledge sync, handoff emails). On Vercel the function is kept
// alive for it with waitUntil, and the store is flushed when it finishes. Locally it just runs.
import { waitUntil } from "@vercel/functions";

let afterHook = async () => {};
export const onBackgroundDone = (fn) => { afterHook = fn; };

export function background(promise) {
  const p = Promise.resolve(promise).catch((e) => console.error("[background]", e)).then(() => afterHook()).catch((e) => console.error("[background flush]", e));
  try { waitUntil(p); } catch {}
  return promise;
}
