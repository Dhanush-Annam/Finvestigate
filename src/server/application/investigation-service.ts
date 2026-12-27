import {fetchBseFacts} from "../infrastructure/sources/bse.js";
import {financialSector} from "../../shared/financial.js";
import {consecutive} from "../domain/annual-inputs.js";
import {fetchNseFacts} from "../infrastructure/sources/nse.js";
import { detectAnomalies, generateFindingsFromAnomalies, signalCoverage } from "../domain/findings.js";
import { runForensicSuite, type Sector } from "../domain/forensic-models.js";
import type { Fact, Period } from "../../shared/types/index.js";
import type { Investigation } from "../types/index.js";
import { buildCoreCalculations } from "../domain/calculations.js";
import { resolveCik } from "../infrastructure/sources/live-cik.js";
import { pinnedUS, fetchLiveCompanyFacts, getSicMetaForFacts } from "../infrastructure/sources/live-edgar.js";
import { resolveSectorClassification } from "../domain/sic-eligibility.js";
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
  let sicMeta: ReturnType<typeof getSicMetaForFacts>;
  const isIndian = isDomesticIndianCompany(cikInfo.ticker);
  const nse=!isIndian && /^(BSE|NSE)-/.test(cikInfo.cik);
  if (isIndian) {
    liveFacts = fetchDomesticIndianFacts(cikInfo.ticker);
  } else if(nse && cikInfo.ticker.endsWith(".BO")){
    liveFacts=await fetchBseFacts(cikInfo.ticker,cikInfo.cik);
  } else if(nse){
    liveFacts=await fetchNseFacts(cikInfo.ticker,cikInfo.cik);
  } else {
    try {
      liveFacts = await fetchLiveCompanyFacts(cikInfo.cik, cikInfo.ticker, cikInfo.displayName, latest);
      if (liveFacts) sicMeta = getSicMetaForFacts(liveFacts);
    } catch (cause) {
      if(cause instanceof Error && cause.message.startsWith("Unable to retrieve comparable")) throw cause;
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

  if(!isIndian && !pinnedUS.has(cikInfo.ticker)){
    const [current,prior]=periods;
    if(!consecutive(current,prior)) throw Error("Unable to retrieve comparable consecutive annual periods.");
  }

  onProgress?.("calculating", 75, "Calculating changes from annual statements…");
  // Reviewed issuers take precedence; US GAAP filers also use documented conservative
  // SEC SIC eligibility (never blanket-whitelisted, never Altman manufacturer).
  const financial=financialSector(liveFacts);
  const sectorClassification = resolveSectorClassification({
    cik: cikInfo.cik,
    facts: liveFacts,
    financialDetected: Boolean(financial),
    sicMeta,
  });
  const sector: Sector = sectorClassification.sector;
  const core = buildCoreCalculations(cikInfo.ticker, liveFacts, periods[0], periods[1]);
  const suite = runForensicSuite(cikInfo.ticker, liveFacts, periods, sector);
  const anomalies = financial ? [] : detectAnomalies(cikInfo.ticker,core);
  const findings = generateFindingsFromAnomalies(cikInfo.ticker,core,anomalies,isIndian || nse);
  return {
    company:cikInfo.ticker, displayName:cikInfo.displayName, cik:cikInfo.cik,
    facts:liveFacts, calculations:[...core, ...suite.calculations], screening:suite.screening,
    sectorClassification,
    findings, anomalies, signalCoverage:signalCoverage(core), claimChecks:[],
    isLiveMode: !isIndian && (latest || !pinnedUS.has(cikInfo.ticker))
  };
}
