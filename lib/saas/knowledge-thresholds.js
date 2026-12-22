// Docs search thresholds per embedder id (docs/specs/docs-answers.md §3 step 5). Written by `npm run docs:calibrate
// -- --write` from the labelled calibration questions; do not edit by hand.
export const THRESHOLDS = {
  "local:hash:512": {
    "minScore": 0.553,
    "rankFloor": 0.03,
    "measuredAt": "2026-12-22",
    "set": "docs-calibration.yaml (58 questions)",
    "margin": {
      "minScore": 0.02,
      "rankFloor": 0.03
    },
    "calibration": {
      "correct": 22,
      "wrong": 0,
      "missed": 11,
      "falseAnswers": 0
    },
    "heldOut": {
      "passed": 10,
      "total": 13,
      "failed": [
        "DC-14",
        "DC-15",
        "DC-19"
      ]
    }
  },
  "ollama:bge-m3:1024": {
    "minScore": 0.694,
    "rankFloor": 0.03,
    "measuredAt": "2026-12-22",
    "set": "docs-calibration.yaml (58 questions)",
    "margin": {
      "minScore": 0.006,
      "rankFloor": 0.03
    },
    "calibration": {
      "correct": 26,
      "wrong": 0,
      "missed": 7,
      "falseAnswers": 0
    },
    "heldOut": {
      "passed": 10,
      "total": 13,
      "failed": [
        "DC-14",
        "DC-15",
        "DC-19"
      ]
    }
  }
};
