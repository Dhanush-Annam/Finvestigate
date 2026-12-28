<div align="center">
  <h1>Finvestigate</h1>
  <p><strong>Read a company in plain language, then check every number against its filings.</strong><br>
  Search a US or Indian company. See what looks strong, what needs a closer look,<br>
  and a Bull vs. Bear comparison linked to the evidence behind each point.</p>
  <p>
    <a href="tsconfig.json"><img src="https://img.shields.io/badge/TypeScript-5.9-3178C6?style=flat-square&amp;logo=typescript&amp;logoColor=white" alt="TypeScript 5.9"></a>
    <a href="package.json"><img src="https://img.shields.io/badge/Node.js-22.12%2B-34753C?style=flat-square&amp;logo=nodedotjs&amp;logoColor=white" alt="Node.js 22.12 or later"></a>
    <a href="src/client/"><img src="https://img.shields.io/badge/React-19-155E75?style=flat-square&amp;logo=react&amp;logoColor=white" alt="React 19"></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-07564D?style=flat-square" alt="MIT License"></a>
  </p>
  <p>
    <a href="#overview">Overview</a> &middot;
    <a href="#workflow">Workflow</a> &middot;
    <a href="#features">Features</a> &middot;
    <a href="#coverage">Coverage</a> &middot;
    <a href="#architecture">Architecture</a> &middot;
    <a href="#verified-benchmarks">Benchmarks</a> &middot;
    <a href="#local-quickstart">Quickstart</a> &middot;
    <a href="#documentation">Docs</a>
  </p>
</div>

<p align="center">
  <a href="assets/company-search.png"><img src="assets/company-search.png" width="100%" alt="Finvestigate home screen with company search, a saved Apple sample report and four steps from search to comparison"></a>
</p>

## Overview

A company can earn more, collect more cash and still have less left after buying long-term assets. Finding out why usually means switching between the income statement, cash flow statement and notes, then checking that the figures cover the same period.

**Finvestigate** brings those figures into one report:

- **What looks strong and what needs a closer look**, with every point linked to the annual figure behind it.
- **A Bull vs. Bear comparison** built from verified figures with clickable filing sources. A rule-based comparison is ready by default; AI debate is optional and clearly labeled.
- **A saved version**, so someone following your link can check the same numbers even after a refresh.

In the Apple sample above, FY2025 net income was **USD 112.010 billion** and operating cash flow was **USD 111.482 billion**. The **$528 million gap** gives you a starting point for reading the cash flow statement. [Try it locally](#local-quickstart) with no API keys.

## Workflow

### 1. Search a company and read the plain-language report

Search by name, ticker or Indian exchange symbol. Choose a listing and open **Overview**. Every report opens with what you get: verified annual figures, what looks strong or needs a closer look, and a direct link to the **Bull vs. Bear comparison**. Rule-based comparison is ready by default; AI debate is optional.

Overview groups insights under **What looks strong**, **What needs a closer look**, **Context** and **Evidence limit**. Empty groups stay hidden, and when a saved version lacks comparable figures the report says so instead of inventing a call. Rows stay concise for a first read, then open the exact filing figure behind each one.

In Microsoft’s FY2026 report, operating cash flow grew faster than earnings. The annual figures also show what Microsoft spent on long-term assets.

<p align="center">
  <a href="assets/msft-overview.png"><img src="assets/msft-overview.png" width="100%" alt="Microsoft FY2026 report with what looks strong, context, annual cash flow and net income trends, and annual figures"></a>
</p>

| Microsoft · USD billions | FY2025 | FY2026 |
| --- | ---: | ---: |
| Operating cash flow | 136.162 | 182.935 |
| Less capital expenditures | 64.551 | 115.948 |
| **Cash left after capital spending** | **71.611** | **66.987** |

Capital spending grew by more than operating cash flow. That left **$4.624 billion less** after those purchases. How much of the spending will recur?

### 2. Open the proof behind any number

Select the FY2026 cash flow bar. **Reported figure** shows the full amount in dollars, the June 30 period end and the statement line in Microsoft’s 10-K. **Open filing** takes you to the source. **Copy reference** gives you the identifier used in the report.

<p align="center">
  <a href="assets/msft-cash-flow.png"><img src="assets/msft-cash-flow.png" width="100%" alt="Reported operating cash flow figure with its filing source, period, accounting tag and reference"></a>
</p>

### 3. Compare both sides with rule-based evidence

**Debate** opens with the rule-based comparison built from saved filing figures. The verdict card states the qualitative conclusion up front — for example, “Neither side has enough evidence” or “Bull evidence looks stronger” — then shows the verified evidence selected on each side, one unresolved question to check in the filing, and separate fixed coverage scores clearly labeled as baseline context rather than a forecast, price target, rating or buy/sell signal. Click any figure to inspect its source, or expand the source inputs to see the annual values behind a comparison.

The comparison stays available when AI is off or fails. If an AI run fails or only partially completes, the page says so and keeps showing the rule-based comparison instead of presenting it as an AI verdict.

<p align="center">
  <a href="assets/reliance-comparison.png"><img src="assets/reliance-comparison.png" width="100%" alt="Rule-based Bull and Bear comparison for Reliance with qualitative verdict, verified evidence, unresolved question and separate coverage scores"></a>
</p>

<p align="center">
  <a href="assets/search-mobile.png"><img src="assets/search-mobile.png" width="26%" alt="Mobile home screen with company search and saved Apple sample report"></a>
</p>

### 4. Optional: add a verified AI debate

Optional AI debate runs **Bull → Bear → Judge** on a saved report. Bull selects evidence for the case, Bear challenges it and Judge weighs both sides. Models return structured selections rather than free-form prose; the server validates every claim, citation and figure against the saved report before displaying the result.

When the run completes, the verdict card leads with **Judge’s verdict** and an **Evidence assessment** tag. It states the qualitative conclusion, shows the verified evidence from both sides that the Judge recorded as weighed, explains why, and keeps the unresolved question clickable. If a stage fails or returns invalid evidence, the rule-based comparison remains available and no AI Judge label is shown.

<p align="center">
  <a href="assets/msft-ai-debate-full.png"><img src="assets/msft-ai-debate-verdict.png" width="100%" alt="Real cached verified AI debate for Microsoft showing Judge verdict, verified evidence weighed on both sides, unresolved question and separate rule-based coverage scores"></a>
</p>

<p align="center"><sub>Cached verified AI result for Microsoft’s saved FY2026 filing version, rendered offline by the current app with no model call at capture time. This run concluded “Neither side has enough evidence” while showing the 4 Bull and 2 Bear claims the Judge weighed, the unresolved capital-spending question, and the separate rule-based coverage scores.</sub></p>

## Features

- **Read the conclusion first.** The comparison leads with a plain-language verdict, the verified evidence from both sides, the question left open and clickable sources.
- **Check a claim.** Enter an exact amount or try a deliberately wrong metric or currency. The report explains why a claim matched or failed.
- **Review accounting signals.** See where earnings and cash diverge, or where receivables outpace sales. The Methods tab explains each screen and identifies missing inputs or sector exclusions.
- **Revisit a report.** Use version history to reopen a comparison or copy a link to the precise version you reviewed.
- **Take the evidence with you.** Filter by year or metric, print a summary or export the complete report to Markdown. The export includes rows hidden by the current filter.

Verification establishes agreement with a saved report. Interpretations remain open to debate. Rule-based coverage scores are fixed baselines from available annual figures, not ratings, probabilities or investment advice. Finvestigate does not audit accounts, establish fraud or give investment advice.

## Coverage

| Source | What you can open |
| --- | --- |
| Bundled samples | Apple, NVIDIA, Intel, Infosys, TCS and Wipro work offline after installation. |
| US · SEC EDGAR | Supported 10-K and 20-F reports using Company Facts and the filing index. |
| India · NSE | Supported audited March year-end results in INR, including consolidated statements and selected standalone financial institutions. |
| India · BSE | Bundled directory search. Filing retrieval is experimental and the exchange can block requests. |

A directory match alone cannot guarantee a report. The reader needs comparable annual periods and consistent reporting scope. Banks and insurers use separate measures. See [listing examples and exceptions](evaluation/listing-coverage.md) and [filing reconciliation](evaluation/filing-reconciliation.md).

## Tech stack

| Layer | Technologies |
| --- | --- |
| Report interface | React 19, TypeScript 5.9, Vite 7, locally bundled Plus Jakarta Sans |
| HTTP API | Node.js, Express 5, Zod 4, Helmet, Pino |
| Filing readers | SEC JSON, Saxes for XML, htmlparser2 for HTML and inline XBRL |
| Storage | SQLite via `better-sqlite3` by default, optional dedicated Turso database via `@libsql/client` |
| Verification | Vitest, Playwright, compiled API checks over loopback HTTP |

## Architecture

```mermaid
flowchart TD
    A["SEC Company Facts"] --> N["Normalize and align annual figures"]
    I["NSE and experimental BSE filings"] --> N
    S["Bundled samples"] --> N
    N -->|Calculate changes and run screens| DB[("Versioned reports in SQLite or libSQL")]
    DB --> D["Rule-based comparison"]
    DB --> V["Claim and citation verifier"]
    DB -.-> P["Optional provider routing and quotas"]
    P -->|Bull → Bear → Judge| V
    D --> API["Express API"]
    V --> API
    DB --> API
    API --> UI["React report workspace"]
```

**Publishing a report.** The [report service](src/server/application/evidence-store.ts) shares work across matching requests in the same process. It assembles the report before writing the snapshot and current-version pointer in one transaction. A failed refresh leaves the previous version available.

**Checking a claim against a version.** The [verifier](src/server/domain/assertions.ts) checks the company, version, reference, metric, annual period, unit and unrounded value. For a calculated figure it also checks the underlying facts. The [debate pipeline](src/server/infrastructure/llm/debate-pipeline.ts) renders claims from validated selections.

## Project structure

```text
Finvestigate/
├── api/index.ts                 Serverless entry point
├── src/
│   ├── client/                  Search, charts, report views and exports
│   ├── shared/                  Report types and claim schemas
│   └── server/
│       ├── api/                 Express routes and access checks
│       ├── application/         Report assembly, reuse and refresh
│       ├── domain/              Accounting rules and claim verification
│       └── infrastructure/
│           ├── sources/         Filing readers and listing directories
│           ├── db/              Publication, adapters and quota storage
│           └── llm/             Provider routing and debate stages
├── data/raw/                    Bundled SEC extracts
├── tests/                       Unit, filing, integration and security checks
├── scripts/                     Browser journeys, HTTP checks and benchmarks
├── evaluation/                  Recorded evidence, inputs and methodology
└── docs/                        Architecture, accounting and deployment guides
```

## Verified benchmarks

[Recorded local run](evaluation/release-benchmark.json) · Windows x64 · Node.js 26.10.0 · December 27, 2026. Five rounds covered NVIDIA, Apple, Intel, Infosys and TCS. Each round started with an empty database.

| Operation | Samples per adapter | SQLite p95 | Local libSQL p95 |
| --- | ---: | ---: | ---: |
| Build and publish the first report | 25 | 25.511 ms | 26.512 ms |
| Read the current report from cache | 125 | 0.780 ms | 1.146 ms |
| Read a specific saved version | 125 | 0.422 ms | 0.740 ms |

These sequential, in-process measurements exclude network requests, HTTP, browser rendering and database setup. They describe this local workload only.

**Claim verification.** Each adapter accepted **320 valid controls** and rejected **2,240 altered claims**. The [benchmark](scripts/benchmark-release.ts) changed one field at a time across seven fields, including a one-unit change to the amount. Both adapters ran the same cases.

| [Controlled reliability checks](evaluation/offline-reliability-benchmark.json) | Observed result |
| --- | --- |
| 20 simultaneous callers for one uncached company | One simulated Company Facts fetch, one saved version, zero failures |
| 200 cached reads in ten waves | Zero additional upstream requests |
| Simulated outage and recovery | Ten callers failed after three shared attempts. No version was saved until the next successful request. |
| Model concurrency limit of two | Each adapter admitted 2 of 20 requests and returned busy for 18. The test stopped before inference. |

See the [benchmark methods, medians and reproduction commands](evaluation/benchmarks.md).

## Local quickstart

Use Node.js 22 (22.12 or newer), 24 or 26 and npm 9 or newer. Run these commands from the repository root.

```bash
npm ci
npm run dev
```

Open the URL Vite prints, usually [localhost:5173](http://localhost:5173). Vite mounts the API on the same port. The default development database is local SQLite.

1. Choose **Inspect sample report** on the Apple preview. **Overview** opens with what you get, grouped insights and a direct link to the **Bull vs. Bear comparison**.
2. In **Overview**, select **Check a claim**. Choose **Matching figure** and click **Check against saved evidence**.
3. Repeat with **Wrong currency** to see why the same amount is rejected.

### Optional data and model settings

Reports, saved versions, claim checks and the rule-based comparison work without API keys, external databases or model calls. Live SEC lookups use a monitored `SEC_USER_AGENT`; keep credentials server-side and out of version control.

AI debate is optional and off by default. For a public demo, use only confirmed free-tier models with provider billing disabled; the app cannot inspect account billing. Private self-hosting can use local Ollama or explicitly opt in to paid providers, with usage paid by the operator. Selected report data is sent to the configured provider when AI runs.

Follow the [AI setup guide](docs/DEPLOYMENT.md#ai-debate) and [environment template](.env.example) for configuration.

## Testing

| Local check | Result |
| --- | --- |
| `npm run verify` | Client and API builds passed, 375 tests passed across 37 files, four live SEC tests skipped, 21 production HTTP checks passed |
| `npm run test:browser` | Passed report, citation, export, access and fallback checks across six samples |
| `npm run test:journey` | Passed responsive layout, keyboard navigation, claim checks and reopening a saved version |

Run the commands in order with Chrome installed. The [offline verification guide](docs/DEPLOYMENT.md#verification) covers the network guard, fixtures and browser options. These checks use simulated model responses.

## Documentation

- [Architecture and API](docs/ARCHITECTURE.md) covers report publication, endpoints and storage guarantees.
- [Accounting methods](docs/ACCOUNTING.md) walks through formulas, sample calculations and exclusions.
- [Evaluation evidence](evaluation/README.md) indexes reproducible benchmarks, filing comparisons and verification fixtures.
- [Deployment](docs/DEPLOYMENT.md) covers Docker, persistent SQLite, dedicated Turso, AI access modes and verification.

## License

Finvestigate is available under the [MIT License](LICENSE).
