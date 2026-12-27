import {selectedProvider,providerInfo} from "../src/server/infrastructure/llm/provider.js";
import { SqliteAdapter } from "../src/server/infrastructure/db/sqlite-adapter.js";
import { buildEvidencePack } from "../src/server/infrastructure/llm/evidence-pack.js";
import { runBullAgentWithDetails } from "../src/server/infrastructure/llm/bull-agent.js";
import { runBearAgentWithDetails } from "../src/server/infrastructure/llm/bear-agent.js";
import { runJudgeAgentWithDetails } from "../src/server/infrastructure/llm/judge-agent.js";


import type { EvidencePack, BullAgentOutput, BearAgentOutput, JudgeAgentOutput } from "../src/server/infrastructure/llm/types.js";
import { writeFileSync, mkdirSync, existsSync } from "fs";
import { resolve } from "path";

interface AgentBenchmarkMetric {
  model: string;
  ticker: string;
  agent: "bull" | "bear" | "judge";
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  latencyMs: number;
  success: boolean;
  schemaValid: boolean;
  modelGroundingPassed: boolean;
  ungroundedRefsCount: number;
  totalRefsGenerated: number;
  validRefsCount: number;
  crossCompanyRefsCount: number;
  referencesResolved: boolean;
  failureReason: string | null;
}

interface BenchmarkSummary {
  timestamp: string;
  modelsTested: string[];
  tickersTested: string[];
  metrics: AgentBenchmarkMetric[];
  aggregate: Record<string, {
    bullSuccessRate: string;
    bearSuccessRate: string;
    judgeSuccessRate: string;
    avgBullLatencyMs: number;
    avgBearLatencyMs: number;
    avgJudgeLatencyMs: number;
    totalPromptTokens: number;
    totalCandidatesTokens: number;
    totalTokens: number;
    groundedRefRate: string;
    referenceResolutionRate: string;
  }>;
}

const TICKERS = ["NVDA", "AAPL", "TSLA"];
const primary=selectedProvider();
if(!primary || !providerInfo(primary).eligible) throw Error("No eligible benchmark provider");
const MODELS = [providerInfo(primary).model];

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function benchmarkSingleAgent(
  model: string,
  ticker: string,
  agentType: "bull" | "bear" | "judge",
  evidencePack: EvidencePack,

  bullOutput?: BullAgentOutput,
  bearOutput?: BearAgentOutput
): Promise<{
  metric: AgentBenchmarkMetric;
  bullOut?: BullAgentOutput;
  bearOut?: BearAgentOutput;
  judgeOut?: JudgeAgentOutput;
}> {
  console.log(`[Benchmark] Running ${agentType.toUpperCase()} agent on ${ticker} with model "${model}"...`);

  // Enforce Rate Limiting (max 13 requests per minute = 4.6s per request)
  await sleep(4600);

  let res: any;
  if (agentType === "bull") {
    res = await runBullAgentWithDetails(evidencePack, model);
  } else if (agentType === "bear") {
    res = await runBearAgentWithDetails(evidencePack, bullOutput, model);
  } else {
    res = await runJudgeAgentWithDetails(evidencePack, bullOutput!, bearOutput!, model);
  }


  const metric: AgentBenchmarkMetric = {
    model,
    ticker,
    agent: agentType,
    inputTokens: res.stats.promptTokens || 0,
    outputTokens: res.stats.candidatesTokens || 0,
    totalTokens: res.stats.totalTokens || 0,
    latencyMs: res.stats.latencyMs,
    success: !!res.output,
    schemaValid: res.schemaValid,
    modelGroundingPassed: res.grounded,
    ungroundedRefsCount: res.ungroundedRefs.length,
    totalRefsGenerated: 0,
    validRefsCount: 0,
    crossCompanyRefsCount: 0,
    referencesResolved: false,
    failureReason: res.error || null,
  };

  if (!res.output) {
    return { metric };
  }

  // Legacy benchmark measures citation resolution only. It cannot verify prose.
  const refs: string[] = agentType === "judge"
    ? [...res.output.unresolvedQuestionEvidenceRefs,...res.output.evidenceRefs]
    : res.output.arguments.flatMap((a: BullAgentOutput["arguments"][number]) => a.evidenceRefs);
  const rows = refs.map(id => Object.hasOwn(evidencePack.evidenceRegistry,id)
    ? evidencePack.evidenceRegistry[id] : undefined);
  metric.totalRefsGenerated = refs.length;
  metric.validRefsCount = rows.filter(row => row?.company === ticker).length;
  metric.crossCompanyRefsCount = rows.filter(row => row && row.company !== ticker).length;
  metric.referencesResolved = refs.length > 0 && metric.validRefsCount === refs.length;
  return {
    metric,
    bullOut: agentType === "bull" ? res.output : undefined,
    bearOut: agentType === "bear" ? res.output : undefined,
    judgeOut: agentType === "judge" ? res.output : undefined,
  };
}

async function runFullBenchmark() {
  console.log("=== Finvestigate LLM BENCHMARK RUNNER ===");
  console.log(`Testing configured provider ${primary}\n`);

  const repo = new SqliteAdapter(':memory:');
  await repo.init();
  await repo.seedCuratedData();

  const allMetrics: AgentBenchmarkMetric[] = [];

  for (const ticker of TICKERS) {
    const inv = await repo.getInvestigation(ticker);
    if (!inv) {
      console.warn(`[Benchmark] Could not load investigation for ${ticker}. Skipping.`);
      continue;
    }

    const evidencePack = buildEvidencePack(inv);

    for (const model of MODELS) {
      console.log(`\n--- Benchmarking Model: ${model} | Ticker: ${ticker} ---`);

      // 1. Bull Agent
      const bullRes = await benchmarkSingleAgent(model, ticker, "bull", evidencePack);
      allMetrics.push(bullRes.metric);

      // Dummy bull output if model failed so bear agent can still be tested fairly
      const effectiveBull: BullAgentOutput = bullRes.bullOut || {
        arguments: [{ argumentId: "BULL-1", claim: "Growth momentum", reasoning: "Strong demand", counterpoints: [], evidenceRefs: [evidencePack.evidenceCatalog[0]?.id || "FACT"] }],
        summary: "Fallback bull case",
      };

      // 2. Bear Agent
      const bearRes = await benchmarkSingleAgent(model, ticker, "bear", evidencePack, effectiveBull);
      allMetrics.push(bearRes.metric);

      const effectiveBear: BearAgentOutput = bearRes.bearOut || {
        arguments: [{ argumentId: "BEAR-1", claim: "Valuation risk", reasoning: "High multiples", counterpoints: [], evidenceRefs: [evidencePack.evidenceCatalog[0]?.id || "FACT"] }],
        summary: "Fallback bear case",
      };

      // 3. Judge Agent
      const judgeRes = await benchmarkSingleAgent(model, ticker, "judge", evidencePack, effectiveBull, effectiveBear);
      allMetrics.push(judgeRes.metric);
    }
  }

  // Compute aggregate statistics per model
  const aggregate: BenchmarkSummary["aggregate"] = {};

  for (const model of MODELS) {
    const modelMetrics = allMetrics.filter((m) => m.model === model);
    const bullMetrics = modelMetrics.filter((m) => m.agent === "bull");
    const bearMetrics = modelMetrics.filter((m) => m.agent === "bear");
    const judgeMetrics = modelMetrics.filter((m) => m.agent === "judge");

    const avgLatency = (arr: AgentBenchmarkMetric[]) =>
      arr.length > 0 ? Math.round(arr.reduce((acc, m) => acc + m.latencyMs, 0) / arr.length) : 0;

    const calcSuccessRate = (arr: AgentBenchmarkMetric[]) =>
      arr.length > 0
        ? `${((arr.filter((m) => m.success).length / arr.length) * 100).toFixed(1)}%`
        : "0%";

    const totalPromptTokens = modelMetrics.reduce((acc, m) => acc + m.inputTokens, 0);
    const totalCandidatesTokens = modelMetrics.reduce((acc, m) => acc + m.outputTokens, 0);
    const totalTokens = modelMetrics.reduce((acc, m) => acc + m.totalTokens, 0);

    const totalRefs = modelMetrics.reduce((acc, m) => acc + m.totalRefsGenerated, 0);
    const totalValidRefs = modelMetrics.reduce((acc, m) => acc + m.validRefsCount, 0);
    const groundedRefRate = totalRefs > 0 ? `${((totalValidRefs / totalRefs) * 100).toFixed(1)}%` : "N/A";

    const totalVerifPassed = modelMetrics.filter((m) => m.referencesResolved).length;
    const referenceResolutionRate = modelMetrics.length > 0 ? `${((totalVerifPassed / modelMetrics.length) * 100).toFixed(1)}%` : "0%";

    aggregate[model] = {
      bullSuccessRate: calcSuccessRate(bullMetrics),
      bearSuccessRate: calcSuccessRate(bearMetrics),
      judgeSuccessRate: calcSuccessRate(judgeMetrics),
      avgBullLatencyMs: avgLatency(bullMetrics),
      avgBearLatencyMs: avgLatency(bearMetrics),
      avgJudgeLatencyMs: avgLatency(judgeMetrics),
      totalPromptTokens,
      totalCandidatesTokens,
      totalTokens,
      groundedRefRate,
      referenceResolutionRate,
    };
  }

  const summary: BenchmarkSummary = {
    timestamp: new Date().toISOString(),
    modelsTested: MODELS,
    tickersTested: TICKERS,
    metrics: allMetrics,
    aggregate,
  };

  const resultsDir = resolve(process.cwd(), "scratch");
  if (!existsSync(resultsDir)) {
    mkdirSync(resultsDir, { recursive: true });
  }

  const resultPath = resolve(resultsDir, "benchmark_results.json");
  writeFileSync(resultPath, JSON.stringify(summary, null, 2), "utf8");

  console.log("\n================ BENCHMARK COMPLETED ================");
  console.log(`Results saved to ${resultPath}\n`);
  console.dir(aggregate, { depth: null });
}

runFullBenchmark().catch((err) => {
  console.error("Benchmark failed with fatal error:", err);
  process.exit(1);
});
