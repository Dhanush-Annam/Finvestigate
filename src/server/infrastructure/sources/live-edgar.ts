import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Fact } from "../../../shared/types/index.js";

const SEC_USER_AGENT = process.env.SEC_USER_AGENT || "Finvestigate Research contact@finvestigate.dev";

const SEC_DATA_HEADERS = {
  "User-Agent": SEC_USER_AGENT,
  "Accept-Encoding": "gzip, deflate",
  "Host": "data.sec.gov",
};

// Rate limiter: Max 10 requests per second across SEC requests, with strict async queueing
class SecRateLimiter {
  private lastCallTime = 0;
  private minIntervalMs = 105; // ~9.5 req/sec safety margin under SEC 10 req/sec cap
  private queue: Promise<void> = Promise.resolve();

  async throttle(): Promise<void> {
    const result = this.queue.then(async () => {
      const now = Date.now();
      const elapsed = now - this.lastCallTime;
      if (elapsed < this.minIntervalMs) {
        await new Promise((r) => setTimeout(r, this.minIntervalMs - elapsed));
      }
      this.lastCallTime = Date.now();
    });
    this.queue = result.catch(() => {});
    return result;
  }
}

export const secRateLimiter = new SecRateLimiter();

type Row = {
  start?: string; end: string; val: number; fy: number; fp: string;
  form: string; filed: string; accn: string;
};
type Concepts = Record<string, {label?: string; units: Record<string, Row[]>}>;
type CompanyFacts = { cik: string | number; facts: Record<string, Concepts> };

export const GAAP_TAG_MAPPINGS: Record<string, string[]> = {
  revenue: [
    "RevenueFromContractWithCustomerExcludingAssessedTax",
    "RevenueFromContractsWithCustomers",
    "Revenues",
    "SalesRevenueNet",
    "Revenue",
  ],
  netIncome: [
    "NetIncomeLoss",
    "ProfitLoss",
  ],
  operatingCashFlow: [
    "NetCashProvidedByUsedInOperatingActivities",
    "CashFlowsFromUsedInOperatingActivities",
  ],
  receivables: [
    "AccountsReceivableNetCurrent",
    "TradeAndOtherCurrentReceivables",
    "CurrentTradeReceivables",
  ],
  capex: [
    "PaymentsToAcquirePropertyPlantAndEquipment",
    "PaymentsToAcquireProductiveAssets",
  ],
  assets: [
    "Assets",
    "AssetsCurrentAndNoncurrent",
  ],
  liabilities: [
    "Liabilities",
    "LiabilitiesCurrentAndNoncurrent",

  ],
  currentAssets: [
    "AssetsCurrent",
  ],
  currentLiabilities: [
    "LiabilitiesCurrent",
  ],
  stockholdersEquity: [
    "StockholdersEquity",
    "StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest",
  ],
  grossProfit: [
    "GrossProfit",
  ],
  ebit: [
    "OperatingIncomeLoss",
  ],
  operatingExpenses: [
    "OperatingExpenses",
  ],
  researchAndDevelopment: [
    "ResearchAndDevelopmentExpense",
  ],
  longTermDebt: [
    "LongTermDebtNoncurrent",
    "LongTermDebtAndCapitalLeaseObligations",
    "LongTermDebt",
  ],
  inventory: [
    "InventoryNet",
    "InventoryGross",
  ],
  ppe: [
    "PropertyPlantAndEquipmentNet",
  ],
  depreciation: [
    "DepreciationAndAmortization",
    "Depreciation",
  ],
};

export const IFRS_TAG_MAPPINGS: Record<string, string[]> = {
  revenue: [
    "RevenueFromContractsWithCustomers",
    "Revenue",
    "Revenues",
  ],
  netIncome: [
    "ProfitLoss",

  ],
  operatingCashFlow: [
    "CashFlowsFromUsedInOperatingActivities",
    "NetCashProvidedByUsedInOperatingActivities",
  ],
  receivables: [
    "TradeAndOtherCurrentReceivables",
    "CurrentTradeReceivables",
    "TradeReceivables",
  ],
  capex: [
    "PurchaseOfPropertyPlantAndEquipmentClassifiedAsInvestingActivities",
    "PurchaseOfPropertyPlantAndEquipment",
  ],
  assets: [
    "Assets",
  ],
  liabilities: [
    "Liabilities",
  ],
  currentAssets: [
    "CurrentAssets",
  ],
  currentLiabilities: [
    "CurrentLiabilities",
  ],
  stockholdersEquity: [
    "Equity",
    "EquityAttributableToOwnersOfParent",
  ],
  grossProfit: [
    "GrossProfit",
  ],
  ebit: [
    "ProfitLossFromOperatingActivities",
    "OperatingProfit",
  ],
  longTermDebt: [
    "NonCurrentFinancialLiabilities",
    "LongTermBorrowings",
  ],
  inventory: [
    "Inventories",
  ],
  ppe: [
    "PropertyPlantAndEquipment",
  ],
  depreciation: [
    "DepreciationAndAmortisationExpense",
  ],
};

async function fetchWithRetry(url: string, headers: Record<string, string>, maxRetries = 3): Promise<CompanyFacts | null> {
  let attempt = 0;
  while (attempt <= maxRetries) {
    await secRateLimiter.throttle();
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 18000);

    try {
      const response = await fetch(url, {
        headers,
        signal: controller.signal as any,
      });
      if (response.ok) {
        const data = await response.json() as CompanyFacts;
        clearTimeout(timeoutId);
        return data;
      }

      clearTimeout(timeoutId);
      // Retry on 429 Too Many Requests or 5xx server errors
      if (response.status === 429 || response.status >= 500) {
        attempt++;
        if (attempt <= maxRetries) {
          const backoff = Math.pow(2, attempt) * 500;
          await new Promise((r) => setTimeout(r, backoff));
          continue;
        }
      }

      return null;
    } catch (err) {
      clearTimeout(timeoutId);
      attempt++;
      if (attempt <= maxRetries) {
        const backoff = Math.pow(2, attempt) * 500;
        await new Promise((r) => setTimeout(r, backoff));
        continue;
      }
      throw err;
    }
  }
  throw new Error(`Failed to fetch ${url} after ${maxRetries} retries.`);
}

const duration = new Set(["revenue", "netIncome", "operatingCashFlow", "capex"]);
const supported = [...duration, "receivables", "assets", "liabilities"];
const days = (a: string, b: string) => (Date.parse(b) - Date.parse(a)) / 86400000;

// Anchor each year to the latest annual duration in its original filing.
// Comparative rows carry the filing's FY, which may differ from the period's FY.
export function normalizeEdgar(data: CompanyFacts, cik: string, company: string): Fact[] {
  if (!/^\d{1,10}$/.test(cik) || Number(data.cik) !== Number(cik)) return [];
  const output: Fact[][] = [];
  for (const taxonomy of ["us-gaap", "ifrs-full"]) {
    const concepts = data.facts[taxonomy];
    if (!concepts) continue;
    const mapping = taxonomy === "us-gaap" ? GAAP_TAG_MAPPINGS : IFRS_TAG_MAPPINGS;
    for (const unit of ["USD", "INR"] as const) {
      const candidates = supported.flatMap(metric => mapping[metric].flatMap((tag, rank) =>
        (concepts[tag]?.units?.[unit] ?? []).filter(r =>
          /^(10-K|20-F)(\/A)?$/.test(r.form) && r.fp === "FY" && Number.isInteger(r.fy)
          && /^\d{10}-\d{2}-\d{6}$/.test(r.accn) && Number.isFinite(r.val)
          && days(r.end, r.filed) >= 0 && (duration.has(metric)
            ? !!r.start && days(r.start,r.end) >= 350 && days(r.start,r.end) <= 375 : !r.start)
        ).map(r => ({metric, tag, rank, r}))
      )).sort((a,b) => b.r.filed.localeCompare(a.r.filed) || b.r.accn.localeCompare(a.r.accn) || a.rank-b.rank);
      const anchors = new Map<string,Row>();
      for (const {r,metric} of candidates) {
        if (metric !== "revenue" || r.form.endsWith("/A") || days(r.end,r.filed)>300) continue;
        if (!anchors.has(r.end)) anchors.set(r.end,r);
      }
      const facts: Fact[] = [];
      for (const anchor of [...anchors.values()].sort((a,b)=>b.end.localeCompare(a.end)).slice(0,5)) {
        const label = "FY"+anchor.fy;
        if (facts.some(f=>f.period.label===label)) return [];
        for (const metric of supported) {
          const match = candidates.find(c => c.metric===metric && c.r.end===anchor.end &&
            (!duration.has(metric) || c.r.start===anchor.start));
          if (!match) continue;
          const {r,tag} = match;
          const accession = r.accn.replaceAll("-","");
          const lineItem = concepts[tag].label || tag;
          facts.push({
            company, metric, factId: company+"-"+(metric==="revenue"?"REV":metric.toUpperCase())+"-"+label,
            period: {label,endDate:r.end,kind:"annual"}, value:r.val, normalizedValue:r.val, unit,
            source: company+" "+r.form+" · "+r.filed, lineItem,
            statement: ["operatingCashFlow","capex"].includes(metric) ? "Cash flows" :
              duration.has(metric) ? "Income statement" : "Balance sheet",
            sourceUrl: "https://www.sec.gov/Archives/edgar/data/"+Number(cik)+"/"+accession+"/"+r.accn+"-index.html",
            accessionNumber:r.accn, filingDate:r.filed, accountingDefinition:taxonomy+":"+tag,
            provenance:{taxonomy,tag,startDate:r.start,originalValue:r.val,scale:1,asOf:r.filed,
              policy:"Latest filed matching period, including amendments and comparative revisions"},
            type:"FACT",availability:"reported"
          });
        }
      }
      if (facts.length) output.push(facts);
    }
  }
  // A currency or reporting regime change requires explicit reconciliation.
  return output.length===1 ? output[0] : [];
}

export const pinnedUS = new Map([["NVDA","0001045810"],["AAPL","0000320193"]]);
export async function fetchLiveCompanyFacts(cik: string, ticker: string, displayName: string, latest = false): Promise<Fact[] | null> {
  const company = ticker.toUpperCase();
  const padded = cik.padStart(10,"0");
  if (!/^\d{10}$/.test(padded)) return null;
  let data: CompanyFacts;
  if (pinnedUS.has(company) && pinnedUS.get(company) !== padded) return null;
  if (!latest && pinnedUS.get(company) === padded) {
    data = JSON.parse(await readFile(resolve("data/raw",company.toLowerCase()+"-companyfacts.json"),"utf8"));
  } else {
    const response = await fetchWithRetry("https://data.sec.gov/api/xbrl/companyfacts/CIK"+padded+".json",SEC_DATA_HEADERS);
    if (!response) return null;
    data = response;
  }
  const facts = normalizeEdgar(data,padded,company);
  return facts.length ? facts : null;
}
