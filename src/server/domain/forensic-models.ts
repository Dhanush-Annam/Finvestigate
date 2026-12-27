import type { Calculation, Fact, Period, ScreeningCoverage } from "../../shared/types/index.js";
import { annual, compatible, consecutive, follows, reported, type Reported } from "./annual-inputs.js";
import { REVIEWED_MODEL_ADAPTATIONS } from "./reviewed-overrides.js";

export type Sector = "listed-manufacturer" | "nonfinancial" | "financial" | "unknown";
const titles: Record<string, string> = {
  incomeContinuing: "income from continuing operations", grossProfit: "gross profit",
  incomeBeforeExtraordinary: "income before extraordinary items", currentAssets: "current assets",
  currentLiabilities: "current liabilities", longTermDebt: "noncurrent long-term debt",
  totalLongTermDebt: "long-term debt including current maturities", marketEquity: "market value of equity",
  retainedEarnings: "retained earnings", commonSharesIssued: "common shares issued",
  ppe: "net PP&E", noncurrentSecurities: "noncurrent securities", sga: "SG&A",
  closingPrice:"closing share price", sharesOutstanding:"shares outstanding", consolidatedEquity:"consolidated equity",
  pretaxIncome:"pretax income", interestExpense:"interest expense", ebit: "EBIT", operatingCashFlow: "operating cash flow", netIncome: "net income",
};

// Each model owns its evidence set. Missing inputs propagate through arithmetic
// as NaN internally and are converted to null before leaving the model.
class Inputs {
  private rows = new Map<string, Reported>();
  private issues = new Set<string>();
  readonly unsupported: boolean;

  constructor(private company: string, private facts: Fact[], private periods: Period[],
              sector: Sector, manufacturerOnly = false) {
    this.unsupported = !["listed-manufacturer", "nonfinancial"].includes(sector) ||
      (manufacturerOnly && sector !== "listed-manufacturer");
    if (this.unsupported) {
      this.issues.add(manufacturerOnly ? "requires a listed manufacturer" :
        sector === "financial" ? "financial institutions excluded" : "sector unconfirmed");
    } else if (!periods[0] || !annual(periods[0]) ||
               periods.slice(1).some((p, i) => !p || !periods[i] || !consecutive(periods[i], p))) {
      this.issues.add("incompatible fiscal periods");
    }
  }

  read = (metric: string, offset = 0, positive = false): number => {
    if (this.unsupported || this.issues.has("incompatible fiscal periods")) return NaN;
    const p = this.periods[offset];
    let row = p && reported(this.company, this.facts, metric, p);
    // The reviewed Apple statements show no discontinued or extraordinary items.
    // Cite the original net income row instead of inventing another reported fact.
    const appleFallback = REVIEWED_MODEL_ADAPTATIONS.appleNetIncomeFallback;
    if (p && this.company === appleFallback.company && appleFallback.metrics.includes(metric)
        && !this.facts.some(f => f.metric === metric && f.period.label === p.label)) {
      const income = reported(this.company, this.facts, appleFallback.fallbackMetric, p);
      if (income?.accessionNumber === appleFallback.accessionNumber &&
          appleFallback.periodEnds.includes(p.endDate)) row = income;
    }
    const title = titles[metric] ?? metric;
    const intelAltman = REVIEWED_MODEL_ADAPTATIONS.intelAltmanComponents;
    const invalidQuote = metric === "closingPrice" && (row?.provenance?.asOf !== intelAltman.closingPriceAsOf ||
      p.endDate !== intelAltman.periodEnd || this.company !== intelAltman.company || row.provenance.startDate);
    if (!row || invalidQuote || (metric === "marketEquity" && row.provenance?.startDate) || !row.source.trim() || !row.sourceUrl ||
        (this.periods[offset+1] && !follows(row, this.periods[offset+1]))) {
      this.issues.add(title + " (" + (p?.label ?? "missing year") + ")");
      return NaN;
    }
    if ([...this.rows.values()].some(other => !compatible(other, row))) {
      this.issues.add("incompatible units, reporting standards or periods");
      return NaN;
    }
    this.rows.set(row.factId, row);
    const signed = ["netIncome","incomeContinuing","incomeBeforeExtraordinary","operatingCashFlow",
      "retainedEarnings","ebit","grossProfit","pretaxIncome"].includes(metric);
    if ((positive && row.value <= 0) || (!signed && row.value < 0)) {
      this.issues.add("invalid " + title + " (" + p.label + ")");
      return NaN;
    }
    return row.value;
  };

  finish(value: number) {
    if (!Number.isFinite(value) && !this.issues.size) this.issues.add("undefined ratio or denominator");
    const status: ScreeningCoverage["status"] = this.unsupported ? "unsupported" :
      this.issues.size ? "insufficient_data" : "available";
    return {
      status, reasons: [...this.issues], inputFactIds: [...this.rows.keys()].sort(),
      score: status === "available" ? value : null,
    };
  }
}

const finite = (n: number) => Number.isFinite(n) ? n : null;
const divide = (a: number, b: number) => b > 0 && Number.isFinite(b) ? a / b : NaN;

export function computeBeneishMScore(company: string, facts: Fact[], current: Period, prior: Period,
                                      sector: Sector = "unknown") {
  const inputs = new Inputs(company, facts, [current, prior], sector);
  const get = inputs.read;
  const sales = (i: number) => get("revenue", i, true);
  const assets = (i: number) => get("assets", i, true);
  const quality = (i: number) => 1 - (get("currentAssets", i) + get("ppe", i) +
    get("noncurrentSecurities", i)) / assets(i);
  const depreciationRate = (i: number) => {
    const depreciation = get("depreciation", i);
    return divide(depreciation, depreciation + get("ppe", i));
  };
  const leverage = (i: number) => (get("currentLiabilities", i) + get("longTermDebt", i)) / assets(i);
  const dsri = divide(get("receivables") / sales(0), get("receivables", 1) / sales(1));
  const gmi = divide(get("grossProfit", 1, true) / sales(1), get("grossProfit", 0, true) / sales(0));
  const aqi = divide(quality(0), quality(1));
  const sgi = sales(0) / sales(1);
  const depi = divide(depreciationRate(1), depreciationRate(0));
  const sgai = divide(get("sga") / sales(0), get("sga", 1) / sales(1));
  const tata = (get("incomeContinuing") - get("operatingCashFlow")) / assets(0);
  const lvgi = divide(leverage(0), leverage(1));
  const result = inputs.finish(aqi < 0 || depi <= 0 ? NaN :
    -4.84 + .920*dsri + .528*gmi + .404*aqi + .892*sgi + .115*depi - .172*sgai + 4.679*tata - .327*lvgi);
  const threshold = -2.22;
  return {
    ...result, threshold, aboveThreshold: result.score === null ? null : result.score > threshold,
    variables: { dsri:finite(dsri), gmi:finite(gmi), aqi:finite(aqi), sgi:finite(sgi),
      depi:finite(depi), sgai:finite(sgai), tata:finite(tata), lvgi:finite(lvgi) },
  };
}

export function computeAltmanZScore(company: string, facts: Fact[], current: Period, sector: Sector = "unknown") {
  const inputs = new Inputs(company, facts, [current], sector, true);
  const get = inputs.read;
  const assets = get("assets", 0, true);
  const x1 = (get("currentAssets") - get("currentLiabilities")) / assets;
  const x2 = get("retainedEarnings") / assets;
  const intelAltman = REVIEWED_MODEL_ADAPTATIONS.intelAltmanComponents;
  const intel = company === intelAltman.company && current?.endDate === intelAltman.periodEnd;
  const earnings = intel ? get("pretaxIncome") + get("interestExpense") : get("ebit");
  const market = intel ? get("sharesOutstanding",0,true) * get("closingPrice",0,true) : get("marketEquity",0,true);
  const liabilities = intel ? assets - get("consolidatedEquity") : get("liabilities",0,true);
  const x3 = earnings / assets;
  const x4 = divide(market,liabilities);
  const x5 = get("revenue") / assets;
  return {
    ...inputs.finish(1.2*x1 + 1.4*x2 + 3.3*x3 + .6*x4 + x5),
    components: { x1:finite(x1), x2:finite(x2), x3:finite(x3), x4:finite(x4), x5:finite(x5) },
  };
}

export function computeSloanAccruals(company: string, facts: Fact[], current: Period, prior?: Period,
                                      sector: Sector = "unknown") {
  const inputs = new Inputs(company, facts, prior ? [current,prior] : [current], sector);
  const get = inputs.read;
  const accruals = get("netIncome") - get("operatingCashFlow");
  const averageAssets = (get("assets", 0, true) + get("assets", 1, true)) / 2;
  const {score:ratio, ...result} = inputs.finish(divide(accruals, averageAssets));
  return { ...result, ratio, accruals:finite(accruals), averageAssets:finite(averageAssets) };
}

function test(a: number, b = 0) {
  return Number.isFinite(a) && Number.isFinite(b) ? a > b : null;
}

export function computePiotroskiFScore(company: string, facts: Fact[], current: Period, prior: Period,
                                       sector: Sector = "unknown", opening?: Period) {
  const inputs = new Inputs(company, facts, opening ? [current,prior,opening] : [current,prior], sector);
  const get = inputs.read;
  const assets = (i: number) => get("assets", i, true);
  const roa = (i: number) => get("incomeBeforeExtraordinary", i) / assets(i+1);
  const leverage = (i: number) => divide(get("totalLongTermDebt", i), (assets(i) + assets(i+1)) / 2);
  const liquidity = (i: number) => get("currentAssets", i) / get("currentLiabilities", i, true);
  const margin = (i: number) => get("grossProfit", i) / get("revenue", i, true);
  const turnover = (i: number) => get("revenue", i, true) / assets(i+1);
  const cfo = get("operatingCashFlow") / assets(1);
  const issued = get("commonSharesIssued");
  const signals = {
    positiveRoa: test(roa(0)), positiveOcf: test(cfo), higherRoa: test(roa(0), roa(1)),
    cashFlowGreaterThanIncome: test(cfo, roa(0)), lowerLeverage: test(leverage(1), leverage(0)),
    higherCurrentRatio: test(liquidity(0), liquidity(1)),
    noIssuance: Number.isFinite(issued) ? issued === 0 : null,
    higherGrossMargin: test(margin(0), margin(1)), higherAssetTurnover: test(turnover(0), turnover(1)),
  };
  const values = Object.values(signals);
  return { ...inputs.finish(values.includes(null) ? NaN : values.filter(Boolean).length), signals, maxScore:9 };
}

export function runForensicSuite(company: string, facts: Fact[], periods: Period[], sector: Sector = "unknown") {
  const [current, prior, opening] = [...periods].sort((a,b) => b.endDate.localeCompare(a.endDate));
  const beneish = computeBeneishMScore(company, facts, current, prior, sector);
  const altman = computeAltmanZScore(company, facts, current, sector);
  const sloan = computeSloanAccruals(company, facts, current, prior, sector);
  const piotroski = computePiotroskiFScore(company, facts, current, prior, sector, opening);
  const calculations: Calculation[] = [];
  const screening: ScreeningCoverage[] = [];
  function add(name: string, metric: string, formula: string,
               result: Pick<typeof sloan, "status"|"reasons"|"inputFactIds">, value: number | null) {
    const {status, reasons, inputFactIds} = result;
    const calcId = ["CALC",company,metric,current?.label].join("-");
    screening.push({name,status,reasons,...(status === "available" ? {calcId} : {})});
    if (status !== "available" || value === null) return;
    calculations.push({
      type:"CALCULATION", company, period:current, calcId, metric, formula, inputFactIds,
      value, unit:metric === "sloan_accrual_ratio" ? "PERCENT" : "RATIO",
    });
  }
  add("Beneish M-score", "beneish_m_score",
    "-4.84 + .920 DSRI + .528 GMI + .404 AQI + .892 SGI + .115 DEPI - .172 SGAI + 4.679 TATA - .327 LVGI" +
      (company==="AAPL" ? ". Continuing income uses the reviewed annual net income line." : ""),
    beneish, beneish.score);
  add("Altman Z-score", "altman_z_score",
    "1.2 WC/assets + 1.4 retained earnings/assets + 3.3 EBIT/assets + 0.6 market equity/liabilities + sales/assets" +
      (company === "INTC" ? ". EBIT = pretax income + interest expense. Market equity = shares outstanding × Dec 26 close. Liabilities = assets − consolidated equity." : ""),
    altman, altman.score);
  add("Cash-flow accrual ratio", "sloan_accrual_ratio",
    "(Net income - operating cash flow) / average opening and closing assets", sloan, sloan.ratio);
  add("Piotroski F-score", "piotroski_f_score", "One point per criterion met. " +
    (company==="AAPL" ? "The reviewed statements show no extraordinary items, so both years use net income. " : "") +
    Object.entries(piotroski.signals).map(([key,value])=>key.replace(/[A-Z]/g,c=>" "+c.toLowerCase())+" "+(value ? "yes" : "no")).join(" · "), piotroski, piotroski.score);
  return {beneish, altman, sloan, piotroski, calculations, screening, findings:[]};
}

export type ForensicSuiteResult = ReturnType<typeof runForensicSuite>;
