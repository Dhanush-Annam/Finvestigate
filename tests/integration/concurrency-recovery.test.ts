import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadInvestigation, readVersion } from "../../src/server/application/evidence-store.js";
import { reusable } from "../../src/server/infrastructure/db/publication.js";
import { setRepositoryForTest } from "../../src/server/infrastructure/db/repository.js";
import { SqliteAdapter } from "../../src/server/infrastructure/db/sqlite-adapter.js";
import { TursoAdapter } from "../../src/server/infrastructure/db/turso-adapter.js";
import type { PublicAIStore } from "../../src/server/infrastructure/llm/public-ai-store.js";
import { runFullPipeline } from "../../src/server/application/investigation-service.js";

const tempDirs: string[] = [];

function makeTempDbPath(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), "finv-concurrency-"));
  tempDirs.push(dir);
  return join(dir, name);
}

const secDirectoryPayload = {
  fields: ["cik", "name", "ticker", "exchange"],
  data: [
    [9910001, "COALESCE TEST CORP", "COAL", "NYSE"],
    [9910002, "RECOVERY TEST CORP", "RECV", "Nasdaq"],
    [9910003, "TIMEOUT TEST CORP", "TMOT", "NYSE"],
  ],
};

function makeCompanyFacts(cikNum: number, revenue2025: number) {
  const mkDur = (fy: number, val: number) => ({
    start: `${fy}-01-01`,
    end: `${fy}-12-31`,
    val,
    fy,
    fp: "FY",
    form: "10-K",
    filed: `${fy + 1}-02-20`,
    accn: `${String(cikNum).padStart(10, "0")}-${String((fy + 1) % 100).padStart(2, "0")}-000201`,
  });
  const mkInst = (fy: number, val: number) => ({
    end: `${fy}-12-31`,
    val,
    fy,
    fp: "FY",
    form: "10-K",
    filed: `${fy + 1}-02-20`,
    accn: `${String(cikNum).padStart(10, "0")}-${String((fy + 1) % 100).padStart(2, "0")}-000201`,
  });
  return {
    cik: cikNum,
    facts: {
      "us-gaap": {
        Revenues: { units: { USD: [mkDur(2025, revenue2025), mkDur(2024, Math.round(revenue2025 * 0.9))] } },
        NetIncomeLoss: { units: { USD: [mkDur(2025, Math.round(revenue2025 * 0.18)), mkDur(2024, Math.round(revenue2025 * 0.14))] } },
        NetCashProvidedByUsedInOperatingActivities: {
          units: { USD: [mkDur(2025, Math.round(revenue2025 * 0.16)), mkDur(2024, Math.round(revenue2025 * 0.15))] },
        },
        PaymentsToAcquirePropertyPlantAndEquipment: {
          units: { USD: [mkDur(2025, Math.round(revenue2025 * 0.04)), mkDur(2024, Math.round(revenue2025 * 0.035))] },
        },
        AccountsReceivableNetCurrent: {
          units: { USD: [mkInst(2025, Math.round(revenue2025 * 0.12)), mkInst(2024, Math.round(revenue2025 * 0.10))] },
        },
        Assets: { units: { USD: [mkInst(2025, revenue2025 * 2), mkInst(2024, Math.round(revenue2025 * 1.85))] } },
        Liabilities: { units: { USD: [mkInst(2025, revenue2025), mkInst(2024, Math.round(revenue2025 * 0.95))] } },
      },
    },
  };
}

function makeSubmissions(cik: string) {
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

afterEach(() => {
  vi.unstubAllGlobals();
  setRepositoryForTest(null);
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // Windows libSQL handles can release briefly after close().
    }
  }
});

describe("Offline concurrency, coalescing, and failure-recovery", () => {
  it("coalesces 16 concurrent same-company cold fetches into one upstream request and one published run", async () => {
    const db = new SqliteAdapter(":memory:");
    await db.init();
    setRepositoryForTest(db);

    const cik = "0009910001";
    let companyFactsHits = 0;
    let submissionsHits = 0;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes("company_tickers_exchange.json")) {
          return Response.json(secDirectoryPayload);
        }
        if (url.includes(`/submissions/CIK${cik}.json`)) {
          submissionsHits += 1;
          await new Promise((r) => setTimeout(r, 25));
          return Response.json(makeSubmissions(cik));
        }
        if (url.includes(`/api/xbrl/companyfacts/CIK${cik}.json`)) {
          companyFactsHits += 1;
          await new Promise((r) => setTimeout(r, 40));
          return Response.json(makeCompanyFacts(9910001, 10_000e6));
        }
        return new Response(null, { status: 404 });
      }),
    );

    try {
      const results = await Promise.all(
        Array.from({ length: 16 }, (_, idx) => loadInvestigation(idx % 2 === 0 ? "COAL" : "coal")),
      );

      expect(companyFactsHits).toBe(1);
      expect(submissionsHits).toBe(1);
      expect(results).toHaveLength(16);

      const firstRunId = results[0].runId!;
      expect(firstRunId).toBeTruthy();
      for (const report of results) {
        expect(report.company).toBe("COAL");
        expect(report.cik).toBe(cik);
        expect(report.runId).toBe(firstRunId);
        expect(reusable(report, "COAL", cik)).toBe(true);
        expect(report.facts.every((f) => f.company === "COAL" && f.runId === firstRunId)).toBe(true);
      }

      // Callers receive isolated clones — mutating one must not leak into subsequent reads or siblings.
      results[0].displayName = "MUTATED_BY_CALLER";
      expect(results[1].displayName).toBe("COALESCE TEST CORP");

      const runs = await db.getInvestigationRuns("COAL");
      expect(runs).toHaveLength(1);
      expect(runs[0].isCurrent).toBe(true);
      expect(runs[0].runId).toBe(firstRunId);

      // Repeat cached read hits DB only (no extra upstream fetch).
      const cached = await loadInvestigation("COAL");
      expect(companyFactsHits).toBe(1);
      expect(cached.runId).toBe(firstRunId);
      expect(cached.displayName).toBe("COALESCE TEST CORP");
    } finally {
      await db.close();
    }
  });

  it("recovers cleanly after transient upstream 503 and timeout without saving partial or false-complete reports", { timeout: 15_000 }, async () => {
    const db = new SqliteAdapter(":memory:");
    await db.init();
    setRepositoryForTest(db);

    const recvCik = "0009910002";
    const tmotCik = "0009910003";
    let recvMode: "503" | "ok" = "503";
    let tmotMode: "timeout" | "ok" = "timeout";
    let recvHits = 0;
    let tmotHits = 0;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes("company_tickers_exchange.json")) {
          return Response.json(secDirectoryPayload);
        }
        if (url.includes(`/submissions/CIK${recvCik}.json`)) {
          return Response.json(makeSubmissions(recvCik));
        }
        if (url.includes(`/api/xbrl/companyfacts/CIK${recvCik}.json`)) {
          recvHits += 1;
          await new Promise((r) => setTimeout(r, 20));
          if (recvMode === "503") return new Response("Service Unavailable", { status: 503 });
          return Response.json(makeCompanyFacts(9910002, 8_000e6));
        }
        if (url.includes(`/submissions/CIK${tmotCik}.json`)) {
          return Response.json(makeSubmissions(tmotCik));
        }
        if (url.includes(`/api/xbrl/companyfacts/CIK${tmotCik}.json`)) {
          tmotHits += 1;
          await new Promise((r) => setTimeout(r, 20));
          if (tmotMode === "timeout") {
            const err = new Error("Aborted");
            err.name = "AbortError";
            throw err;
          }
          return Response.json(makeCompanyFacts(9910003, 6_000e6));
        }
        return new Response(null, { status: 404 });
      }),
    );

    try {
      // Transient 503 wave: coalesced into one pipeline run with bounded 3-attempt retry (not 6x3=18), zero DB rows committed.
      const recvWave = await Promise.allSettled(
        Array.from({ length: 6 }, () => loadInvestigation("RECV")),
      );
      expect(recvHits).toBe(3);
      expect(recvWave.every((r) => r.status === "rejected")).toBe(true);
      expect(await db.currentRunId("RECV")).toBeNull();
      expect(await db.getInvestigationRuns("RECV")).toHaveLength(0);

      // Next request after upstream recovers succeeds and persists exactly one valid version.
      recvMode = "ok";
      const recvOk = await loadInvestigation("RECV");
      expect(recvHits).toBe(4);
      expect(reusable(recvOk, "RECV", recvCik)).toBe(true);
      expect(await readVersion("RECV", recvOk.runId!)).toMatchObject({ company: "RECV", cik: recvCik });

      // Timeout wave: coalesced with bounded retries (max 3), surfaces error, zero DB rows committed, recovers cleanly.
      const tmotWave = await Promise.allSettled(
        Array.from({ length: 6 }, () => loadInvestigation("TMOT")),
      );
      expect(tmotHits).toBeGreaterThanOrEqual(1);
      expect(tmotHits).toBeLessThanOrEqual(3);
      const tmotHitsAfterFail = tmotHits;
      expect(tmotWave.every((r) => r.status === "rejected")).toBe(true);
      for (const item of tmotWave) {
        if (item.status === "rejected") {
          expect(String(item.reason)).toMatch(/timed out|unavailable/i);
        }
      }
      expect(await db.currentRunId("TMOT")).toBeNull();

      tmotMode = "ok";
      const tmotOk = await loadInvestigation("TMOT");
      expect(tmotHits).toBe(tmotHitsAfterFail + 1);
      expect(reusable(tmotOk, "TMOT", tmotCik)).toBe(true);
      expect(await db.getInvestigationRuns("TMOT")).toHaveLength(1);
    } finally {
      await db.close();
    }
  });

  function describePublicationAndAdmission(
    label: string,
    openPair: () => Promise<{ close(): Promise<void>; stores: (PublicAIStore & { saveInvestigation: SqliteAdapter["saveInvestigation"]; currentRunId: SqliteAdapter["currentRunId"]; publishedReport: SqliteAdapter["publishedReport"]; getInvestigationRuns: SqliteAdapter["getInvestigationRuns"] })[] }>,
  ) {
    it(`enforces atomic single-winner publication across concurrent handles (${label})`, async () => {
      const cik = "0009910001";
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) => {
          if (url.includes("company_tickers_exchange.json")) return Response.json(secDirectoryPayload);
          if (url.includes(`/submissions/CIK${cik}.json`)) return Response.json(makeSubmissions(cik));
          if (url.includes(`/api/xbrl/companyfacts/CIK${cik}.json`)) return Response.json(makeCompanyFacts(9910001, 10_000e6));
          return new Response(null, { status: 404 });
        }),
      );

      const draftA = await runFullPipeline("COAL");
      const draftB = structuredClone(draftA);
      const ctx = await openPair();
      try {
        const [resA, resB] = await Promise.allSettled([
          ctx.stores[0].saveInvestigation(draftA, { runId: "race-run-a", expectedCurrent: null, publish: true }),
          ctx.stores[1].saveInvestigation(draftB, { runId: "race-run-b", expectedCurrent: null, publish: true }),
        ]);

        const fulfilled = [resA, resB].filter((r) => r.status === "fulfilled");
        const rejected = [resA, resB].filter((r) => r.status === "rejected");
        expect(fulfilled).toHaveLength(1);
        expect(rejected).toHaveLength(1);
        if (rejected[0].status === "rejected") {
          expect(String(rejected[0].reason)).toMatch(/UNIQUE constraint failed.*investigation_runs\.company_ticker/);
        }

        const currentId = await ctx.stores[0].currentRunId("COAL");
        expect(["race-run-a", "race-run-b"]).toContain(currentId);
        const loserId = currentId === "race-run-a" ? "race-run-b" : "race-run-a";
        expect(await ctx.stores[1].publishedReport("COAL", cik, loserId)).toBeNull();

        const winner = await ctx.stores[1].publishedReport("COAL", cik, currentId!);
        expect(reusable(winner, "COAL", cik)).toBe(true);
        const runs = await ctx.stores[0].getInvestigationRuns("COAL");
        expect(runs).toHaveLength(1);
        expect(runs[0].runId).toBe(currentId);
      } finally {
        await ctx.close();
      }
    });

    it(`enforces simultaneous global concurrency and daily quota caps across 3 handles (${label})`, async () => {
      const ctx = await openPair();
      try {
        const now = Date.UTC(2026, 11, 27, 12, 0, 0);
        const stages = [
          {
            modelKey: "gemini/gemini-3.5-flash-lite",
            dailyRequestCap: 20,
            minuteRequestCap: 20,
            dailyTokenCap: null,
            minuteTokenCap: 250_000,
            estimatedTokens: 1_000,
          },
          {
            modelKey: "gemini/gemini-3.5-flash-lite",
            dailyRequestCap: 20,
            minuteRequestCap: 20,
            dailyTokenCap: null,
            minuteTokenCap: 250_000,
            estimatedTokens: 1_000,
          },
          {
            modelKey: "gemini/gemini-3.1-flash-lite",
            dailyRequestCap: 20,
            minuteRequestCap: 20,
            dailyTokenCap: null,
            minuteTokenCap: 250_000,
            estimatedTokens: 1_000,
          },
        ];

        const makeReq = (idx: number, t: number) => ({
          cacheKey: `wave-key-${idx}`,
          company: "AAPL",
          runId: `run-${idx}`,
          fingerprintJson: "{}",
          nowMs: t,
          leaseMs: 30_000,
          globalDailyCap: 4,
          globalConcurrencyCap: 2,
          clientKey: null,
          clientDailyCap: null,
          stages,
        });

        // Wave 1: 12 distinct keys hit 3 handles simultaneously; concurrency cap=2 must allow at most 2.
        const wave1 = await Promise.all(
          Array.from({ length: 12 }, (_, idx) =>
            ctx.stores[idx % ctx.stores.length].acquirePublicDebateAdmission(makeReq(idx, now)),
          ),
        );
        const w1Admitted = wave1
          .map((res, idx) => ({ res, idx }))
          .filter((item): item is { res: Extract<typeof item.res, { kind: "admitted" }>; idx: number } => item.res.kind === "admitted");
        const w1Busy = wave1.filter((r) => r.kind === "busy");
        expect(w1Admitted).toHaveLength(2);
        expect(w1Busy).toHaveLength(10);
        expect(new Set(w1Admitted.map((a) => a.res.leaseToken)).size).toBe(2);

        const stateMid = await ctx.stores[0].getPublicAIState("wave-key-0", now);
        expect(stateMid.globalActiveLeases).toBe(2);
        expect(stateMid.globalDailyUsed).toBe(2);

        // Complete both active leases.
        for (const item of w1Admitted) {
          const done = await ctx.stores[0].completePublicDebateLease({
            cacheKey: `wave-key-${item.idx}`,
            company: "AAPL",
            runId: `run-${item.idx}`,
            fingerprintJson: "{}",
            leaseToken: item.res.leaseToken,
            generation: item.res.generation,
            nowMs: now + 50,
            responseJson: JSON.stringify({ winner: item.idx }),
          });
          expect(done.committed).toBe(true);
        }

        // Wave 2: 12 new distinct keys; daily cap=4 leaves 2 slots remaining.
        const wave2 = await Promise.all(
          Array.from({ length: 12 }, (_, idx) =>
            ctx.stores[idx % ctx.stores.length].acquirePublicDebateAdmission(makeReq(100 + idx, now + 100)),
          ),
        );
        const w2Admitted = wave2
          .map((res, idx) => ({ res, idx: 100 + idx }))
          .filter((item): item is { res: Extract<typeof item.res, { kind: "admitted" }>; idx: number } => item.res.kind === "admitted");
        const w2Denied = wave2.filter((r) => r.kind === "busy" || r.kind === "daily_budget_exhausted");
        expect(w2Admitted).toHaveLength(2);
        expect(w2Denied).toHaveLength(10);

        for (const item of w2Admitted) {
          const done = await ctx.stores[1].completePublicDebateLease({
            cacheKey: `wave-key-${item.idx}`,
            company: "AAPL",
            runId: `run-${item.idx}`,
            fingerprintJson: "{}",
            leaseToken: item.res.leaseToken,
            generation: item.res.generation,
            nowMs: now + 150,
            responseJson: JSON.stringify({ winner: item.idx }),
          });
          expect(done.committed).toBe(true);
        }

        // Wave 3: daily cap exhausted for new keys, while completed keys remain cache_hit without quota use.
        const exhausted = await Promise.all(
          Array.from({ length: 6 }, (_, idx) =>
            ctx.stores[idx % ctx.stores.length].acquirePublicDebateAdmission(makeReq(200 + idx, now + 200)),
          ),
        );
        expect(exhausted.every((r) => r.kind === "daily_budget_exhausted")).toBe(true);

        const cachedHit = await ctx.stores[2].acquirePublicDebateAdmission(
          makeReq(w1Admitted[0].idx, now + 250),
        );
        expect(cachedHit.kind).toBe("cache_hit");

        const finalState = await ctx.stores[0].getPublicAIState("wave-key-200", now + 250);
        expect(finalState.globalActiveLeases).toBe(0);
        expect(finalState.globalDailyUsed).toBe(4);
      } finally {
        await ctx.close();
      }
    });
  }

  describePublicationAndAdmission("SQLite file", async () => {
    const dbPath = makeTempDbPath("sqlite-race.db");
    const stores = [new SqliteAdapter(dbPath), new SqliteAdapter(dbPath), new SqliteAdapter(dbPath)];
    for (const s of stores) await s.init();
    return {
      stores,
      async close() {
        for (const s of stores) await s.close();
      },
    };
  });

  describePublicationAndAdmission("local libSQL file", async () => {
    const dbPath = makeTempDbPath("libsql-race.db");
    const url = pathToFileURL(dbPath).href;
    const stores = [new TursoAdapter({ url }), new TursoAdapter({ url }), new TursoAdapter({ url })];
    await stores[0].initDedicated();
    await stores[1].initDedicated();
    await stores[2].initDedicated();
    return {
      stores,
      async close() {
        for (const s of stores) await s.close();
      },
    };
  });
});
