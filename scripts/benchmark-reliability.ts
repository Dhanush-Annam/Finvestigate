/**
 * Reproducible offline reliability & concurrency benchmark using controlled
 * local fixtures and isolated temporary SQLite / local libSQL databases.
 * Never contacts official SEC/NSE/BSE upstreams or live LLM APIs.
 *
 * Usage: npx tsx scripts/benchmark-reliability.ts
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import { loadInvestigation } from "../src/server/application/evidence-store.js";
import { setRepositoryForTest } from "../src/server/infrastructure/db/repository.js";
import { SqliteAdapter } from "../src/server/infrastructure/db/sqlite-adapter.js";
import { TursoAdapter } from "../src/server/infrastructure/db/turso-adapter.js";
import type { PublicAIStore } from "../src/server/infrastructure/llm/public-ai-store.js";

function percentile(values: number[], p: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

function summarize(samples: number[]) {
  const sum = samples.reduce((a, b) => a + b, 0);
  return {
    count: samples.length,
    minMs: Number(Math.min(...samples).toFixed(2)),
    p50Ms: percentile(samples, 50),
    p95Ms: percentile(samples, 95),
    maxMs: Number(Math.max(...samples).toFixed(2)),
    meanMs: Number((sum / Math.max(1, samples.length)).toFixed(2)),
  };
}

const directoryPayload = {
  fields: ["cik", "name", "ticker", "exchange"],
  data: [
    [9920001, "BENCHMARK COALESCING CORP", "BNCH", "NYSE"],
    [9920002, "BENCHMARK RECOVERY CORP", "BREC", "Nasdaq"],
  ],
};

function companyFacts(cikNum: number) {
  const mkDur = (fy: number, val: number) => ({
    start: `${fy}-01-01`,
    end: `${fy}-12-31`,
    val,
    fy,
    fp: "FY",
    form: "10-K",
    filed: `${fy + 1}-02-20`,
    accn: `${String(cikNum).padStart(10, "0")}-${String((fy + 1) % 100).padStart(2, "0")}-000301`,
  });
  const mkInst = (fy: number, val: number) => ({
    end: `${fy}-12-31`,
    val,
    fy,
    fp: "FY",
    form: "10-K",
    filed: `${fy + 1}-02-20`,
    accn: `${String(cikNum).padStart(10, "0")}-${String((fy + 1) % 100).padStart(2, "0")}-000301`,
  });
  return {
    cik: cikNum,
    facts: {
      "us-gaap": {
        Revenues: { units: { USD: [mkDur(2025, 25_000e6), mkDur(2024, 21_000e6)] } },
        NetIncomeLoss: { units: { USD: [mkDur(2025, 4_200e6), mkDur(2024, 3_400e6)] } },
        NetCashProvidedByUsedInOperatingActivities: { units: { USD: [mkDur(2025, 3_900e6), mkDur(2024, 3_500e6)] } },
        PaymentsToAcquirePropertyPlantAndEquipment: { units: { USD: [mkDur(2025, 900e6), mkDur(2024, 750e6)] } },
        AccountsReceivableNetCurrent: { units: { USD: [mkInst(2025, 2_700e6), mkInst(2024, 2_100e6)] } },
        Assets: { units: { USD: [mkInst(2025, 50_000e6), mkInst(2024, 45_000e6)] } },
        Liabilities: { units: { USD: [mkInst(2025, 21_000e6), mkInst(2024, 19_500e6)] } },
      },
    },
  };
}

function submissions(cik: string) {
  return {
    cik,
    sic: "3559",
    filings: {
      recent: {
        form: ["10-K", "10-K"],
        reportDate: ["2025-12-31", "2024-12-31"],
        filingDate: ["2026-02-20", "2025-02-20"],
      },
    },
  };
}

async function benchAdmission(label: string, stores: PublicAIStore[]) {
  const now = Date.UTC(2026, 11, 27, 12, 0, 0);
  const stages = [
    { modelKey: "gemini/gemini-3.5-flash-lite", dailyRequestCap: 20, minuteRequestCap: 20, dailyTokenCap: null, minuteTokenCap: 250_000, estimatedTokens: 1_000 },
    { modelKey: "gemini/gemini-3.5-flash-lite", dailyRequestCap: 20, minuteRequestCap: 20, dailyTokenCap: null, minuteTokenCap: 250_000, estimatedTokens: 1_000 },
    { modelKey: "gemini/gemini-3.1-flash-lite", dailyRequestCap: 20, minuteRequestCap: 20, dailyTokenCap: null, minuteTokenCap: 250_000, estimatedTokens: 1_000 },
  ];

  const latencies: number[] = [];
  const t0 = performance.now();
  const outcomes = await Promise.all(
    Array.from({ length: 20 }, async (_, idx) => {
      const start = performance.now();
      const res = await stores[idx % stores.length].acquirePublicDebateAdmission({
        cacheKey: `bench-k-${idx}`,
        company: "AAPL",
        runId: `bench-run-${idx}`,
        fingerprintJson: "{}",
        nowMs: now,
        leaseMs: 30_000,
        globalDailyCap: 4,
        globalConcurrencyCap: 2,
        clientKey: null,
        clientDailyCap: null,
        stages,
      });
      latencies.push(performance.now() - start);
      return res;
    }),
  );
  const wallMs = Number((performance.now() - t0).toFixed(2));
  const counts: Record<string, number> = {};
  for (const r of outcomes) counts[r.kind] = (counts[r.kind] ?? 0) + 1;
  return {
    backend: label,
    handles: stores.length,
    concurrentCallers: 20,
    globalConcurrencyCap: 2,
    globalDailyCap: 4,
    wallMs,
    outcomes: counts,
    latency: summarize(latencies),
  };
}

async function main() {
  // Isolate benchmark from repo disk cache and ensure local mock upstream is used deterministically.
  process.env.VITEST = "1";
  const dir = mkdtempSync(join(tmpdir(), "finv-bench-"));
  const originalFetch = globalThis.fetch;

  let upstreamFactsHits = 0;
  let recoveryMode: "503" | "ok" = "503";
  let recoveryHits = 0;

  globalThis.fetch = (async (urlInput: string | URL | Request) => {
    const url = String(urlInput);
    if (url.includes("company_tickers_exchange.json")) {
      return Response.json(directoryPayload);
    }
    if (url.includes("/submissions/CIK0009920001.json")) {
      return Response.json(submissions("0009920001"));
    }
    if (url.includes("/api/xbrl/companyfacts/CIK0009920001.json")) {
      upstreamFactsHits += 1;
      await new Promise((r) => setTimeout(r, 40));
      return Response.json(companyFacts(9920001));
    }
    if (url.includes("/submissions/CIK0009920002.json")) {
      return Response.json(submissions("0009920002"));
    }
    if (url.includes("/api/xbrl/companyfacts/CIK0009920002.json")) {
      recoveryHits += 1;
      await new Promise((r) => setTimeout(r, 25));
      if (recoveryMode === "503") return new Response("Transient 503", { status: 503 });
      return Response.json(companyFacts(9920002));
    }
    return new Response(null, { status: 404 });
  }) as typeof fetch;

  try {
    const mainDbPath = join(dir, "main.db");
    const mainDb = new SqliteAdapter(mainDbPath);
    await mainDb.init();
    setRepositoryForTest(mainDb);

    // Scenario A: 20 concurrent cold same-company fetches
    const coldSamples: number[] = [];
    const coldStart = performance.now();
    const coldResults = await Promise.all(
      Array.from({ length: 20 }, async (_, idx) => {
        const s = performance.now();
        const r = await loadInvestigation(idx % 2 === 0 ? "BNCH" : "bnch");
        coldSamples.push(performance.now() - s);
        return r;
      }),
    );
    const coldWallMs = Number((performance.now() - coldStart).toFixed(2));
    const coldRuns = await mainDb.getInvestigationRuns("BNCH");

    // Scenario B: 200 cached repeat reads in waves of 20
    const readSamples: number[] = [];
    const readStart = performance.now();
    for (let wave = 0; wave < 10; wave++) {
      await Promise.all(
        Array.from({ length: 20 }, async () => {
          const s = performance.now();
          await loadInvestigation("BNCH");
          readSamples.push(performance.now() - s);
        }),
      );
    }
    const readWallMs = Number((performance.now() - readStart).toFixed(2));

    // Scenario C: Transient 503 failure (10 concurrent) -> 0 writes -> clean recovery
    const failSamples: number[] = [];
    const failResults = await Promise.allSettled(
      Array.from({ length: 10 }, async () => {
        const s = performance.now();
        try {
          return await loadInvestigation("BREC");
        } finally {
          failSamples.push(performance.now() - s);
        }
      }),
    );
    const runsAfterFail = await mainDb.getInvestigationRuns("BREC");
    recoveryMode = "ok";
    const recoverStart = performance.now();
    const recovered = await loadInvestigation("BREC");
    const recoverMs = Number((performance.now() - recoverStart).toFixed(2));
    const runsAfterRecover = await mainDb.getInvestigationRuns("BREC");

    await mainDb.close();
    setRepositoryForTest(null);

    // Scenario D: Real simultaneous multi-handle AI admission wave (SQLite & local libSQL)
    const sqPath = join(dir, "adm-sqlite.db");
    const sqHandles = Array.from({ length: 4 }, () => new SqliteAdapter(sqPath));
    for (const h of sqHandles) await h.init();
    const sqliteAdmission = await benchAdmission("SQLite (better-sqlite3 file)", sqHandles);
    for (const h of sqHandles) await h.close();

    const lsPath = join(dir, "adm-libsql.db");
    const lsUrl = pathToFileURL(lsPath).href;
    const lsHandles = Array.from({ length: 4 }, () => new TursoAdapter({ url: lsUrl }));
    await lsHandles[0].initDedicated();
    for (let i = 1; i < lsHandles.length; i++) await lsHandles[i].initDedicated();
    const libsqlAdmission = await benchAdmission("local libSQL (file:)", lsHandles);
    for (const h of lsHandles) await h.close();

    const report = {
      scope: "Offline controlled-fixture benchmark only — NOT production throughput or live upstream/LLM performance.",
      environment: {
        node: process.version,
        platform: process.platform,
        arch: process.arch,
        timestamp: new Date().toISOString(),
      },
      scenarios: {
        coldCoalescing: {
          concurrentCallers: 20,
          simulatedUpstreamDelayMs: 40,
          upstreamCompanyFactsHits: upstreamFactsHits,
          savedRuns: coldRuns.length,
          distinctRunIdsReturned: new Set(coldResults.map((r) => r.runId)).size,
          failures: 0,
          wallMs: coldWallMs,
          latency: summarize(coldSamples),
        },
        cachedRepeatReads: {
          totalReads: 200,
          waves: 10,
          concurrencyPerWave: 20,
          extraUpstreamHits: upstreamFactsHits - 1,
          failures: 0,
          wallMs: readWallMs,
          latency: summarize(readSamples),
        },
        failureRecovery: {
          concurrentFailCallers: 10,
          failedCount: failResults.filter((r) => r.status === "rejected").length,
          upstreamHitsDuringFailure: recoveryHits - 1,
          savedRunsDuringFailure: runsAfterFail.length,
          failLatency: summarize(failSamples),
          recoverySucceeded: Boolean(recovered.runId),
          recoveryLatencyMs: recoverMs,
          savedRunsAfterRecovery: runsAfterRecover.length,
        },
        concurrentAdmission: [sqliteAdmission, libsqlAdmission],
      },
    };

    const json = JSON.stringify(report, null, 2);
    const outIdx = process.argv.indexOf("--out");
    if (outIdx >= 0 && process.argv[outIdx + 1]) {
      writeFileSync(process.argv[outIdx + 1], json + "\n", "utf8");
    }
    console.log(json);
  } finally {
    globalThis.fetch = originalFetch;
    setRepositoryForTest(null);
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // Windows libSQL handles can release briefly after close().
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
