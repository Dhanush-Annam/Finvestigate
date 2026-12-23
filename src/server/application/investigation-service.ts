import { runForensicSuite, type Sector } from "../domain/forensic-models.js";
import type { Fact, Period } from "../../shared/types/index.js";
import type { Investigation } from "../types/index.js";
import { buildCoreCalculations } from "../domain/calculations.js";
import { resolveCik } from "../infrastructure/sources/live-cik.js";
import { pinnedUS, fetchLiveCompanyFacts } from "../infrastructure/sources/live-edgar.js";
import { isDomesticIndianCompany, fetchDomesticIndianFacts } from "../infrastructure/sources/live-india.js";

export type ProgressCallback = (stage: string, progress: number, message: string) => void;

export async function runFullPipeline(
  ticker: string,
  onProgress?: ProgressCallback,
  resolved?: NonNullable<Awaited<ReturnType<typeof resolveCik>>>,
  latest = false
): Promise<Investigation> {
  onProgress?.("ingesting_facts", 15, `Resolving regulatory filing identity for "${ticker}"...`);

  const cikInfo = resolved ?? await resolveCik(ticker);
  if (!cikInfo) {
    throw new Error(`Could not resolve SEC ticker or CIK for "${ticker}". Please verify the symbol or try NVDA / AAPL / INFY.`);
  }

  onProgress?.("ingesting_facts", 25, `Parsing statutory disclosures for ${cikInfo.displayName} (${cikInfo.ticker})...`);

  let liveFacts: Fact[] | null = null;
  const isIndian = isDomesticIndianCompany(cikInfo.ticker);
  if (cikInfo.cik.startsWith("BSE-") && !isIndian) throw Error("Domestic coverage is limited to INFY and TCS while we reconcile filings.");
  if (isIndian) {
    liveFacts = fetchDomesticIndianFacts(cikInfo.ticker);
  } else {
    try {
      liveFacts = await fetchLiveCompanyFacts(cikInfo.cik, cikInfo.ticker, cikInfo.displayName, latest);
    } catch (cause) {
      if (cause instanceof Error && ["AbortError", "TimeoutError"].includes(cause.name))
        throw Error("SEC request timed out.", {cause});
      throw Error("Filing source unavailable.", {cause});
    }
  }

  if (!liveFacts || liveFacts.length === 0) {
    throw new Error(`Unable to retrieve comparable annual figures for ${cikInfo.displayName} (${cikInfo.ticker}).`);
  }

  const periods: Period[] = [...new Map(liveFacts.map((fact) => [fact.period.label, fact.period])).values()]
    .sort((left, right) => right.endDate.localeCompare(left.endDate));

  if (periods.length < 2) {
    throw new Error(`${cikInfo.displayName} does not have sufficient multi-year filings to compute YoY growth.`);
  }

  onProgress?.("calculating", 75, "Calculating changes from annual statements…");
  // Reviewed issuers only. The SEC ticker directory does not establish sector.
  const reviewed = new Set(["0001045810", "0000320193", "BSE-500209", "BSE-532540"]);
  const sector: Sector = reviewed.has(cikInfo.cik) ? "nonfinancial" : "unknown";
  const core = buildCoreCalculations(cikInfo.ticker, liveFacts, periods[0], periods[1]);
  const suite = runForensicSuite(cikInfo.ticker, liveFacts, periods, sector);
  return {
    company:cikInfo.ticker, displayName:cikInfo.displayName, cik:cikInfo.cik,
    facts:liveFacts, calculations:[...core, ...suite.calculations], screening:suite.screening,
    findings:[], anomalies:[], claimChecks:[],
    isLiveMode: !isIndian && (latest || !pinnedUS.has(cikInfo.ticker))
  };
}
