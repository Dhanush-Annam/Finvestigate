import {financialSector} from "../shared/financial.js";
import type { Calculation, Fact, Finding } from "../shared/types/index.js";
import { displayCalculationValue, displayValue, labelFor, type InvestigationData } from "./types/index.js";
import { annualSeries } from "./series.js";

export const needsReview = (f: Finding) => f.status === "requires_investigation" && f.severity !== "LOW";
export const amount = (f: Fact) => displayValue(f.availability === "reported" ? f.value : null, f.unit);
export const result = (c: Calculation) => [labelFor(c.metric), c.period.label, displayCalculationValue(c)].join(" · ");
export const context = (f: Fact) => [
  f.statement, f.lineItem, f.accountingDefinition, f.period.endDate, f.source,
  f.provenance && "As of " + f.provenance.asOf,
].filter(Boolean).join(" · ");

export function comparison(data: InvestigationData) {
  const end = data.version?.periodEnd ?? data.facts.filter(f => f.period.kind === "annual").map(f => f.period.endDate).sort().at(-1);
  const calc = data.calculations.find(c => c.metric === "cash_conversion_ratio" && c.period.endDate === end);
  const input = (metric: string) => annualSeries(data.facts, metric).find(f =>
    f.period.endDate === end && calc?.inputFactIds.includes(f.factId));
  const cash = input("operatingCashFlow"), earnings = input("netIncome");
  if (!calc || !cash || !earnings || cash.unit !== earnings.unit || earnings.value <= 0 || calc.value === null)
    return { answer: "Cash conversion needs comparable operating cash flow and positive net income for the same year." };
  const gap = cash.value - earnings.value;
  const change = gap === 0 ? "matched net income" : "was " + displayValue(Math.abs(gap), cash.unit) + (gap > 0 ? " above" : " below") + " net income";
  return { calc, answer: "In " + cash.period.label + ", operating cash flow " + change + "." };
}

export function signalSummary(d: InvestigationData) {
  const sector=financialSector(d.facts);
  if(sector) return sector+" annual comparisons. Industrial cash-flow checks and forensic scores do not apply. Capital adequacy and solvency are not assessed.";
  if (!d.signalCoverage) return "Signal coverage was not recorded for this version.";
  const {evaluated,unavailable} = d.signalCoverage;
  return evaluated+" of "+(evaluated+unavailable.length)+" checks ran. "+
    (unavailable.length ? "Unavailable · "+unavailable.join(", ")+". " : "")+
    (d.findings.length ? "Review the cited calculations before drawing conclusions." :
      evaluated ? "No checks triggered. This does not rule out risk." : "No conclusions are available.");
}

export function reportSections(d: InvestigationData) {
  const v = d.version;
  return [
    { title: d.displayName + " (" + d.company + ")", rows: [
      [v?.source === "nse" || v?.source==="bse" ? d.facts[0].source : v?.source === "sec" ? "SEC filings" : "Filing snapshot", "Year ended " + (v?.periodEnd ?? "unknown"),
       "Source as of " + (v?.sourceAsOf ?? "unknown"), v?.currency, v?.standard].join(" · "),
      [v?.runId ?? d.runId, v?.savedAt, v?.sourceVersion, v?.formulaVersion].join(" · "),
      financialSector(d.facts)?signalSummary(d):comparison(d).answer,
    ] },
    { title: "Signals", rows: [signalSummary(d), ...d.findings.map(f => [
      needsReview(f) ? "Review" : "Observation", f.severity, f.signalName || f.category, f.claim,
      f.threshold, f.financialRationale, f.contradictoryEvidence, f.whatToInvestigateNext, ...f.calculationRefs,
    ].filter(Boolean).join(" · "))] },
    { title: "Screening coverage", rows: (d.screening ?? []).map(s =>
      [s.name, s.status.replaceAll("_"," "), s.calcId, ...s.reasons].filter(Boolean).join(" · ")) },
    { title: "Calculations", rows: d.calculations.map(c =>
      [result(c), c.formula, c.calcId, ...c.inputFactIds].join(" · ")) },
    { title: "Reported figures", rows: d.facts.map(f =>
      [labelFor(f.metric), f.period.label, amount(f), f.unit, f.availability === "reported" ? f.value : null,
       context(f), f.factId, f.sourceUrl].filter(x => x != null).join(" · ")) },
    { title: "Management guidance", rows: d.claimChecks.map(c =>
      [c.topic, c.date, c.quote, c.sourceUrl, c.evidenceStatus ?? "Unassessed", c.assessment,
       ...c.guidanceVsActual.map(g => [g.period,g.guidance,g.actual,g.actualSourceUrl].join(" · "))].join(" · ")) },
  ].map(s => ({...s, rows: s.rows.length ? s.rows : ["None recorded in this version."]}));
}

export function downloadReport(data: InvestigationData) {
  const md = reportSections(data).map(({title, rows}, i) =>
    (i ? "## " : "# ") + title + "\n\n" + rows.map(r => "- " + r).join("\n")).join("\n\n");
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([md], {type:"text/markdown"}));
  a.download = data.company + "-" + data.runId + ".md";
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
