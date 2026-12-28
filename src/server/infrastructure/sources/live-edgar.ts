import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Fact } from "../../../shared/types/index.js";
import {
  EXCLUDED_SEC_GROUPS,
  PINNED_US_CIKS,
  REVIEWED_CUSTOMER_RECEIVABLES,
  REVIEWED_DISCLOSURES,
  REVIEWED_TAG_OVERRIDES,
} from "../../domain/reviewed-overrides.js";



const SEC_DATA_HEADERS = {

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
  netInterestIncome:["InterestIncomeExpenseNet"],deposits:["Deposits"],noninterestIncome:["NoninterestIncome"],
  earnedPremium:["PremiumsEarnedNet"],policyBenefits:["PolicyholderBenefitsAndClaimsIncurredNet"],
  sga: ["SellingGeneralAndAdministrativeExpense"],
  noncurrentSecurities: ["MarketableSecuritiesNoncurrent"],
  totalLongTermDebt: ["LongTermDebt"],
  retainedEarnings: ["RetainedEarningsAccumulatedDeficit"],
  sharesOutstanding: ["CommonStockSharesOutstanding"],
  consolidatedEquity: ["StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest"],
  pretaxIncome: ["IncomeLossFromContinuingOperationsBeforeIncomeTaxesExtraordinaryItemsNoncontrollingInterest"],
  interestExpense: ["InterestExpenseNonoperating"],
  revenue: [
    "Revenues",
    "RevenueFromContractWithCustomerExcludingAssessedTax",
    "RevenueFromContractsWithCustomers",
    "SalesRevenueNet",
    "Revenue",
  ],
  netIncome: [
    "ProfitLoss",
    "NetIncomeLoss",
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
  ],
  inventory: [
    "InventoryNet",
    "InventoryGross",
  ],
  ppe: [
    "PropertyPlantAndEquipmentNet",
  ],
  depreciation: [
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

// Count waiting and retrying requests too. Hold the slot through body consumption.
let active = 0;
export async function fetchSecJson<T>(url: string, headers: Record<string,string>, budget = 24000): Promise<T | null> {
  if (active >= 6) throw Error("Filing source is busy. Try again shortly.");
  active++;
  const deadline = Date.now() + budget;
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      await secRateLimiter.throttle();
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new DOMException("SEC request timed out.", "AbortError");
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), Math.min(remaining, 15000));
      try {
        const response = await fetch(url, {headers:{...headers, "User-Agent":process.env.SEC_USER_AGENT || "Finvestigate Research contact@finvestigate.dev"}, signal:controller.signal});
        if (response.ok) return await response.json() as T;
        await response.body?.cancel();
        if (response.status !== 429 && response.status < 500) return null;
      } catch (error) {
        if (attempt === 2 || controller.signal.aborted) throw error;
      } finally {
        clearTimeout(timer);
      }
      if (attempt < 2) {
        const delay = Math.min(1000 * (attempt+1), deadline - Date.now());
        if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
      }
    }
    throw Error("Filing source unavailable.");
  } finally {
    active--;
  }
}

const duration = new Set(["revenue", "netIncome", "operatingCashFlow", "capex"]);
const core = [...duration, "receivables", "assets", "liabilities"];
for (const metric of ["grossProfit","sga","depreciation","pretaxIncome","interestExpense"]) duration.add(metric);
const extended = [...duration,"receivables","assets","liabilities","currentAssets","currentLiabilities",
  "ppe","noncurrentSecurities","longTermDebt","totalLongTermDebt","retainedEarnings","consolidatedEquity","sharesOutstanding"];
const days = (a: string, b: string) => (Date.parse(b) - Date.parse(a)) / 86400000;

type FinancialSector="bank"|"insurance";
const sectorMetrics={
  bank:["netInterestIncome","deposits","noninterestIncome","netIncome","assets","liabilities"],
  insurance:["earnedPremium","policyBenefits","netIncome","assets","liabilities"]
};
for(const key of ["netInterestIncome","noninterestIncome","earnedPremium","policyBenefits"]) duration.add(key);

// Anchor each year to the latest annual duration in its original filing.
// Comparative rows carry the filing's FY, which may differ from the period's FY.
export function normalizeEdgar(data: CompanyFacts, cik: string, company: string, sector?:FinancialSector): Fact[] {
  if (!/^\d{1,10}$/.test(cik) || Number(data.cik) !== Number(cik)) return [];
  const output: Fact[][] = [];
  for (const taxonomy of ["us-gaap", "ifrs-full"]) {
    const concepts = data.facts[taxonomy];
    if (!concepts) continue;
    const tagOverride = taxonomy === "us-gaap"
      ? REVIEWED_TAG_OVERRIDES.find((o) => Number(o.cik) === Number(cik) && o.company === company)
      : undefined;
    const mapping = taxonomy === "us-gaap"
      ? (tagOverride ? { ...GAAP_TAG_MAPPINGS, [tagOverride.metric]: tagOverride.tags } : GAAP_TAG_MAPPINGS)
      : IFRS_TAG_MAPPINGS;
    if(sector && taxonomy!=="us-gaap") continue;
    const supported = sector ? sectorMetrics[sector] : taxonomy === "us-gaap" ? extended : core;
    for (const unit of ["USD", "INR"] as const) {
      const candidates = supported.flatMap(metric => mapping[metric].flatMap((tag, rank) =>
        (concepts[tag]?.units?.[metric === "sharesOutstanding" ? "shares" : unit] ?? []).filter(r =>
          /^(10-K|20-F)(\/A)?$/.test(r.form) && r.fp === "FY" && Number.isInteger(r.fy)
          && /^\d{10}-\d{2}-\d{6}$/.test(r.accn) && Number.isFinite(r.val)
          && days(r.end, r.filed) >= 0 && (duration.has(metric)
            ? !!r.start && days(r.start,r.end) >= 350 && days(r.start,r.end) <= 375 : !r.start)
        ).map(r => ({metric, tag, rank, r}))
      )).sort((a,b) => b.r.filed.localeCompare(a.r.filed) || b.r.accn.localeCompare(a.r.accn) || a.rank-b.rank);
      const anchors = new Map<string,Row>();
      for (const {r,metric} of candidates) {
        if (metric !== supported[0] || r.form.endsWith("/A") || days(r.end,r.filed)>300) continue;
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
          // Conflicting values for the same period and concept cannot be resolved by array order.
          if (candidates.some(c => c.metric===metric && c.tag===tag && c.r.accn===r.accn &&
            c.r.end===r.end && c.r.start===r.start && c.r.val!==r.val)) continue;
          const accession = r.accn.replaceAll("-","");
          const lineItem = concepts[tag].label || tag;
          facts.push({
            company, metric, factId: company+"-"+(metric==="revenue"?"REV":metric.toUpperCase())+"-"+label,
            period: {label,endDate:r.end,kind:"annual"}, value:r.val, normalizedValue:r.val, unit:metric === "sharesOutstanding" ? "SHARES" : unit,
            source: company+" "+r.form+" · "+r.filed, lineItem,
            statement: ["operatingCashFlow","capex","depreciation"].includes(metric) ? "Cash flows" :
              duration.has(metric) ? "Income statement" : "Balance sheet",
            sourceUrl: "https://www.sec.gov/Archives/edgar/data/"+Number(cik)+"/"+accession+"/"+r.accn+"-index.html",
            accessionNumber:r.accn, filingDate:r.filed, accountingDefinition:taxonomy+":"+tag,
            provenance:{taxonomy,tag,startDate:r.start,originalValue:r.val,scale:1,asOf:r.filed,
              policy:"Latest filed matching period, including amendments and comparative revisions"},
            type:"FACT",availability:"reported"
          });
        }
      }
      // Manually reconciled disclosures are scoped to the exact statement and year.
      // Neither a period-end share balance nor its change establishes issuance.
      for (const revenue of facts.filter(f => f.metric === "revenue" && f.unit === "USD" && taxonomy === "us-gaap")) {
        for (const disclosure of REVIEWED_DISCLOSURES) {
          if (company !== disclosure.company || Number(cik) !== Number(disclosure.cik) ||
              revenue.accessionNumber !== disclosure.accessionNumber || revenue.period.endDate !== disclosure.periodEnd) continue;
          const value = disclosure.originalValue * disclosure.scale;
          facts.push({
            company, metric: disclosure.metric,
            factId: company + "-" + disclosure.metric.toUpperCase() + "-" + revenue.period.label,
            period: revenue.period, value, normalizedValue: value,
            unit: disclosure.unit, type: "FACT", availability: "reported",
            lineItem: disclosure.tag, statement: disclosure.statement,
            ...(disclosure.taxonomy === "us-gaap" ? { accessionNumber: revenue.accessionNumber, filingDate: revenue.filingDate } : {}),
            source: disclosure.source, sourceUrl: disclosure.sourceUrl,
            provenance: {
              taxonomy: disclosure.taxonomy, tag: disclosure.tag,
              originalValue: disclosure.originalValue, scale: disclosure.scale,
              ...(disclosure.taxonomy === "us-gaap" ? { startDate: revenue.provenance?.startDate } : {}),
              asOf: disclosure.asOf ?? revenue.filingDate!, policy: disclosure.policy,
            },
          });
        }
      }
      const customerReceivables = taxonomy === "us-gaap" && unit === "USD"
        ? REVIEWED_CUSTOMER_RECEIVABLES.find((o) => o.company === company && Number(o.cik) === Number(cik))
        : undefined;
      if (customerReceivables) {
        // Reclassify mixed current-asset lines and attach reviewed customer-only disclosures.
        for (const f of facts.filter(f => f.metric === "receivables" && f.provenance?.tag === customerReceivables.reclassifyTag)) {
          f.metric = customerReceivables.reclassifiedMetric;
          f.factId = `${customerReceivables.company}-${customerReceivables.reclassifiedMetric.toUpperCase()}-${f.period.label}`;
          f.lineItem = customerReceivables.reclassifiedLineItem;
          if (f.accessionNumber !== customerReceivables.accessionNumber) continue;
          const reviewed = customerReceivables.periods[f.period.endDate];
          if (!reviewed || f.value !== reviewed.expectedMixedValue) continue;
          const scaledValue = reviewed.originalValue * customerReceivables.scale;
          facts.push({
            ...f, metric: "receivables", factId: `${customerReceivables.company}-RECEIVABLES-${f.period.label}`,
            lineItem: customerReceivables.tag, accountingDefinition: customerReceivables.tag,
            value: scaledValue, normalizedValue: scaledValue,
            sourceUrl: customerReceivables.sourceUrl,
            provenance: {
              taxonomy, tag: customerReceivables.tag, originalValue: reviewed.originalValue,
              scale: customerReceivables.scale, asOf: f.filingDate!, policy: customerReceivables.policy,
            },
          });
        }
      }
      if (facts.length) output.push(facts);
    }
  }
  // A currency or reporting regime change requires explicit reconciliation.
  return output.length===1 ? output[0] : [];
}

export const pinnedUS = PINNED_US_CIKS;
export interface LiveSicMeta {
  sic: string;
  sicDescription?: string;
  sourceUrl: string;
  asOf?: string;
}

const sicMetaByFacts = new WeakMap<Fact[], LiveSicMeta>();
export function getSicMetaForFacts(facts: Fact[]): LiveSicMeta | undefined {
  return sicMetaByFacts.get(facts);
}

export async function fetchLiveCompanyFacts(cik: string, ticker: string, _displayName: string, latest = false): Promise<Fact[] | null> {
  const company = ticker.toUpperCase();
  const padded = cik.padStart(10,"0");
  if (!/^\d{10}$/.test(padded)) return null;
  let data: CompanyFacts;
  let sector:FinancialSector|undefined;
  let expectedPeriods:string[]=[];
  let sicMeta: LiveSicMeta | undefined;
  if (pinnedUS.has(company) && pinnedUS.get(company) !== padded) return null;
  if (!latest && pinnedUS.get(company) === padded) {
    data = JSON.parse(await readFile(resolve("data/raw",company.toLowerCase()+"-companyfacts.json"),"utf8"));
  } else {
    // Cross-check the selected period against the filing index. A missing
    // current concept must not silently turn last year's data into "latest".
    const submissionsUrl = "https://data.sec.gov/submissions/CIK"+padded+".json";
    const issuer=await fetchSecJson<{cik:string;sic:string;sicDescription?:string;filings:{files?:{name:string;filingFrom:string;filingTo:string}[];recent:{form:string[];reportDate:string[];filingDate?:string[]}}}>(
      submissionsUrl,SEC_DATA_HEADERS,9000);
    if(!issuer || issuer.cik!==padded) throw Error("Filing source unavailable.");
    if(!/^\d{4}$/.test(issuer.sic)) throw Error("Unable to retrieve comparable industry classification for this issuer.");
    sicMeta = {
      sic: issuer.sic,
      sicDescription: typeof issuer.sicDescription === "string" && issuer.sicDescription.trim() ? issuer.sicDescription.trim() : undefined,
      sourceUrl: submissionsUrl,
      asOf: new Date().toISOString().slice(0, 10),
    };
    const excludedGroup = EXCLUDED_SEC_GROUPS.get(padded);
    if (excludedGroup) throw Error(excludedGroup.errorMessage);
    if(/^(602[129]|603[56]|6099)$/.test(issuer.sic)) sector="bank";
    else if(/^63[0-9]{2}$/.test(issuer.sic)) sector="insurance";
    else if(/^6\d{3}$/.test(issuer.sic))
      throw Error("Unable to retrieve comparable screening measures for this financial or real estate issuer. Sector-specific rules are required.");
    const recent=issuer.filings.recent;
    expectedPeriods=[...new Set(recent.reportDate.filter((date,index)=>date && /^(10-K|20-F)$/.test(recent.form[index])))].sort().reverse().slice(0,2);
    // High-volume filers can push last year's 10-K out of the recent index.
    // Look around the prior filing anniversary and verify the actual report date.
    if(expectedPeriods.length===1 && recent.filingDate){
      const index=recent.reportDate.findIndex((d,i)=>d===expectedPeriods[0] && /^(10-K|20-F)$/.test(recent.form[i]));
      const prior=Date.parse(recent.filingDate[index])-365*86400000;
      const files=(issuer.filings.files??[]).filter(f=>/^CIK\d{10}-submissions-\d{3}\.json$/.test(f.name)
        && f.name.startsWith("CIK"+padded+"-") && Date.parse(f.filingFrom)<=prior+45*86400000 && Date.parse(f.filingTo)>=prior-45*86400000)
        .sort((a,b)=>Math.abs(Date.parse(a.filingTo)-prior)-Math.abs(Date.parse(b.filingTo)-prior));
      for(const file of files.slice(0,4)){
        const older=await fetchSecJson<typeof recent>("https://data.sec.gov/submissions/"+file.name,SEC_DATA_HEADERS);
        const end=older?.reportDate.filter((d,i)=>/^(10-K|20-F)$/.test(older.form[i]) &&
          days(d,expectedPeriods[0])>=350 && days(d,expectedPeriods[0])<=375).sort().at(-1);
        if(end){expectedPeriods.push(end);break;}
      }
    }
    if(sector && expectedPeriods.length<2) throw Error("Unable to retrieve comparable annual filings. Sector-specific comparisons need two years.");
    if(!expectedPeriods.length) throw Error("Unable to retrieve comparable recent 10-K or 20-F annual statements for this listing.");
    const response = await fetchSecJson<CompanyFacts>("https://data.sec.gov/api/xbrl/companyfacts/CIK"+padded+".json",SEC_DATA_HEADERS);
    if (!response) return null;
    data = response;
  }
  const facts = normalizeEdgar(data,padded,company,sector);
  const required=[sector?sectorMetrics[sector][0]:"revenue","netIncome"];
  if(expectedPeriods.length){
    const ends=[...new Set(facts.map(f=>f.period.endDate))].sort().reverse();
    if(expectedPeriods.length<2 || ends[0]!==expectedPeriods[0] || ends[1]!==expectedPeriods[1] || ends.length<2 || ends.slice(0,2).some(end=>
      !required.every(metric=>facts.some(f=>f.period.endDate===end && f.metric===metric))))
      throw Error("Unable to retrieve comparable income and earnings in one currency for the latest two annual periods.");
    // A switch between consolidated and parent earnings (or between
    // total and contract revenue) can manufacture a growth signal.
    for(const metric of required){
      const tags=ends.slice(0,2).map(end=>facts.find(f=>f.period.endDate===end && f.metric===metric)?.provenance?.tag);
      if(!tags[0] || tags[0]!==tags[1])
        throw Error("Unable to retrieve comparable "+metric+" definitions across the latest two annual filings.");
    }
  }
  if (!facts.length) return null;
  if (sicMeta) sicMetaByFacts.set(facts, sicMeta);
  return facts;
}
