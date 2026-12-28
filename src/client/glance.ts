import { compatible, follows, reported } from "../server/domain/annual-inputs.js";
import { financialSector } from "../shared/financial.js";
import type { Calculation, Fact } from "../shared/types/index.js";
import { displayValue, labelFor, type InvestigationData } from "./types/index.js";

export const reportSector = (d: InvestigationData) =>
  financialSector(d.facts) ?? (d.sectorClassification?.sector === "financial" ? "Financial institution" : undefined);

export function annualInputs(d: InvestigationData) {
  const annual = d.facts.filter(f => f.company === d.company && f.period.kind === "annual");
  const end = d.version?.periodEnd ?? annual.map(f => f.period.endDate).sort().at(-1);
  const period = annual.find(f => f.period.endDate === end)?.period;
  const run = d.version?.runId ?? d.runId;
  const belongs = (row: Fact | Calculation) => row.company === d.company &&
    (!run || !row.runId || row.runId === run) && (!d.runId || d.runId === run);

  function figure(metric: string, at = period) {
    if (!at) return;
    const f = reported(d.company, d.facts, metric, at);
    if (f && belongs(f) && (!d.version?.currency || f.unit === d.version.currency)) return f;
  }

  function pair(metric: string, left: string, right: string, unit: string,
                compute: (a: number, b: number) => number | undefined) {
    const rows = d.calculations.filter(c => c.metric === metric && belongs(c) &&
      c.period.kind === "annual" && c.period.endDate === end && c.period.label === period?.label);
    const c = rows[0];
    if (rows.length !== 1 || c.unit !== unit || !Number.isFinite(c.value) || c.inputFactIds.length !== 2) return;
    const a = figure(left);
    const prior = left === right;
    const b = figure(right, prior ? annual.find(f => f.factId === c.inputFactIds[1])?.period : period);
    if (!a || !b || !compatible(a,b) || (prior && !follows(a,b.period)) ||
        ![a,b].every(f => c.inputFactIds.includes(f.factId)) || c.value !== compute(a.value,b.value)) return;
    return c as Calculation & {value: number};
  }

  const cash = figure("operatingCashFlow");
  const income = figure("netIncome");
  const conversion = !reportSector(d) && cash && income && pair("cash_conversion_ratio",
    "operatingCashFlow", "netIncome", "RATIO", (a,b) => b > 0 ? a / b : undefined);
  const growth = (metric: string) => pair(metric + "_growth_yoy", metric, metric, "PERCENT",
    (a,b) => b > 0 && a >= 0 ? (a-b)/b : undefined);
  const freeCash = () => cash && pair("free_cash_flow", "operatingCashFlow", "capex", cash.unit,
    (a,b) => b >= 0 ? a-b : undefined);
  return { period, figure, cash, income, conversion, growth, freeCash };
}

export type InsightLabel = "Strength" | "Closer look" | "Context" | "Limit";
export type Insight = {
  label: InsightLabel;
  text: string;
  links: (Fact | Calculation)[];
};
export type InsightGroup = {
  label: InsightLabel;
  heading: string;
  items: Insight[];
};

const INSIGHT_GROUPS: { label: InsightLabel; heading: string }[] = [
  { label: "Strength", heading: "What looks strong" },
  { label: "Closer look", heading: "What needs a closer look" },
  { label: "Context", heading: "Context" },
  { label: "Limit", heading: "Evidence limit" },
];

/** Keep the brief in plain-language groups while hiding empty groups. */
export function groupInsights(items: Insight[]): InsightGroup[] {
  return INSIGHT_GROUPS
    .map(({ label, heading }) => ({ label, heading, items: items.filter((item) => item.label === label) }))
    .filter((group) => group.items.length > 0);
}

export function atAGlance(d: InvestigationData) {
  const {period, cash, income, conversion, growth, freeCash} = annualInputs(d);
  const sector = reportSector(d);
  const items: Insight[] = [];
  const estimated = d.facts.some(f => f.company === d.company && /estimated/i.test(f.source));
  const scope = estimated ? "Includes estimates" : d.version?.source === "example" ?
    "Curated snapshot" : "Saved figures";
  const heading = [period?.label, scope].filter(Boolean).join(" · ");
  const addChange = (metric: string) => {
    const change = growth(metric);
    if (!change?.value) return false;
    const rising = change.value > 0;
    const name = metric === "revenue" ? "Sales" : labelFor(metric);
    items.push({
      label: sector ? "Context" : rising ? "Strength" : "Closer look",
      text: name + (rising ? " rose" : " fell") + " compared with the previous year." +
        (metric === "revenue" ? " Sales alone can’t tell us how much cash came in." : ""),
      links: [change],
    });
    return true;
  };

  if (sector) {
    ["netIncome","netInterestIncome","interestEarned","earnedPremium","netPremium","bankIncome"].some(addChange);
    items.push({label: "Limit", text: sector + " reporting differs. These figures don’t tell us whether capital is sufficient to absorb losses.", links: []});
    return {heading, items};
  }

  const sales = growth("revenue");
  if (conversion && cash && income) {
    const ratio = conversion.value;
    const per = displayValue(1, cash.unit).replace(/\.00$/, "");
    const rounded = displayValue(ratio, cash.unit);
    const nearZero = ratio > 0 && rounded === displayValue(0, cash.unit);
    const nearOne = rounded === displayValue(1, cash.unit);
    const salesRose = nearOne && sales && sales.value > 0;
    const amount = nearZero ? "less than " + displayValue(.01, cash.unit) :
      nearOne ? (ratio < 1 ? "just under " : ratio > 1 ? "just over " : "") + per : "about " + rounded;
    items.push({
      label: salesRose || ratio > 1 ? "Strength" : nearOne ? "Context" : "Closer look",
      text: ratio < 0 ? "Day-to-day operations used cash even though the company reported a profit." :
        ratio === 0 ? "The company reported a profit but generated no net cash from operations." :
        (salesRose ? "Sales rose. " : "") + "Operations generated " + amount +
        " in cash for every " + per + " of reported profit.",
      links: salesRose ? [conversion, sales] : [conversion],
    });
  } else {
    items.push(income && income.value <= 0 ? {
      label: "Context", text: (income.value < 0 ? "The company reported a loss." : "The company broke even.") +
        " Cash conversion requires a positive profit.", links: [income],
    } : {label: "Limit", text: "This version lacks a comparable cash flow and profit calculation for the year.", links: []});
  }

  const profit = growth("netIncome"), operations = growth("operatingCashFlow");
  const remaining = freeCash();
  const owed = growth("receivables");
  const flagged = (a: Calculation, b: Calculation) => d.findings.some(f =>
    f.company === d.company && f.status === "requires_investigation" &&
    f.calculationRefs.includes(a.calcId) && f.calculationRefs.includes(b.calcId));
  if (profit && operations && profit.value > 0 && operations.value < 0) {
    items.push({label: "Closer look", text: "Profit rose from the prior year, but operations brought in less cash. Check when customers paid and when bills came due.", links: [profit, operations]});
  } else if (remaining && remaining.value < 0 && cash && cash.value >= 0) {
    items.push({label: "Closer look", text: "Spending on long-term assets exceeded cash from operations. Check how the company funded the difference.", links: [remaining]});
  } else if (owed && sales && owed.value > 0 && owed.value > sales.value && flagged(owed, sales)) {
    items.push({label: "Closer look", text: "Amounts owed by customers grew faster than sales. Check whether customers took longer to pay.", links: [owed, sales]});
  } else if (profit && operations && profit.value > operations.value && flagged(profit, operations)) {
    items.push({label: "Closer look", text: "Cash flow from operations lagged behind profit in the annual comparison. Check whether payment timing explains the gap.", links: [profit, operations]});
  } else if (remaining && remaining.value > 0 && conversion && conversion.value >= 1 && cash && remaining.value < cash.value) {
    items.push({label: "Context", text: displayValue(remaining.value, remaining.unit) +
      " remained after spending on long-term assets. Check how much of that spending will recur.", links: [remaining]});
  } else if (sales?.value && !items[0].links.includes(sales)) {
    addChange("revenue");
  } else if (remaining && remaining.value > 0) {
    items.push({label: "Strength", text: "Operations generated more cash than the company spent on long-term assets.", links: [remaining]});
  }
  return {heading, items};
}
