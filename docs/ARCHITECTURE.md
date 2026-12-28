# Architecture

Finvestigate saves the figures, calculations and evidence for each annual comparison. A claim is checked against one saved version. A later refresh can change the current report while existing links keep their original figures.

## Data flow

```mermaid
flowchart LR
  subgraph Sources["1. Filing ingestion"]
    SEC["SEC EDGAR Company Facts\n(pinned extracts + live fetch)"]
    IND["Indian statements and NSE filings\n(experimental BSE reader)"]
  end

  subgraph Core["2. Normalization, evidence & verification"]
    NORM["Annual normalization\n(src/server/domain/annual-inputs.ts)"]
    CALC["Calculations & screens\n(calculations.ts, forensic-models.ts,\nfindings.ts)"]
    CHECK["Structured claim verifier\n(assertions.ts, shared/assertions.ts)"]
  end

  subgraph Pub["3. Immutable publication"]
    SVC["Investigation service\n(application/evidence-store.ts,\ndb/publication.ts)"]
  end

  subgraph DB["4. Storage adapter"]
    SQLITE["SQLite (local)\nbetter-sqlite3"]
    LIBSQL["libSQL / Turso (hosted)\n@libsql/client"]
  end

  subgraph API["5. HTTP API & UI"]
    EXP["Express 5 API\n(server/api/server.ts)"]
    UI["React 19 + Vite SPA\n(src/client/)"]
  end

  SEC --> NORM
  IND --> NORM
  NORM --> CALC
  CALC --> SVC
  SVC --> SQLITE
  SVC --> LIBSQL
  SQLITE --> EXP
  LIBSQL --> EXP
  EXP --> CHECK
  CHECK --> SVC
  EXP --> UI
```

## Subsystems

| Layer | Path | Responsibility |
| --- | --- | --- |
| Filing sources | `src/server/infrastructure/sources/` | Reads bundled SEC extracts and Indian annual statements. Fetches SEC Company Facts and filing dates, NSE results and, experimentally, BSE results. The Indian exchange downloader rejects redirects and caps responses at 3 MB. SEC JSON requests use a separate queue, retry budget and timeout. |
| Domain & accounting | `src/server/domain/` | Period alignment, unit/scope validation, YoY growth, cash conversion, free cash flow, sector guards (banks/insurers vs. industrial issuers), Beneish M-score, Altman Z-score, Piotroski F-score, cash-flow accrual ratio, and review signal rules. |
| Claim verification | `src/shared/assertions.ts`, `src/server/domain/assertions.ts` | Strict Zod schema rejecting extra fields and prose. Verifies issuer, `runId`, reference ID, metric, exact period, unit, and unrounded value against one saved version. |
| Immutable publication | `src/server/infrastructure/db/publication.ts`, `schema.ts` | Saves facts, calculations, findings, screening coverage, and current-version pointer in one atomic transaction. Failed refreshes leave the prior publication intact. Deep links with `?version=<runId>` read saved rows without refetching. |
| Persistence adapters | `src/server/infrastructure/db/sqlite-adapter.ts`, `turso-adapter.ts`, `repository.ts` | Shared DDL and row mappers (`schema.ts`). Local mode uses `better-sqlite3`; hosted mode uses `@libsql/client` with `initDedicated()`, which refuses unmarked non-empty databases before writing. |
| Debate | [Pipeline](../src/server/infrastructure/llm/debate-pipeline.ts), [durable cache](../src/server/infrastructure/llm/public-ai-store.ts) | Bull and Bear select evidence IDs. Judge weighs those selections and cites evidence for an unresolved question. The server checks the response structure, references and numeric claims before rendering the text. A rule-based comparison remains available when AI is off or incomplete. |
| Optional AI routing | `src/server/infrastructure/llm/provider.ts`, `private-access.ts`, `free-quota.ts` | Reports and evidence checks run without AI. Public debates use confirmed free models. Private paid debates require explicit consent, a direct loopback or authenticated request, durable admission and exact stage pins. Dispatch checks the policy again before each call. Briefs, highlights and evaluation scripts cannot opt into paid dispatch. |
| HTTP server | `src/server/api/server.ts` | Express 5 with `helmet`, strict CORS allowlist, per-IP fixed-window rate limiting, `pino`/`pino-http` structured logging with header redaction, `/health`, `/api/ready`, read/search/check routes, and static SPA serving from `dist/`. |
| Client | `src/client/` | React 19, Vite 7 and self-hosted Plus Jakarta Sans. See [report navigation](#report-navigation). |

## Loading and refreshing reports

[The investigation service](../src/server/application/evidence-store.ts) shares in-flight work by ticker, issuer ID and refresh mode within a process. Each caller gets its own copy. A refresh builds the complete report before attempting to replace the current pointer. If two processes race to publish, the losing writer can reuse a compatible winning version.

[Source and formula versions](../src/server/infrastructure/db/publication.ts) help determine whether a cached report can be reused. A saved link identifies both the company and the published run. The database rejects updates to the saved snapshot.

## Report navigation

The [search page](../assets/company-search.png) pairs company lookup with a saved Apple report. In Overview, a chart bar or table value opens the source, period, unit and unrounded amount. Signals and Methods explain thresholds and exclusions. The Evidence filter limits visible rows while exports include the full report.

The [base styles](../src/client/base.css) use locally bundled Plus Jakarta Sans, serif headings and aligned monospace figures. Dark green and blue chart series also use labels and patterns. Icons and text identify status. The [search](../src/client/research.css) and [workspace](../src/client/workspace.css) styles adapt the layout to smaller screens.

[Browser tests](../scripts/verify-browser.mjs) exercise citations, exports and model fallback. [Journey tests](../scripts/verify-journey.mjs) cover keyboard navigation and reopening a saved version.

## Key API routes

| Method & route | Purpose |
| --- | --- |
| `GET /health`, `GET /api/health` | Process liveness check |
| `GET /api/ready` | Database readiness check (verified separately from liveness) |
| `GET /api/search?q=` | Search the cached SEC directory, bundled examples and NSE/BSE snapshots |
| `GET /api/investigations/:ticker` | Current report for a ticker (cached or freshly built) |
| `GET /api/investigations/:ticker/stream` | Stream progress while loading a report |
| `GET /api/investigations/:ticker/versions` | Published report versions, newest first |
| `GET /api/investigations/:ticker/versions/:runId` | Read a specific immutable saved version |
| `POST /api/investigations/:ticker/versions/:runId/check` | Read-only structured claim verification (`200` match, `422` rejected, `404` missing version) |
| `POST /api/investigations/:ticker/refresh` | Refresh a supported report. Fixed Indian samples cannot be refreshed. Requires an API key or loopback `ALLOW_LOCAL_WRITES=true` in development |
| `GET /api/ai/status` | Read-only diagnostics for the local free preview. |
| `GET /api/investigations/:ticker/versions/:runId/debate` | Returns the rule-based comparison or a verified cache hit without inference. Public results remain readable after disabling AI. Paid results require the same active private access policy, stage pins and report version. |
| `POST /api/investigations/:ticker/versions/:runId/debate` | Runs Bull → Bear → Judge under the [operator policy](DEPLOYMENT.md#ai-debate). Accepts only an empty JSON object. The server rate-limits requests (10/min per IP), deduplicates runs and caps concurrency. Public and paid debates require a distinct Judge, matching model identities, and a quota reservation before dispatch. |
| `POST /api/investigations/:ticker/versions/:runId/brief` | Optional authenticated model brief (disabled unless `ENABLE_MODEL_BRIEFS=true` and `API_SECRET_KEY` set) |
| `POST /api/investigations/:ticker/versions/:runId/highlights` | Optional highlights in the local free preview |
| `GET /api/verification-stats` | Retired endpoint returning `410` |

## Constraints and boundaries

- In-memory HTTP rate limits, private free highlight/debate caches (max 50 entries), `FreeQuota` rolling usage counts, and SEC concurrency guards are **per process**. Multi-instance scaling requires edge rate limits. Public and private paid debates share durable quota counters and leases in SQLite/libSQL. Cache keys include access policy, stage pins, company, report version, formula, source, schema and prompt versions. Public reads reject private fingerprints.
- Optional AI evaluation logs are disabled in production public reports; no external telemetry or metrics collector is bundled.
- The legacy `currency` column on `facts` is unused on read; `unit` is the authoritative column for currency and share formatting.


## Fixture scope

The [raw SEC extracts](../data/raw/) supply pinned US reports. The [curated JSON files](../data/curated/) preserve earlier examples, including AMD and Alphabet. They are separate from the current sample list. Tests use selected records for [scoring](../tests/unit/fundamental-scorer.test.ts) and [legacy log quarantine](../tests/forensic/filing-pipeline.test.ts). The [filing tests](../tests/filings/) use separate statement comparisons.
