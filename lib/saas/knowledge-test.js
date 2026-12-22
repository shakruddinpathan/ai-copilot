// "Ask a test question" (docs/specs/docs-answers.md step 10): one question through the real docs path as an anonymous
// visitor (intent + rewrite, search, answerability check, answer or not-found) with no tools and no host calls.
// Writes no chat log, conversation or session (the admin API's general audit row names the route, not the question).
import { handleMessage } from "../copilot/agent.js";
import { search, thresholdsFor, KnowledgeError } from "./knowledge.js";

const MAX_QUESTION = 500, NEAR_MISSES = 3;
const passage = ({ text, kw: _k, ...h }) => ({ ...h, text: text.slice(0, 400) });

export function checkQuestion(q) {
  const question = typeof q === "string" ? q.trim() : "";
  if (!question) throw new KnowledgeError(422, "Type a question to test.");
  if (question.length > MAX_QUESTION) throw new KnowledgeError(422, `Keep the question under ${MAX_QUESTION} characters.`);
  return question;
}

export async function runTestQuestion(db, question, { model, intentModel, settings, training, appName }) {
  const trace = [];
  let hits = [];
  const ctx = {
    tenant: db.info(), db, manifest: { app: { name: appName }, entities: {} }, apiSource: false, mcp: null, apiDenied: [], settings, training,
    user: { id: "test-question", name: "Visitor", authenticated: false, permissions: [] }, anonIntentAllowed: async () => true,
    http: async () => { throw new Error("test questions make no host calls"); }, audit: { log: async () => {} }, cache: new Map(), model, intentModel,
    knowledge: { size: () => db.all("knowledgeSources").length, search: async (q, { rewrite = null } = {}) => (hits = await search(db, q, { rewrite, trace, gate: "floor" })) },
  };
  const out = await handleMessage({ session: { history: [], pending: null }, message: question, ctx });
  const { floor, from } = thresholdsFor();
  return {
    question,
    intent: ctx.intent ? { kind: ctx.intent.kind, language: ctx.intent.language || null, rewrite: ctx.intent.rewrite || null, confidence: ctx.intent.confidence } : null,
    thresholds: { similarity: floor.similarity, coverage: floor.coverage, from },
    hits: hits.map((h, i) => ({ n: i + 1, ...passage(h) })),
    nearMisses: trace.slice(0, NEAR_MISSES).map(passage),
    answer: { reply: out.reply || "", sources: out.sources || [], notFound: out.notFound?.reason || null, checkFailed: !!out.checkFailed, linksRemoved: ctx.linksRemoved || 0 },
  };
}
