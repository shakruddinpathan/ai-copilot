// Docs search thresholds per embedder id (docs/specs/docs-answers.md §3 step 5). Written by `npm run docs:calibrate
// -- --write` from the labelled calibration questions; do not edit by hand.
export const THRESHOLDS = {
  "local:hash:512": {
    "minScore": 0.57,
    "rankFloor": 0.03,
    "floor": {
      "similarity": 0.082,
      "coverage": 0.3
    },
    "floorCheck": {
      "rightPagePassed": 37,
      "answerable": 37,
      "stopped": 6,
      "notCovered": 25
    },
    "measuredAt": "2026-12-22",
    "set": "docs-calibration.yaml (62 questions)",
    "margin": {
      "minScore": 0.036,
      "rankFloor": 0.03
    },
    "calibration": {
      "correct": 23,
      "wrong": 0,
      "missed": 14,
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
    "floor": {
      "similarity": 0.455,
      "coverage": 0.3
    },
    "floorCheck": {
      "rightPagePassed": 37,
      "answerable": 37,
      "stopped": 5,
      "notCovered": 25
    },
    "measuredAt": "2026-12-22",
    "set": "docs-calibration.yaml (62 questions)",
    "margin": {
      "minScore": 0.006,
      "rankFloor": 0.03
    },
    "calibration": {
      "correct": 28,
      "wrong": 0,
      "missed": 9,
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
