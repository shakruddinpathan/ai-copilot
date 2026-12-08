// fetch() for the MCP SDK that goes through the SSRF guard: node:http(s) with a connect-time lookup that refuses
// private addresses (DNS rebinding safe). Redirects are never followed. Each response is size-limited, and
// onResponse(meta) reports status + Retry-After so errors can be mapped without reading the body.
import http from "node:http";
import https from "node:https";
import { Readable } from "node:stream";
import { guardedLookup, parseMcpUrl } from "./url-guard.js";

const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const NULL_BODY = new Set([101, 103, 204, 205, 304]);

function bodyOf(body) {
  if (body == null) return null;
  if (typeof body === "string") return Buffer.from(body);
  if (body instanceof URLSearchParams) return Buffer.from(body.toString());
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (ArrayBuffer.isView(body)) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  throw new TypeError("Unsupported request body");
}

export function createGuardedFetch({ guard = {}, onResponse, maxBytes = MAX_RESPONSE_BYTES, signal: outer } = {}) {
  return function guardedFetch(input, init = {}) {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    // Policy check on every URL (also OAuth discovery / token endpoints and SSE message endpoints)
    try { parseMcpUrl(url.toString(), guard); } catch (e) { return Promise.reject(Object.assign(new Error(e.message), { code: "EMCPBLOCKED" })); }
    const headers = Object.fromEntries(new Headers(init.headers || (typeof input === "object" && !(input instanceof URL) ? input.headers : undefined)).entries());
    const body = bodyOf(init.body);
    if (body) headers["content-length"] = String(body.length);
    headers["user-agent"] ||= "ai-copilot-mcp/1.0";
    const signals = [init.signal, outer].filter(Boolean);
    const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];
    const mod = url.protocol === "https:" ? https : http;
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason ?? Object.assign(new Error("Aborted"), { name: "AbortError" }));
      const req = mod.request(url, { method: init.method || "GET", headers, signal, agent: false, lookup: guardedLookup(guard) }, (res) => {
        const status = res.statusCode;
        onResponse?.({ status, retryAfter: res.headers["retry-after"] ? String(res.headers["retry-after"]) : null, url: url.toString(), method: init.method || "GET" });
        let n = 0;
        res.on("data", (c) => { n += c.length; if (n > maxBytes) res.destroy(Object.assign(new Error("Response too large"), { code: "EMCPTOOLARGE" })); });
        const out = new Headers();
        for (const [k, v] of Object.entries(res.headers)) for (const x of [].concat(v)) if (x != null) out.append(k, String(x));
        const stream = NULL_BODY.has(status) || init.method === "HEAD" ? null : Readable.toWeb(res);
        if (!stream) res.resume();
        resolve(new Response(stream, { status, statusText: res.statusMessage || "", headers: out }));
      });
      req.on("error", reject);
      if (body) req.write(body);
      req.end();
    });
  };
}
