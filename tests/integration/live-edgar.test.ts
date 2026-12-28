import { describe, expect, it } from "vitest";
import { resolveCik } from "../../src/server/infrastructure/sources/live-cik.js";
import { fetchLiveCompanyFacts } from "../../src/server/infrastructure/sources/live-edgar.js";

describe("Live SEC EDGAR Ingestion Pipeline", () => {
  it("resolves the bundled Microsoft ticker alias without a directory request", async () => {
    const result = await resolveCik("MSFT");
    expect(result).not.toBeNull();
    expect(result?.ticker).toBe("MSFT");
    expect(result?.cik).toBe("0000789019");
    expect(result?.displayName).toContain("MICROSOFT");
  }, 15000);

  it.runIf(process.env.LIVE_SEC === "1")("fetches and parses live financial facts from EDGAR for MSFT", async () => {
    const cikInfo = await resolveCik("MSFT");
    expect(cikInfo).not.toBeNull();

    if (cikInfo) {
      const facts = await fetchLiveCompanyFacts(cikInfo.cik, cikInfo.ticker, cikInfo.displayName, true);
      expect(facts).not.toBeNull();
      expect(facts!.length).toBeGreaterThan(0);
      expect(facts![0].company).toBe("MSFT");
      expect(facts![0].sourceUrl).toContain("/Archives/edgar/data/789019/");
    }
  }, 90000);

  it("rejects a different issuer under a pinned symbol", async () => {
    const {normalizeEdgar}=await import("../../src/server/infrastructure/sources/live-edgar.js");
    expect(normalizeEdgar({cik:789019,facts:{}},"320193","AAPL")).toEqual([]);
  });

  it.runIf(process.env.LIVE_SEC === "1")("resolves CIK and fetches facts for multiple tickers across sectors (AMZN, GOOGL, TSLA, INTC)", async () => {
    const testTickers = ["AMZN", "GOOGL", "TSLA", "INTC"];
    for (const ticker of testTickers) {
      const cikInfo = await resolveCik(ticker);
      expect(cikInfo).not.toBeNull();
      expect(cikInfo?.ticker).toBe(ticker);

      if (cikInfo) {
        const facts = await fetchLiveCompanyFacts(cikInfo.cik, cikInfo.ticker, cikInfo.displayName, true);
        expect(facts).not.toBeNull();
        expect(facts!.length).toBeGreaterThan(0);
        expect(facts![0].company).toBe(ticker);
      }
    }
  }, 40000);

  it.runIf(process.env.LIVE_SEC === "1")("runs full investigation pipeline for a loss-making or volatile ticker (INTC / TSLA)", async () => {
    const { runFullPipeline } = await import("../../src/server/application/investigation-service.js");
    const investigation = await runFullPipeline("INTC", undefined, undefined, true);
    expect(investigation.company).toBe("INTC");
    expect(investigation.facts.length).toBeGreaterThan(0);
    expect(investigation.calculations.length).toBeGreaterThan(0);
    expect(investigation.isLiveMode).toBe(true);
  }, 90000);
});
