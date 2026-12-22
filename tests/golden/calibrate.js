// Threshold choice for docs search calibration (scripts/docs-calibrate.js): pure functions, unit-tested in
// test/knowledge-search.test.js.
// items: [{ id, positive, scores: [{ value, expected }] }] where value = the hit's score under this gate (null = the
// hit can't pass it). A hit passes at threshold t when value ≥ t. Per item at t: positive → correct (an expected hit
// passes) | wrong (only other hits pass) | missed; negative → falseAnswer (any hit passes) | ok.
export function evaluate(items, t) {
  const r = { correct: 0, wrong: 0, missed: 0, falseAnswers: 0, ok: 0, failed: [] };
  for (const it of items) {
    const pass = it.scores.filter((s) => s.value != null && s.value >= t);
    if (it.positive) {
      if (pass.some((s) => s.expected)) r.correct++;
      else { r[pass.length ? "wrong" : "missed"]++; r.failed.push(it.id); }
    } else if (pass.length) { r.falseAnswers++; r.failed.push(it.id); }
    else r.ok++;
  }
  return r;
}
// Fewest errors (false answers + wrong sources: the strict not-found rule first), then most correct, then the middle
// of the widest range of thresholds that does exactly that (largest margin). → { value, low, high, margin, result, overlap }
const TOP_ROOM = 0.04;
// The chat's low floor: 10% under the weakest right page of the answerable questions, so none of them is dropped.
// items: [{ positive, best: { similarity, coverage } }] (best = the expected page's highest values)
export function chooseFloor(items) {
  const low = (k) => { const v = items.filter((i) => i.positive && Number.isFinite(i.best?.[k])).map((i) => i.best[k]); return v.length ? Math.floor(Math.max(0, Math.min(...v)) * 900) / 1000 : 0; };
  return { similarity: low("similarity"), coverage: low("coverage") };
}
export function chooseThreshold(items) {
  const values = [...new Set(items.flatMap((it) => it.scores.map((s) => s.value)).filter(Number.isFinite))].sort((a, b) => a - b);
  // Above every seen value: leave room, so a threshold there isn't a hair above a false match
  const cands = [...values, (values.at(-1) ?? 0) + TOP_ROOM];
  const cost = (r) => [r.falseAnswers + r.wrong, -r.correct];
  let best = null;
  const evals = cands.map((t) => ({ t, r: evaluate(items, t) }));
  for (const e of evals) {
    const c = cost(e.r);
    if (!best || c[0] < best.c[0] || (c[0] === best.c[0] && c[1] < best.c[1])) best = { c, ts: [e.t] };
    else if (c[0] === best.c[0] && c[1] === best.c[1]) best.ts.push(e.t);
  }
  // A threshold t behaves the same anywhere in (previous observed value, t]: take the widest such optimal run
  const ok = new Set(best.ts);
  let run = null, widest = null;
  for (let i = 0; i < cands.length; i++) {
    if (ok.has(cands[i])) { run ||= { lowIdx: i }; run.highIdx = i; }
    if (!ok.has(cands[i]) || i === cands.length - 1) {
      if (run) {
        const low = run.lowIdx > 0 ? cands[run.lowIdx - 1] : 0, high = cands[run.highIdx];
        if (!widest || high - low > widest.high - widest.low) widest = { low, high };
        run = null;
      }
    }
  }
  const mid = (widest.low + widest.high) / 2;
  let value = Math.round(mid * 1000) / 1000;
  if (value <= widest.low || value > widest.high) value = widest.high; // rounding left the range
  const result = evaluate(items, value);
  return { value, low: widest.low, high: widest.high, margin: Math.round(((widest.high - widest.low) / 2) * 1000) / 1000, result, overlap: result.falseAnswers + result.wrong + result.missed > 0 };
}

