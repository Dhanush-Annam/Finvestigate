# Offline benchmarks

## Local service benchmark

Run `npm run benchmark:release` from the repository root. The script opens fresh temporary databases and disables network requests (`globalThis.fetch` throws). It does not use any running container, provider keys, or hosted database. [Recorded run](release-benchmark.json) on Windows x64 with Node `v26.10.0`, `2026-12-27T12:11:38.891Z`.

| Operation per adapter | Samples | SQLite median | SQLite p95 | Local libSQL median | Local libSQL p95 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Build and publish a first report | 25 | 5.300 ms | 25.511 ms | 11.180 ms | 26.512 ms |
| Read current report from cache | 125 | 0.492 ms | 0.780 ms | 0.728 ms | 1.146 ms |
| Read a specific saved version | 125 | 0.257 ms | 0.422 ms | 0.532 ms | 0.740 ms |

Five rounds each process `NVDA`, `AAPL`, `INTC`, `INFY`, and `TCS` in that order. Each round starts with an empty database. First publication includes loading bundled filings, normalization, calculations, screening, and persistence. Each issuer then gets five current reads and five version reads. The script checks every result against the original report and requires one published version per issuer. Timings exclude database setup and the equality checks. Percentiles use nearest rank.

These are sequential in-process timings. The mix includes large SEC extracts and small domestic examples. Network, HTTP, browser rendering, process startup, and concurrent traffic are outside this measurement. The sample is too small to establish a service-level objective or production latency guarantee.

## Controlled verification cases

In round `0`, the verifier accepted **320 valid numeric controls** and rejected **2,240 single-field negative mutations** (`320 × 7`) **per database adapter**. SQLite and local libSQL used the same cases.

[Verification method](../scripts/benchmark-release.ts)

- Each negative case changes one field among `company`, `runId`, `metric`, `refId`, `value` (`+1`), `unit`, and `period.label`.
- The benchmark measures consistency with stored figures. It leaves comparison direction, fact types, period boundaries and unexpected fields to separate checks. See the [assertion tests](../tests/integration/structured-assertions.test.ts) and [verification replay](README.md).

## Concurrency and recovery

Run `node --import tsx scripts/benchmark-reliability.ts` for the [controlled fixture scenarios](offline-reliability-benchmark.json). The script substitutes local responses for the directory, filing index and Company Facts. It uses temporary storage and makes no model calls.

- Twenty cold requests for one company shared one Company Facts fetch and returned the same saved version.
- Ten waves of twenty cached reads produced no further upstream requests.
- During a simulated outage, ten callers failed after three upstream attempts. No report was saved. The next successful request saved one version.
- With a concurrency limit of two, SQLite and local libSQL each admitted two of twenty simultaneous requests for model capacity.

These results measure local coordination and recovery. The admission test ends before inference.
