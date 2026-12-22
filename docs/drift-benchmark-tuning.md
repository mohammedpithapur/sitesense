# Drift benchmark: tuning run

Tuning seeds 1–675 (675 runs of 7 days). Tolerance fixed at 2% (it states meter accuracy, so it is not tuned).
Rule: keep settings with at most 2% of no-drift runs falsely flagged; among them pick the highest detection rate for drifts of 3% or more, then the shortest median time to detect.

| Window (h) | Persistence (h) | Detected (drift ≥3%) | Median time to detect | No-drift runs falsely flagged |
|---|---|---|---|---|
| 3 | 3 | 95.6% | 21 h | 43.7% |
| 3 | 6 | 90.7% | 31 h | 5.7% |
| 3 | 12 | 80.4% | 39 h | 0.0% |
| 6 | 3 | 95.1% | 27 h | 19.7% |
| 6 | 6 | 91.6% | 31 h | 6.7% |
| 6 | 12 | 83.6% | 37 h | 0.7% |
| 12 | 3 | 92.4% | 30 h | 8.0% |
| 12 | 6 | 89.8% | 33 h | 3.3% |
| 12 | 12 | 87.1% | 39 h | 0.3% |

Chosen: window 12 h, persistence 12 h.
