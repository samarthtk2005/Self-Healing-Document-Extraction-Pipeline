# Benchmark report

Generated: 2026-12-21T09:56:35.710Z

offline deterministic simulation; no external model calls.

Synthetic token pricing assumption: input $0.15/1M tokens; output $0.6/1M tokens. Latency is local wall-clock runtime and varies by machine.

| Dataset | Baseline approval | Self-healing approval | Healed docs | Error catch rate | Self-healing p50 / p95 ms | Self-healing simulated cost |
|---|---:|---:|---:|---:|---:|---:|
| sample (3) | 33.3% | 66.7% | 1 | 100.0% | 0.9 / 1.366 | $0.000702 |
| synthetic (100) | 65.0% | 90.0% | 25 | 100.0% | 0.143 / 2.301 | $0.016965 |

## Synthetic dataset details

| Mode | Auto-approved | Healed-approved | DLQ | Correct approvals | Input tokens | Output tokens | Total tokens | Simulated cost |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| Baseline | 65 | 0 | 35 | 65 | 30000 | 12000 | 42000 | $0.011700 |
| Self-Healing | 65 | 25 | 10 | 90 | 43500 | 17400 | 60900 | $0.016965 |

## Resume-bullet drafts (synthetic benchmark)

- Built a Node.js/TypeScript invoice extraction pipeline that approved 90.0% of 100 deterministic synthetic documents, including 25 healed cases; all 90 approved outputs matched their expected invoice, and 100.0% of seeded math/schema failures were detected.
- Implemented a bounded two-retry recovery loop with field confidence, region re-cropping, and DLQ routing; the benchmark routed 10 persistently invalid documents to the DLQ rather than approving them.
- Measured local synthetic self-healing latency at p50 0.143 ms and p95 2.301 ms, with 60900 simulated tokens and $0.016965 estimated model cost.
