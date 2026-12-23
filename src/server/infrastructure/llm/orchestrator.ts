import type { Debate } from "../../../shared/types/index.js";
import { pointFor } from "../../../shared/assertions.js";
import type { Investigation } from "../../types/index.js";
import { checkModelOutput } from "../../domain/assertions.js";
import { generateLiveDebate } from "./live-debate.js";
import { requestJSON, selectedProvider, type Provider } from "./provider.js";

const samplePoint = (year:number, value:number) => ({
  refId:"EXAMPLE-REV-FY"+year,type:"FACT",metric:"revenue",
  period:{label:"FY"+year,endDate:year+"-12-31",kind:"annual"},unit:"USD",value,
});
export const comparisonExample = "Example of ONE comparison object (shape only, replace all sample data): " +
  JSON.stringify({company:"EXAMPLE",runId:"example",current:samplePoint(2024,100),
    comparison:{prior:samplePoint(2023,120),direction:"decreased"}}) +
  ". Keep current at the top level, prior and direction inside comparison. Only use the keys shown.";
export const instruction = [
  "Select up to eight useful financial statements from the supplied company report.",
  "Return JSON only, shaped as {claims:[{company,runId,current}]} with no prose.",
  "Copy current exactly from points, including all period fields and the unrounded number.",
  "For a year-over-year comparison add comparison:{prior,direction} to that claim.",
  "Use two consecutive FACT points of the same measure. Copy prior exactly.",
  "Direction must be increased, decreased or unchanged. Do not repeat claims.",
  "If evidence is insufficient return an empty claims array.",
  comparisonExample,
].join(" ");

// Optional and separate from report acquisition. An unavailable or rejected
// model response never becomes a successful deterministic result.
export async function generateVerifiedBrief(
  report: Investigation,
  request: Provider | ((system:string, input:string) => Promise<unknown>) | undefined = selectedProvider(),
) {
  const snapshot = structuredClone(report);
  const {company,runId,version} = snapshot;
  if (!runId || runId !== version?.runId)
    return {pass:false as const, code:"version", reason:"Open a saved report first."};
  if (!request)
    return {pass:false as const, code:"disabled", reason:"No model configured."};
  const points = [...snapshot.facts,...snapshot.calculations]
    .filter(r => r.value !== null && (r.type === "CALCULATION" || r.availability === "reported"))
    .map(pointFor);
  try {
    const input = JSON.stringify({company,runId,points});
    if (typeof request === "string") {
      const {data,stats,error} = await requestJSON(request,instruction,input);
      if (error) return {pass:false as const,code:error,reason:"No usable model response.",stats};
      return {...checkModelOutput(snapshot,data),stats};
    }
    const output = await request(instruction,input);
    if (output != null) return checkModelOutput(snapshot,output);
  } catch {
    // Keep provider errors and credentials out of the response.
  }
  return {pass:false as const, code:"provider", reason:"The model returned no usable response."};
}

// Legacy callers expect a Debate. Free-form arguments and verdicts cannot
// satisfy the assertion contract and must never receive an AI verification label.
export async function generateConstrainedAIDebate(
  investigation: Investigation,
  _onStageChange?: (stage: "bull" | "bear" | "judge", message: string) => void
): Promise<Debate> {
  const {company,displayName,calculations,findings,facts} = investigation;
  return {...generateLiveDebate(company,displayName,calculations,findings,facts),mode:"deterministic_fallback"};
}
