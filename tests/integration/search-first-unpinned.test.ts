import { afterEach, describe, expect, it, vi } from "vitest";
import { normalizeEdgar } from "../../src/server/infrastructure/sources/live-edgar.js";
import { resolveCik, searchCompanies } from "../../src/server/infrastructure/sources/live-cik.js";
import { runFullPipeline } from "../../src/server/application/investigation-service.js";
import { preparePublication } from "../../src/server/infrastructure/db/publication.js";
import { generateStructuredAIDebate } from "../../src/server/infrastructure/llm/debate-pipeline.js";
import { reportSections } from "../../src/client/report.js";
import { setRepositoryForTest } from "../../src/server/infrastructure/db/repository.js";
import { SqliteAdapter } from "../../src/server/infrastructure/db/sqlite-adapter.js";
import { loadInvestigation, readVersion } from "../../src/server/application/evidence-store.js";

afterEach(() => {
  vi.unstubAllGlobals();
  setRepositoryForTest(null);
});

const secExchangeDirectoryPayload = {
  fields: ["cik", "name", "ticker", "exchange"],
  data: [
    [9900001, "ACME INDUSTRIAL CORP", "ACME", "NYSE"],
    [9900002, "ZETA HOLDINGS INC", "ZETA", "Nasdaq"],
    [9900003, "ZETA HOLDINGS INC CLASS B", "ZETB", "Nasdaq"],
  ],
};

function makeCompanyFacts(cikNum: number) {
  const mkDur = (fy: number, val: number) => ({
    start: `${fy}-01-01`,
    end: `${fy}-12-31`,
    val,
    fy,
    fp: "FY",
    form: "10-K",
    filed: `${fy + 1}-02-20`,
    accn: `${String(cikNum).padStart(10, "0")}-${String((fy + 1) % 100).padStart(2, "0")}-000101`,
  });
  const mkInst = (fy: number, val: number) => ({
    end: `${fy}-12-31`,
    val,
    fy,
    fp: "FY",
    form: "10-K",
    filed: `${fy + 1}-02-20`,
    accn: `${String(cikNum).padStart(10, "0")}-${String((fy + 1) % 100).padStart(2, "0")}-000101`,
  });
  return {
    cik: cikNum,
    facts: {
      "us-gaap": {
        Revenues: { units: { USD: [mkDur(2025, 12000e6), mkDur(2024, 10000e6)] } },
        NetIncomeLoss: { units: { USD: [mkDur(2025, 2200e6), mkDur(2024, 1500e6)] } },
        NetCashProvidedByUsedInOperatingActivities: { units: { USD: [mkDur(2025, 1700e6), mkDur(2024, 1650e6)] } },
        PaymentsToAcquirePropertyPlantAndEquipment: { units: { USD: [mkDur(2025, 450e6), mkDur(2024, 400e6)] } },
        AccountsReceivableNetCurrent: { units: { USD: [mkInst(2025, 1900e6), mkInst(2024, 1300e6)] } },
        Assets: { units: { USD: [mkInst(2025, 25000e6), mkInst(2024, 22000e6)] } },
        Liabilities: { units: { USD: [mkInst(2025, 11000e6), mkInst(2024, 10000e6)] } },
        // Extended metrics that used to be restricted to pinned companies only
        GrossProfit: { units: { USD: [mkDur(2025, 6500e6), mkDur(2024, 5200e6)] } },
        AssetsCurrent: { units: { USD: [mkInst(2025, 8000e6), mkInst(2024, 7100e6)] } },
        LiabilitiesCurrent: { units: { USD: [mkInst(2025, 4000e6), mkInst(2024, 3800e6)] } },
        RetainedEarningsAccumulatedDeficit: { units: { USD: [mkInst(2025, 9200e6), mkInst(2024, 7800e6)] } },
        LongTermDebtNoncurrent: { units: { USD: [mkInst(2025, 5000e6), mkInst(2024, 5200e6)] } },
        OperatingIncomeLoss: { units: { USD: [mkDur(2025, 3100e6), mkDur(2024, 2300e6)] } },
        // Depreciation intentionally omitted to verify missing facts are NOT imputed as zero
      },
    },
  };
}

describe("Search-first unpinned issuer parity", () => {
  it("parses SEC company_tickers_exchange.json and surfaces exchange and ambiguity", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(secExchangeDirectoryPayload)));

    const hits = await searchCompanies("ACME");
    expect(hits[0]).toMatchObject({
      ticker: "ACME",
      displayName: "ACME INDUSTRIAL CORP",
      market: "US",
      cik: "0009900001",
      exchange: "NYSE",
      pinned: false,
      sourceType: "sec",
    });

    // Multi-match name disambiguation surfaces exact candidate tickers
    await expect(resolveCik("ZETA HOLDINGS")).rejects.toThrow(/Choose an exact ticker:.*ZETA.*ZETB/);
  });

  it("extracts extended US GAAP metrics for arbitrary unpinned companies without imputing missing lines", () => {
    const facts = normalizeEdgar(makeCompanyFacts(9900001), "0009900001", "ACME");
    const metrics = new Set(facts.map((f) => f.metric));

    // Must match pinned-level extended extraction
    expect(metrics.has("grossProfit")).toBe(true);
    expect(metrics.has("currentAssets")).toBe(true);
    expect(metrics.has("currentLiabilities")).toBe(true);
    expect(metrics.has("retainedEarnings")).toBe(true);
    expect(metrics.has("longTermDebt")).toBe(true);

    // Omitted XBRL tag must stay absent, never zero
    expect(metrics.has("depreciation")).toBe(false);
    expect(facts.every((f) => f.provenance?.taxonomy === "us-gaap")).toBe(true);
  });

  it("runs immutable versioning, export, and 3-stage Bull->Bear->Judge mock for an arbitrary unpinned issuer", async () => {
    const cik = "0009900001";
    const db = new SqliteAdapter(":memory:");
    await db.init();
    setRepositoryForTest(db);

    try {
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) => {
          if (url.includes("company_tickers_exchange.json")) {
            return Response.json(secExchangeDirectoryPayload);
          }
          if (url.includes(`/submissions/CIK${cik}.json`)) {
            return Response.json({
              cik,
              sic: "3559",
              filings: {
                recent: {
                  form: ["10-K", "10-K"],
                  reportDate: ["2025-12-31", "2024-12-31"],
                  filingDate: ["2026-02-20", "2025-02-20"],
                },
              },
            });
          }
          if (url.includes(`/api/xbrl/companyfacts/CIK${cik}.json`)) {
            return Response.json(makeCompanyFacts(9900001));
          }
          return new Response(null, { status: 404 });
        }),
      );

      // Load through the same public evidence-store path used by /api/investigations/:ticker
      const inv = await loadInvestigation("ACME");
      expect(inv.company).toBe("ACME");
      expect(inv.cik).toBe(cik);
      expect(inv.isLiveMode).toBe(true);
      expect(inv.runId).toBeTruthy();
      expect(inv.facts.some((f) => f.metric === "grossProfit")).toBe(true);
      expect(inv.facts.some((f) => f.metric === "depreciation")).toBe(false);
      // Triggers Earnings–Cash Divergence (+46.7% NI vs +3.0% OCF) and Receivables–Revenue (+46.2% AR vs +20.0% Rev)
      expect(inv.findings.length).toBeGreaterThanOrEqual(2);

      // Immutable version read-back matches exactly
      const saved = await readVersion("ACME", inv.runId!);
      expect(saved.company).toBe("ACME");
      expect(saved.facts.length).toBe(inv.facts.length);

      // Export includes all facts, calculations, findings, and runId
      const exported = reportSections(saved).flatMap((s) => s.rows).join("\n");
      expect(exported).toContain(inv.runId!);
      expect(exported).toContain("Earnings–Cash Divergence");
      expect(saved.facts.every((f) => exported.includes(f.factId))).toBe(true);

      // 3-stage Bull -> Bear -> Judge pipeline with explicit offline mock caller
      const debate = await generateStructuredAIDebate(saved, {
        isMock: true,
        caller: async (stage, _system, input) => {
          const parsed = JSON.parse(input);
          if (stage === "bull") {
            const pick = parsed.bullCandidates.slice(0, 2).map((c: { id: string }) => c.id);
            return {
              ok: true as const,
              data: { stance: "supported", selectedIds: pick },
              stats: { provider: "openrouter" as const, requestedModel: "mock/bull", actualModel: "mock/bull", latencyMs: 1 },
            };
          }
          if (stage === "bear") {
            const picks = parsed.bearCandidates.slice(0, 2);
            const challenges = [...new Set(picks.flatMap((p: { challengesBullIds: string[] }) => p.challengesBullIds))].slice(0, 4);
            return {
              ok: true as const,
              data: {
                stance: picks.length ? "supported" : "insufficient_evidence",
                selectedIds: picks.map((p: { id: string }) => p.id),
                challengesBullIds: challenges,
              },
              stats: { provider: "openrouter" as const, requestedModel: "mock/bear", actualModel: "mock/bear", latencyMs: 1 },
            };
          }
          const topic =
            parsed.questionOptions.find((q: { topic: string }) => q.topic === "signal_divergence") ||
            parsed.questionOptions[0];
          return {
            ok: true as const,
            data: {
              balance: "equivalent",
              evidenceQuality: "MEDIUM",
              weighedBullIds: parsed.bullCase.selected.slice(0, 4).map((x: { id: string }) => x.id),
              weighedBearIds: parsed.bearCase.selected.slice(0, 4).map((x: { id: string }) => x.id),
              unresolvedQuestionTopic: topic.topic,
              questionEvidenceIds: topic.evidenceOptions.slice(0, 4).map((e: { id: string }) => e.id),
            },
            stats: { provider: "openrouter" as const, requestedModel: "mock/judge", actualModel: "mock/judge", latencyMs: 1 },
          };
        },
      });

      expect(debate.mode).toBe("ai_mock_verified");
      expect(debate.status).toBe("complete");
      expect(debate.bullCase.arguments.length).toBeGreaterThan(0);
      expect(debate.bearCase.arguments.length).toBeGreaterThan(0);
      expect(debate.judgeVerdict.mostImportantUnresolvedQuestion.length).toBeGreaterThan(10);
      // No fabricated or unverified raw IDs leaked in prose
      const allProse = [
        ...debate.bullCase.arguments.map((a) => a.statement),
        ...debate.bearCase.arguments.map((a) => a.statement),
      ].join(" ");
      expect(allProse).not.toMatch(/CALC-ACME-|ACME-REV-FY/);
    } finally {
      await db.close();
    }
  });

  it("handles SEC network outage cleanly without fake success", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 503 })));
    await expect(runFullPipeline("ZZZZUNKNOWN")).rejects.toThrow(/unavailable|resolve/i);
  });

  it.runIf(process.env.LIVE_SEC === "1")("loads 3 real unpinned SEC companies with extended metrics and full pipeline parity", async () => {
    vi.resetModules();
    const { runFullPipeline: livePipeline } = await import("../../src/server/application/investigation-service.js");
    const { preparePublication: livePublish } = await import("../../src/server/infrastructure/db/publication.js");
    for (const ticker of ["MSFT", "COST", "ADBE"]) {
      const report = await livePipeline(ticker, undefined, undefined, true);
      const { report: published } = livePublish(report, { publish: true });
      expect(published.company).toBe(ticker);
      expect(published.isLiveMode).toBe(true);
      expect(published.facts.length).toBeGreaterThan(60);
      expect(published.facts.some((f) => f.metric === "currentAssets")).toBe(true);
      if (ticker !== "COST") {
        expect(published.facts.some((f) => f.metric === "grossProfit")).toBe(true);
      } else {
        // Costco does not report a separate GAAP GrossProfit line in its 10-K; never fabricate it
        expect(published.facts.some((f) => f.metric === "grossProfit")).toBe(false);
      }
      expect(published.version?.source).toBe("sec");
      expect(published.version?.sourceAsOf).toBeTruthy();
      expect(published.calculations.length).toBeGreaterThan(4);
    }
  }, 60000);
});
