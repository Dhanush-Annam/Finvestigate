import {isDomesticIndianCompany} from "../infrastructure/sources/live-india.js";
import { randomUUID } from "node:crypto";
import { CACHE_TTL_DAYS } from "../../shared/constants/index.js";
import type { Investigation } from "../types/index.js";
import { resolveCik } from "../infrastructure/sources/live-cik.js";
import { getRepository } from "../infrastructure/db/repository.js";
import { reusable, freshEnough } from "../infrastructure/db/publication.js";
import { runFullPipeline, type ProgressCallback } from "./investigation-service.js";

export { CACHE_TTL_DAYS, runFullPipeline };
export type { Investigation, ProgressCallback };

const inFlight = new Map<string, Promise<Investigation>>();

async function identityFor(symbol: string) {
  const identity = await resolveCik(symbol);
  if (!identity) throw Error("Choose an exact ticker or listing.");
  return identity;
}

// Exact saved symbols can be opened without contacting the SEC ticker directory.
async function savedIdentity(symbol: string) {
  const ticker = symbol.trim().toUpperCase();
  return (await (await getRepository()).getCompany(ticker)) ?? await identityFor(symbol);
}

export async function reportHistory(symbol: string) {
  const {ticker,cik} = await savedIdentity(symbol);
  return (await getRepository()).listVersions(ticker, cik);
}

export async function readVersion(symbol: string, runId: string) {
  const {ticker,cik} = await savedIdentity(symbol);
  const report = await (await getRepository()).publishedReport(ticker, cik, runId);
  if (!report) throw Error("Report version not found.");
  return report;
}

export async function loadInvestigation(
  symbol: string, onProgress?: ProgressCallback, refresh = false
): Promise<Investigation> {
  const identity = await identityFor(symbol);
  const {ticker,cik} = identity;
  if (refresh && isDomesticIndianCompany(ticker))
    throw Error("Domestic coverage uses fixed annual statements. No live refresh is available.");

  // A regular read can serve the previous version while an explicit refresh runs.
  const key = JSON.stringify([ticker,cik,refresh]);
  let pending = inFlight.get(key);
  if (!pending) {
    pending = load(identity, refresh, onProgress).finally(() => inFlight.delete(key));
    inFlight.set(key, pending);
  }
  return structuredClone(await pending);
}

async function load(identity: Awaited<ReturnType<typeof identityFor>>, refresh: boolean,
                    onProgress?: ProgressCallback): Promise<Investigation> {
  const {ticker,cik} = identity;
  const repo = await getRepository();
  const expectedCurrent = await repo.currentRunId(ticker);
  const previous = expectedCurrent ? await repo.publishedReport(ticker, cik, expectedCurrent) : null;
  if (!refresh && reusable(previous, ticker, cik) &&
      (!previous.isLiveMode || (freshEnough(previous.version!.savedAt, CACHE_TTL_DAYS) &&
        !(await repo.isCacheStale(ticker, CACHE_TTL_DAYS))))) {
    onProgress?.("complete",100,"Loaded stored filing data.");
    return previous;
  }

  // Stage the complete report in memory. No incomplete run is visible to readers.
  const latest = refresh || previous?.isLiveMode === true;
  const fresh = await runFullPipeline(ticker, onProgress, identity, latest);
  if (previous?.version?.periodEnd && latest &&
      !fresh.facts.some(f => f.period.endDate >= previous.version!.periodEnd!))
    throw Error("Filing source returned an older annual period.");
  try {
    await repo.saveInvestigation(fresh, {
      runId:"filing-v4-"+randomUUID(), expectedCurrent, publish:true,
    });
  } catch (error) {
    // If another process won the compare-and-swap, use only its compatible report.
    if (!String(error).includes("UNIQUE constraint failed: investigation_runs.company_ticker")) throw error;
    const id = await repo.currentRunId(ticker);
    const winner = id ? await repo.publishedReport(ticker, cik, id) : null;
    if (!reusable(winner, ticker, cik) || (latest && !winner.isLiveMode)) throw error;
    return winner;
  }
  onProgress?.("complete",100,"Annual figures saved.");
  return fresh;
}
