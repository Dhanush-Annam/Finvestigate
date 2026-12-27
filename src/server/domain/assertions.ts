import { z } from "zod";
import { AssertionSchema, type Assertion, type CheckResult } from "../../shared/assertions.js";
import { displayCalculationValue, labelFor, displayValue } from "../../shared/utils/format.js";
import { annual, compatible, follows, reported } from "./annual-inputs.js";
import type { Investigation } from "../types/index.js";

const reject = (code: string, reason: string) => ({pass:false as const, code, reason});
type Point = Assertion["current"];

function checkPoint(report: Investigation, point: Point) {
  const rows = [...report.facts.filter(f => f.factId === point.refId),
    ...report.calculations.filter(c => c.calcId === point.refId)];
  if (rows.length !== 1) return reject("reference","The reference must identify one figure in this version.");
  const row = rows[0];
  if (row.company !== report.company || row.runId !== report.runId)
    return reject("ownership","Evidence belongs to another company or report version.");
  if (row.type !== point.type) return reject("type","Reported figures and calculations cannot be interchanged.");
  if (row.metric !== point.metric) return reject("metric","The cited figure measures " + labelFor(row.metric) + ".");
  if (!annual(row.period) || row.period.label !== point.period.label || row.period.kind !== point.period.kind ||
      row.period.endDate !== point.period.endDate) return reject("period","The fiscal period does not match the evidence.");
  if (row.unit !== point.unit) return reject("unit","The cited figure uses " + row.unit + ".");
  if (row.value === null || !Number.isFinite(row.value) || (row.type === "FACT" && row.availability !== "reported"))
    return reject("unavailable","A missing figure or nonnumeric transition cannot support a number.");
  if (row.value !== point.value) return reject("value","The exact value differs from the saved figure.");
  const inputs = row.type === "FACT" ? [row.factId] : row.inputFactIds;
  if (!inputs.length || new Set(inputs).size !== inputs.length)
    return reject("inputs","The calculation needs distinct reported inputs.");
  for (const id of inputs) {
    const fact = report.facts.find(f => f.factId === id);
    if (!fact || fact.runId !== report.runId || !fact.provenance || !fact.sourceUrl ||
        reported(report.company, report.facts, fact.metric, fact.period)?.factId !== id)
      return reject("inputs","A required input is missing, ambiguous or outside the report.");
  }
  return {pass:true as const, inputs};
}

// The model never supplies prose for publication. Only exact saved numbers
// are accepted. Rounding happens after validation, for display only.
export function checkAssertion(report: Investigation, candidate: unknown): CheckResult {
  const parsed = AssertionSchema.safeParse(candidate);
  if (!parsed.success) return reject("schema","Expected one structured assertion without extra fields or prose.");
  const {company,runId,current,comparison} = parsed.data;
  if (company !== report.company) return reject("company","The assertion names a different issuer.");
  if (runId !== report.runId || runId !== report.version?.runId)
    return reject("version","The assertion belongs to another report version.");
  const result = checkPoint(report,current);
  if (!result.pass) return result;
  const title = company + " " + labelFor(current.metric);
  const amount = (p: Point) => displayCalculationValue({...p,formula:""}) + " in " + p.period.label;
  if (!comparison) return {pass:true, statement:title + (["assets","liabilities","receivables"].includes(current.metric) ? " were " : " was ") + amount(current) + ".",
    references:[...new Set([current.refId,...result.inputs])]};
  const {prior,direction} = comparison;
  const before = checkPoint(report,prior);
  if (!before.pass) return before;
  const a = reported(company,report.facts,current.metric,current.period);
  const b = reported(company,report.facts,prior.metric,prior.period);
  if (current.type !== "FACT" || prior.type !== "FACT" || current.metric !== prior.metric ||
      !a || !b || a.unit !== b.unit || !compatible(a,b) || !follows(a,b.period))
    return reject("comparison","Compare the same reported measure in compatible consecutive fiscal years.");
  const actual = a.value === b.value ? "unchanged" : a.value > b.value ? "increased" : "decreased";
  if (direction !== actual) return reject("direction","The direction contradicts the reported values.");
  const statement = actual === "unchanged"
    ? title + " was unchanged at " + displayValue(a.value,a.unit) + " in " + b.period.label + " and " + a.period.label + "."
    : title + " " + actual + " from " + amount(prior) + " to " + amount(current) + ".";
  return {pass:true,statement,references:[b.factId,a.factId]};
}

const batch = z.object({claims:z.array(AssertionSchema).min(1).max(8)}).strict();
export function checkModelOutput(report: Investigation, output: unknown) {
  const parsed = batch.safeParse(output);
  if (!parsed.success) return reject("schema","Expected one to eight structured claims.");
  const claims = [];
  const seen = new Set<string>();
  for (const claim of parsed.data.claims) {
    const checked = checkAssertion(report,claim);
    if (!checked.pass) return checked;
    const key = JSON.stringify(checked.references);
    if (seen.has(key)) return reject("duplicate","A claim was repeated.");
    seen.add(key);
    claims.push(checked);
  }
  return {pass:true as const, runId:report.runId!, claims};
}
