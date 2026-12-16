// Docs search thresholds per embedder id (docs/specs/docs-answers.md §3 step 5). Written by `npm run docs:calibrate
// -- --write` from the labelled calibration questions; do not edit by hand.
export const THRESHOLDS = {
  "local:hash:512": {
    "minScore": 0.344,
    "rankFloor": 0.02,
    "measuredAt": "2026-12-16",
    "set": "docs-calibration.yaml (35 questions)",
    "margin": {
      "minScore": 0.011,
      "rankFloor": 0.02
    },
    "calibration": {
      "correct": 20,
      "wrong": 0,
      "missed": 2,
      "falseAnswers": 0
    },
    "heldOut": {
      "passed": 9,
      "total": 13,
      "failed": [
        "DC-13",
        "DC-14",
        "DC-15",
        "DC-19"
      ]
    }
  }
};
