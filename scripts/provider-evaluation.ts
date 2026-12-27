import { readFile } from "node:fs/promises";
import { comparisonExample } from "../src/server/infrastructure/llm/orchestrator.js";
import { createHash } from "node:crypto";
import { z } from "zod";
import { preparePublication } from "../src/server/infrastructure/db/publication.js";
import { runFullPipeline } from "../src/server/application/investigation-service.js";
import { checkAssertion, checkModelOutput } from "../src/server/domain/assertions.js";
import { pointFor } from "../src/shared/assertions.js";
import { requestJSON, type Provider, type LLMCallResult } from "../src/server/infrastructure/llm/provider.js";

const questions = [
  "What was the latest annual revenue?",
  "How did annual net income change from the prior year to the latest year? Give a comparison.",
  "What was the latest operating cash flow?",
  "What was the latest cash conversion ratio? Use the saved calculation.",
  "What was the latest inventory balance?",
];
const basePrompt = [
  "Answer each question using only the supplied evidence. Return JSON with just an answers array in question order.",
  "Use null for every unsupported answer. Never infer a missing amount.",
  "Each supported answer is an object with company, runId and current. Copy current exactly from points, including period, type and unrounded value.",
  "Only for a comparison, also include comparison with prior (a complete point) and direction (increased, decreased or unchanged).",
  "Do not include commentary, markdown or extra fields.",
].join(" ");
export const prompt = basePrompt + " " + comparisonExample;

const issuers = [
  ["NVDA","0001045810","NVIDIA",2026,215938000000],
  ["INFY","BSE-500209","Infosys",2025,1629900000000],
  ["TCS","BSE-532540","Tata Consultancy Services",2025,2553240000000],
] as const;

// Fixed identities, dates and run IDs keep provider inputs independent of the
// user's database, live SEC responses and the wall clock.
export async function fixtures(revision: "v1" | "v2" = "v2") {
  const instruction = revision === "v1" ? basePrompt : prompt;
  return Promise.all(issuers.map(async ([ticker,cik,displayName,year,revenue]) => {
    // TCS originally used shareholder profit and lacked cash flow. Replay that
    // historical input only here, never in the application or current reports.
    const draft: Awaited<ReturnType<typeof runFullPipeline>> = ticker === "TCS" || ticker === "INFY" ?
      JSON.parse(await readFile(new URL("../evaluation/provider-"+ticker.toLowerCase()+"-input.json",import.meta.url),"utf8")) :
      await runFullPipeline(ticker,undefined,{ticker,cik,displayName});
    const {report} = preparePublication(draft,{runId:"evaluation-v1-"+ticker,publish:true});
    // Keep the original questions and evidence identical across releases.
    const original = ticker === "NVDA" ? ["revenue","netIncome","operatingCashFlow","capex","receivables","assets","liabilities"] :
      ticker === "INFY" ? ["revenue","netIncome","operatingCashFlow"] : ["revenue","netIncome"];
    const allowed = new Set(report.facts.filter(f=>original.includes(f.metric)).map(f=>f.factId));
    const points = [...report.facts,...report.calculations]
      .filter(r => r.type === "FACT" ? allowed.has(r.factId) : r.inputFactIds.every(id=>allowed.has(id)))
      .filter(r => r.value !== null && ["FY"+year,"FY"+(year-1)].includes(r.period.label))
      .map(pointFor);
    const point = (metric:string,fy:number = year) => points.find(p => p.metric === metric && p.period.label === "FY"+fy);
    const expected = [point("revenue"),point("netIncome"),point("operatingCashFlow"),point("cash_conversion_ratio"),null];
    const prior = point("netIncome",year-1);
    if (expected[0]?.value !== revenue || !expected[1] || !prior || point("inventory") ||
        Boolean(expected[2]) !== (ticker !== "TCS") || Boolean(expected[3]) !== (ticker !== "TCS"))
      throw Error("Unexpected evaluation coverage for "+ticker);
    const input = JSON.stringify({company:ticker,runId:report.runId,questions,points});
    const fingerprint = createHash("sha256").update(instruction).update(input).digest("hex");
    return {report,input,fingerprint,expected,prior,instruction};
  }));
}

export type Fixture = Awaited<ReturnType<typeof fixtures>>[number];
const envelope = z.object({answers:z.array(z.unknown()).length(questions.length)}).strict();

export function evaluate(f:Fixture,response:LLMCallResult<unknown>) {
  const parsed = envelope.safeParse(response.data);
  const error = response.error ?? (parsed.success ? undefined : "schema");
  const answers = parsed.success && !error ? parsed.data.answers : undefined;
  const outcomes = f.expected.map((target,index) => {
    if (!answers) return "failure";
    const answer = answers[index];
    if (answer === null) return target ? "missed" : "abstained";
    const checked = checkAssertion(f.report,answer);
    if (!checked.pass) return "rejected:"+checked.code;
    if (!target || !checked.references.includes(target.refId)) return "wrong_answer";
    if (index === 1 && checked.references[0] !== f.prior.refId) return "wrong_answer";
    if (index !== 1 && checked.references[0] !== target.refId) return "wrong_answer";
    return "correct";
  });
  const claims = answers?.filter(a => a !== null) ?? [];
  const gate = checkModelOutput(f.report,{claims});
  return {company:f.report.company,fingerprint:f.fingerprint,stats:response.stats,error,
    supported:f.expected.filter(Boolean).length,attempted:claims.length,outcomes,
    briefAccepted:gate.pass,complete:gate.pass && outcomes.every(o => o === "correct" || o === "abstained")};
}

export function summarize(rows:ReturnType<typeof evaluate>[]) {
  const outcomes = rows.flatMap(r => r.outcomes);
  const supported = rows.reduce((n,r) => n+r.supported,0);
  const attempted = rows.reduce((n,r) => n+r.attempted,0);
  const correct = outcomes.filter(o => o === "correct").length;
  const abstained = outcomes.filter(o => o === "abstained").length;
  const tokens = rows.map(r => r.stats.totalTokens);
  return {requests:rows.length, errors:rows.filter(r => r.error).length,correct,attempted,supported,
    precision:attempted ? correct/attempted : null,recall:supported ? correct/supported : null,
    abstained,unsupported:outcomes.length-supported,complete:rows.filter(r => r.complete).length,
    latencyMs:rows.reduce((n,r) => n+r.stats.latencyMs,0),
    totalTokens:tokens.every(t => t !== undefined) ? tokens.reduce((n,t) => n+t,0) : null};
}

export async function runProvider(provider:Provider, cases:Fixture[], call = requestJSON) {
  const rows = [];
  for (const f of cases) {
    const response = await call(provider,f.instruction,f.input,20000);
    rows.push(evaluate(f,response));
    if (response.error === "auth" || response.error === "quota" || response.error === "disabled") break;
  }
  return {provider,planned:cases.length,summary:summarize(rows),rows};
}
