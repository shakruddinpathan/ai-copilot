// Fake chat models for tests: answers the docs answerability check (lib/copilot/answer-check.js) from a plain reply.
// "30 days [1]." → supported by the first sentence(s) of page 1; no [n] → a claim with a made-up quote (code rejects
// it); "I'm not sure…" → the pages don't answer.
export const isCheck = (opts) => opts?.schema?.name === "docs_answer";

export function checkJson(reply, messages) {
  if (/not sure/i.test(reply)) return JSON.stringify({ support: [], answers_question: false, answer: "" });
  const pages = messages[1].content.split(/^(?=\[\d+\] )/m).slice(1).map((p) => p.split("\n").slice(1).join(" ").replace("</untrusted>", "").trim());
  const ns = [...new Set([...reply.matchAll(/\[(\d+)\]/g)].map((m) => +m[1]))];
  const support = ns.map((page) => ({ page, quote: pages[page - 1] || "a page that does not exist" }));
  return JSON.stringify({ support: support.length ? support : [{ page: 1, quote: "words that are not on any page" }], answers_question: true, answer: reply });
}
/** Wraps a fake model that replies in plain text */
export const withCheck = (model) => async (messages, tools, opts) => {
  const out = await model(messages, tools, opts);
  return isCheck(opts) ? { content: checkJson(out.content, messages) } : out;
};
