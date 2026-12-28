import {financialSector} from "../../shared/financial.js";
import { compatible, follows, reported, type Reported } from "./annual-inputs.js";
import { REVIEWED_MODEL_ADAPTATIONS } from "./reviewed-overrides.js";
import type { Calculation, Fact, Period } from "../../shared/types/index.js";

type Metric = "revenue" | "netIncome" | "operatingCashFlow" | "capex" | "receivables";

export type GrowthResult = {
  value: number | null;
  label: string;
  sign_flip: boolean;
};

export function computeGrowth(current: number | null, prior: number | null): GrowthResult {
  const undefinedGrowth = (label: string, sign_flip = false): GrowthResult =>
    ({ value: null, label, sign_flip });
  if (current === null || prior === null || !Number.isFinite(current) || !Number.isFinite(prior))
    return undefinedGrowth("unavailable");
  if (prior === 0) return undefinedGrowth("not meaningful (prior is 0)");
  if (prior < 0) {
    if (current === 0) return undefinedGrowth("reached break-even");
    if (current > 0) return undefinedGrowth("turned profitable", true);
    return undefinedGrowth(current === prior ? "loss unchanged" :
      current > prior ? "loss narrowed" : "loss widened");
  }
  if (current < 0) return undefinedGrowth("swung to loss", true);
  const value = (current - prior) / prior;
  if (!Number.isFinite(value)) return undefinedGrowth("unavailable");
  return { value, label: (value * 100).toFixed(1) + "%", sign_flip: false };
}

function numberFor(facts: Fact[], metric: Metric, period: Period): Fact | undefined {
  return facts.find((fact) => fact.metric === metric && fact.period.label === period.label && fact.value !== null);
}

function growthCalculation(
  id: string,
  company: string,
  metric: string,
  current: Reported,
  previous: Reported,
): Calculation {
  const growth = computeGrowth(current.value, previous.value);
  const diff = current.value - previous.value;
  const formattedDiff = new Intl.NumberFormat("en-US", {
    style: "currency", currency: current.unit, signDisplay: "exceptZero",
  }).format(diff);
  const changeLabel = previous.value === 0 ? "prior value is zero" :
    metric === "netIncome" ? growth.label :
    diff === 0 ? "unchanged" : diff > 0 ? "increased" : "decreased";

  return {
    calcId: id,
    company,
    metric: `${metric}_growth_yoy`,
    period: current.period,
    formula: growth.value === null
      ? `${growth.sign_flip ? "sign_flip" : "absolute_change"} (${changeLabel}): change ${formattedDiff}`
      : "(current_value - prior_value) / prior_value",
    inputFactIds: [current.factId, previous.factId],
    value: growth.value,
    unit: "PERCENT",
    type: "CALCULATION",
  };
}

export async function loadPeerFacts(_peerTickers: string[]): Promise<Map<string, Fact[]>> {
  // Legacy peer estimates have no filing-backed lineage.
  return new Map();
}

export function buildCoreCalculations(company: string, facts: Fact[], currentPeriod: Period, priorPeriod: Period): Calculation[] {
  const calculations: Calculation[] = [];
  const metrics = financialSector(facts) ? [...new Set(facts.map(f=>f.metric))] : ["revenue", "netIncome", "operatingCashFlow", "receivables"];
  const normalizedCompany = company.toUpperCase();

  for (const metric of metrics) {
    const current = reported(company, facts, metric, currentPeriod);
    const previous = reported(company, facts, metric, priorPeriod);
    if (current && previous && compatible(current, previous) && follows(current, priorPeriod)) {
      calculations.push(growthCalculation(`CALC-${normalizedCompany}-${metric}-growth-${current.period.label}`, company, metric, current, previous));
    }
  }

  if(financialSector(facts)){
    const ratios=[
      ["advancesToDeposits","advances","deposits"],
      ["interestCostShare","interestExpense","interestEarned"],
      ["underwritingShare","underwritingProfit","earnedPremium"],
      ["benefitsShare","benefitsPaid","netPremium"],
      ["claimsShare","policyBenefits","earnedPremium"],
      ["interestShare","netInterestIncome","noninterestIncome"]
    ];
    for(const [metric,left,right] of ratios){
      for(const period of [currentPeriod,priorPeriod]){
        const a=reported(company,facts,left,period),b=reported(company,facts,right,period);
        if(!a||!b||!compatible(a,b)) continue;
        const total=metric==="interestShare";
        const denominator=total?a.value+b.value:b.value;
        if(denominator<=0) continue;
        calculations.push({company,period,metric,calcId:"CALC-"+company+"-"+metric+"-"+period.label,
          value:a.value/denominator,unit:"PERCENT",type:"CALCULATION",inputFactIds:[a.factId,b.factId],
          formula:total?"Net interest income / (net interest income + noninterest income)":left+" / "+right});
      }
    }
    return calculations;
  }

  // TCS discloses two current trade balances. Keep the four source
  // amounts separate and compute growth on the sums, never on billed alone.
  const tcsSplit = REVIEWED_MODEL_ADAPTATIONS.tcsSplitReceivables;
  if(company===tcsSplit.company && !facts.some(f=>f.metric==="receivables")){
    const a=reported(company,facts,tcsSplit.components[0],currentPeriod);
    const b=reported(company,facts,tcsSplit.components[1],currentPeriod);
    const c=reported(company,facts,tcsSplit.components[0],priorPeriod);
    const d=reported(company,facts,tcsSplit.components[1],priorPeriod);
    if(a && b && c && d && follows(a,priorPeriod) &&
       [a,b,c,d].every(f=>f.unit==="INR" && f.value>=0 && compatible(a,f) && compatible(c,f))){
      calculations.push({
        calcId:"CALC-TCS-receivables-growth-"+currentPeriod.label,company,
        metric:"receivables_growth_yoy",period:currentPeriod,
        formula:"(Current billed + unbilled trade receivables) / (prior billed + unbilled trade receivables) − 1",
        inputFactIds:[a.factId,b.factId,c.factId,d.factId],
        value:computeGrowth(a.value+b.value,c.value+d.value).value,unit:"PERCENT",type:"CALCULATION"
      });
    }
  }

  const operatingCashFlow = reported(company, facts, "operatingCashFlow", currentPeriod);
  const netIncome = reported(company, facts, "netIncome", currentPeriod);
  const capex = reported(company, facts, "capex", currentPeriod);
  const currencyUnit = operatingCashFlow?.unit === "INR" ? "INR" : "USD";

  if (operatingCashFlow && capex && compatible(operatingCashFlow, capex) && capex.value >= 0) {
    calculations.push({
      calcId: `CALC-${normalizedCompany}-free-cash-flow-${currentPeriod.label}`,
      company,
      metric: "free_cash_flow",
      period: currentPeriod,
      formula: company === REVIEWED_MODEL_ADAPTATIONS.infosysCapexFormula.company
        ? REVIEWED_MODEL_ADAPTATIONS.infosysCapexFormula.formula
        : "operating_cash_flow - capex",
      inputFactIds: [operatingCashFlow.factId, capex.factId],
      value: operatingCashFlow.value - capex.value,
      unit: currencyUnit,
      type: "CALCULATION",
    });
  }

  if (operatingCashFlow && netIncome && compatible(operatingCashFlow, netIncome)) {
    const isNiPositive = netIncome.value > 0;
    const ratioVal = isNiPositive
      ? operatingCashFlow.value / netIncome.value
      : null;

    calculations.push({
      calcId: `CALC-${normalizedCompany}-cash-conversion-${currentPeriod.label}`,
      company,
      metric: "cash_conversion_ratio",
      period: currentPeriod,
      formula: isNiPositive
        ? "operating_cash_flow / net_income"
        : "operating_cash_flow / net_income (not meaningful when net income <= 0)",
      inputFactIds: [operatingCashFlow.factId, netIncome.factId],
      value: ratioVal,
      unit: "RATIO",
      type: "CALCULATION",
    });
  }

  if (operatingCashFlow && capex && compatible(operatingCashFlow, capex) && capex.value >= 0) {
    const isOcfPositive = operatingCashFlow.value > 0;
    const ratioVal = isOcfPositive
      ? capex.value / operatingCashFlow.value
      : null;

    calculations.push({
      calcId: `CALC-${normalizedCompany}-capex-to-ocf-${currentPeriod.label}`,
      company,
      metric: "capex_to_ocf_ratio",
      period: currentPeriod,
      formula: isOcfPositive
        ? "capex / operating_cash_flow"
        : "capex / operating_cash_flow (not meaningful when OCF <= 0)",
      inputFactIds: [capex.factId, operatingCashFlow.factId],
      value: ratioVal,
      unit: "RATIO",
      type: "CALCULATION",
    });
  }

  return calculations;
}

export function calculatePeerMedian(peerFactsMap: Map<string, Fact[]>, metric: Metric, period: Period): number | null {
  const values: number[] = [];
  
  for (const facts of peerFactsMap.values()) {
    const fact = numberFor(facts, metric, period);
    if (fact && fact.value !== null) {
      values.push(fact.value);
    }
  }
  
  if (values.length === 0) return null;
  
  values.sort((a, b) => a - b);
  const mid = Math.floor(values.length / 2);
  
  return values.length % 2 === 0 ? (values[mid - 1] + values[mid]) / 2 : values[mid];
}
