import type { Fact, Period } from "../../shared/types/index.js";

export function annual(p: Period) {
  return p.kind === "annual" && /^FY\d{4}$/.test(p.label) &&
    /^\d{4}-\d{2}-\d{2}$/.test(p.endDate) && Number.isFinite(Date.parse(p.endDate)) &&
    new Date(p.endDate).toISOString().startsWith(p.endDate);
}

export function consecutive(current: Period, prior: Period) {
  const gap = (Date.parse(current.endDate) - Date.parse(prior.endDate)) / 86400000;
  return annual(current) && annual(prior) && gap >= 350 && gap <= 375 &&
    Number(current.label.slice(2)) - Number(prior.label.slice(2)) === 1;
}

export type Reported = Fact & { value: number; unit: "USD" | "INR" | "SHARES" | "USD_PER_SHARE" };

export function validUnit(metric: string, unit: string, currency?: string) {
  if (["commonSharesIssued","sharesOutstanding"].includes(metric)) return unit === "SHARES";
  if (metric === "closingPrice") return unit === "USD_PER_SHARE" && (!currency || currency === "USD");
  return ["USD","INR"].includes(unit) && (!currency || currency === unit);
}

export function reported(company: string, facts: Fact[], metric: string, period: Period): Reported | undefined {
  if (!annual(period)) return;
  const rows = facts.filter(f => f.company === company && f.metric === metric &&
    f.period.label === period.label && f.period.kind === "annual");
  const row = rows[0];
  if (rows.length !== 1 || !row.factId || row.period.endDate !== period.endDate ||
      row.availability !== "reported" || !Number.isFinite(row.value) ||
      !validUnit(metric,row.unit) || facts.filter(f => f.factId === row.factId).length !== 1) return;
  const meta = row.provenance;
  if (meta && (meta.scale <= 0 || meta.originalValue * meta.scale !== row.value)) return;
  if (meta?.startDate) {
    const duration = (Date.parse(period.endDate) - Date.parse(meta.startDate)) / 86400000;
    if (!(duration >= 350 && duration <= 375)) return;
  }
  return row as Reported;
}

export function compatible(a: Reported, b: Reported) {
  const price = a.metric === "closingPrice" ? a : b.metric === "closingPrice" ? b : null;
  const other = price === a ? b : a;
  return (price ? price.unit === "USD_PER_SHARE" && price.provenance?.taxonomy === "market" &&
    other.provenance?.taxonomy === "us-gaap" && ["USD","SHARES"].includes(other.unit) :
    (a.unit === b.unit || a.unit === "SHARES" || b.unit === "SHARES") && a.provenance?.taxonomy === b.provenance?.taxonomy) &&
    (!a.runId || !b.runId || a.runId === b.runId) &&
    (a.period.endDate !== b.period.endDate || !a.provenance?.startDate || !b.provenance?.startDate ||
      a.provenance.startDate === b.provenance.startDate);
}

export function follows(row: Reported, prior: Period) {
  return consecutive(row.period, prior) && (!row.provenance?.startDate ||
    Date.parse(row.provenance.startDate) === Date.parse(prior.endDate) + 86400000);
}
