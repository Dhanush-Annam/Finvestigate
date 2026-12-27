import type { Debate } from "../../../shared/types/index.js";
import { pointFor } from "../../../shared/assertions.js";
import type { Investigation } from "../../types/index.js";
import { checkModelOutput } from "../../domain/assertions.js";
import {
  buildDeterministicDebate,
  debateResponseToLegacyDebate,
  generateStructuredAIDebate,
  type DebateOptions,
} from "./debate-pipeline.js";
import { requestJSON, routedJSON, recordVerification, debateReady, freeOnly, type Provider } from "./provider.js";

export { buildDebateCatalogue, buildDeterministicDebate, generateStructuredAIDebate, DebateCoordinator } from "./debate-pipeline.js";
export type { BearDebateCandidate, DebateCandidate, DebateCatalogue, DebateModelCaller, DebateOptions } from "./debate-pipeline.js";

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
  request: Provider | ((system:string, input:string) => Promise<unknown>) | undefined = undefined,
) {
  const snapshot = structuredClone(report);
  const {company,runId,version} = snapshot;
  if (!runId || runId !== version?.runId)
    return {pass:false as const, code:"version", reason:"Open a saved report first."};

  const points = [...snapshot.facts,...snapshot.calculations]
    .filter(r => r.value !== null && (r.type === "CALCULATION" || r.availability === "reported"))
    .map(pointFor);
  try {
    const input = JSON.stringify({company,runId,points});
    if (typeof request !== "function") {
      const {data,stats,error} = request ? await requestJSON(request,instruction,input) : await routedJSON("brief",instruction,input);
      if (error) return {pass:false as const,code:error,reason:"No usable model response.",stats};
      const verified=checkModelOutput(snapshot,data);
      recordVerification(verified.pass);
      return {...verified,stats};
    }
    const output = await request(instruction,input);
    if (output != null) return checkModelOutput(snapshot,output);
  } catch {
    // Keep provider errors and credentials out of the response.
  }
  return {pass:false as const, code:"provider", reason:"The model returned no usable response."};
}

// Runs the real three-stage Bull -> Bear -> Judge structured pipeline when an
// immutable runId and eligible free-only model (or injected caller) are available.
// Falls back cleanly to deterministic comparison and NEVER labels partial/failed
// output as AI-verified.
export async function generateConstrainedAIDebate(
  investigation: Investigation,
  onStageChange?: (stage: "bull" | "bear" | "judge", message: string) => void,
  options?: DebateOptions,
): Promise<Debate> {
  if ((investigation.runId && investigation.runId === investigation.version?.runId) && (options?.caller || (freeOnly() && debateReady()))) {
    const structured = await generateStructuredAIDebate(investigation, { ...options, onStageChange });
    return debateResponseToLegacyDebate(structured);
  }
  const fallback = buildDeterministicDebate(investigation, {
    status: "fallback",
    label: "Deterministic Evidence Comparison (No AI Used)",
  });
  return debateResponseToLegacyDebate(fallback);
}
