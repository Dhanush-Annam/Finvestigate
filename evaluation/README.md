# Evaluation

| Evidence | Reproduce locally |
| --- | --- |
| [Benchmark methods](benchmarks.md), [timings and claim checks](release-benchmark.json) | `npm run benchmark:release` uses the same cases on SQLite and local libSQL. |
| [Concurrency and recovery](offline-reliability-benchmark.json) | `node --import tsx scripts/benchmark-reliability.ts` simulates upstream responses and stops before inference. |
| [Listing coverage](listing-coverage.md) and [filing reconciliation](filing-reconciliation.md) | `npm test` checks bundled fixtures. Historical source examples cannot establish current availability. |
| [Verification replay](../tests/integration/provider-evaluation.test.ts) | `npm test -- tests/integration/provider-evaluation.test.ts` checks saved answers and abstentions offline. |

## Replay fixtures

The [fixture builder](../scripts/provider-evaluation.ts) uses bundled NVIDIA data and frozen [Infosys](provider-infy-input.json) and [TCS](provider-tcs-input.json) inputs. Historical TCS uses shareholder profit and lacks cash flow. Current reports include group profit and cash flow.

The [baseline](provider-baseline.json) and [revised prompt](provider-v2.json) tested five questions per company. On the revised prompt, Gemini and Groq each completed two of three cases. Gemini received a 503 and Groq failed required abstentions. OpenRouter timed out on all three. [Transport retries](provider-retry.json) recovered no complete cases. These checks measure consistency with supplied evidence and cannot rank current debate models.

To inspect the cases without inference, run `npm run evaluate:providers` for fixture fingerprints and question counts and `node --import tsx scripts/retry-provider-failures.ts` for eligible failures. Both default to a dry run.
