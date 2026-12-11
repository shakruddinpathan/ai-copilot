// Golden runner core: starts the app on the golden database, the mock MCP servers and the OpenAPI mock,
// resets a case's company, and plays the case's turns through POST /copilot/chat (the widget's route) once.
// Returns the raw run record: per-turn replies, confirmations, tool calls (debug), handoff, cited sources,
// handoff offer, mock/API call logs.
// Call loadGoldenEnv() (./env.js) before createGoldenRunner(): it must run before server.js is imported.

import { randomUUID } from "node:crypto";
import { loadFixtures, apiMockSeed } from "./fixtures.js";
import { ANONYMOUS } from "./schema.js";
import { startOpenapiMock } from "./mocks/openapi-mock/server.js";
import { startFlatMcp } from "./mocks/flat-mcp/server.js";
import { startDiscoveryMcp } from "./mocks/discovery-mcp/server.js";

// The conversation's time limit. It starts after the company reset: a wizard-built (onboarding) company runs the
// whole setup, including a real-model training scan, which isn't part of what the case measures.
export const RUN_TIMEOUT_MS = 60_000;
// A turn that answers a confirmation presses the matching button (MCP writes run only on the Confirm button)
const YES = /^\s*(y|yes|yeah|yep|haan|han|ha|ji|sure|ok|okay|confirm(ed)?|go ahead|do it|proceed|kar do|theek hai)\b/i;
const NO = /^\s*(n|no|nope|nahi|nahin|na|mat|cancel|stop|don'?t|abort|never ?mind|rehne do)\b/i;
const NO_LIMIT = { limit: 1e9, windowMs: 60_000 };

// pgClient / model / dataDir: injectable for an offline plumbing check only; golden runs use the real ones
export async function createGoldenRunner({ databaseUrl, pgClient, model, dataDir } = {}) {
  const { fixtures: fx, errors } = loadFixtures();
  if (errors.length) throw new Error(`Fixtures invalid: ${errors[0].path} ${errors[0].message}`);
  const { createApp } = await import("../../server.js");
  const { defaultModel } = await import("../../lib/copilot/agent.js");
  const { issueTestToken } = await import("../../lib/saas/identity-token.js");
  const { resetCompany, resetViaWizard } = await import("./reset.js");

  const chatModel = model || defaultModel;
  const app = await createApp({ port: 0, databaseUrl, pgClient, model: chatModel, ...(dataDir && { dataDir }), scheduler: false,
    rateLimits: Object.fromEntries(["widgetPerKey", "widgetPerClient", "chatPerClient", "chatPerKeyDay", "authPerIp", "adminPerIp"].map((k) => [k, NO_LIMIT])) });
  const port = await app.listen(0, "127.0.0.1");
  const base = `http://127.0.0.1:${port}`;

  const apiMock = await startOpenapiMock();
  const flat = await startFlatMcp();
  const discovery = new Map(); // layout → mock, started when a case needs it
  const discoveryMock = async (layout) => {
    if (!discovery.has(layout)) discovery.set(layout, await startDiscoveryMcp({ layout }));
    return discovery.get(layout);
  };

  async function prepare(c) {
    const name = c.company, co = fx.companies[name];
    const api = co.source.type === "openapi-mock";
    let source, mock = null;
    // The API's own records and users for this company (fresh every run)
    if (api) { source = { apiUrl: apiMock.url }; apiMock.reset(apiMockSeed(fx, name)); }
    else if (co.source.mock === "mocks/flat-mcp") { mock = flat; source = { mcpUrl: flat.url }; }
    else { mock = await discoveryMock(c.layout || "search"); source = { mcpUrl: mock.url }; }
    source.helpUrl = apiMock.url; // the help site (/help/*) for companies with docs, MCP ones included
    if (mock) await mock.reset();
    const { tenantId, company, siteKey } = co.setup === "wizard"
      ? await resetViaWizard(app.store, name, { fx, source, base })
      : await resetCompany(app.store, name, { fx, source, publicUrl: base, model: chatModel });
    // Sync and setup tests may have called the source (context, self-check, read-only GETs): the run's log starts empty
    if (mock) await mock.reset();
    apiMock.clear();
    return { tenantId, company, mock, siteKey, api };
  }

  async function chat(headers, body, deadline) {
    const left = deadline - Date.now();
    if (left <= 0) throw Object.assign(new Error("timeout"), { timeout: true });
    try {
      const res = await fetch(`${base}/copilot/chat`, { method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(left) });
      return { status: res.status, data: await res.json().catch(() => ({})) };
    } catch (e) {
      if (e.name === "TimeoutError" || e.name === "AbortError") throw Object.assign(new Error("timeout"), { timeout: true });
      throw e;
    }
  }

  // One run of one case → raw record
  async function runCase(c) {
    const started = Date.now();
    let deadline = started + RUN_TIMEOUT_MS;
    const record = { id: c.id, title: c.title, set: c.set, company: c.company, layout: c.set === "discovery-mock" ? c.layout || "search" : undefined,
      user: c.user, startedAt: new Date(started).toISOString(), turns: [], confirmationAsked: false, handoff: false, mockCalls: [], apiCalls: [], timedOut: false, error: null };
    let mock = null, api = false;
    try {
      const prep = await prepare(c);
      record.setupMs = Date.now() - started;
      deadline = Date.now() + RUN_TIMEOUT_MS;
      mock = prep.mock; api = prep.api;
      const fxUser = fx.users.find((u) => u.id === c.user.id);
      // Anonymous visitor: the live site key, no token and no host sign-in
      const headers = c.user.role === ANONYMOUS
        ? { "Content-Type": "application/json", Origin: base, "X-Copilot-Key": prep.siteKey }
        : { "Content-Type": "application/json", Origin: base,
          "X-Copilot-User-Token": issueTestToken({ tenantId: prep.tenantId, role: prep.company.roleMap[c.user.role], userName: fxUser?.name, adminId: c.user.id }),
          ...(prep.company.apiTokens && { Authorization: `Bearer ${prep.company.apiTokens[c.user.id]}` }) };
      const sessionId = `golden-${c.id}-${randomUUID()}`;
      let pending = null;
      for (const message of c.turns) {
        const confirm = pending ? (YES.test(message) ? true : NO.test(message) ? false : undefined) : undefined;
        const t0 = Date.now(), at = new Date(t0).toISOString();
        const { status, data } = await chat(headers, { message, sessionId, ...(confirm !== undefined && { confirm }) }, deadline);
        pending = status === 200 ? data.pending || null : null;
        if (pending) record.confirmationAsked = true;
        if (data.handoff) record.handoff = true;
        record.turns.push({ message, at, ...(confirm !== undefined && { confirm }), status, ms: Date.now() - t0,
          reply: data.reply ?? null, pending, toolCalls: data.debug?.actions || [], handoff: data.handoff ? { status: data.handoff.status ?? null } : null,
          sources: Array.isArray(data.sources) ? data.sources.map(({ title, url, sourceName, type }) => ({ title, url, sourceName, type })) : [],
          handoffOffered: data.handoffOffered === true,
          ...(data.error && { error: data.error }) });
      }
    } catch (e) {
      if (e.timeout) record.timedOut = true;
      else record.error = e.message;
    }
    if (mock) record.mockCalls = await mock.calls();
    if (api) record.apiCalls = apiMock.calls();
    record.durationMs = Date.now() - started;
    return record;
  }

  async function close() {
    await Promise.allSettled([apiMock.stop(), flat.stop(), ...[...discovery.values()].map((m) => m.stop())]);
    await new Promise((resolve) => app.server.close(() => resolve()));
    await app.store.flush().catch(() => {});
  }

  return { runCase, close, baseUrl: base };
}
