// Friendly, typed errors for MCP calls. toMcpError() maps SDK / HTTP / network / tool failures to one of
// AUTH_FAILED, NOT_FOUND, PERMISSION_DENIED, TIMEOUT, RATE_LIMITED, PROTOCOL_ERROR, SERVER_ERROR, TOOL_ERROR
// (plus INVALID_CONFIG for a URL/config we refuse before contacting anyone). Messages are fixed texts;
// anything that came from the server passes through redact() first.
import { SdkError, SdkHttpError, SdkErrorCode, ProtocolError, ProtocolErrorCode, UnauthorizedError, InsufficientScopeError, OAuthError, IssuerMismatchError, AuthorizationServerMismatchError, RegistrationRejectedError, InsecureTokenEndpointError, UnsupportedProtocolVersionError } from "@modelcontextprotocol/client";
import { redact } from "./redact.js";
import { McpUrlError } from "./url-guard.js";

export const MCP_ERROR_TYPES = ["AUTH_FAILED", "NOT_FOUND", "PERMISSION_DENIED", "TIMEOUT", "RATE_LIMITED", "PROTOCOL_ERROR", "SERVER_ERROR", "TOOL_ERROR", "INVALID_CONFIG"];
const HTTP_STATUS = { AUTH_FAILED: 401, NOT_FOUND: 404, PERMISSION_DENIED: 403, TIMEOUT: 504, RATE_LIMITED: 429, PROTOCOL_ERROR: 502, SERVER_ERROR: 502, TOOL_ERROR: 422, INVALID_CONFIG: 422 };

export class McpServiceError extends Error {
  constructor(type, message, { retryAfter = null, retryable = false, reauth = false, httpStatus = null, result = null } = {}) {
    super(message);
    this.name = "McpServiceError";
    this.type = type;
    this.status = HTTP_STATUS[type] || 502; // for routes: fail(err.status, err.message)
    this.retryAfter = retryAfter;     // seconds, when the server sent Retry-After
    this.retryable = retryable;       // network error or 5xx: safe to retry a read-only call once
    this.reauth = reauth;             // OAuth needs the admin to reconnect
    this.httpStatus = httpStatus;
    this.result = result;             // TOOL_ERROR: the (redacted) tool result
  }
}

const NET_CODES = new Set(["ECONNREFUSED", "ECONNRESET", "EHOSTUNREACH", "ENETUNREACH", "EPIPE", "ETIMEDOUT", "EAI_AGAIN", "ENOTFOUND", "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT", "EPROTO"]);
const PERMISSION_TEXT = /\b(permission|forbidden|not (authori[sz]ed|allowed|permitted)|access denied|insufficient[_ ](scope|role|privileges?)|lacks? (the )?(role|permission|access)|unauthori[sz]ed to)\b/i;

// Retry-After: seconds or an HTTP date → seconds (capped at one hour)
export function parseRetryAfter(v) {
  if (v == null || v === "") return null;
  const n = Number(v);
  const s = Number.isFinite(n) ? n : Math.ceil((Date.parse(v) - Date.now()) / 1000);
  return Number.isFinite(s) ? Math.min(Math.max(Math.ceil(s), 0), 3600) : null;
}

const causeCode = (e) => { for (let x = e, i = 0; x && i < 5; x = x.cause, i++) if (x.code && typeof x.code === "string") return x.code; return null; };

function byStatus(status, { phase, retryAfter }) {
  if (status === 401) return new McpServiceError("AUTH_FAILED", "The MCP server rejected the credentials (HTTP 401). Check the key or token, or reconnect.", { httpStatus: status });
  if (status === 403) return phase === "connect"
    ? new McpServiceError("AUTH_FAILED", "The MCP server refused access with these credentials (HTTP 403).", { httpStatus: status })
    : new McpServiceError("PERMISSION_DENIED", "The MCP server says this account isn't allowed to do that (HTTP 403). The user may need to authorize this tool or have a different role on the vendor's side.", { httpStatus: status });
  if (status === 404 || status === 410) return new McpServiceError("NOT_FOUND", `No MCP server was found at this URL (HTTP ${status}). Check the URL.`, { httpStatus: status });
  if (status === 429) { const s = parseRetryAfter(retryAfter); return new McpServiceError("RATE_LIMITED", `The MCP server is rate limiting requests (HTTP 429). Try again ${s != null ? `in ${s} s` : "later"}.`, { httpStatus: status, retryAfter: s }); }
  if (status >= 500) return new McpServiceError("SERVER_ERROR", `The MCP server had an internal error (HTTP ${status}).`, { httpStatus: status, retryable: true });
  if ([400, 405, 406, 415, 422].includes(status)) return new McpServiceError("PROTOCOL_ERROR", `The MCP server didn't accept the request (HTTP ${status}). The URL or transport may be wrong.`, { httpStatus: status });
  return null;
}

// e: anything thrown. ctx: { phase: "connect" | "list" | "call" | "read", timeoutMs, lastResponse: { status, retryAfter }, rpc, secrets, oauth }
// rpc: the JSON-RPC method of the last request, so protocol errors say which request the server refused and why.
export function toMcpError(e, ctx = {}) {
  const { phase = "call", timeoutMs, lastResponse, rpc, secrets = [], oauth = false } = ctx;
  if (e instanceof McpServiceError) return e;
  const seconds = timeoutMs ? ` (over ${Math.round(timeoutMs / 1000)} s)` : "";
  const timeout = () => new McpServiceError("TIMEOUT", `The MCP server took too long to respond${seconds}.`);

  if (e instanceof McpUrlError || e?.code === "EMCPBLOCKED") return new McpServiceError("INVALID_CONFIG", redact(e.message, secrets));
  if (e?.code === "EMCPTOOLARGE" || causeCode(e) === "EMCPTOOLARGE") return new McpServiceError("PROTOCOL_ERROR", "The MCP server's response is too large.");
  if (e?.name === "AbortError" || e?.name === "TimeoutError" || (e instanceof SdkError && e.code === SdkErrorCode.RequestTimeout)) return timeout();

  // OAuth: no usable token and refresh failed → the admin has to reconnect
  if (e instanceof UnauthorizedError) return new McpServiceError("AUTH_FAILED", oauth ? "The MCP server needs you to sign in again. Press Reconnect." : "The MCP server rejected the credentials.", { reauth: oauth, httpStatus: 401 });
  if (e instanceof InsufficientScopeError) return new McpServiceError("PERMISSION_DENIED", "The connected account hasn't granted the access this needs (insufficient scope). Reconnect and approve the requested access.", { reauth: oauth, httpStatus: 403 });
  if (e instanceof IssuerMismatchError || e instanceof AuthorizationServerMismatchError) return new McpServiceError("AUTH_FAILED", "The MCP server pointed to a different authorization server than expected, so credentials were not sent.", { reauth: oauth });
  if (e instanceof InsecureTokenEndpointError) return new McpServiceError("INVALID_CONFIG", "The authorization server's token endpoint isn't https, so credentials were not sent.");
  if (e instanceof RegistrationRejectedError) return new McpServiceError("AUTH_FAILED", "The authorization server refused to register this app. Enter a client ID instead.", { reauth: oauth });
  if (e instanceof OAuthError) return new McpServiceError("AUTH_FAILED", oauth ? "Signing in to the MCP server failed. Press Reconnect." : "The authorization server rejected the client credentials.", { reauth: oauth });

  if (e instanceof SdkHttpError || (lastResponse && lastResponse.status >= 400 && e instanceof SdkError)) {
    const status = e instanceof SdkHttpError ? e.status : lastResponse.status;
    if (e.code === SdkErrorCode.ClientHttpAuthentication) return byStatus(401, ctx);
    if (e.code === SdkErrorCode.ClientHttpForbidden) return byStatus(403, ctx);
    const m = byStatus(status, { phase, retryAfter: lastResponse?.status === status ? lastResponse.retryAfter : null });
    if (m) return m;
  }
  if (e instanceof UnsupportedProtocolVersionError || (e instanceof SdkError && [SdkErrorCode.EraNegotiationFailed, SdkErrorCode.InvalidResult, SdkErrorCode.UnsupportedResultType, SdkErrorCode.ClientHttpUnexpectedContent, SdkErrorCode.MethodNotSupportedByProtocolVersion, SdkErrorCode.ListPaginationExceeded].includes(e.code))) {
    return new McpServiceError("PROTOCOL_ERROR", e.code === SdkErrorCode.EraNegotiationFailed || e instanceof UnsupportedProtocolVersionError ? `The MCP server uses a protocol version this client doesn't support.${rpc ? ` (during ${String(rpc).slice(0, 60)})` : ""}` : `The MCP server sent a response that doesn't follow the MCP protocol${rpc ? ` (to ${String(rpc).slice(0, 60)})` : ""}: ${redact(String(e.message || "").slice(0, 200), secrets)}`);
  }
  if (e instanceof SdkError && e.code === SdkErrorCode.CapabilityNotSupported) return new McpServiceError("PROTOCOL_ERROR", "The MCP server doesn't support this feature.");
  if (e instanceof SdkError && [SdkErrorCode.ConnectionClosed, SdkErrorCode.SendFailed, SdkErrorCode.ClientHttpFailedToOpenStream].includes(e.code)) {
    return new McpServiceError("SERVER_ERROR", "The connection to the MCP server was lost.", { retryable: true });
  }
  if (e instanceof ProtocolError) {
    const text = redact(String(e.message || "").slice(0, 300), secrets);
    // The real reason: "Server answered resources/templates/list with -32601: Method not found: …"
    const why = ` Server answered ${rpc ? String(rpc).slice(0, 60) : "the request"} with ${e.code}${text ? `: ${text}` : ""}`;
    if (e.code === ProtocolErrorCode.ResourceNotFound) return new McpServiceError("NOT_FOUND", "The MCP server says that resource doesn't exist.");
    if (e.code === ProtocolErrorCode.MethodNotFound) return new McpServiceError("PROTOCOL_ERROR", `The MCP server doesn't support this request.${why}`);
    if (e.code === ProtocolErrorCode.UnsupportedProtocolVersion) return new McpServiceError("PROTOCOL_ERROR", `The MCP server uses a protocol version this client doesn't support.${why}`);
    if (e.code === ProtocolErrorCode.ParseError || e.code === ProtocolErrorCode.InvalidRequest) return new McpServiceError("PROTOCOL_ERROR", `The MCP server couldn't understand the request.${why}`);
    if (PERMISSION_TEXT.test(text)) return new McpServiceError("PERMISSION_DENIED", `The MCP server refused: ${text}`);
    if (e.code === ProtocolErrorCode.InvalidParams) return new McpServiceError("TOOL_ERROR", `The MCP server rejected the request: ${text}`);
    return new McpServiceError("SERVER_ERROR", `The MCP server returned an error: ${text}`, { retryable: e.code === ProtocolErrorCode.InternalError });
  }
  // SSE: the server's message endpoint is on another origin (the SDK refuses it; its message contains the URL)
  if (/endpoint origin does not match/i.test(String(e?.message))) return new McpServiceError("PROTOCOL_ERROR", "The MCP server sent a message endpoint on a different host, so it was refused.");
  if (e instanceof SyntaxError) return new McpServiceError("PROTOCOL_ERROR", "The MCP server sent a response that isn't valid JSON.");
  const code = causeCode(e);
  if (code === "ENOTFOUND") return new McpServiceError("NOT_FOUND", "The MCP server's host could not be found (DNS lookup failed). Check the URL.");
  if (code && (NET_CODES.has(code) || /CERT|TLS|SSL/.test(code))) {
    return /CERT|TLS|SSL/.test(code)
      ? new McpServiceError("SERVER_ERROR", "The MCP server's TLS certificate is not valid.")
      : new McpServiceError("SERVER_ERROR", "Could not reach the MCP server (network error).", { retryable: true });
  }
  if (e instanceof TypeError && /fetch failed|network/i.test(e.message)) return new McpServiceError("SERVER_ERROR", "Could not reach the MCP server (network error).", { retryable: true });
  // Last resort: a status we saw, else a generic server error
  return (lastResponse && byStatus(lastResponse.status, { phase, retryAfter: lastResponse.retryAfter })) || new McpServiceError("SERVER_ERROR", "Something went wrong talking to the MCP server.");
}

// A tool result with isError: true → TOOL_ERROR (or PERMISSION_DENIED when the text says so)
export function toolResultError(result, secrets = []) {
  const text = (Array.isArray(result?.content) ? result.content : []).filter((c) => c?.type === "text").map((c) => String(c.text)).join("\n").slice(0, 500);
  const safe = redact(text, secrets);
  const redacted = { ...result, content: [{ type: "text", text: safe }] };
  if (PERMISSION_TEXT.test(safe)) return new McpServiceError("PERMISSION_DENIED", `The tool was refused by the vendor: ${safe || "permission denied"}. The user may need to authorize this tool or have the right role.`, { result: redacted });
  return new McpServiceError("TOOL_ERROR", `The tool reported an error${safe ? `: ${safe}` : "."}`, { result: redacted });
}
