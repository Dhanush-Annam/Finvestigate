import { createHash } from "node:crypto";
import type { Assertion } from "../../../shared/assertions.js";
import { pointFor } from "../../../shared/point.js";
import {
  StructuredBearOutputSchema,
  StructuredBullOutputSchema,
  StructuredJudgeOutputSchema,
  type ChallengeLabel,
  type DebateBalance,
  type DebateCallStats,
  type DebateFallbackReason,
  type DebateResponse,
  type DebateStageName,
  type DebateStageStatus,
  type JudgeEvidenceItem,
  type UnresolvedQuestionTopic,
  type VerifiedDebateArgument,
  type VerifiedEvidenceChip,
} from "../../../shared/debate.js";
import { financialSector } from "../../../shared/financial.js";
import { displayCalculationValue, labelFor } from "../../../shared/utils/format.js";
import { annual, compatible, follows, reported } from "../../domain/annual-inputs.js";
import { checkAssertion } from "../../domain/assertions.js";
import { calculateFundamentalScores } from "../../domain/fundamental-scorer.js";
import type { Calculation, Fact } from "../../../shared/types/index.js";
import type { Investigation } from "../../types/index.js";
import {
  debateReady,
  freeOnly,
  modelIdentity,
  matchesReportedModel,
  exactBearFailover,
  PROMPT_FRAMING_OVERHEAD_BYTES,
  recordVerification,
  routedJSON,
  type DispatchOptions,
  type LLMCallResult,
  type LLMCallStats,
  type Route,
} from "./provider.js";

export const SCOPE_NOTE =
  "Grounded in saved filing snapshot data. Not an independent audit, proof of fraud, or buy/sell investment advice.";

const MAX_CANDIDATES_PER_STAGE = 24;
const MAX_QUESTION_OPTIONS_PER_TOPIC = 4;
const MAX_MISSING_EVIDENCE_IN_PROMPT = 10;
const MAX_SIGNALS_IN_PROMPT = 8;

export const STAGE_MAX_PROMPT_BYTES: Record<DebateStageName, number> = {
  bull: 6_000,
  bear: 6_000,
  judge: 6_200,
};

export const MIN_BEAR_FALLBACK_REMAINING_MS = 3_000;
export const MIN_JUDGE_RESERVE_MS = 3_000;

export interface DebateStageBudget {
  maxPromptBytes: number;
  maxOutputTokens: number;
}

export type DebateModelCaller = (
  stage: DebateStageName,
  system: string,
  input: string,
  timeoutMs: number,
  authorStats?: LLMCallStats,
  routeOverride?: Route,
) => Promise<LLMCallResult<unknown>>;

export interface DebateOptions {
  /** Optional injected caller (e.g., clearly labelled mock providers in tests). */
  caller?: DebateModelCaller;
  /** Mark output as mock-verified when running offline tests with injected fake providers. */
  isMock?: boolean;
  /** Total time budget across all three stages (default 45000ms). */
  totalTimeoutMs?: number;
  /** Optional performance.now() deadline shared with durable admission. */
  deadline?: number;
  /** Callback for progress updates across stages. */
  onStageChange?: (stage: DebateStageName, message: string) => void;
  /** Optional strict single-route pinning for durable public free-tier mode (disables all fallbacks). */
  pinnedRoutes?: Record<DebateStageName, Route>;
  /** Optional single pinned backup route for Bear when primary Bear hits a transient error. */
  bearFallbackRoute?: Route;
  /** Optional bounded prompt/output budget for the Bear fallback route. */
  bearFallbackBudget?: DebateStageBudget;
  /** Optional hard output token cap per stage. */
  maxTokensCap?: number;
  /** Optional per-stage bounded prompt byte and output token limits. */
  stageBudgets?: Record<DebateStageName, DebateStageBudget>;
  /** Optional pre-fetch dispatch guard invoked immediately before every outbound LLM request. */
  dispatchGuard?: DispatchOptions["dispatchGuard"];
}

export function classifyTransientBearFallback(result: {
  error?: string;
  stats: Pick<LLMCallStats, "status" | "causeCode"> & { latencyMs?: number };
  data?: unknown;
}): DebateFallbackReason | null {
  const { status, causeCode } = result.stats;
  if (causeCode && ["pre_dispatch_error", "redirect_blocked", "tls_error", "abort"].includes(causeCode)) return null;
  if (result.error === "quota" && status === 429) return "quota_429";
  if (result.error === "http" && status !== undefined && Number.isInteger(status) && status >= 500 && status <= 599) return "upstream_5xx";
  if (status !== undefined && (status < 200 || status >= 300)) return null;
  if (result.error === "network" || result.error === "timeout") return result.error;
  return null;
}

function matchesPin(stats: LLMCallStats, route: Route) {
  return stats.provider === route.provider && stats.requestedModel === route.model &&
    matchesReportedModel(route.provider, route.model, stats.actualModel);
}

export const BULL_STRUCTURED_INSTRUCTION = [
  "Stage 1 (Bull). Select 1 to 4 opaque candidate IDs from bullCandidates that support the strongest favorable filing-backed case.",
  "Return JSON ONLY with exact keys: {\"stance\":\"supported\"|\"insufficient_evidence\",\"selectedIds\":[...]}. No prose, no advice, no raw numbers, no extra keys.",
  "Every entry in selectedIds must be an exact unique id copied from bullCandidates[].id. Do not invent IDs or repeat IDs.",
  "Review signals and missingEvidence before deciding; do not ignore contradictory or absent evidence.",
  "If bullCandidates is empty or no favorable selection is well supported, return {\"stance\":\"insufficient_evidence\",\"selectedIds\":[]}.",
].join(" ");

export const BEAR_STRUCTURED_INSTRUCTION = [
  "Stage 2 (Bear). Test and contrast the verified Bull selections by selecting 1 to 4 opaque candidate IDs from bearCandidates.",
  "Return JSON ONLY with exact keys: {\"stance\":\"supported\"|\"insufficient_evidence\",\"selectedIds\":[...],\"challengesBullIds\":[...]}. No prose, no advice, no raw numbers, no extra keys.",
  "Every entry in selectedIds must be an exact unique id copied from bearCandidates[].id.",
  "Every entry in challengesBullIds must be an exact unique id from bullSelected[].id AND appear inside challengesBullIds of at least one candidate you selected.",
  "Do not invent IDs, repeat IDs, or select unrelated challenges. Prefer {\"stance\":\"insufficient_evidence\",\"selectedIds\":[],\"challengesBullIds\":[]} over forcing a weak claim.",
].join(" ");

export const JUDGE_STRUCTURED_INSTRUCTION = [
  "Stage 3 (Judge). Weigh the verified Bull and Bear selections and pick the most relevant unresolved filing question from questionOptions.",
  "Return JSON ONLY with exact keys: {\"balance\":<allowedBalance>,\"evidenceQuality\":\"LOW\"|\"MEDIUM\"|\"HIGH\",\"weighedBullIds\":[...],\"weighedBearIds\":[...],\"unresolvedQuestionTopic\":<topic>,\"questionEvidenceIds\":[...]}. No prose, no advice, no fraud verdict, no extra keys.",
  "balance must be one of allowedBalances. weighedBullIds must be unique exact ids from bullCase.selected[].id; weighedBearIds must be unique exact ids from bearCase.selected[].id.",
  "unresolvedQuestionTopic must match one entry in questionOptions[].topic, and every id in questionEvidenceIds (1 to 4 unique ids) must come strictly from that exact topic's evidenceOptions[].id.",
  "Be coherent: bull_stronger requires non-empty weighedBullIds; bear_stronger requires non-empty weighedBearIds; equivalent requires non-empty weighedBullIds and weighedBearIds; prefer insufficient_evidence or equivalent over forcing a weak tilt.",
  "evidenceQuality is an interpretive assessment of available disclosures, never proof.",
].join(" ");

type DebateCallStatsInternal = LLMCallStats & {
  fallbackUsed?: boolean;
  fallbackReason?: DebateFallbackReason;
  primaryProvider?: string;
  primaryRequestedModel?: string;
  primaryStatus?: number;
  primaryError?: string;
  primaryCauseCode?: LLMCallStats["causeCode"];
};

function safeStats(stats?: DebateCallStatsInternal): DebateCallStats | undefined {
  if (!stats) return undefined;
  return {
    latencyMs: stats.latencyMs,
    ...(stats.role ? { role: stats.role } : {}),
    ...(stats.attempts !== undefined ? { attempts: stats.attempts } : {}),
    ...(stats.totalLatencyMs !== undefined ? { totalLatencyMs: stats.totalLatencyMs } : {}),
    ...(stats.promptTokens !== undefined ? { promptTokens: stats.promptTokens } : {}),
    ...(stats.candidatesTokens !== undefined ? { candidatesTokens: stats.candidatesTokens } : {}),
    ...(stats.totalTokens !== undefined ? { totalTokens: stats.totalTokens } : {}),
    ...(stats.provider ? { provider: stats.provider } : {}),
    ...(stats.requestedModel ? { requestedModel: stats.requestedModel } : {}),
    ...(stats.actualModel ? { actualModel: stats.actualModel } : {}),
    ...(stats.status !== undefined ? { status: stats.status } : {}),
    ...(stats.causeCode ? { causeCode: stats.causeCode } : {}),
    ...(stats.fallbackUsed !== undefined ? { fallbackUsed: stats.fallbackUsed } : {}),
    ...(stats.fallbackReason ? { fallbackReason: stats.fallbackReason } : {}),
    ...(stats.primaryProvider ? { primaryProvider: stats.primaryProvider } : {}),
    ...(stats.primaryRequestedModel ? { primaryRequestedModel: stats.primaryRequestedModel } : {}),
    ...(stats.primaryStatus !== undefined ? { primaryStatus: stats.primaryStatus } : {}),
    ...(stats.primaryError ? { primaryError: stats.primaryError } : {}),
    ...(stats.primaryCauseCode ? { primaryCauseCode: stats.primaryCauseCode } : {}),
  };
}

function safeProviderReason(code?: string): string {
  switch (code) {
    case "free_only_required":
      return "AI debate failed closed because LLM_FREE_ONLY is disabled. Paid routes are blocked.";
    case "disabled":
      return "No eligible free-only routes are configured for Bull, Bear, and Judge on this server.";
    case "timeout":
      return "The configured model timed out before completing this stage.";
    case "quota":
      return "Model quota or rate limit reached. Try again later.";
    case "auth":
      return "Provider authentication failed on the server.";
    case "invalid_json":
      return "The model did not return valid structured JSON.";
    case "truncated":
      return "The model response was truncated before completion.";
    case "internal":
      return "An internal pre-dispatch error prevented calling the model provider.";
    case "http":
    case "network":
      return "The model provider was unreachable.";
    default:
      return "The model returned no usable structured response.";
  }
}

export function collectMissingEvidence(report: Investigation): string[] {
  const missing: string[] = [];
  const sector = financialSector(report.facts);
  if (sector) {
    missing.push(`${sector} sector: industrial cash-flow anomaly checks and forensic scores are intentionally excluded.`);
  }
  if (report.signalCoverage?.unavailable?.length) {
    for (const item of report.signalCoverage.unavailable) {
      missing.push(`Signal check unavailable: ${item}.`);
    }
  }
  if (report.screening?.length) {
    for (const screen of report.screening) {
      if (screen.status !== "available") {
        const detail = screen.reasons[0] ? ` (${screen.reasons[0]})` : "";
        missing.push(`${screen.name}: ${screen.status.replaceAll("_", " ")}${detail}.`);
      }
    }
  }
  const hasFact = (metric: string) =>
    report.facts.some((f) => f.metric === metric && f.availability === "reported" && f.value !== null);
  if (!sector) {
    for (const core of ["revenue", "netIncome", "operatingCashFlow", "capex", "receivables"]) {
      if (!hasFact(core)) {
        missing.push(`Reported annual ${labelFor(core).toLowerCase()} is missing from this version.`);
      }
    }
  }
  const annualPeriods = new Set(
    report.facts.filter((f) => f.period.kind === "annual" && f.availability === "reported").map((f) => f.period.label)
  );
  if (annualPeriods.size < 2) {
    missing.push("Fewer than two reported annual periods are available for year-over-year comparison.");
  }
  return [...new Set(missing)];
}

function buildChip(
  report: Investigation,
  refId: string,
  role?: "primary" | "input",
): VerifiedEvidenceChip | null {
  const fact = report.facts.find((f) => f.factId === refId);
  if (fact) {
    return {
      metric: fact.metric,
      label: labelFor(fact.metric),
      value: displayCalculationValue({ metric: fact.metric, value: fact.value, unit: fact.unit, formula: "" }),
      period: fact.period.label,
      reference: fact.factId,
      refType: "FACT",
      ...(role ? { role } : {}),
    };
  }
  const calc = report.calculations.find((c) => c.calcId === refId);
  if (calc) {
    return {
      metric: calc.metric,
      label: labelFor(calc.metric),
      value: displayCalculationValue(calc),
      period: calc.period.label,
      reference: calc.calcId,
      refType: "CALCULATION",
      ...(role ? { role } : {}),
    };
  }
  return null;
}

function buildJudgeEvidenceItem(report: Investigation, refId: string): JudgeEvidenceItem | null {
  const chip = buildChip(report, refId, "primary");
  if (!chip) return null;
  return { ref: chip.reference, label: chip.label, period: chip.period, value: chip.value };
}

function caveatForBull(metric: string): string {
  if (metric.includes("revenue")) return "Revenue expansion alone does not guarantee margin or cash-flow sustainability.";
  if (metric.includes("free_cash_flow")) return "Free cash flow depends on ongoing capital spending and working capital timing.";
  if (metric.includes("operatingCashFlow")) return "Cash-flow strength warrants comparison against net income and receivables over multiple periods.";
  if (metric.includes("netIncome")) return "Accounting earnings should be weighed against operating cash conversion and one-time items.";
  if (metric.includes("cash_conversion")) return "Single-year cash conversion can be affected by deferred revenue or payment timing.";
  if (metric.includes("piotroski")) return "Piotroski counts binary annual accounting tests met, not valuation or future returns.";
  if (metric.includes("liabilities")) return "Lower reported liabilities do not capture off-balance-sheet commitments or lease obligations.";
  return "Single-period reported figures do not guarantee future performance or rule out undisclosed risks.";
}

function caveatForBear(metric: string): string {
  if (metric.includes("receivables")) return "Higher receivables may reflect sales seasonality or extended customer terms rather than collectibility issues.";
  if (metric.includes("operatingCashFlow") || metric.includes("cash_conversion") || metric.includes("sloan")) {
    return "Short-term divergence between earnings and cash flow can reverse in subsequent periods.";
  }
  if (metric.includes("capex") || metric.includes("free_cash_flow")) {
    return "Elevated capital spending may reflect deliberate capacity investment rather than structural strain.";
  }
  if (metric.includes("liabilities")) return "Liability growth may support productive assets or refinancing timing; check footnote maturities.";
  if (metric.includes("beneish") || metric.includes("altman")) {
    return "Statistical screening scores highlight areas to inspect in filings; they do not establish misstatement or distress.";
  }
  return "Annual headline movements require footnote review before concluding there is an enduring risk.";
}

const INDUSTRIAL_ONLY_METRICS = new Set([
  "operatingCashFlow",
  "operatingCashFlow_growth_yoy",
  "capex",
  "receivables",
  "receivables_growth_yoy",
  "billedReceivables",
  "unbilledReceivables",
  "receivablesAndOther",
  "free_cash_flow",
  "cash_conversion_ratio",
  "capex_to_ocf_ratio",
  "sloan_accrual_ratio",
  "beneish_m_score",
  "altman_z_score",
  "piotroski_f_score",
]);

const BULL_ALLOWED_INCREASE_METRICS = new Set([
  "revenue",
  "netIncome",
  "operatingCashFlow",
  "grossProfit",
  "ebit",
  "stockholdersEquity",
  "consolidatedEquity",
  "retainedEarnings",
  // Sector-specific unambiguous income metrics
  "netInterestIncome",
  "earnedPremium",
  "netPremium",
  "underwritingProfit",
]);

const BULL_ALLOWED_DECREASE_METRICS = new Set([
  "liabilities",
  "currentLiabilities",
  "noncurrentLiabilities",
  "longTermDebt",
  "totalLongTermDebt",
]);

const BULL_ALLOWED_STANDALONE_FACTS = new Set([
  "netIncome",
  "operatingCashFlow",
  "ebit",
  "grossProfit",
  "underwritingProfit",
]);

const BEAR_ALLOWED_DECREASE_METRICS = new Set([
  "revenue",
  "netIncome",
  "operatingCashFlow",
  "grossProfit",
  "ebit",
  "stockholdersEquity",
  "consolidatedEquity",
  "retainedEarnings",
  "netInterestIncome",
  "earnedPremium",
  "netPremium",
  "underwritingProfit",
]);

const BEAR_ALLOWED_STANDALONE_NEGATIVE_FACTS = new Set([
  "netIncome",
  "operatingCashFlow",
  "ebit",
  "grossProfit",
  "underwritingProfit",
]);

const LIABILITY_METRICS = new Set([
  "liabilities",
  "currentLiabilities",
  "noncurrentLiabilities",
]);

const DEBT_METRICS = new Set([
  "longTermDebt",
  "totalLongTermDebt",
]);

const RECEIVABLES_METRICS = new Set([
  "receivables",
  "billedReceivables",
  "unbilledReceivables",
  "receivablesAndOther",
]);

const CONTRAST_MAP: Record<string, Set<string>> = {
  revenue: new Set([
    "receivables",
    "billedReceivables",
    "unbilledReceivables",
    "receivablesAndOther",
    "receivables_growth_yoy",
    "operatingCashFlow",
    "operatingCashFlow_growth_yoy",
    "cash_conversion_ratio",
    "netIncome",
    "netIncome_growth_yoy",
    "revenue_growth_yoy",
    "beneish_m_score",
    "sloan_accrual_ratio",
  ]),
  revenue_growth_yoy: new Set([
    "receivables",
    "billedReceivables",
    "unbilledReceivables",
    "receivablesAndOther",
    "receivables_growth_yoy",
    "operatingCashFlow",
    "operatingCashFlow_growth_yoy",
    "cash_conversion_ratio",
    "netIncome",
    "netIncome_growth_yoy",
    "beneish_m_score",
    "sloan_accrual_ratio",
  ]),
  netIncome: new Set([
    "operatingCashFlow",
    "operatingCashFlow_growth_yoy",
    "cash_conversion_ratio",
    "sloan_accrual_ratio",
    "receivables",
    "receivables_growth_yoy",
    "beneish_m_score",
    "free_cash_flow",
    "altman_z_score",
    "piotroski_f_score",
  ]),
  netIncome_growth_yoy: new Set([
    "operatingCashFlow",
    "operatingCashFlow_growth_yoy",
    "cash_conversion_ratio",
    "sloan_accrual_ratio",
    "receivables",
    "receivables_growth_yoy",
    "beneish_m_score",
    "free_cash_flow",
    "piotroski_f_score",
  ]),
  operatingCashFlow: new Set([
    "capex",
    "capex_to_ocf_ratio",
    "free_cash_flow",
    "receivables_growth_yoy",
    "cash_conversion_ratio",
    "liabilities",
    "currentLiabilities",
    "noncurrentLiabilities",
    "longTermDebt",
    "totalLongTermDebt",
    "operatingCashFlow_growth_yoy",
  ]),
  operatingCashFlow_growth_yoy: new Set([
    "capex",
    "capex_to_ocf_ratio",
    "free_cash_flow",
    "receivables_growth_yoy",
    "cash_conversion_ratio",
    "revenue_growth_yoy",
    "netIncome_growth_yoy",
  ]),
  free_cash_flow: new Set([
    "capex",
    "capex_to_ocf_ratio",
    "liabilities",
    "currentLiabilities",
    "noncurrentLiabilities",
    "longTermDebt",
    "totalLongTermDebt",
    "revenue_growth_yoy",
    "netIncome_growth_yoy",
    "operatingCashFlow_growth_yoy",
    "altman_z_score",
  ]),
  cash_conversion_ratio: new Set([
    "operatingCashFlow_growth_yoy",
    "receivables_growth_yoy",
    "sloan_accrual_ratio",
    "capex_to_ocf_ratio",
    "free_cash_flow",
    "netIncome_growth_yoy",
  ]),
  capex_to_ocf_ratio: new Set([
    "free_cash_flow",
    "operatingCashFlow_growth_yoy",
    "revenue_growth_yoy",
    "capex",
  ]),
  sloan_accrual_ratio: new Set([
    "cash_conversion_ratio",
    "operatingCashFlow_growth_yoy",
    "receivables_growth_yoy",
    "free_cash_flow",
    "beneish_m_score",
  ]),
  beneish_m_score: new Set([
    "receivables_growth_yoy",
    "cash_conversion_ratio",
    "sloan_accrual_ratio",
    "operatingCashFlow_growth_yoy",
    "revenue_growth_yoy",
  ]),
  altman_z_score: new Set([
    "liabilities",
    "currentLiabilities",
    "noncurrentLiabilities",
    "longTermDebt",
    "totalLongTermDebt",
    "free_cash_flow",
    "netIncome_growth_yoy",
    "operatingCashFlow_growth_yoy",
  ]),
  piotroski_f_score: new Set([
    "revenue_growth_yoy",
    "netIncome_growth_yoy",
    "operatingCashFlow_growth_yoy",
    "free_cash_flow",
    "cash_conversion_ratio",
    "capex_to_ocf_ratio",
    "sloan_accrual_ratio",
    "beneish_m_score",
    "altman_z_score",
  ]),
  grossProfit: new Set(["revenue_growth_yoy", "netIncome_growth_yoy", "operatingCashFlow_growth_yoy", "sga"]),
  ebit: new Set(["operatingCashFlow_growth_yoy", "free_cash_flow", "interestExpense", "altman_z_score"]),
  liabilities: new Set(["operatingCashFlow_growth_yoy", "free_cash_flow", "altman_z_score", "longTermDebt", "totalLongTermDebt"]),
  currentLiabilities: new Set(["operatingCashFlow_growth_yoy", "free_cash_flow", "altman_z_score"]),
  noncurrentLiabilities: new Set(["operatingCashFlow_growth_yoy", "free_cash_flow", "altman_z_score", "longTermDebt", "totalLongTermDebt"]),
  longTermDebt: new Set(["operatingCashFlow_growth_yoy", "free_cash_flow", "altman_z_score", "interestExpense"]),
  totalLongTermDebt: new Set(["operatingCashFlow_growth_yoy", "free_cash_flow", "altman_z_score", "interestExpense"]),
  stockholdersEquity: new Set(["liabilities", "longTermDebt", "totalLongTermDebt", "netIncome_growth_yoy", "altman_z_score"]),
  consolidatedEquity: new Set(["liabilities", "longTermDebt", "totalLongTermDebt", "netIncome_growth_yoy", "altman_z_score"]),
  retainedEarnings: new Set(["netIncome_growth_yoy", "free_cash_flow", "altman_z_score"]),
  netInterestIncome: new Set(["netIncome", "netIncome_growth_yoy", "interestExpense"]),
  earnedPremium: new Set(["policyBenefits", "benefitsPaid", "underwritingProfit", "netIncome_growth_yoy"]),
  netPremium: new Set(["policyBenefits", "benefitsPaid", "underwritingProfit", "netIncome_growth_yoy"]),
  underwritingProfit: new Set(["policyBenefits", "benefitsPaid", "netIncome_growth_yoy"]),
};

const TOPIC_METRIC_MAP: Record<Exclude<UnresolvedQuestionTopic, "signal_divergence" | "missing_disclosures">, Set<string>> = {
  cash_earnings_gap: new Set([
    "operatingCashFlow",
    "operatingCashFlow_growth_yoy",
    "netIncome",
    "netIncome_growth_yoy",
    "cash_conversion_ratio",
    "sloan_accrual_ratio",
    "free_cash_flow",
  ]),
  receivables_collection: new Set([
    "receivables",
    "billedReceivables",
    "unbilledReceivables",
    "receivablesAndOther",
    "receivables_growth_yoy",
    "revenue",
    "revenue_growth_yoy",
    "beneish_m_score",
  ]),
  margin_sustainability: new Set([
    "revenue",
    "revenue_growth_yoy",
    "netIncome",
    "netIncome_growth_yoy",
    "grossProfit",
    "ebit",
    "sga",
    "netInterestIncome",
    "underwritingProfit",
    "earnedPremium",
    "netPremium",
  ]),
  capex_intensity: new Set([
    "capex",
    "capex_to_ocf_ratio",
    "free_cash_flow",
    "operatingCashFlow",
    "operatingCashFlow_growth_yoy",
    "ppe",
  ]),
  revenue_durability: new Set([
    "revenue",
    "revenue_growth_yoy",
    "receivables_growth_yoy",
    "operatingCashFlow_growth_yoy",
    "netInterestIncome",
    "earnedPremium",
    "netPremium",
    "bankIncome",
  ]),
  balance_sheet_leverage: new Set([
    "liabilities",
    "currentLiabilities",
    "noncurrentLiabilities",
    "longTermDebt",
    "totalLongTermDebt",
    "assets",
    "currentAssets",
    "stockholdersEquity",
    "consolidatedEquity",
    "interestExpense",
    "altman_z_score",
    "deposits",
    "advances",
  ]),
};

function latestAnnualEndDate(report: Investigation): string | null {
  const dates = report.facts
    .filter((f) => f.period.kind === "annual" && f.availability === "reported" && f.value !== null)
    .map((f) => f.period.endDate)
    .sort();
  return dates.at(-1) ?? report.version?.periodEnd ?? null;
}

function isLatestAnnual(report: Investigation, endDate: string): boolean {
  const latest = latestAnnualEndDate(report);
  return latest === null || endDate === latest;
}

function isMetricAllowedForSector(report: Investigation, metric: string): boolean {
  const sector = financialSector(report.facts);
  if (sector && INDUSTRIAL_ONLY_METRICS.has(metric)) return false;
  return true;
}

function numericCalcValue(report: Investigation, metric: string): number | null {
  const latest = latestAnnualEndDate(report);
  const c = report.calculations.find(
    (row) => row.metric === metric && row.value !== null && (!latest || row.period.endDate === latest),
  );
  return c && c.value !== null && Number.isFinite(c.value) ? c.value : null;
}

function latestFactValue(report: Investigation, metric: string, endDate?: string | null): number | null {
  const target = endDate ?? latestAnnualEndDate(report);
  const f = report.facts.find(
    (row) =>
      row.metric === metric &&
      row.period.kind === "annual" &&
      row.availability === "reported" &&
      row.value !== null &&
      (!target || row.period.endDate === target),
  );
  return f && f.value !== null && Number.isFinite(f.value) ? f.value : null;
}

function isMetricRelatedContrast(bullMetric: string, bearMetric: string): boolean {
  const allowed = CONTRAST_MAP[bullMetric];
  return Boolean(allowed && allowed.has(bearMetric));
}

function hasReceivablesRiskBasis(report: Investigation, forContrast: boolean): boolean {
  if (report.findings.some((f) => f.calculationRefs.some((id) => report.calculations.some((c) => c.calcId === id && c.metric === "receivables_growth_yoy")))) {
    return true;
  }
  const arGrowth = numericCalcValue(report, "receivables_growth_yoy");
  const revGrowth = numericCalcValue(report, "revenue_growth_yoy");
  if (arGrowth === null || revGrowth === null) return false;
  return forContrast ? arGrowth > revGrowth + 0.05 : arGrowth > revGrowth + 0.10;
}

function hasCapexRiskBasis(report: Investigation, forContrast: boolean): boolean {
  if (report.findings.some((f) => f.calculationRefs.some((id) => report.calculations.some((c) => c.calcId === id && (c.metric === "capex_to_ocf_ratio" || c.metric === "free_cash_flow"))))) {
    return true;
  }
  const fcf = numericCalcValue(report, "free_cash_flow");
  if (fcf !== null && fcf < 0) return true;
  const capexOcf = numericCalcValue(report, "capex_to_ocf_ratio");
  if (capexOcf === null) return false;
  return forContrast ? capexOcf >= 0.50 : capexOcf > 0.80;
}

function hasLiabilityRiskBasis(report: Investigation, claim: Assertion): boolean {
  const altman = numericCalcValue(report, "altman_z_score");
  if (altman !== null && altman <= 2.99) return true;
  if (!claim.comparison) return false;
  const { current, comparison } = claim;
  const { prior } = comparison;
  if (LIABILITY_METRICS.has(current.metric)) {
    const currAssets = latestFactValue(report, "assets", current.period.endDate);
    const priorAssets = latestFactValue(report, "assets", prior.period.endDate);
    if (currAssets !== null && currAssets > 0 && priorAssets !== null && priorAssets > 0) {
      return current.value / currAssets > prior.value / priorAssets;
    }
    return false;
  }
  if (DEBT_METRICS.has(current.metric)) {
    if (prior.value <= 0) return false;
    const growth = (current.value - prior.value) / prior.value;
    const fcf = numericCalcValue(report, "free_cash_flow");
    const ocfGrowth = numericCalcValue(report, "operatingCashFlow_growth_yoy");
    return growth > 0.10 && ((fcf !== null && fcf < 0) || (ocfGrowth !== null && ocfGrowth < 0));
  }
  return false;
}

function isFavorableAssertion(report: Investigation, claim: Assertion): boolean {
  const { current, comparison } = claim;
  if (!isMetricAllowedForSector(report, current.metric)) return false;
  if (!isLatestAnnual(report, current.period.endDate)) return false;

  if (comparison) {
    if (comparison.direction === "unchanged") return false;
    if (BULL_ALLOWED_DECREASE_METRICS.has(current.metric)) {
      return comparison.direction === "decreased";
    }
    if (BULL_ALLOWED_INCREASE_METRICS.has(current.metric)) {
      return comparison.direction === "increased";
    }
    return false;
  }

  if (current.type === "FACT") {
    return BULL_ALLOWED_STANDALONE_FACTS.has(current.metric) && current.value > 0;
  }

  // Calculations — strict allow-list with conservative thresholds (never fallback to value >= 0)
  const latestNi = latestFactValue(report, "netIncome", current.period.endDate);
  const latestOcf = latestFactValue(report, "operatingCashFlow", current.period.endDate);
  switch (current.metric) {
    case "revenue_growth_yoy":
    case "netIncome_growth_yoy":
    case "operatingCashFlow_growth_yoy":
    case "free_cash_flow":
      return current.value > 0;
    case "cash_conversion_ratio":
      return current.value >= 1.0 && (latestNi === null || latestNi > 0) && (latestOcf === null || latestOcf > 0);
    case "capex_to_ocf_ratio":
      return current.value >= 0 && current.value <= 0.40 && (latestOcf === null || latestOcf > 0);
    case "sloan_accrual_ratio":
      return current.value >= -0.05 && current.value <= 0.02 && (latestNi === null || latestNi > 0) && (latestOcf === null || latestOcf > 0);
    case "piotroski_f_score":
      return current.value >= 7;
    case "beneish_m_score":
      return current.value <= -2.22;
    case "altman_z_score":
      return current.value > 2.99;
    default:
      return false;
  }
}

function isStandaloneRiskAssertion(report: Investigation, claim: Assertion): boolean {
  const { current, comparison } = claim;
  if (!isMetricAllowedForSector(report, current.metric)) return false;
  if (!isLatestAnnual(report, current.period.endDate)) return false;

  const activeSignalRefs = new Set(report.findings.flatMap((f) => f.calculationRefs));
  if (activeSignalRefs.has(current.refId)) return true;

  if (comparison) {
    if (comparison.direction === "unchanged") return false;
    if (comparison.direction === "increased") {
      if (RECEIVABLES_METRICS.has(current.metric)) return hasReceivablesRiskBasis(report, false);
      if (current.metric === "capex") return hasCapexRiskBasis(report, false);
      if (LIABILITY_METRICS.has(current.metric) || DEBT_METRICS.has(current.metric)) {
        return hasLiabilityRiskBasis(report, claim);
      }
      return false;
    }
    return BEAR_ALLOWED_DECREASE_METRICS.has(current.metric);
  }

  if (current.type === "FACT") {
    return BEAR_ALLOWED_STANDALONE_NEGATIVE_FACTS.has(current.metric) && current.value < 0;
  }

  const latestNi = latestFactValue(report, "netIncome", current.period.endDate);
  const latestOcf = latestFactValue(report, "operatingCashFlow", current.period.endDate);
  switch (current.metric) {
    case "revenue_growth_yoy":
    case "netIncome_growth_yoy":
    case "free_cash_flow":
      return current.value < 0;
    case "operatingCashFlow_growth_yoy": {
      if (current.value < 0) return true;
      const niGrowth = numericCalcValue(report, "netIncome_growth_yoy");
      return niGrowth !== null && current.value < niGrowth - 0.10;
    }
    case "receivables_growth_yoy": {
      const revGrowth = numericCalcValue(report, "revenue_growth_yoy");
      return revGrowth !== null && current.value > revGrowth + 0.10;
    }
    case "cash_conversion_ratio":
      return current.value < 0.70 || (latestNi !== null && latestNi > 0 && latestOcf !== null && latestOcf < 0);
    case "capex_to_ocf_ratio":
      return current.value > 0.80;
    case "sloan_accrual_ratio":
      return current.value > 0.05;
    case "piotroski_f_score":
      return current.value <= 4;
    case "beneish_m_score":
      return current.value > -2.22;
    case "altman_z_score":
      return current.value <= 2.99;
    default:
      return false;
  }
}

function isContrastThresholdMet(report: Investigation, claim: Assertion, bullMetric: string): boolean {
  if (!isMetricRelatedContrast(bullMetric, claim.current.metric)) return false;
  if (isStandaloneRiskAssertion(report, claim)) return true;

  const { current, comparison } = claim;
  if (comparison) {
    if (comparison.direction === "unchanged") return false;
    if (comparison.direction === "increased") {
      if (RECEIVABLES_METRICS.has(current.metric)) return hasReceivablesRiskBasis(report, true);
      if (current.metric === "capex") return hasCapexRiskBasis(report, true);
      if (LIABILITY_METRICS.has(current.metric) || DEBT_METRICS.has(current.metric)) {
        return hasLiabilityRiskBasis(report, claim);
      }
      return false;
    }
    return BEAR_ALLOWED_DECREASE_METRICS.has(current.metric);
  }

  if (current.type === "FACT") return false;

  switch (current.metric) {
    case "cash_conversion_ratio":
      return current.value < 0.95;
    case "capex_to_ocf_ratio":
      return current.value >= 0.50;
    case "receivables_growth_yoy":
      return hasReceivablesRiskBasis(report, true);
    case "operatingCashFlow_growth_yoy": {
      if (current.value < 0) return true;
      const niGrowth = numericCalcValue(report, "netIncome_growth_yoy");
      const revGrowth = numericCalcValue(report, "revenue_growth_yoy");
      return (niGrowth !== null && current.value < niGrowth) || (revGrowth !== null && current.value < revGrowth);
    }
    case "sloan_accrual_ratio":
      return current.value > 0.05;
    case "beneish_m_score":
      return current.value > -2.22;
    case "altman_z_score":
      return current.value <= 2.99;
    case "piotroski_f_score":
      return current.value <= 4;
    default:
      return false;
  }
}

function getRefMetric(report: Investigation, refId: string): string | null {
  const fact = report.facts.find(
    (f) => f.factId === refId && f.company === report.company && f.runId === report.runId && f.availability === "reported" && f.value !== null,
  );
  if (fact) return fact.metric;
  const calc = report.calculations.find(
    (c) => c.calcId === refId && c.company === report.company && c.runId === report.runId && c.value !== null,
  );
  return calc ? calc.metric : null;
}

function isRefRelatedToTopic(report: Investigation, refId: string, topic: UnresolvedQuestionTopic, missingEvidence: string[]): boolean {
  if (!isValidReportRef(report, refId)) return false;
  if (topic === "missing_disclosures") {
    return missingEvidence.length > 0;
  }
  const findingRefs = new Set(report.findings.flatMap((f) => f.calculationRefs));
  if (topic === "signal_divergence") {
    return report.findings.length > 0 && findingRefs.has(refId);
  }
  const metric = getRefMetric(report, refId);
  if (!metric) return false;
  if (TOPIC_METRIC_MAP[topic].has(metric)) return true;
  // Also accept a finding ref if its finding name/category matches the topic
  if (findingRefs.has(refId)) {
    const relatedFinding = report.findings.find((f) => f.calculationRefs.includes(refId));
    const text = `${relatedFinding?.signalName ?? ""} ${relatedFinding?.category ?? ""}`.toLowerCase();
    if (topic === "cash_earnings_gap" && /cash|earnings/.test(text)) return true;
    if (topic === "receivables_collection" && /receivable|working_capital/.test(text)) return true;
    if (topic === "capex_intensity" && /capex|capital_allocation|free cash/.test(text)) return true;
  }
  return false;
}

const TOPIC_LABELS: Record<UnresolvedQuestionTopic, string> = {
  cash_earnings_gap: "Operating cash flow vs. net income",
  receivables_collection: "Receivables growth and collections",
  margin_sustainability: "Profitability and margin durability",
  capex_intensity: "Capital spending intensity",
  revenue_durability: "Revenue durability",
  balance_sheet_leverage: "Balance sheet leverage and maturities",
  signal_divergence: "Flagged rule-based signal divergence",
  missing_disclosures: "Missing or excluded annual disclosures",
};

function sanitizePromptText(raw: string, maxLen = 140): string {
  const cleaned = raw
    .replace(/[\u0000-\u001F\u007F]+/g, " ")
    .replace(/[<>{}`]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length <= maxLen) return cleaned;
  return cleaned.slice(0, maxLen - 1).trimEnd() + "…";
}

function opaqueId(prefix: "b" | "r" | "q", ...parts: string[]): string {
  const digest = createHash("sha256").update(parts.join("\x1f")).digest("hex").slice(0, 8);
  return `${prefix}_${digest}`;
}

function buildCompactPromptSignals(report: Investigation): Array<{ name: string; severity: string; basis: string }> {
  return report.findings.slice(0, MAX_SIGNALS_IN_PROMPT).map((f) => ({
    name: sanitizePromptText(f.signalName || f.category, 56),
    severity: f.severity,
    basis: sanitizePromptText(f.claim, 96),
  }));
}

function buildCompactMissingEvidence(missingEvidence: string[]): { total: number; items: string[] } {
  return {
    total: missingEvidence.length,
    items: missingEvidence.slice(0, MAX_MISSING_EVIDENCE_IN_PROMPT).map((m) => sanitizePromptText(m, 110)),
  };
}

export interface DebateCandidate {
  id: string;
  assertion: Assertion;
  summary: string;
  kind: "comparison" | "fact" | "calculation";
  priority: number;
  referencesKey: string;
}

export interface BearDebateCandidate extends DebateCandidate {
  isStandaloneRisk: boolean;
  isSignalRisk: boolean;
}

export interface DebateCatalogue {
  company: string;
  runId: string;
  periodEnd: string | null;
  periodLabel: string;
  bull: DebateCandidate[];
  bear: BearDebateCandidate[];
  bullById: Map<string, DebateCandidate>;
  bearById: Map<string, BearDebateCandidate>;
}

const BULL_COMPARISON_PRIORITY: Record<string, number> = {
  revenue: 10,
  netIncome: 15,
  operatingCashFlow: 20,
  grossProfit: 25,
  ebit: 30,
  netInterestIncome: 12,
  underwritingProfit: 14,
  earnedPremium: 16,
  netPremium: 18,
  stockholdersEquity: 50,
  consolidatedEquity: 52,
  retainedEarnings: 55,
  totalLongTermDebt: 40,
  longTermDebt: 42,
  liabilities: 45,
  currentLiabilities: 48,
  noncurrentLiabilities: 49,
};

const BULL_CALC_PRIORITY: Record<string, number> = {
  free_cash_flow: 18,
  cash_conversion_ratio: 22,
  revenue_growth_yoy: 32,
  netIncome_growth_yoy: 34,
  operatingCashFlow_growth_yoy: 36,
  capex_to_ocf_ratio: 38,
  piotroski_f_score: 44,
  beneish_m_score: 46,
  altman_z_score: 47,
  sloan_accrual_ratio: 48,
};

const BEAR_CALC_PRIORITY: Record<string, number> = {
  free_cash_flow: 15,
  cash_conversion_ratio: 18,
  receivables_growth_yoy: 20,
  operatingCashFlow_growth_yoy: 22,
  capex_to_ocf_ratio: 24,
  sloan_accrual_ratio: 26,
  beneish_m_score: 28,
  altman_z_score: 30,
  piotroski_f_score: 32,
  revenue_growth_yoy: 34,
  netIncome_growth_yoy: 36,
};

/**
 * Builds the deterministic, prevalidated candidate catalogue for a pinned report.
 * Every comparison pair is validated against annual(), reported(), compatible(),
 * follows(), and checkAssertion(), making incompatible fiscal-year comparisons
 * impossible by construction.
 */
export function buildDebateCatalogue(report: Investigation): DebateCatalogue {
  const company = report.company;
  const runId = report.runId ?? "";
  const latestEnd = latestAnnualEndDate(report);
  const periodLabel =
    report.facts.find((f) => f.period.kind === "annual" && (!latestEnd || f.period.endDate === latestEnd))?.period.label ??
    report.calculations.find((c) => !latestEnd || c.period.endDate === latestEnd)?.period.label ??
    "latest annual period";

  if (!runId || runId !== report.version?.runId) {
    return {
      company,
      runId,
      periodEnd: report.version?.periodEnd ?? null,
      periodLabel,
      bull: [],
      bear: [],
      bullById: new Map(),
      bearById: new Map(),
    };
  }

  const activeSignalRefs = new Set(report.findings.flatMap((f) => f.calculationRefs));
  const rawAssertions: Array<{
    assertion: Assertion;
    statement: string;
    kind: "comparison" | "fact" | "calculation";
    referencesKey: string;
  }> = [];

  const annualFacts = report.facts
    .filter(
      (f) =>
        f.company === company &&
        f.runId === runId &&
        f.availability === "reported" &&
        f.value !== null &&
        Number.isFinite(f.value) &&
        annual(f.period),
    )
    .sort((a, b) => a.factId.localeCompare(b.factId));

  const latestFacts = annualFacts.filter((f) => !latestEnd || f.period.endDate === latestEnd);

  // 1. Compatible consecutive annual FACT comparison pairs ending in latestEnd
  for (const curr of latestFacts) {
    const a = reported(company, report.facts, curr.metric, curr.period);
    if (!a) continue;
    const matchingPriors = annualFacts.filter((p) => p.metric === curr.metric && p.factId !== curr.factId);
    for (const prior of matchingPriors) {
      const b = reported(company, report.facts, prior.metric, prior.period);
      if (!b || a.unit !== b.unit || !compatible(a, b) || !follows(a, b.period)) continue;
      const direction = a.value === b.value ? "unchanged" : a.value > b.value ? "increased" : "decreased";
      const assertion: Assertion = {
        company,
        runId,
        current: pointFor(curr),
        comparison: { prior: pointFor(prior), direction },
      };
      const checked = checkAssertion(report, assertion);
      if (!checked.pass) continue;
      rawAssertions.push({
        assertion,
        statement: sanitizePromptText(checked.statement, 160),
        kind: "comparison",
        referencesKey: JSON.stringify(checked.references),
      });
    }
  }

  // 2. Standalone latest-annual FACT points
  for (const curr of latestFacts) {
    const assertion: Assertion = { company, runId, current: pointFor(curr) };
    const checked = checkAssertion(report, assertion);
    if (!checked.pass) continue;
    rawAssertions.push({
      assertion,
      statement: sanitizePromptText(checked.statement, 160),
      kind: "fact",
      referencesKey: JSON.stringify(checked.references),
    });
  }

  // 3. Standalone latest-annual CALCULATION points
  const latestCalcs = report.calculations
    .filter(
      (c) =>
        c.company === company &&
        c.runId === runId &&
        c.value !== null &&
        Number.isFinite(c.value) &&
        annual(c.period) &&
        (!latestEnd || c.period.endDate === latestEnd),
    )
    .sort((a, b) => a.calcId.localeCompare(b.calcId));

  for (const calc of latestCalcs) {
    const assertion: Assertion = { company, runId, current: pointFor(calc) };
    const checked = checkAssertion(report, assertion);
    if (!checked.pass) continue;
    rawAssertions.push({
      assertion,
      statement: sanitizePromptText(checked.statement, 160),
      kind: "calculation",
      referencesKey: JSON.stringify(checked.references),
    });
  }

  const bullSeen = new Set<string>();
  const bullList: DebateCandidate[] = [];
  const bearSeen = new Set<string>();
  const bearList: BearDebateCandidate[] = [];

  for (const item of rawAssertions) {
    const { assertion, kind, referencesKey, statement } = item;
    const metric = assertion.current.metric;
    const priorRef = assertion.comparison?.prior.refId ?? "";
    const dir = assertion.comparison?.direction ?? "";

    // Bull catalogue: strictly favorable prevalidated assertions
    if (!bullSeen.has(referencesKey) && isFavorableAssertion(report, assertion)) {
      bullSeen.add(referencesKey);
      const priority =
        kind === "comparison"
          ? (BULL_COMPARISON_PRIORITY[metric] ?? 60)
          : kind === "calculation"
            ? (BULL_CALC_PRIORITY[metric] ?? 70)
            : 80;
      bullList.push({
        id: opaqueId("b", "bull", company, runId, assertion.current.refId, priorRef, dir),
        assertion,
        summary: statement,
        kind,
        priority,
        referencesKey,
      });
    }

    // Bear catalogue: all valid prevalidated latest-annual sector-allowed assertions
    // that are either standalone risks OR eligible contrast candidates (filtered
    // further against selected Bull claims before Stage 2).
    if (
      !bearSeen.has(referencesKey) &&
      isMetricAllowedForSector(report, metric) &&
      isLatestAnnual(report, assertion.current.period.endDate)
    ) {
      const isSignalRisk = activeSignalRefs.has(assertion.current.refId);
      const isStandaloneRisk = isStandaloneRiskAssertion(report, assertion);
      const couldContrast =
        !isStandaloneRisk &&
        assertion.comparison?.direction !== "unchanged" &&
        Object.keys(CONTRAST_MAP).some((bullMetric) => isContrastThresholdMet(report, assertion, bullMetric));
      if (isStandaloneRisk || couldContrast) {
        bearSeen.add(referencesKey);
        const priority = isSignalRisk
          ? 5
          : isStandaloneRisk
            ? kind === "calculation"
              ? (BEAR_CALC_PRIORITY[metric] ?? 40)
              : kind === "comparison"
                ? 38
                : 45
            : 70;
        bearList.push({
          id: opaqueId("r", "bear", company, runId, assertion.current.refId, priorRef, dir),
          assertion,
          summary: statement,
          kind,
          priority,
          referencesKey,
          isStandaloneRisk,
          isSignalRisk,
        });
      }
    }
  }

  const sortKey = (c: DebateCandidate) =>
    `${String(c.priority).padStart(3, "0")}|${c.assertion.current.refId}|${c.assertion.comparison?.prior.refId ?? ""}`;
  bullList.sort((a, b) => sortKey(a).localeCompare(sortKey(b)));
  bearList.sort((a, b) => sortKey(a).localeCompare(sortKey(b)));

  const boundedBull = bullList.slice(0, MAX_CANDIDATES_PER_STAGE);
  // Keep every signal/standalone risk item before filling with contrast-only items
  const boundedBear = bearList.slice(0, Math.max(MAX_CANDIDATES_PER_STAGE, bearList.filter((b) => b.isSignalRisk).length));

  return {
    company,
    runId,
    periodEnd: latestEnd,
    periodLabel,
    bull: boundedBull,
    bear: boundedBear,
    bullById: new Map(boundedBull.map((c) => [c.id, c])),
    bearById: new Map(boundedBear.map((c) => [c.id, c])),
  };
}

interface OfferedBearCandidate {
  candidate: BearDebateCandidate;
  challengesBullIds: string[];
  kind: "signal_risk" | "risk" | "contrast";
}

function buildBearOfferedCandidates(
  report: Investigation,
  catalogue: DebateCatalogue,
  bullSelected: Map<string, { bullId: string; argId: string; refId: string; metric: string; statement: string }>,
): OfferedBearCandidate[] {
  const offered: OfferedBearCandidate[] = [];
  for (const cand of catalogue.bear) {
    const challengesBullIds: string[] = [];
    for (const [bullId, bullInfo] of bullSelected.entries()) {
      if (isContrastThresholdMet(report, cand.assertion, bullInfo.metric)) {
        challengesBullIds.push(bullId);
      }
    }
    if (!cand.isStandaloneRisk && challengesBullIds.length === 0) continue;
    offered.push({
      candidate: cand,
      challengesBullIds,
      kind: cand.isSignalRisk ? "signal_risk" : cand.isStandaloneRisk ? "risk" : "contrast",
    });
  }
  return offered.slice(0, MAX_CANDIDATES_PER_STAGE);
}

interface JudgeQuestionOption {
  topic: UnresolvedQuestionTopic;
  label: string;
  evidenceOptions: Array<{ id: string; summary: string }>;
}

interface QuestionEvidenceResolution {
  id: string;
  topic: UnresolvedQuestionTopic;
  refId: string;
  summary: string;
}

function buildJudgeQuestionOptions(
  report: Investigation,
  missingEvidence: string[],
  prioritizedRefs: Set<string>,
): {
  options: JudgeQuestionOption[];
  byId: Map<string, QuestionEvidenceResolution>;
} {
  const company = report.company;
  const runId = report.runId ?? "";
  const latestEnd = latestAnnualEndDate(report);
  const findingRefs = new Set(report.findings.flatMap((f) => f.calculationRefs));

  const validRefs: Array<{ refId: string; summary: string; score: number }> = [];
  const seenRefs = new Set<string>();
  const addRef = (refId: string, metric: string, period: string, formatted: string) => {
    if (seenRefs.has(refId) || !isValidReportRef(report, refId)) return;
    seenRefs.add(refId);
    const score =
      (findingRefs.has(refId) ? 0 : 10) +
      (prioritizedRefs.has(refId) ? 0 : 5) +
      (report.calculations.some((c) => c.calcId === refId) ? 0 : 2);
    validRefs.push({
      refId,
      summary: sanitizePromptText(`${labelFor(metric)} ${formatted} (${period})`, 90),
      score,
    });
  };

  for (const calc of report.calculations) {
    if (calc.value !== null && Number.isFinite(calc.value) && (!latestEnd || calc.period.endDate === latestEnd)) {
      addRef(calc.calcId, calc.metric, calc.period.label, displayCalculationValue(calc));
    }
  }
  for (const fact of report.facts) {
    if (fact.availability === "reported" && fact.value !== null && Number.isFinite(fact.value) && (!latestEnd || fact.period.endDate === latestEnd)) {
      addRef(
        fact.factId,
        fact.metric,
        fact.period.label,
        displayCalculationValue({ metric: fact.metric, value: fact.value, unit: fact.unit, formula: "" }),
      );
    }
  }
  validRefs.sort((a, b) => a.score - b.score || a.refId.localeCompare(b.refId));

  const topics: UnresolvedQuestionTopic[] = [
    "signal_divergence",
    "cash_earnings_gap",
    "receivables_collection",
    "margin_sustainability",
    "capex_intensity",
    "revenue_durability",
    "balance_sheet_leverage",
    "missing_disclosures",
  ];

  const options: JudgeQuestionOption[] = [];
  const byId = new Map<string, QuestionEvidenceResolution>();

  for (const topic of topics) {
    if (topic === "signal_divergence" && report.findings.length === 0) continue;
    if (topic === "missing_disclosures" && missingEvidence.length === 0) continue;
    const matching = validRefs
      .filter((item) => isRefRelatedToTopic(report, item.refId, topic, missingEvidence))
      .slice(0, MAX_QUESTION_OPTIONS_PER_TOPIC);
    if (matching.length === 0) continue;
    const evidenceOptions: Array<{ id: string; summary: string }> = [];
    for (const item of matching) {
      const qid = opaqueId("q", "judge_q", company, runId, topic, item.refId);
      const resolution: QuestionEvidenceResolution = { id: qid, topic, refId: item.refId, summary: item.summary };
      byId.set(qid, resolution);
      evidenceOptions.push({ id: qid, summary: item.summary });
    }
    options.push({
      topic,
      label: TOPIC_LABELS[topic],
      evidenceOptions,
    });
  }

  return { options, byId };
}

function promptTotalBytes(system: string, input: string): number {
  return Buffer.byteLength(system, "utf8") + Buffer.byteLength(input, "utf8") + PROMPT_FRAMING_OVERHEAD_BYTES;
}

function clampText(raw: string, maxLen: number): string {
  if (raw.length <= maxLen) return raw;
  return maxLen <= 1 ? raw.slice(0, maxLen) : raw.slice(0, maxLen - 1).trimEnd() + "…";
}

function buildBoundedPromptJson<T extends Record<string, unknown>>(
  base: T,
  system: string,
  maxPromptBytes: number,
  trimmableKey: string,
  keepCount?: (item: any) => boolean,
): string {
  const payload: Record<string, unknown> = { ...base };
  let json = JSON.stringify(payload);
  if (promptTotalBytes(system, json) <= maxPromptBytes) return json;

  let truncated = false;
  const markTruncated = () => {
    truncated = true;
    payload.candidatesTruncated = true;
    json = JSON.stringify(payload);
  };

  // 1. Trim missingEvidence strings first (count stays intact).
  if (Array.isArray(payload.missingEvidence) && payload.missingEvidence.length > 0) {
    const missing = [...payload.missingEvidence];
    while (missing.length > 0 && promptTotalBytes(system, json) > maxPromptBytes) {
      missing.pop();
      payload.missingEvidence = missing;
      markTruncated();
    }
  }
  if (promptTotalBytes(system, json) <= maxPromptBytes) return json;

  // 2. Trim trailing signals if still over budget.
  if (Array.isArray(payload.signals) && payload.signals.length > 0) {
    const signals = [...payload.signals];
    while (signals.length > 0 && promptTotalBytes(system, json) > maxPromptBytes) {
      signals.pop();
      payload.signals = signals;
      markTruncated();
    }
  }
  if (promptTotalBytes(system, json) <= maxPromptBytes) return json;

  // 3. For Judge questionOptions, trim per-topic evidenceOptions 4->3->2->1 before dropping topics.
  if (trimmableKey === "questionOptions" && Array.isArray(payload.questionOptions)) {
    for (const cap of [3, 2, 1]) {
      if (promptTotalBytes(system, json) <= maxPromptBytes) return json;
      payload.questionOptions = (payload.questionOptions as JudgeQuestionOption[]).map((topic) => ({
        ...topic,
        evidenceOptions: topic.evidenceOptions.slice(0, cap),
      }));
      markTruncated();
    }
  }

  // 4. Drop trailing non-protected items from the stage's trimmable array.
  const arr = payload[trimmableKey];
  if (Array.isArray(arr)) {
    const trimmed = [...arr];
    const minKeep = trimmableKey === "questionOptions" ? 1 : 0;
    while (trimmed.length > minKeep && promptTotalBytes(system, json) > maxPromptBytes) {
      let idx = trimmed.length - 1;
      if (keepCount) {
        while (idx >= 0 && keepCount(trimmed[idx])) idx--;
        if (idx < 0 || trimmed.length - 1 < minKeep) break;
      }
      trimmed.splice(idx, 1);
      payload[trimmableKey] = trimmed;
      markTruncated();
    }
  }
  if (promptTotalBytes(system, json) <= maxPromptBytes) return json;

  // 5. Compact summaries only (never touch id, topic, challengesBullIds, or challengeOptionIds).
  for (const summaryCap of [64, 40]) {
    if (promptTotalBytes(system, json) <= maxPromptBytes) return json;
    if (Array.isArray(payload.bullCandidates)) {
      payload.bullCandidates = (payload.bullCandidates as Array<Record<string, unknown>>).map((item) =>
        typeof item.summary === "string" ? { ...item, summary: clampText(item.summary, summaryCap) } : item,
      );
    }
    if (Array.isArray(payload.bearCandidates)) {
      payload.bearCandidates = (payload.bearCandidates as Array<Record<string, unknown>>).map((item) =>
        typeof item.summary === "string" ? { ...item, summary: clampText(item.summary, summaryCap) } : item,
      );
    }
    if (Array.isArray(payload.bullSelected)) {
      payload.bullSelected = (payload.bullSelected as Array<Record<string, unknown>>).map((item) =>
        typeof item.summary === "string" ? { ...item, summary: clampText(item.summary, summaryCap) } : item,
      );
    }
    if (Array.isArray(payload.questionOptions)) {
      payload.questionOptions = (payload.questionOptions as JudgeQuestionOption[]).map((topic) => ({
        ...topic,
        label: clampText(topic.label, 36),
        evidenceOptions: topic.evidenceOptions.map((ev) => ({
          ...ev,
          summary: clampText(ev.summary, summaryCap),
        })),
      }));
    }
    if (payload.bullCase && typeof payload.bullCase === "object") {
      const bc = payload.bullCase as { stance: string; selected: Array<{ id: string; summary: string }> };
      payload.bullCase = {
        ...bc,
        selected: bc.selected.map((item) => ({ ...item, summary: clampText(item.summary, summaryCap) })),
      };
    }
    if (payload.bearCase && typeof payload.bearCase === "object") {
      const rc = payload.bearCase as {
        stance: string;
        selected: Array<{ id: string; summary: string; challengesBullIds: string[] }>;
      };
      payload.bearCase = {
        ...rc,
        selected: rc.selected.map((item) => ({ ...item, summary: clampText(item.summary, summaryCap) })),
      };
    }
    if (truncated || promptTotalBytes(system, json) > maxPromptBytes) markTruncated();
    else json = JSON.stringify(payload);
  }
  return json;
}

function buildChipsForAssertion(
  report: Investigation,
  assertion: Assertion,
  checkedRefs: string[],
): VerifiedEvidenceChip[] {
  const primarySet = new Set<string>([assertion.current.refId]);
  if (assertion.comparison) {
    primarySet.add(assertion.comparison.prior.refId);
  }
  const orderedRefs = [
    assertion.current.refId,
    ...(assertion.comparison ? [assertion.comparison.prior.refId] : []),
    ...checkedRefs,
  ];
  return [...new Set(orderedRefs)]
    .map((ref) => buildChip(report, ref, primarySet.has(ref) ? "primary" : "input"))
    .filter((c): c is VerifiedEvidenceChip => c !== null);
}

function resolveValidatedBullClaims(
  report: Investigation,
  catalogue: DebateCatalogue,
  selectedIds: string[],
  origin: "ai_verified" | "ai_mock_verified",
): {
  ok: true;
  arguments: VerifiedDebateArgument[];
  selectedMap: Map<string, { bullId: string; argId: string; refId: string; metric: string; statement: string }>;
  primaryRefs: string[];
} | {
  ok: false;
  code: string;
  reason: string;
  rejectedChecks: { code: string; reason: string }[];
} {
  const rejectedChecks: { code: string; reason: string }[] = [];
  const seenIds = new Set<string>();
  const seenRefKeys = new Set<string>();
  const args: VerifiedDebateArgument[] = [];
  const selectedMap = new Map<string, { bullId: string; argId: string; refId: string; metric: string; statement: string }>();
  const primaryRefs: string[] = [];

  for (let i = 0; i < selectedIds.length; i++) {
    const cid = selectedIds[i];
    if (seenIds.has(cid)) {
      rejectedChecks.push({ code: "duplicate", reason: "Bull repeated the same candidate selection ID." });
      continue;
    }
    seenIds.add(cid);

    const cand = catalogue.bullById.get(cid);
    if (!cand) {
      const code = catalogue.bearById.has(cid) || cid.startsWith("r_") || cid.startsWith("q_") ? "wrong_side" : "unknown_id";
      rejectedChecks.push({
        code,
        reason: code === "wrong_side"
          ? "Bull selected an ID belonging to another debate stage or side."
          : "Bull selected an unknown candidate ID not in the saved report catalogue.",
      });
      continue;
    }

    const checked = checkAssertion(report, cand.assertion);
    if (!checked.pass) {
      rejectedChecks.push({ code: checked.code, reason: checked.reason });
      continue;
    }
    const dedupeKey = JSON.stringify(checked.references);
    if (seenRefKeys.has(dedupeKey)) {
      rejectedChecks.push({ code: "duplicate", reason: "A claim was repeated within the Bull stage." });
      continue;
    }
    seenRefKeys.add(dedupeKey);

    if (!isFavorableAssertion(report, cand.assertion)) {
      rejectedChecks.push({
        code: "polarity",
        reason: `Bull selected a non-favorable or neutral claim for ${labelFor(cand.assertion.current.metric)}.`,
      });
      continue;
    }

    const chips = buildChipsForAssertion(report, cand.assertion, checked.references);
    if (!chips.length) {
      rejectedChecks.push({ code: "reference", reason: "Referenced filing line item could not be resolved." });
      continue;
    }

    const argId = `BULL-${args.length + 1}`;
    primaryRefs.push(cand.assertion.current.refId);
    selectedMap.set(cid, {
      bullId: cid,
      argId,
      refId: cand.assertion.current.refId,
      metric: cand.assertion.current.metric,
      statement: checked.statement,
    });
    args.push({
      id: argId,
      statement: checked.statement,
      evidence: chips,
      caveat: caveatForBull(cand.assertion.current.metric),
      origin,
    });
  }

  if (rejectedChecks.length > 0) {
    return {
      ok: false,
      code: rejectedChecks[0].code,
      reason: rejectedChecks[0].reason,
      rejectedChecks: rejectedChecks.slice(0, 6),
    };
  }
  return { ok: true, arguments: args, selectedMap, primaryRefs };
}

function resolveValidatedBearClaims(
  report: Investigation,
  catalogue: DebateCatalogue,
  offeredBearById: Map<string, OfferedBearCandidate>,
  bullSelected: Map<string, { bullId: string; argId: string; refId: string; metric: string; statement: string }>,
  selectedIds: string[],
  challengesBullIds: string[],
  origin: "ai_verified" | "ai_mock_verified",
): {
  ok: true;
  arguments: VerifiedDebateArgument[];
  selectedMap: Map<string, { bearId: string; argId: string; refId: string; metric: string; statement: string; challengesRefs: string[] }>;
  primaryRefs: string[];
} | {
  ok: false;
  code: string;
  reason: string;
  rejectedChecks: { code: string; reason: string }[];
} {
  const rejectedChecks: { code: string; reason: string }[] = [];

  // Validate challengesBullIds for duplicates and membership in verified Bull selections
  const seenChallenges = new Set<string>();
  for (const bid of challengesBullIds) {
    if (seenChallenges.has(bid)) {
      rejectedChecks.push({ code: "duplicate", reason: "Bear repeated the same Bull challenge ID." });
      continue;
    }
    seenChallenges.add(bid);
    if (!bullSelected.has(bid)) {
      rejectedChecks.push({
        code: "cross_stage",
        reason: "Bear challenged a Bull ID that is not present in the verified Bull case.",
      });
    }
  }
  if (rejectedChecks.length > 0) {
    return {
      ok: false,
      code: rejectedChecks[0].code,
      reason: rejectedChecks[0].reason,
      rejectedChecks: rejectedChecks.slice(0, 6),
    };
  }

  const seenIds = new Set<string>();
  const seenRefKeys = new Set<string>();
  const matchedChallenges = new Set<string>();
  const args: VerifiedDebateArgument[] = [];
  const selectedMap = new Map<string, { bearId: string; argId: string; refId: string; metric: string; statement: string; challengesRefs: string[] }>();
  const primaryRefs: string[] = [];

  for (let i = 0; i < selectedIds.length; i++) {
    const cid = selectedIds[i];
    if (seenIds.has(cid)) {
      rejectedChecks.push({ code: "duplicate", reason: "Bear repeated the same candidate selection ID." });
      continue;
    }
    seenIds.add(cid);

    const offered = offeredBearById.get(cid);
    if (!offered) {
      const code =
        catalogue.bullById.has(cid) || cid.startsWith("b_") || cid.startsWith("q_")
          ? "wrong_side"
          : catalogue.bearById.has(cid)
            ? "polarity"
            : "unknown_id";
      rejectedChecks.push({
        code,
        reason:
          code === "wrong_side"
            ? "Bear selected an ID belonging to another debate stage or side."
            : code === "polarity"
              ? "Bear selected a candidate that is not offered for the current Bull case."
              : "Bear selected an unknown candidate ID not in the saved report catalogue.",
      });
      continue;
    }

    const cand = offered.candidate;
    const checked = checkAssertion(report, cand.assertion);
    if (!checked.pass) {
      rejectedChecks.push({ code: checked.code, reason: checked.reason });
      continue;
    }
    const dedupeKey = JSON.stringify(checked.references);
    if (seenRefKeys.has(dedupeKey)) {
      rejectedChecks.push({ code: "duplicate", reason: "A claim was repeated within the Bear stage." });
      continue;
    }
    seenRefKeys.add(dedupeKey);

    if (!isMetricAllowedForSector(report, cand.assertion.current.metric)) {
      rejectedChecks.push({
        code: "sector",
        reason: `${labelFor(cand.assertion.current.metric)} is excluded for this issuer's sector.`,
      });
      continue;
    }
    if (!isLatestAnnual(report, cand.assertion.current.period.endDate)) {
      rejectedChecks.push({
        code: "period",
        reason: `Bear must ground assertions in the latest annual period for ${labelFor(cand.assertion.current.metric)}.`,
      });
      continue;
    }

    const standaloneOk = isStandaloneRiskAssertion(report, cand.assertion);
    const claimChallengeBullIds = challengesBullIds.filter((bid) => {
      const bullInfo = bullSelected.get(bid);
      return Boolean(bullInfo && isContrastThresholdMet(report, cand.assertion, bullInfo.metric));
    });
    for (const bid of claimChallengeBullIds) matchedChallenges.add(bid);

    if (!standaloneOk && claimChallengeBullIds.length === 0) {
      rejectedChecks.push({
        code: "polarity",
        reason: `Bear selected a claim without objective risk or related contrast basis for ${labelFor(cand.assertion.current.metric)}.`,
      });
      continue;
    }

    const chips = buildChipsForAssertion(report, cand.assertion, checked.references);
    if (!chips.length) {
      rejectedChecks.push({ code: "reference", reason: "Referenced filing line item could not be resolved." });
      continue;
    }

    const challengeLabels: ChallengeLabel[] = claimChallengeBullIds.map((bid) => {
      const bullInfo = bullSelected.get(bid)!;
      return { ref: bullInfo.refId, argId: bullInfo.argId, label: labelFor(bullInfo.metric) };
    });
    const claimChallengeRefs = challengeLabels.map((c) => c.ref);

    const argId = `BEAR-${args.length + 1}`;
    primaryRefs.push(cand.assertion.current.refId);
    selectedMap.set(cid, {
      bearId: cid,
      argId,
      refId: cand.assertion.current.refId,
      metric: cand.assertion.current.metric,
      statement: checked.statement,
      challengesRefs: claimChallengeRefs,
    });
    args.push({
      id: argId,
      statement: checked.statement,
      evidence: chips,
      caveat: caveatForBear(cand.assertion.current.metric),
      ...(claimChallengeRefs.length > 0 ? { challengesRefs: claimChallengeRefs, challengeLabels } : {}),
      origin,
    });
  }

  for (const bid of seenChallenges) {
    if (!matchedChallenges.has(bid)) {
      rejectedChecks.push({
        code: "cross_stage",
        reason: "Bear declared a challenge to a verified Bull claim without selecting a genuinely related risk or contrast claim.",
      });
    }
  }

  if (rejectedChecks.length > 0) {
    return {
      ok: false,
      code: rejectedChecks[0].code,
      reason: rejectedChecks[0].reason,
      rejectedChecks: rejectedChecks.slice(0, 6),
    };
  }
  return { ok: true, arguments: args, selectedMap, primaryRefs };
}

function renderQuestionFromTopic(
  topic: UnresolvedQuestionTopic,
  displayName: string,
  periodLabel: string,
): string {
  switch (topic) {
    case "cash_earnings_gap":
      return `What operating or working-capital items explain the relationship between net income and operating cash flow for ${displayName} in ${periodLabel}?`;
    case "receivables_collection":
      return `Do customer payment terms, billing timing, or reserve changes explain receivables movement relative to revenue for ${displayName} in ${periodLabel}?`;
    case "margin_sustainability":
      return `Which cost, pricing, or product-mix disclosures clarify the durability of ${displayName}'s profitability in ${periodLabel}?`;
    case "capex_intensity":
      return `How much of ${displayName}'s capital spending in ${periodLabel} is maintenance versus expansionary capacity investment?`;
    case "revenue_durability":
      return `What recurring versus one-time components support ${displayName}'s reported revenue trajectory in ${periodLabel}?`;
    case "balance_sheet_leverage":
      return `What maturity schedule and covenant disclosures accompany ${displayName}'s reported liabilities in ${periodLabel}?`;
    case "signal_divergence":
      return `Which filing footnotes reconcile the flagged rule-based divergence for ${displayName} in ${periodLabel}?`;
    case "missing_disclosures":
      return `Which unavailable annual inputs or disclosures would be needed to complete a fuller comparison for ${displayName} in ${periodLabel}?`;
  }
}

function renderJudgeExplanation(
  balance: DebateBalance,
  displayName: string,
  bullCount: number,
  bearCount: number,
  weighedBullCount: number,
  weighedBearCount: number,
  origin: "ai_verified" | "ai_mock_verified" | "deterministic",
): string {
  const modeNote =
    origin === "deterministic"
      ? "Coverage baseline only — no AI model ran."
      : origin === "ai_mock_verified"
        ? "Mock test run · interpretive balance, not proof."
        : "Interpretive balance over verified filing claims, not proof or advice.";

  if (balance === "insufficient_evidence") {
    return `Insufficient directional evidence across verified claims for ${displayName} (${bullCount} Bull, ${bearCount} Bear). ${modeNote}`;
  }
  const counts = `${bullCount} Bull (${weighedBullCount} weighed) vs. ${bearCount} Bear (${weighedBearCount} weighed)`;
  if (balance === "equivalent") {
    return `Broadly equivalent support across ${counts}. ${modeNote}`;
  }
  if (balance === "bull_stronger") {
    return `Favorable evidence read stronger across ${counts}. ${modeNote}`;
  }
  return `Risk and divergence evidence read stronger across ${counts}. ${modeNote}`;
}

function deriveDeterministicBalance(
  bullArgs: VerifiedDebateArgument[],
  bearArgs: VerifiedDebateArgument[],
  scores: { bullScore: number; bearScore: number; evidenceQuality: "LOW" | "MEDIUM" | "HIGH" },
): DebateBalance {
  if (bullArgs.length === 0 && bearArgs.length === 0) return "insufficient_evidence";
  if (scores.evidenceQuality === "LOW" && Math.abs(scores.bullScore - scores.bearScore) < 1.0) {
    return "insufficient_evidence";
  }
  const diff = scores.bullScore - scores.bearScore;
  if (Math.abs(diff) < 0.75) return "equivalent";
  return diff > 0 ? "bull_stronger" : "bear_stronger";
}

function buildDeterministicArgs(report: Investigation): {
  bullArgs: VerifiedDebateArgument[];
  bearArgs: VerifiedDebateArgument[];
  bullPrimaryRefs: string[];
  bearPrimaryRefs: string[];
  unresolvedTopic: UnresolvedQuestionTopic;
  unresolvedRefs: string[];
} {
  const { company, displayName, calculations, findings, facts } = report;
  const findCalc = (metric: string): Calculation | undefined =>
    calculations.find((c) => c.metric === metric && (c.value !== null || c.formula.startsWith("sign_flip")));

  const revGrowth = findCalc("revenue_growth_yoy");
  const ocfGrowth = findCalc("operatingCashFlow_growth_yoy");
  const niGrowth = findCalc("netIncome_growth_yoy");
  const arGrowth = findCalc("receivables_growth_yoy");
  const fcfCalc = findCalc("free_cash_flow");
  const cashConv = findCalc("cash_conversion_ratio");
  const capexOcf = findCalc("capex_to_ocf_ratio");
  const sloan = findCalc("sloan_accrual_ratio");
  const altman = findCalc("altman_z_score");
  const latestEnd = latestAnnualEndDate(report);

  const bullArgs: VerifiedDebateArgument[] = [];
  const bearArgs: VerifiedDebateArgument[] = [];
  const bullPrimaryRefs: string[] = [];
  const bullPrimaryMetrics = new Map<string, string>();
  const bearPrimaryRefs: string[] = [];

  const pushCalcArg = (
    target: VerifiedDebateArgument[],
    primary: string[],
    prefix: "BULL" | "BEAR",
    statement: string,
    calcs: Calculation[],
    caveat: string,
    challengesRefs?: string[],
  ) => {
    const chips: VerifiedEvidenceChip[] = [];
    const seen = new Set<string>();
    for (const c of calcs) {
      if (!seen.has(c.calcId)) {
        seen.add(c.calcId);
        const chip = buildChip(report, c.calcId, "primary");
        if (chip) chips.push(chip);
      }
      for (const id of c.inputFactIds) {
        if (!seen.has(id)) {
          seen.add(id);
          const chip = buildChip(report, id, "input");
          if (chip) chips.push(chip);
        }
      }
    }
    if (!chips.length) return;
    primary.push(calcs[0].calcId);
    if (prefix === "BULL") bullPrimaryMetrics.set(calcs[0].calcId, calcs[0].metric);
    const challengeLabels: ChallengeLabel[] = (challengesRefs ?? [])
      .map((ref) => {
        const bullIdx = bullPrimaryRefs.indexOf(ref);
        const bm = bullPrimaryMetrics.get(ref);
        if (bullIdx < 0 || !bm) return null;
        return { ref, argId: `BULL-${bullIdx + 1}`, label: labelFor(bm) };
      })
      .filter((c): c is ChallengeLabel => c !== null);
    target.push({
      id: `${prefix}-${target.length + 1}`,
      statement,
      evidence: chips,
      caveat,
      ...(challengesRefs?.length ? { challengesRefs, challengeLabels } : {}),
      origin: "deterministic",
    });
  };

  if (revGrowth && (revGrowth.value !== null ? revGrowth.value > 0 : revGrowth.formula.includes("turned profitable"))) {
    pushCalcArg(
      bullArgs,
      bullPrimaryRefs,
      "BULL",
      `${displayName} (${company}) reported positive revenue growth of ${displayCalculationValue(revGrowth)} in ${revGrowth.period.label}.`,
      [revGrowth],
      caveatForBull("revenue_growth_yoy"),
    );
  }
  if (isMetricAllowedForSector(report, "free_cash_flow") && fcfCalc && fcfCalc.value !== null && fcfCalc.value > 0) {
    pushCalcArg(
      bullArgs,
      bullPrimaryRefs,
      "BULL",
      `${displayName} generated positive free cash flow of ${displayCalculationValue(fcfCalc)} in ${fcfCalc.period.label}.`,
      [fcfCalc],
      caveatForBull("free_cash_flow"),
    );
  }
  if (isMetricAllowedForSector(report, "operatingCashFlow_growth_yoy") && ocfGrowth && (ocfGrowth.value !== null ? ocfGrowth.value > 0 : ocfGrowth.formula.includes("turned profitable"))) {
    pushCalcArg(
      bullArgs,
      bullPrimaryRefs,
      "BULL",
      `Operating cash flow expanded (${displayCalculationValue(ocfGrowth)}) in ${ocfGrowth.period.label}.`,
      [ocfGrowth],
      caveatForBull("operatingCashFlow_growth_yoy"),
    );
  }
  const latestNi = latestFactValue(report, "netIncome", latestEnd);
  const latestOcf = latestFactValue(report, "operatingCashFlow", latestEnd);
  if (
    isMetricAllowedForSector(report, "cash_conversion_ratio") &&
    cashConv &&
    cashConv.value !== null &&
    cashConv.value >= 1.0 &&
    (latestNi === null || latestNi > 0) &&
    (latestOcf === null || latestOcf > 0)
  ) {
    pushCalcArg(
      bullArgs,
      bullPrimaryRefs,
      "BULL",
      `Cash conversion ratio was ${displayCalculationValue(cashConv)} in ${cashConv.period.label}, indicating operating cash flow matched or exceeded net income.`,
      [cashConv],
      caveatForBull("cash_conversion_ratio"),
    );
  }

  // Conservative fallback for Bull: ONLY unambiguous positive latest-annual
  // profitability or operating cash flow. Never force arbitrary positive figures
  // (e.g., revenue, assets, liabilities, receivables, or capex) into Bull.
  if (bullArgs.length === 0) {
    const niFact = facts.find(
      (f) =>
        f.metric === "netIncome" &&
        f.period.kind === "annual" &&
        (!latestEnd || f.period.endDate === latestEnd) &&
        f.availability === "reported" &&
        f.value !== null &&
        f.value > 0,
    );
    const ocfFact = isMetricAllowedForSector(report, "operatingCashFlow")
      ? facts.find(
          (f) =>
            f.metric === "operatingCashFlow" &&
            f.period.kind === "annual" &&
            (!latestEnd || f.period.endDate === latestEnd) &&
            f.availability === "reported" &&
            f.value !== null &&
            f.value > 0,
        )
      : undefined;
    const chosen: Fact | undefined = niFact ?? ocfFact;
    if (chosen) {
      const chip = buildChip(report, chosen.factId, "primary");
      if (chip) {
        bullPrimaryRefs.push(chosen.factId);
        bullPrimaryMetrics.set(chosen.factId, chosen.metric);
        bullArgs.push({
          id: "BULL-1",
          statement: `${displayName} reported positive ${labelFor(chosen.metric).toLowerCase()} of ${chip.value} in ${chosen.period.label}.`,
          evidence: [chip],
          caveat: caveatForBull(chosen.metric),
          origin: "deterministic",
        });
      }
    }
  }

  // Helper to attach ONLY genuinely related Bull challenge chips.
  const relatedBull = (bearMetric: string) =>
    bullPrimaryRefs.filter((ref) => {
      const bm = bullPrimaryMetrics.get(ref);
      return Boolean(bm && isMetricRelatedContrast(bm, bearMetric));
    });

  // Bear deterministic selection (conservative risk & genuine contrast thresholds)
  if (
    isMetricAllowedForSector(report, "receivables_growth_yoy") &&
    arGrowth &&
    revGrowth &&
    arGrowth.value !== null &&
    revGrowth.value !== null &&
    arGrowth.value > revGrowth.value + 0.05
  ) {
    const challenge = relatedBull("receivables_growth_yoy");
    pushCalcArg(
      bearArgs,
      bearPrimaryRefs,
      "BEAR",
      `Receivables growth (${displayCalculationValue(arGrowth)}) outpaced revenue growth (${displayCalculationValue(revGrowth)}) in ${arGrowth.period.label}.`,
      [arGrowth, revGrowth],
      caveatForBear("receivables_growth_yoy"),
      challenge.length ? challenge : undefined,
    );
  }
  if (
    isMetricAllowedForSector(report, "operatingCashFlow_growth_yoy") &&
    niGrowth &&
    ocfGrowth &&
    niGrowth.value !== null &&
    ocfGrowth.value !== null &&
    ocfGrowth.value < niGrowth.value - 0.10
  ) {
    const challenge = relatedBull("operatingCashFlow_growth_yoy");
    pushCalcArg(
      bearArgs,
      bearPrimaryRefs,
      "BEAR",
      `Operating cash flow growth (${displayCalculationValue(ocfGrowth)}) trailed net income growth (${displayCalculationValue(niGrowth)}) in ${ocfGrowth.period.label}.`,
      [ocfGrowth, niGrowth],
      caveatForBear("operatingCashFlow_growth_yoy"),
      challenge.length ? challenge : undefined,
    );
  }
  if (isMetricAllowedForSector(report, "free_cash_flow") && fcfCalc && fcfCalc.value !== null && fcfCalc.value < 0) {
    const challenge = relatedBull("free_cash_flow");
    pushCalcArg(
      bearArgs,
      bearPrimaryRefs,
      "BEAR",
      `Free cash flow was negative (${displayCalculationValue(fcfCalc)}) in ${fcfCalc.period.label}.`,
      [fcfCalc],
      caveatForBear("free_cash_flow"),
      challenge.length ? challenge : undefined,
    );
  }
  if (revGrowth && revGrowth.value !== null && revGrowth.value < 0) {
    const challenge = relatedBull("revenue_growth_yoy");
    pushCalcArg(
      bearArgs,
      bearPrimaryRefs,
      "BEAR",
      `Revenue contracted (${displayCalculationValue(revGrowth)}) in ${revGrowth.period.label}.`,
      [revGrowth],
      caveatForBear("revenue_growth_yoy"),
      challenge.length ? challenge : undefined,
    );
  }
  if (
    isMetricAllowedForSector(report, "cash_conversion_ratio") &&
    cashConv &&
    cashConv.value !== null &&
    (cashConv.value < 0.70 || (cashConv.value < 0.95 && relatedBull("cash_conversion_ratio").length > 0))
  ) {
    const exactRatio = `${cashConv.value.toFixed(3)}x`;
    const challenge = relatedBull("cash_conversion_ratio");
    pushCalcArg(
      bearArgs,
      bearPrimaryRefs,
      "BEAR",
      `Cash conversion ratio was ${exactRatio} in ${cashConv.period.label}, below 1.000x of reported net income.`,
      [cashConv],
      caveatForBear("cash_conversion_ratio"),
      challenge.length ? challenge : undefined,
    );
  }
  if (isMetricAllowedForSector(report, "sloan_accrual_ratio") && sloan && sloan.value !== null && sloan.value > 0.05) {
    const challenge = relatedBull("sloan_accrual_ratio");
    pushCalcArg(
      bearArgs,
      bearPrimaryRefs,
      "BEAR",
      `Cash-flow accrual ratio was ${displayCalculationValue(sloan)} in ${sloan.period.label}, indicating earnings exceeded operating cash flow.`,
      [sloan],
      caveatForBear("sloan_accrual_ratio"),
      challenge.length ? challenge : undefined,
    );
  }
  if (isMetricAllowedForSector(report, "capex_to_ocf_ratio") && capexOcf && capexOcf.value !== null && capexOcf.value > 0.80) {
    const challenge = relatedBull("capex_to_ocf_ratio");
    pushCalcArg(
      bearArgs,
      bearPrimaryRefs,
      "BEAR",
      `Capital expenditures absorbed ${displayCalculationValue(capexOcf)} of operating cash flow in ${capexOcf.period.label}.`,
      [capexOcf],
      caveatForBear("capex_to_ocf_ratio"),
      challenge.length ? challenge : undefined,
    );
  }
  if (isMetricAllowedForSector(report, "altman_z_score") && altman && altman.value !== null && altman.value <= 2.99) {
    const challenge = relatedBull("altman_z_score");
    pushCalcArg(
      bearArgs,
      bearPrimaryRefs,
      "BEAR",
      `Altman Z-score was ${displayCalculationValue(altman)} in ${altman.period.label}, below the 2.99 safe-zone cutoff.`,
      [altman],
      caveatForBear("altman_z_score"),
      challenge.length ? challenge : undefined,
    );
  }

  // Surface any remaining finding calculation references
  for (const finding of findings.slice(0, 2)) {
    const refCalc = finding.calculationRefs
      .map((id) => calculations.find((c) => c.calcId === id))
      .find((c): c is Calculation => Boolean(c));
    if (refCalc && !bearPrimaryRefs.includes(refCalc.calcId)) {
      const challenge = relatedBull(refCalc.metric);
      pushCalcArg(
        bearArgs,
        bearPrimaryRefs,
        "BEAR",
        `Review signal triggered (${finding.signalName || finding.category}): ${finding.claim}`,
        [refCalc],
        finding.contradictoryEvidence || caveatForBear(refCalc.metric),
        challenge.length ? challenge : undefined,
      );
    }
  }

  // Explicit unresolved question topic & strictly topic-related evidence refs
  let unresolvedTopic: UnresolvedQuestionTopic = "revenue_durability";
  let unresolvedRefs: string[] = [];
  if (findings.length > 0 && findings[0].calculationRefs.length > 0) {
    const cat = (findings[0].signalName || findings[0].category).toLowerCase();
    unresolvedTopic = cat.includes("receivable")
      ? "receivables_collection"
      : cat.includes("cash")
        ? "cash_earnings_gap"
        : cat.includes("capex") || cat.includes("spending")
          ? "capex_intensity"
          : "signal_divergence";
    unresolvedRefs = findings[0].calculationRefs.slice(0, 3);
  } else if (cashConv && isMetricAllowedForSector(report, "cash_conversion_ratio")) {
    unresolvedTopic = "cash_earnings_gap";
    unresolvedRefs = [cashConv.calcId];
  } else if (revGrowth) {
    unresolvedTopic = "revenue_durability";
    unresolvedRefs = [revGrowth.calcId];
  } else {
    const fallbackFact = facts.find((f) => f.availability === "reported" && f.value !== null && (!latestEnd || f.period.endDate === latestEnd));
    unresolvedTopic = "missing_disclosures";
    unresolvedRefs = fallbackFact ? [fallbackFact.factId] : [];
  }

  return { bullArgs, bearArgs, bullPrimaryRefs, bearPrimaryRefs, unresolvedTopic, unresolvedRefs };
}

export function buildDeterministicDebate(
  report: Investigation,
  options?: {
    status?: DebateResponse["status"];
    label?: string;
    notice?: string;
    stages?: DebateResponse["stages"];
    missingEvidence?: string[];
  },
): DebateResponse {
  const scores = calculateFundamentalScores(report.calculations, report.findings, report.facts);
  const missingEvidence = options?.missingEvidence ?? collectMissingEvidence(report);
  const { bullArgs, bearArgs, bullPrimaryRefs, bearPrimaryRefs, unresolvedTopic, unresolvedRefs } =
    buildDeterministicArgs(report);
  const periodLabel =
    report.calculations[0]?.period.label ??
    report.facts.find((f) => f.period.endDate === report.version?.periodEnd)?.period.label ??
    "the latest annual period";

  const balance = deriveDeterministicBalance(bullArgs, bearArgs, scores);
  const defaultStage = (count: number): DebateStageStatus => ({
    state: "deterministic",
    code: "ok",
    reason: "Constructed directly from saved filing figures without calling an AI model.",
    claimCount: count,
  });

  return {
    company: report.company,
    displayName: report.displayName,
    runId: report.runId ?? report.version?.runId ?? "unsaved",
    periodEnd: report.version?.periodEnd ?? null,
    currency: report.version?.currency ?? report.facts[0]?.unit ?? "unknown",
    mode: "deterministic_fallback",
    status: options?.status ?? "fallback",
    label: options?.label ?? "Deterministic Evidence Comparison (No AI Used)",
    notice:
      options?.notice ??
      "No AI model was invoked. These competing evidence rows are selected deterministically from the saved filing version.",
    generatedAt: new Date().toISOString(),
    stages: options?.stages ?? {
      bull: defaultStage(bullArgs.length),
      bear: defaultStage(bearArgs.length),
      judge: defaultStage(unresolvedRefs.length),
    },
    bullCase: {
      summary: bullArgs.length
        ? `${bullArgs.length} favorable evidence row${bullArgs.length === 1 ? "" : "s"} selected deterministically from saved filings.`
        : "No favorable evidence rows met the deterministic criteria for this version.",
      stance: bullArgs.length ? "supported" : "insufficient_evidence",
      arguments: bullArgs,
      overallStrength: scores.bullScore,
      factors: scores.bullFactors,
    },
    bearCase: {
      summary: bearArgs.length
        ? `${bearArgs.length} risk or divergence row${bearArgs.length === 1 ? "" : "s"} selected deterministically from saved filings.`
        : "No automated risk thresholds triggered on this saved version; absence of flags does not rule out undisclosed risk.",
      stance: bearArgs.length ? "supported" : "insufficient_evidence",
      arguments: bearArgs,
      overallStrength: scores.bearScore,
      factors: scores.bearFactors,
    },
    judgeVerdict: {
      balance,
      evidenceQuality: scores.evidenceQuality,
      mostImportantUnresolvedQuestion: renderQuestionFromTopic(
        unresolvedTopic,
        report.displayName,
        periodLabel,
      ),
      unresolvedQuestionTopic: unresolvedTopic,
      explanation: renderJudgeExplanation(
        balance,
        report.displayName,
        bullArgs.length,
        bearArgs.length,
        Math.min(bullPrimaryRefs.length, 3),
        Math.min(bearPrimaryRefs.length, 3),
        "deterministic",
      ),
      unresolvedQuestionEvidenceRefs: unresolvedRefs,
      unresolvedQuestionEvidence: unresolvedRefs
        .map((ref) => buildJudgeEvidenceItem(report, ref))
        .filter((item): item is JudgeEvidenceItem => item !== null),
      weighedBullRefs: bullPrimaryRefs.slice(0, 3),
      weighedBearRefs: bearPrimaryRefs.slice(0, 3),
      bullScore: scores.bullScore,
      bearScore: scores.bearScore,
      bullFactors: scores.bullFactors,
      bearFactors: scores.bearFactors,
      evidenceQualityBasis: "deterministic_coverage",
      origin: "deterministic",
    },
    missingEvidence,
    scopeNote: SCOPE_NOTE,
  };
}

function isValidReportRef(report: Investigation, refId: string): boolean {
  const fact = report.facts.find(
    (f) => f.factId === refId && f.company === report.company && f.runId === report.runId && f.availability === "reported" && f.value !== null,
  );
  if (fact) return true;
  const calc = report.calculations.find(
    (c) => c.calcId === refId && c.company === report.company && c.runId === report.runId && c.value !== null,
  );
  return Boolean(calc);
}

const defaultCaller: DebateModelCaller = (stage, system, input, timeoutMs, authorStats) =>
  routedJSON(stage, system, input, timeoutMs, undefined, stage === "judge" ? authorStats : undefined);

/**
 * Executes the real three-stage Bull -> Bear -> Judge pipeline against an
 * immutable report snapshot.
 *
 * Guarantees:
 * - Never trusts any LLM output (including the Judge) as a truth checker.
 * - Rejects extra fields/prose/advice at schema level (.strict()).
 * - Validates every assertion deterministically against the pinned snapshot.
 * - Server-renders all displayed text from verified structured selections.
 * - Returns `ai_verified` (or `ai_mock_verified` for injected test mocks) ONLY
 *   when ALL three stages complete and pass deterministic validation.
 * - Clearly labels partial, unavailable, and deterministic fallback states.
 */
export async function generateStructuredAIDebate(
  report: Investigation,
  options: DebateOptions = {},
): Promise<DebateResponse> {
  const start = performance.now();
  const snapshot = structuredClone(report);
  const runId = snapshot.runId;
  const missingEvidence = collectMissingEvidence(snapshot);

  if (!runId || runId !== snapshot.version?.runId) {
    return buildDeterministicDebate(snapshot, {
      status: "unavailable",
      label: "Deterministic Evidence Comparison (Unsaved Version)",
      notice: "Open an immutable saved report version before running the three-stage AI debate.",
      missingEvidence,
      stages: {
        bull: { state: "skipped", code: "version", reason: "No immutable runId found.", claimCount: 0 },
        bear: { state: "skipped", code: "version", reason: "Skipped because version is not pinned.", claimCount: 0 },
        judge: { state: "skipped", code: "version", reason: "Skipped because version is not pinned.", claimCount: 0 },
      },
    });
  }

  const stageBudgetFor = (stage: DebateStageName): DebateStageBudget => ({
    maxPromptBytes: options.stageBudgets?.[stage]?.maxPromptBytes ?? STAGE_MAX_PROMPT_BYTES[stage],
    maxOutputTokens: options.stageBudgets?.[stage]?.maxOutputTokens ?? options.maxTokensCap ?? 0,
  });

  const defaultPinnedCaller: DebateModelCaller = (stage, system, input, timeoutMs, authorStats, routeOverride) => {
    const sb =
      stage === "bear" && routeOverride && options.bearFallbackBudget
        ? options.bearFallbackBudget
        : stageBudgetFor(stage);
    const pinnedRoute = routeOverride ?? options.pinnedRoutes?.[stage];
    const dispatchOptions: DispatchOptions | undefined =
      pinnedRoute || options.stageBudgets || options.maxTokensCap || options.dispatchGuard
        ? {
            ...(pinnedRoute ? { pinnedRoute } : {}),
            ...(sb.maxOutputTokens > 0 ? { maxTokensCap: sb.maxOutputTokens } : {}),
            maxPromptBytes: sb.maxPromptBytes,
            ...(options.dispatchGuard ? { dispatchGuard: options.dispatchGuard } : {}),
          }
        : undefined;
    return routedJSON(
      stage,
      system,
      input,
      timeoutMs,
      undefined,
      stage === "judge" ? authorStats : undefined,
      undefined,
      dispatchOptions,
    );
  };
  const isMock = options.isMock === true;

  // Fail closed on the real server route unless free-only routing is active
  // and Bull, Bear, and Judge each have eligible free-only routes.
  if (!options.caller) {
    if (!freeOnly()) {
      return buildDeterministicDebate(snapshot, {
        status: "unavailable",
        label: "AI Blocked · Free-Only Policy Required",
        notice: "AI debate failed closed because LLM_FREE_ONLY is disabled. Paid routes are blocked; showing deterministic evidence comparison from saved filings.",
        missingEvidence,
        stages: {
          bull: { state: "failed", code: "free_only_required", reason: safeProviderReason("free_only_required"), claimCount: 0 },
          bear: { state: "skipped", code: "skipped", reason: "Skipped because free-only policy check failed.", claimCount: 0 },
          judge: { state: "skipped", code: "skipped", reason: "Skipped because free-only policy check failed.", claimCount: 0 },
        },
      });
    }
    if (!options.pinnedRoutes && !debateReady()) {
      return buildDeterministicDebate(snapshot, {
        status: "fallback",
        label: "Deterministic Evidence Comparison (AI Not Configured)",
        notice: "No eligible free-only routes are configured for Bull, Bear, and Judge. Showing deterministic evidence comparison from saved filings.",
        missingEvidence,
        stages: {
          bull: { state: "failed", code: "disabled", reason: safeProviderReason("disabled"), claimCount: 0 },
          bear: { state: "skipped", code: "skipped", reason: "Skipped because Stage 1 (Bull) has no eligible free-only route.", claimCount: 0 },
          judge: { state: "skipped", code: "skipped", reason: "Skipped because Stage 1 (Bull) has no eligible free-only route.", claimCount: 0 },
        },
      });
    }
  }

  const origin: "ai_verified" | "ai_mock_verified" = isMock ? "ai_mock_verified" : "ai_verified";
  const totalBudget = Math.min(Math.max(options.totalTimeoutMs ?? 45000, 1000), 90000);
  const deadline = Math.min(start + totalBudget, options.deadline ?? Infinity);
  const remaining = () => Math.max(0, Math.floor(deadline - performance.now()));
  // Prompt preparation consumes time too. Recheck before dispatch and reject late results.
  const caller: DebateModelCaller = async (stage, system, input, budget, author, route) => {
    const left = remaining();
    const ms = Math.min(budget, left);
    if (ms <= 0) return { data: null, error: "timeout", stats: { role: stage, latencyMs: 0 } };
    // The provider aborts its own fetch. Bound the pipeline wait even if abort stalls.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<LLMCallResult<unknown>>((resolve) => {
      timer = setTimeout(() => resolve({
        data: null, error: "timeout", stats: { role: stage, latencyMs: left, causeCode: "timeout" },
      }), left);
    });
    try {
      const result = await Promise.race([
        (options.caller ?? defaultPinnedCaller)(stage, system, input, ms, author, route),
        expired,
      ]);
      return performance.now() >= deadline
        ? { data: null, error: "timeout", stats: { ...result.stats, causeCode: "timeout" } }
        : result;
    } finally {
      clearTimeout(timer);
    }
  };

  const catalogue = buildDebateCatalogue(snapshot);
  const hasAnyValidPoints = snapshot.facts.some(
    (f) => f.value !== null && Number.isFinite(f.value) && f.availability === "reported",
  ) || snapshot.calculations.some((c) => c.value !== null && Number.isFinite(c.value));
  if (!hasAnyValidPoints) {
    return buildDeterministicDebate(snapshot, {
      status: "unavailable",
      label: "Deterministic Evidence Comparison (Insufficient Filing Data)",
      notice: "This saved version has no reported numeric points to evaluate in an AI debate.",
      missingEvidence,
      stages: {
        bull: { state: "skipped", code: "unavailable", reason: "No reported numeric points available.", claimCount: 0 },
        bear: { state: "skipped", code: "unavailable", reason: "Skipped due to insufficient data.", claimCount: 0 },
        judge: { state: "skipped", code: "unavailable", reason: "Skipped due to insufficient data.", claimCount: 0 },
      },
    });
  }

  const promptSignals = buildCompactPromptSignals(snapshot);
  const promptMissing = buildCompactMissingEvidence(missingEvidence);
  const periodLabel = catalogue.periodLabel;

  const skippedStage = (reason: string): DebateStageStatus => ({
    state: "skipped",
    code: "skipped",
    reason,
    claimCount: 0,
  });

  // --- Stage 1: Bull ---
  options.onStageChange?.("bull", "Stage 1/3: Bull agent selecting supported favorable evidence...");
  const bullBudget = Math.ceil(remaining() / 3);
  if (bullBudget <= 0) {
    return buildDeterministicDebate(snapshot, {
      status: "unavailable",
      label: "AI Unavailable · Offline Fallback Displayed",
      notice: "The debate time budget expired before Stage 1 (Bull) started.",
      missingEvidence,
      stages: {
        bull: { state: "failed", code: "timeout", reason: "Time budget expired.", claimCount: 0 },
        bear: skippedStage("Skipped because Stage 1 (Bull) timed out."),
        judge: skippedStage("Skipped because Stage 1 (Bull) timed out."),
      },
    });
  }

  const bullStanceOptions: Array<"supported" | "insufficient_evidence"> =
    catalogue.bull.length > 0 ? ["supported", "insufficient_evidence"] : ["insufficient_evidence"];
  const bullMaxPromptBytes = stageBudgetFor("bull").maxPromptBytes;
  const bullPromptInput = buildBoundedPromptJson(
    {
      company: snapshot.company,
      period: periodLabel,
      stanceOptions: bullStanceOptions,
      maxSelections: 4,
      bullCandidates: catalogue.bull.map((c) => ({ id: c.id, kind: c.kind, summary: c.summary })),
      signals: promptSignals,
      missingEvidenceCount: promptMissing.total,
      missingEvidence: promptMissing.items,
    },
    BULL_STRUCTURED_INSTRUCTION,
    bullMaxPromptBytes,
    "bullCandidates",
  );

  let bullRes: LLMCallResult<unknown>;
  const bullStarted = performance.now();
  if (promptTotalBytes(BULL_STRUCTURED_INSTRUCTION, bullPromptInput) > bullMaxPromptBytes) {
    const pinned = options.pinnedRoutes?.bull;
    bullRes = {
      data: null,
      error: "quota",
      stats: {
        role: "bull",
        latencyMs: 0,
        ...(pinned ? { provider: pinned.provider, requestedModel: pinned.model } : {}),
        causeCode: "pre_dispatch_error",
      },
    };
  } else try {
    bullRes = await caller("bull", BULL_STRUCTURED_INSTRUCTION, bullPromptInput, bullBudget);
  } catch {
    const pinned = options.pinnedRoutes?.bull;
    bullRes = {
      data: null,
      error: "internal",
      stats: {
        role: "bull",
        latencyMs: Math.round(performance.now() - bullStarted),
        ...(pinned ? { provider: pinned.provider, requestedModel: pinned.model } : {}),
        causeCode: "pre_dispatch_error",
      },
    };
  }

  if (!isMock && options.pinnedRoutes && !bullRes.error && !matchesPin(bullRes.stats, options.pinnedRoutes.bull)) {
    bullRes.error = "disabled";
  }
  if (bullRes.error || bullRes.data == null) {
    const code = bullRes.error ?? "invalid_json";
    recordVerification(false);
    return buildDeterministicDebate(snapshot, {
      status: code === "disabled" ? "fallback" : "unavailable",
      label:
        code === "disabled"
          ? "Deterministic Evidence Comparison (AI Not Configured)"
          : "AI Unavailable · Deterministic Fallback Displayed",
      notice:
        code === "disabled"
          ? "No eligible free-only AI model is configured. Showing deterministic evidence comparison from saved filings."
          : `Stage 1 (Bull) could not complete (${safeProviderReason(code)}). Showing deterministic fallback — not AI output.`,
      missingEvidence,
      stages: {
        bull: {
          state: "failed",
          code,
          reason: safeProviderReason(code),
          claimCount: 0,
          stats: safeStats(bullRes.stats),
        },
        bear: skippedStage("Skipped because Stage 1 (Bull) did not complete."),
        judge: skippedStage("Skipped because Stage 1 (Bull) did not complete."),
      },
    });
  }

  const bullParsed = StructuredBullOutputSchema.safeParse(bullRes.data);
  if (!bullParsed.success) {
    recordVerification(false);
    return buildDeterministicDebate(snapshot, {
      status: "unavailable",
      label: "AI Rejected · Deterministic Fallback Displayed",
      notice: "Stage 1 (Bull) returned invalid structure or disallowed prose and was rejected by the deterministic gate. Showing deterministic fallback.",
      missingEvidence,
      stages: {
        bull: {
          state: "rejected",
          code: "schema",
          reason: "Expected strict JSON {stance, selectedIds} with no extra fields or prose.",
          claimCount: 0,
          stats: safeStats(bullRes.stats),
        },
        bear: skippedStage("Skipped because Stage 1 (Bull) failed schema validation."),
        judge: skippedStage("Skipped because Stage 1 (Bull) failed schema validation."),
      },
    });
  }

  if (bullParsed.data.stance === "supported" && bullParsed.data.selectedIds.length === 0) {
    recordVerification(false);
    return buildDeterministicDebate(snapshot, {
      status: "unavailable",
      label: "AI Rejected · Deterministic Fallback Displayed",
      notice: "Stage 1 (Bull) declared supported stance without any selections. Showing deterministic fallback.",
      missingEvidence,
      stages: {
        bull: {
          state: "rejected",
          code: "insufficient_evidence",
          reason: "Supported stance requires at least one verified candidate selection.",
          claimCount: 0,
          stats: safeStats(bullRes.stats),
        },
        bear: skippedStage("Skipped because Stage 1 (Bull) was rejected."),
        judge: skippedStage("Skipped because Stage 1 (Bull) was rejected."),
      },
    });
  }

  if (bullParsed.data.stance === "insufficient_evidence" && bullParsed.data.selectedIds.length > 0) {
    recordVerification(false);
    return buildDeterministicDebate(snapshot, {
      status: "unavailable",
      label: "AI Rejected · Deterministic Fallback Displayed",
      notice: "Stage 1 (Bull) returned a contradictory stance (insufficient_evidence with selections). Showing deterministic fallback.",
      missingEvidence,
      stages: {
        bull: {
          state: "rejected",
          code: "stance",
          reason: "insufficient_evidence stance must not include selectedIds.",
          claimCount: 0,
          stats: safeStats(bullRes.stats),
        },
        bear: skippedStage("Skipped because Stage 1 (Bull) was rejected."),
        judge: skippedStage("Skipped because Stage 1 (Bull) was rejected."),
      },
    });
  }

  const bullValidated = resolveValidatedBullClaims(snapshot, catalogue, bullParsed.data.selectedIds, origin);
  if (!bullValidated.ok) {
    recordVerification(false);
    return buildDeterministicDebate(snapshot, {
      status: "unavailable",
      label: "AI Rejected · Deterministic Fallback Displayed",
      notice: `Stage 1 (Bull) failed deterministic verification (${bullValidated.reason}). Showing deterministic fallback.`,
      missingEvidence,
      stages: {
        bull: {
          state: "rejected",
          code: bullValidated.code,
          reason: bullValidated.reason,
          claimCount: 0,
          rejectedChecks: bullValidated.rejectedChecks,
          stats: safeStats(bullRes.stats),
        },
        bear: skippedStage("Skipped because Stage 1 (Bull) failed verification."),
        judge: skippedStage("Skipped because Stage 1 (Bull) failed verification."),
      },
    });
  }

  const bullStage: DebateStageStatus = {
    state: "verified",
    code: "ok",
    claimCount: bullValidated.arguments.length,
    stats: safeStats(bullRes.stats),
  };
  const bullSelectedMap = bullValidated.selectedMap;

  // --- Stage 2: Bear ---
  options.onStageChange?.("bear", "Stage 2/3: Bear agent testing Bull case against supported risk evidence...");
  const bearBudget = options.bearFallbackRoute
    ? Math.floor(remaining() / 3)
    : Math.ceil(remaining() / 2);
  if (bearBudget <= 0) {
    recordVerification(false);
    return buildDeterministicDebate(snapshot, {
      status: "partial",
      label: "Partial AI Debate · Deterministic Fallback Displayed",
      notice: "Stage 1 (Bull) verified, but time budget expired before Stage 2 (Bear). Partial AI results are never shown as complete; displaying deterministic fallback.",
      missingEvidence,
      stages: {
        bull: bullStage,
        bear: { state: "failed", code: "timeout", reason: "Time budget expired.", claimCount: 0 },
        judge: skippedStage("Skipped because Stage 2 (Bear) timed out."),
      },
    });
  }

  const offeredBearList = buildBearOfferedCandidates(snapshot, catalogue, bullSelectedMap);
  const offeredBearById = new Map(offeredBearList.map((o) => [o.candidate.id, o]));
  const bearStanceOptions: Array<"supported" | "insufficient_evidence"> =
    offeredBearList.length > 0 ? ["supported", "insufficient_evidence"] : ["insufficient_evidence"];

  const bullSelectedForPrompt = [...bullSelectedMap.values()].map((b) => ({
    id: b.bullId,
    label: labelFor(b.metric),
    summary: b.statement,
    challengeOptionIds: offeredBearList
      .filter((o) => o.challengesBullIds.includes(b.bullId))
      .map((o) => o.candidate.id),
  }));

  const bearMaxPromptBytes = stageBudgetFor("bear").maxPromptBytes;
  const bearPromptInput = buildBoundedPromptJson(
    {
      company: snapshot.company,
      period: periodLabel,
      stanceOptions: bearStanceOptions,
      maxSelections: 4,
      bullSelected: bullSelectedForPrompt,
      bearCandidates: offeredBearList.map((o) => ({
        id: o.candidate.id,
        kind: o.kind,
        summary: o.candidate.summary,
        challengesBullIds: o.challengesBullIds,
      })),
      signals: promptSignals,
      missingEvidenceCount: promptMissing.total,
      missingEvidence: promptMissing.items,
    },
    BEAR_STRUCTURED_INSTRUCTION,
    bearMaxPromptBytes,
    "bearCandidates",
    (item) => item?.kind === "signal_risk",
  );

  let bearRes: LLMCallResult<unknown> & { stats: DebateCallStatsInternal };
  const bearStarted = performance.now();
  if (promptTotalBytes(BEAR_STRUCTURED_INSTRUCTION, bearPromptInput) > bearMaxPromptBytes) {
    const pinned = options.pinnedRoutes?.bear;
    bearRes = {
      data: null,
      error: "quota",
      stats: {
        role: "bear",
        latencyMs: 0,
        ...(pinned ? { provider: pinned.provider, requestedModel: pinned.model } : {}),
        causeCode: "pre_dispatch_error",
      },
    };
  } else try {
    bearRes = await caller("bear", BEAR_STRUCTURED_INSTRUCTION, bearPromptInput, bearBudget);
  } catch {
    const pinned = options.pinnedRoutes?.bear;
    bearRes = {
      data: null,
      error: "internal",
      stats: {
        role: "bear",
        latencyMs: Math.round(performance.now() - bearStarted),
        ...(pinned ? { provider: pinned.provider, requestedModel: pinned.model } : {}),
        causeCode: "pre_dispatch_error",
      },
    };
  }

  // Optional single bounded Bear fallback ONLY on transient 429 / upstream 5xx / network / timeout
  // when adequate time remains for both the fallback attempt and Judge.
  const bearFallbackRoute = options.bearFallbackRoute;
  const fallbackReason = bearFallbackRoute ? classifyTransientBearFallback(bearRes) : null;
  const pins = options.pinnedRoutes;
  const routeId = (r: Route) => `${r.provider}/${r.model}`;
  if (bearFallbackRoute && fallbackReason && pins &&
      bearRes.stats.provider === pins.bear.provider && bearRes.stats.requestedModel === pins.bear.model &&
      exactBearFailover(routeId(pins.bull), routeId(pins.bear), routeId(bearFallbackRoute), routeId(pins.judge))) {
    const remAfterPrimary = remaining();
    if (remAfterPrimary >= MIN_BEAR_FALLBACK_REMAINING_MS + MIN_JUDGE_RESERVE_MS) {
      const primaryBearRes = bearRes;
      const fallbackBudgetConfig = options.bearFallbackBudget ?? stageBudgetFor("bear");
      const bearFallbackTimeoutMs = Math.min(
        remAfterPrimary - MIN_JUDGE_RESERVE_MS,
        Math.ceil(remAfterPrimary / 2),
      );
      options.onStageChange?.("bear", "Stage 2/3: Primary Bear unavailable; trying pinned free Bear backup once...");
      let fallbackRes: LLMCallResult<unknown>;
      const fbStarted = performance.now();
      if (promptTotalBytes(BEAR_STRUCTURED_INSTRUCTION, bearPromptInput) > fallbackBudgetConfig.maxPromptBytes) {
        fallbackRes = {
          data: null,
          error: "quota",
          stats: {
            role: "bear",
            latencyMs: 0,
            provider: bearFallbackRoute.provider,
            requestedModel: bearFallbackRoute.model,
            causeCode: "pre_dispatch_error",
          },
        };
      } else {
        try {
          fallbackRes = await caller(
            "bear",
            BEAR_STRUCTURED_INSTRUCTION,
            bearPromptInput,
            bearFallbackTimeoutMs,
            undefined,
            bearFallbackRoute,
          );
        } catch {
          fallbackRes = {
            data: null,
            error: "internal",
            stats: {
              role: "bear",
              latencyMs: Math.round(performance.now() - fbStarted),
              provider: bearFallbackRoute.provider,
              requestedModel: bearFallbackRoute.model,
              causeCode: "pre_dispatch_error",
            },
          };
        }
      }
      bearRes = {
        ...fallbackRes,
        stats: {
          ...fallbackRes.stats,
          attempts: 2,
          totalLatencyMs: Math.round(performance.now() - bearStarted),
          fallbackUsed: true,
          fallbackReason,
          ...(primaryBearRes.stats.provider ? { primaryProvider: primaryBearRes.stats.provider } : {}),
          ...(primaryBearRes.stats.requestedModel ? { primaryRequestedModel: primaryBearRes.stats.requestedModel } : {}),
          ...(primaryBearRes.stats.status !== undefined ? { primaryStatus: primaryBearRes.stats.status } : {}),
          ...(primaryBearRes.error ? { primaryError: primaryBearRes.error } : {}),
          ...(primaryBearRes.stats.causeCode ? { primaryCauseCode: primaryBearRes.stats.causeCode } : {}),
        },
      };
    }
  }

  if (!isMock && options.pinnedRoutes && !bearRes.error && !matchesPin(bearRes.stats, bearRes.stats.fallbackUsed ? bearFallbackRoute! : options.pinnedRoutes.bear)) {
    bearRes.error = "disabled";
  }
  if (bearRes.error || bearRes.data == null) {
    const code = bearRes.error ?? "invalid_json";
    recordVerification(false);
    return buildDeterministicDebate(snapshot, {
      status: "partial",
      label: "Partial AI Debate · Deterministic Fallback Displayed",
      notice: `Stage 1 (Bull) verified, but Stage 2 (Bear) could not complete (${safeProviderReason(code)}). Displaying deterministic fallback.`,
      missingEvidence,
      stages: {
        bull: bullStage,
        bear: {
          state: "failed",
          code,
          reason: safeProviderReason(code),
          claimCount: 0,
          stats: safeStats(bearRes.stats),
        },
        judge: skippedStage("Skipped because Stage 2 (Bear) did not complete."),
      },
    });
  }

  const bearParsed = StructuredBearOutputSchema.safeParse(bearRes.data);
  if (!bearParsed.success) {
    recordVerification(false);
    return buildDeterministicDebate(snapshot, {
      status: "partial",
      label: "Partial AI Debate · Deterministic Fallback Displayed",
      notice: "Stage 1 (Bull) verified, but Stage 2 (Bear) failed strict schema validation. Displaying deterministic fallback.",
      missingEvidence,
      stages: {
        bull: bullStage,
        bear: {
          state: "rejected",
          code: "schema",
          reason: "Expected strict JSON {stance, selectedIds, challengesBullIds} with no extra fields or prose.",
          claimCount: 0,
          stats: safeStats(bearRes.stats),
        },
        judge: skippedStage("Skipped because Stage 2 (Bear) failed schema validation."),
      },
    });
  }

  if (bearParsed.data.stance === "supported" && bearParsed.data.selectedIds.length === 0) {
    recordVerification(false);
    return buildDeterministicDebate(snapshot, {
      status: "partial",
      label: "Partial AI Debate · Deterministic Fallback Displayed",
      notice: "Stage 1 (Bull) verified, but Stage 2 (Bear) declared supported stance without any selections. Displaying deterministic fallback.",
      missingEvidence,
      stages: {
        bull: bullStage,
        bear: {
          state: "rejected",
          code: "insufficient_evidence",
          reason: "Supported stance requires at least one verified candidate selection.",
          claimCount: 0,
          stats: safeStats(bearRes.stats),
        },
        judge: skippedStage("Skipped because Stage 2 (Bear) was rejected."),
      },
    });
  }

  if (
    bearParsed.data.stance === "insufficient_evidence" &&
    (bearParsed.data.selectedIds.length > 0 || bearParsed.data.challengesBullIds.length > 0)
  ) {
    recordVerification(false);
    return buildDeterministicDebate(snapshot, {
      status: "partial",
      label: "Partial AI Debate · Deterministic Fallback Displayed",
      notice: "Stage 1 (Bull) verified, but Stage 2 (Bear) returned a contradictory stance (insufficient_evidence with selections or challenges). Displaying deterministic fallback.",
      missingEvidence,
      stages: {
        bull: bullStage,
        bear: {
          state: "rejected",
          code: "stance",
          reason: "insufficient_evidence stance must not include selectedIds or challengesBullIds.",
          claimCount: 0,
          stats: safeStats(bearRes.stats),
        },
        judge: skippedStage("Skipped because Stage 2 (Bear) was rejected."),
      },
    });
  }

  const bearValidated = resolveValidatedBearClaims(
    snapshot,
    catalogue,
    offeredBearById,
    bullSelectedMap,
    bearParsed.data.selectedIds,
    bearParsed.data.challengesBullIds,
    origin,
  );
  if (!bearValidated.ok) {
    recordVerification(false);
    return buildDeterministicDebate(snapshot, {
      status: "partial",
      label: "Partial AI Debate · Deterministic Fallback Displayed",
      notice: `Stage 1 (Bull) verified, but Stage 2 (Bear) failed deterministic verification (${bearValidated.reason}). Displaying deterministic fallback.`,
      missingEvidence,
      stages: {
        bull: bullStage,
        bear: {
          state: "rejected",
          code: bearValidated.code,
          reason: bearValidated.reason,
          claimCount: 0,
          rejectedChecks: bearValidated.rejectedChecks,
          stats: safeStats(bearRes.stats),
        },
        judge: skippedStage("Skipped because Stage 2 (Bear) failed verification."),
      },
    });
  }

  const bearStage: DebateStageStatus = {
    state: "verified",
    code: "ok",
    claimCount: bearValidated.arguments.length,
    stats: safeStats(bearRes.stats),
  };
  const bearSelectedMap = bearValidated.selectedMap;

  // --- Stage 3: Judge ---
  options.onStageChange?.("judge", "Stage 3/3: Judge weighing verified Bull and Bear evidence...");
  const judgeBudget = remaining();
  if (judgeBudget <= 0) {
    recordVerification(false);
    return buildDeterministicDebate(snapshot, {
      status: "partial",
      label: "Partial AI Debate · Deterministic Fallback Displayed",
      notice: "Bull and Bear verified, but time budget expired before Stage 3 (Judge). Displaying deterministic fallback.",
      missingEvidence,
      stages: {
        bull: bullStage,
        bear: bearStage,
        judge: { state: "failed", code: "timeout", reason: "Time budget expired.", claimCount: 0 },
      },
    });
  }

  const bullCount = bullValidated.arguments.length;
  const bearCount = bearValidated.arguments.length;
  const allowedBalances: DebateBalance[] = [];
  if (bullCount > 0 && bullParsed.data.stance === "supported") allowedBalances.push("bull_stronger");
  if (bearCount > 0 && bearParsed.data.stance === "supported") allowedBalances.push("bear_stronger");
  if (bullCount > 0 && bearCount > 0) allowedBalances.push("equivalent");
  allowedBalances.push("insufficient_evidence");

  const prioritizedRefs = new Set<string>([
    ...bullValidated.primaryRefs,
    ...bearValidated.primaryRefs,
  ]);
  const { options: questionOptions, byId: questionEvidenceById } = buildJudgeQuestionOptions(
    snapshot,
    missingEvidence,
    prioritizedRefs,
  );

  const bullRefToId = new Map<string, string>();
  for (const [bid, info] of bullSelectedMap.entries()) bullRefToId.set(info.refId, bid);

  const judgeMaxPromptBytes = stageBudgetFor("judge").maxPromptBytes;
  const judgePromptInput = buildBoundedPromptJson(
    {
      company: snapshot.company,
      period: periodLabel,
      allowedBalances,
      maxSelections: 4,
      bullCase: {
        stance: bullParsed.data.stance,
        selected: [...bullSelectedMap.values()].map((b) => ({
          id: b.bullId,
          summary: b.statement,
        })),
      },
      bearCase: {
        stance: bearParsed.data.stance,
        selected: [...bearSelectedMap.values()].map((r) => ({
          id: r.bearId,
          summary: r.statement,
          challengesBullIds: r.challengesRefs
            .map((ref) => bullRefToId.get(ref))
            .filter((x): x is string => Boolean(x)),
        })),
      },
      signals: promptSignals,
      missingEvidenceCount: promptMissing.total,
      missingEvidence: promptMissing.items,
      questionOptions,
    },
    JUDGE_STRUCTURED_INSTRUCTION,
    judgeMaxPromptBytes,
    "questionOptions",
    (item) => item?.topic === "signal_divergence",
  );

  let judgeRes: LLMCallResult<unknown>;
  const judgeStarted = performance.now();
  if (promptTotalBytes(JUDGE_STRUCTURED_INSTRUCTION, judgePromptInput) > judgeMaxPromptBytes) {
    const pinned = options.pinnedRoutes?.judge;
    judgeRes = {
      data: null,
      error: "quota",
      stats: {
        role: "judge",
        latencyMs: 0,
        ...(pinned ? { provider: pinned.provider, requestedModel: pinned.model } : {}),
        causeCode: "pre_dispatch_error",
      },
    };
  } else try {
    judgeRes = await caller("judge", JUDGE_STRUCTURED_INSTRUCTION, judgePromptInput, judgeBudget, bullRes.stats);
  } catch {
    const pinned = options.pinnedRoutes?.judge;
    judgeRes = {
      data: null,
      error: "internal",
      stats: {
        role: "judge",
        latencyMs: Math.round(performance.now() - judgeStarted),
        ...(pinned ? { provider: pinned.provider, requestedModel: pinned.model } : {}),
        causeCode: "pre_dispatch_error",
      },
    };
  }

  if (judgeRes.error || judgeRes.data == null) {
    const code = judgeRes.error ?? "invalid_json";
    recordVerification(false);
    return buildDeterministicDebate(snapshot, {
      status: "partial",
      label: "Partial AI Debate · Deterministic Fallback Displayed",
      notice: `Bull and Bear verified, but Stage 3 (Judge) could not complete (${safeProviderReason(code)}). Displaying deterministic fallback.`,
      missingEvidence,
      stages: {
        bull: bullStage,
        bear: bearStage,
        judge: {
          state: "failed",
          code,
          reason: safeProviderReason(code),
          claimCount: 0,
          stats: safeStats(judgeRes.stats),
        },
      },
    });
  }

  if (!isMock && options.pinnedRoutes) {
    const judgeActualId = modelIdentity(judgeRes.stats.actualModel);
    const authorIds = [
      bullRes.stats.actualModel,
      bullRes.stats.requestedModel,
      bearRes.stats.actualModel,
      bearRes.stats.requestedModel,
      options.pinnedRoutes.bull.model,
      options.pinnedRoutes.bear.model,
      ...(options.bearFallbackRoute ? [options.bearFallbackRoute.model] : []),
    ].map(modelIdentity);
    if (!matchesPin(judgeRes.stats, options.pinnedRoutes.judge) || !judgeActualId || authorIds.includes(judgeActualId)) {
      recordVerification(false);
      return buildDeterministicDebate(snapshot, {
        status: "partial",
        label: "Partial AI Debate · Deterministic Fallback Displayed",
        notice: "Stage 3 (Judge) could not confirm its pinned independent model and was rejected to preserve Judge independence. Displaying deterministic fallback.",
        missingEvidence,
        stages: {
          bull: bullStage,
          bear: bearStage,
          judge: {
            state: "rejected",
            code: "disabled",
            reason: "Judge model identity must be distinct from both Bull and Bear.",
            claimCount: 0,
            stats: safeStats(judgeRes.stats),
          },
        },
      });
    }
  }

  const judgeParsed = StructuredJudgeOutputSchema.safeParse(judgeRes.data);
  if (!judgeParsed.success) {
    recordVerification(false);
    return buildDeterministicDebate(snapshot, {
      status: "partial",
      label: "Partial AI Debate · Deterministic Fallback Displayed",
      notice: "Bull and Bear verified, but Stage 3 (Judge) failed strict schema validation (extra fields or prose rejected). Displaying deterministic fallback.",
      missingEvidence,
      stages: {
        bull: bullStage,
        bear: bearStage,
        judge: {
          state: "rejected",
          code: "schema",
          reason: "Expected strict Judge JSON with typed topic and opaque selection IDs only.",
          claimCount: 0,
          stats: safeStats(judgeRes.stats),
        },
      },
    });
  }

  const judgeData = judgeParsed.data;
  const judgeRejections: { code: string; reason: string }[] = [];

  const seenWeighedBull = new Set<string>();
  const resolvedWeighedBullRefs: string[] = [];
  for (const bid of judgeData.weighedBullIds) {
    if (seenWeighedBull.has(bid)) {
      judgeRejections.push({ code: "duplicate", reason: "Judge repeated the same weighed Bull ID." });
      continue;
    }
    seenWeighedBull.add(bid);
    const info = bullSelectedMap.get(bid);
    if (!info) {
      const code = bearSelectedMap.has(bid) || questionEvidenceById.has(bid) || bid.startsWith("r_") || bid.startsWith("q_") ? "wrong_side" : "cross_stage";
      judgeRejections.push({ code, reason: "Judge weighed a Bull ID not present in the verified Bull case." });
      continue;
    }
    resolvedWeighedBullRefs.push(info.refId);
  }

  const seenWeighedBear = new Set<string>();
  const resolvedWeighedBearRefs: string[] = [];
  for (const rid of judgeData.weighedBearIds) {
    if (seenWeighedBear.has(rid)) {
      judgeRejections.push({ code: "duplicate", reason: "Judge repeated the same weighed Bear ID." });
      continue;
    }
    seenWeighedBear.add(rid);
    const info = bearSelectedMap.get(rid);
    if (!info) {
      const code = bullSelectedMap.has(rid) || questionEvidenceById.has(rid) || rid.startsWith("b_") || rid.startsWith("q_") ? "wrong_side" : "cross_stage";
      judgeRejections.push({ code, reason: "Judge weighed a Bear ID not present in the verified Bear case." });
      continue;
    }
    resolvedWeighedBearRefs.push(info.refId);
  }

  const seenQuestionIds = new Set<string>();
  const resolvedQuestionRefs: string[] = [];
  for (const qid of judgeData.questionEvidenceIds) {
    if (seenQuestionIds.has(qid)) {
      judgeRejections.push({ code: "duplicate", reason: "Judge repeated the same question evidence ID." });
      continue;
    }
    seenQuestionIds.add(qid);
    const resolved = questionEvidenceById.get(qid);
    if (!resolved) {
      const code =
        bullSelectedMap.has(qid) || bearSelectedMap.has(qid) || catalogue.bullById.has(qid) || catalogue.bearById.has(qid)
          ? "cross_stage"
          : "unknown_id";
      judgeRejections.push({
        code,
        reason:
          code === "cross_stage"
            ? "Judge cited a Bull or Bear selection ID instead of a question evidence ID."
            : "Judge cited an unknown question evidence ID not in the allowed options.",
      });
      continue;
    }
    if (resolved.topic !== judgeData.unresolvedQuestionTopic) {
      judgeRejections.push({
        code: "topic_mismatch",
        reason: "Judge cited a question evidence ID belonging to a different unresolved question topic.",
      });
      continue;
    }
    if (!isValidReportRef(snapshot, resolved.refId)) {
      judgeRejections.push({ code: "reference", reason: "Judge cited a question reference outside this saved version." });
      continue;
    }
    if (!isRefRelatedToTopic(snapshot, resolved.refId, judgeData.unresolvedQuestionTopic, missingEvidence)) {
      judgeRejections.push({
        code: "topic_mismatch",
        reason: `Judge question reference does not relate to topic "${judgeData.unresolvedQuestionTopic}".`,
      });
      continue;
    }
    resolvedQuestionRefs.push(resolved.refId);
  }

  if (judgeData.unresolvedQuestionTopic === "signal_divergence" && snapshot.findings.length === 0) {
    judgeRejections.push({ code: "topic_mismatch", reason: "Judge selected signal_divergence topic when no rule-based findings triggered." });
  }
  if (judgeData.unresolvedQuestionTopic === "missing_disclosures" && missingEvidence.length === 0) {
    judgeRejections.push({ code: "topic_mismatch", reason: "Judge selected missing_disclosures topic when no missing disclosures exist." });
  }

  // Coherent balance and weighted references
  if (bullCount === 0 && bearCount === 0 && judgeData.balance !== "insufficient_evidence") {
    judgeRejections.push({
      code: "coherence",
      reason: "Judge must return insufficient_evidence when neither Bull nor Bear has verified claims.",
    });
  }
  if (judgeData.balance === "bull_stronger") {
    if (bullCount === 0 || bullParsed.data.stance !== "supported") {
      judgeRejections.push({ code: "cross_stage", reason: "Judge cannot favor Bull without a supported verified Bull case." });
    } else if (resolvedWeighedBullRefs.length === 0) {
      judgeRejections.push({ code: "coherence", reason: "Judge balance bull_stronger requires at least one weighed Bull selection." });
    }
  }
  if (judgeData.balance === "bear_stronger") {
    if (bearCount === 0 || bearParsed.data.stance !== "supported") {
      judgeRejections.push({ code: "cross_stage", reason: "Judge cannot favor Bear without a supported verified Bear case." });
    } else if (resolvedWeighedBearRefs.length === 0) {
      judgeRejections.push({ code: "coherence", reason: "Judge balance bear_stronger requires at least one weighed Bear selection." });
    }
  }
  if (judgeData.balance === "equivalent") {
    if (bullCount === 0 || bearCount === 0) {
      judgeRejections.push({ code: "coherence", reason: "Judge balance equivalent requires verified claims on both Bull and Bear sides." });
    } else if (resolvedWeighedBullRefs.length === 0 || resolvedWeighedBearRefs.length === 0) {
      judgeRejections.push({ code: "coherence", reason: "Judge balance equivalent requires weighed selections from both Bull and Bear." });
    }
  }

  if (judgeRejections.length > 0) {
    recordVerification(false);
    return buildDeterministicDebate(snapshot, {
      status: "partial",
      label: "Partial AI Debate · Deterministic Fallback Displayed",
      notice: `Stage 3 (Judge) failed cross-stage or reference verification (${judgeRejections[0].reason}). Displaying deterministic fallback.`,
      missingEvidence,
      stages: {
        bull: bullStage,
        bear: bearStage,
        judge: {
          state: "rejected",
          code: judgeRejections[0].code,
          reason: judgeRejections[0].reason,
          claimCount: 0,
          rejectedChecks: judgeRejections.slice(0, 6),
          stats: safeStats(judgeRes.stats),
        },
      },
    });
  }

  // --- All 3 stages verified deterministically! ---
  recordVerification(true);
  const scores = calculateFundamentalScores(snapshot.calculations, snapshot.findings, snapshot.facts);
  const uniqueQuestionRefs = [...new Set(resolvedQuestionRefs)];
  const uniqueWeighedBull = [...new Set(resolvedWeighedBullRefs)];
  const uniqueWeighedBear = [...new Set(resolvedWeighedBearRefs)];
  const judgeEvidenceItems = uniqueQuestionRefs
    .map((ref) => buildJudgeEvidenceItem(snapshot, ref))
    .filter((item): item is JudgeEvidenceItem => item !== null);

  return {
    company: snapshot.company,
    displayName: snapshot.displayName,
    runId,
    periodEnd: snapshot.version?.periodEnd ?? null,
    currency: snapshot.version?.currency ?? snapshot.facts[0]?.unit ?? "unknown",
    mode: origin,
    status: "complete",
    label: isMock
      ? "Mock AI Debate (Verified · Test Mode)"
      : "Verified AI Debate (Bull → Bear → Judge)",
    notice: isMock
      ? "Executed with an injected mock provider in test mode. All selected claims passed deterministic checks."
      : "All three stages verified against this saved filing version.",
    generatedAt: new Date().toISOString(),
    stages: {
      bull: bullStage,
      bear: bearStage,
      judge: {
        state: "verified",
        code: "ok",
        claimCount: uniqueQuestionRefs.length,
        stats: safeStats(judgeRes.stats),
      },
    },
    bullCase: {
      summary: bullValidated.arguments.length
        ? `${bullValidated.arguments.length} favorable claim${bullValidated.arguments.length === 1 ? "" : "s"} verified against saved filings.`
        : "No favorable evidence selected for this version.",
      stance: bullParsed.data.stance,
      arguments: bullValidated.arguments,
      overallStrength: scores.bullScore,
      factors: scores.bullFactors,
    },
    bearCase: {
      summary: bearValidated.arguments.length
        ? `${bearValidated.arguments.length} risk or contrast claim${bearValidated.arguments.length === 1 ? "" : "s"} verified against saved filings.`
        : "No risk evidence selected (absence of flags does not rule out undisclosed risk).",
      stance: bearParsed.data.stance,
      arguments: bearValidated.arguments,
      overallStrength: scores.bearScore,
      factors: scores.bearFactors,
    },
    judgeVerdict: {
      balance: judgeData.balance,
      evidenceQuality: judgeData.evidenceQuality,
      mostImportantUnresolvedQuestion: renderQuestionFromTopic(
        judgeData.unresolvedQuestionTopic,
        snapshot.displayName,
        periodLabel,
      ),
      unresolvedQuestionTopic: judgeData.unresolvedQuestionTopic,
      explanation: renderJudgeExplanation(
        judgeData.balance,
        snapshot.displayName,
        bullValidated.arguments.length,
        bearValidated.arguments.length,
        uniqueWeighedBull.length,
        uniqueWeighedBear.length,
        origin,
      ),
      unresolvedQuestionEvidenceRefs: uniqueQuestionRefs,
      unresolvedQuestionEvidence: judgeEvidenceItems,
      weighedBullRefs: uniqueWeighedBull,
      weighedBearRefs: uniqueWeighedBear,
      bullScore: scores.bullScore,
      bearScore: scores.bearScore,
      bullFactors: scores.bullFactors,
      bearFactors: scores.bearFactors,
      evidenceQualityBasis: "ai_interpretation",
      origin,
    },
    missingEvidence,
    scopeNote: SCOPE_NOTE,
  };
}

function sameJsonValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function chipsEqual(actual: VerifiedEvidenceChip[], expected: VerifiedEvidenceChip[]): boolean {
  if (actual.length !== expected.length) return false;
  for (let i = 0; i < actual.length; i++) {
    const a = actual[i];
    const e = expected[i];
    if (
      a.metric !== e.metric ||
      a.label !== e.label ||
      a.value !== e.value ||
      a.period !== e.period ||
      a.reference !== e.reference ||
      a.refType !== e.refType ||
      a.role !== e.role
    ) {
      return false;
    }
  }
  return true;
}

function challengeLabelsEqual(
  actual: ChallengeLabel[] | undefined,
  expected: ChallengeLabel[],
): boolean {
  if (!actual || actual.length !== expected.length) return false;
  for (let i = 0; i < actual.length; i++) {
    if (
      actual[i].ref !== expected[i].ref ||
      actual[i].argId !== expected[i].argId ||
      actual[i].label !== expected[i].label
    ) {
      return false;
    }
  }
  return true;
}

function judgeEvidenceEqual(
  actual: JudgeEvidenceItem[] | undefined,
  expected: JudgeEvidenceItem[],
): boolean {
  if (!actual || actual.length !== expected.length) return false;
  for (let i = 0; i < actual.length; i++) {
    if (
      actual[i].ref !== expected[i].ref ||
      actual[i].label !== expected[i].label ||
      actual[i].period !== expected[i].period ||
      actual[i].value !== expected[i].value
    ) {
      return false;
    }
  }
  return true;
}

function hasUniqueStrings(values: string[]): boolean {
  return new Set(values).size === values.length;
}

/**
 * Strictly revalidates a persisted `ai_verified` DebateResponse against the
 * immutable current report snapshot and canonical debate catalogue.
 * Reconstructs every displayed field deterministically from verified opaque
 * catalogue matches — never trusting stored prose, values, labels, periods,
 * challenges, scores, or judge text. Returns null on any tampering or drift.
 */
export function verifyCanonicalDebateResponse(
  res: DebateResponse,
  report: Investigation,
): DebateResponse | null {
  const runId = report.runId;
  if (!runId || runId !== report.version?.runId) return null;

  const expectedPeriodEnd = report.version?.periodEnd ?? null;
  const expectedCurrency = report.version?.currency ?? report.facts[0]?.unit ?? "unknown";
  const expectedLabel = "Verified AI Debate (Bull → Bear → Judge)";
  const expectedNotice = "All three stages verified against this saved filing version.";

  if (
    res.status !== "complete" ||
    res.mode !== "ai_verified" ||
    res.company !== report.company ||
    res.displayName !== report.displayName ||
    res.runId !== runId ||
    res.periodEnd !== expectedPeriodEnd ||
    res.currency !== expectedCurrency ||
    res.label !== expectedLabel ||
    res.notice !== expectedNotice ||
    res.scopeNote !== SCOPE_NOTE ||
    Number.isNaN(Date.parse(res.generatedAt)) ||
    res.stages.bull.state !== "verified" ||
    res.stages.bear.state !== "verified" ||
    res.stages.judge.state !== "verified" ||
    res.stages.bull.code !== "ok" ||
    res.stages.bear.code !== "ok" ||
    res.stages.judge.code !== "ok" ||
    (res.stages.bull.rejectedChecks && res.stages.bull.rejectedChecks.length > 0) ||
    (res.stages.bear.rejectedChecks && res.stages.bear.rejectedChecks.length > 0) ||
    (res.stages.judge.rejectedChecks && res.stages.judge.rejectedChecks.length > 0)
  ) {
    return null;
  }

  const missingEvidence = collectMissingEvidence(report);
  if (!sameJsonValue(res.missingEvidence, missingEvidence)) return null;

  const catalogue = buildDebateCatalogue(report);
  const scores = calculateFundamentalScores(report.calculations, report.findings, report.facts);

  // --- Stage 1: Reconstruct & verify Bull against canonical catalogue ---
  if (res.bullCase.arguments.length > 4) return null;
  const bullExpectedStance = res.bullCase.arguments.length > 0 ? "supported" : "insufficient_evidence";
  if (res.bullCase.stance !== bullExpectedStance) return null;
  if (res.bullCase.overallStrength !== scores.bullScore) return null;
  if (!sameJsonValue(res.bullCase.factors, scores.bullFactors)) return null;

  const bullUsedIds = new Set<string>();
  const bullUsedRefKeys = new Set<string>();
  const bullSelectedMap = new Map<string, { bullId: string; argId: string; refId: string; metric: string; statement: string }>();
  const bullSelectedByRef = new Map<string, { bullId: string; argId: string; refId: string; metric: string; statement: string }>();
  const bullPrimaryRefs: string[] = [];
  const canonicalBullArgs: VerifiedDebateArgument[] = [];

  for (let i = 0; i < res.bullCase.arguments.length; i++) {
    const arg = res.bullCase.arguments[i];
    const expectedArgId = `BULL-${i + 1}`;
    if (
      arg.id !== expectedArgId ||
      arg.origin !== "ai_verified" ||
      arg.challengesRefs !== undefined ||
      arg.challengeLabels !== undefined
    ) {
      return null;
    }

    let matched: {
      cand: DebateCandidate;
      statement: string;
      chips: VerifiedEvidenceChip[];
      caveat: string;
    } | null = null;

    for (const cand of catalogue.bull) {
      if (bullUsedIds.has(cand.id) || bullUsedRefKeys.has(cand.referencesKey)) continue;
      const checked = checkAssertion(report, cand.assertion);
      if (!checked.pass || !isFavorableAssertion(report, cand.assertion)) continue;
      const chips = buildChipsForAssertion(report, cand.assertion, checked.references);
      if (!chips.length) continue;
      const caveat = caveatForBull(cand.assertion.current.metric);
      if (
        arg.statement === checked.statement &&
        arg.caveat === caveat &&
        chipsEqual(arg.evidence, chips)
      ) {
        matched = { cand, statement: checked.statement, chips, caveat };
        break;
      }
    }

    if (!matched) return null;
    bullUsedIds.add(matched.cand.id);
    bullUsedRefKeys.add(matched.cand.referencesKey);
    const info = {
      bullId: matched.cand.id,
      argId: expectedArgId,
      refId: matched.cand.assertion.current.refId,
      metric: matched.cand.assertion.current.metric,
      statement: matched.statement,
    };
    bullSelectedMap.set(matched.cand.id, info);
    bullSelectedByRef.set(info.refId, info);
    bullPrimaryRefs.push(info.refId);
    canonicalBullArgs.push({
      id: expectedArgId,
      statement: matched.statement,
      evidence: matched.chips,
      caveat: matched.caveat,
      origin: "ai_verified",
    });
  }

  const expectedBullSummary = canonicalBullArgs.length
    ? `${canonicalBullArgs.length} favorable claim${canonicalBullArgs.length === 1 ? "" : "s"} verified against saved filings.`
    : "No favorable evidence selected for this version.";
  if (res.bullCase.summary !== expectedBullSummary) return null;
  if (res.stages.bull.claimCount !== canonicalBullArgs.length) return null;

  // --- Stage 2: Reconstruct & verify Bear against offered catalogue & Bull challenges ---
  if (res.bearCase.arguments.length > 4) return null;
  const bearExpectedStance = res.bearCase.arguments.length > 0 ? "supported" : "insufficient_evidence";
  if (res.bearCase.stance !== bearExpectedStance) return null;
  if (res.bearCase.overallStrength !== scores.bearScore) return null;
  if (!sameJsonValue(res.bearCase.factors, scores.bearFactors)) return null;

  const offeredBearList = buildBearOfferedCandidates(report, catalogue, bullSelectedMap);
  const bearUsedIds = new Set<string>();
  const bearUsedRefKeys = new Set<string>();
  const matchedBearEntries: Array<{
    cand: BearDebateCandidate;
    argId: string;
    statement: string;
    chips: VerifiedEvidenceChip[];
    caveat: string;
    challengeBullIds: string[];
    challengeRefs: string[];
    challengeLabels: ChallengeLabel[];
  }> = [];
  const bearSelectedByRef = new Map<string, { bearId: string; argId: string; refId: string; metric: string; statement: string }>();
  const bearPrimaryRefs: string[] = [];
  const globalChallengeBullIds = new Set<string>();

  for (let i = 0; i < res.bearCase.arguments.length; i++) {
    const arg = res.bearCase.arguments[i];
    const expectedArgId = `BEAR-${i + 1}`;
    if (arg.id !== expectedArgId || arg.origin !== "ai_verified") return null;

    let matched: {
      cand: BearDebateCandidate;
      statement: string;
      chips: VerifiedEvidenceChip[];
      caveat: string;
    } | null = null;

    for (const offered of offeredBearList) {
      const cand = offered.candidate;
      if (bearUsedIds.has(cand.id) || bearUsedRefKeys.has(cand.referencesKey)) continue;
      if (!isMetricAllowedForSector(report, cand.assertion.current.metric)) continue;
      if (!isLatestAnnual(report, cand.assertion.current.period.endDate)) continue;
      const checked = checkAssertion(report, cand.assertion);
      if (!checked.pass) continue;
      const chips = buildChipsForAssertion(report, cand.assertion, checked.references);
      if (!chips.length) continue;
      const caveat = caveatForBear(cand.assertion.current.metric);
      if (
        arg.statement === checked.statement &&
        arg.caveat === caveat &&
        chipsEqual(arg.evidence, chips)
      ) {
        matched = { cand, statement: checked.statement, chips, caveat };
        break;
      }
    }

    if (!matched) return null;
    const standaloneOk = isStandaloneRiskAssertion(report, matched.cand.assertion);
    const challengeRefs = arg.challengesRefs ?? [];
    if (arg.challengesRefs !== undefined) {
      if (challengeRefs.length === 0 || !hasUniqueStrings(challengeRefs)) return null;
    } else if (arg.challengeLabels !== undefined) {
      return null;
    }

    const expectedLabels: ChallengeLabel[] = [];
    const challengeBullIds: string[] = [];
    for (const ref of challengeRefs) {
      const bullInfo = bullSelectedByRef.get(ref);
      if (!bullInfo) return null;
      if (!isContrastThresholdMet(report, matched.cand.assertion, bullInfo.metric)) return null;
      expectedLabels.push({ ref: bullInfo.refId, argId: bullInfo.argId, label: labelFor(bullInfo.metric) });
      challengeBullIds.push(bullInfo.bullId);
      globalChallengeBullIds.add(bullInfo.bullId);
    }

    if (challengeRefs.length > 0 && !challengeLabelsEqual(arg.challengeLabels, expectedLabels)) {
      return null;
    }
    if (!standaloneOk && challengeRefs.length === 0) return null;

    bearUsedIds.add(matched.cand.id);
    bearUsedRefKeys.add(matched.cand.referencesKey);
    const info = {
      bearId: matched.cand.id,
      argId: expectedArgId,
      refId: matched.cand.assertion.current.refId,
      metric: matched.cand.assertion.current.metric,
      statement: matched.statement,
    };
    bearSelectedByRef.set(info.refId, info);
    bearPrimaryRefs.push(info.refId);
    matchedBearEntries.push({
      cand: matched.cand,
      argId: expectedArgId,
      statement: matched.statement,
      chips: matched.chips,
      caveat: matched.caveat,
      challengeBullIds,
      challengeRefs,
      challengeLabels: expectedLabels,
    });
  }

  // Enforce global Bear challenge cap & exact cross-claim consistency with resolveValidatedBearClaims
  if (globalChallengeBullIds.size > 4) return null;
  for (const entry of matchedBearEntries) {
    const expectedGlobalMatches = [...globalChallengeBullIds].filter((bid) => {
      const bullInfo = bullSelectedMap.get(bid);
      return Boolean(bullInfo && isContrastThresholdMet(report, entry.cand.assertion, bullInfo.metric));
    });
    if (
      expectedGlobalMatches.length !== entry.challengeBullIds.length ||
      !expectedGlobalMatches.every((bid) => entry.challengeBullIds.includes(bid))
    ) {
      return null;
    }
  }

  const canonicalBearArgs: VerifiedDebateArgument[] = matchedBearEntries.map((entry) => ({
    id: entry.argId,
    statement: entry.statement,
    evidence: entry.chips,
    caveat: entry.caveat,
    ...(entry.challengeRefs.length > 0
      ? { challengesRefs: [...entry.challengeRefs], challengeLabels: entry.challengeLabels.map((l) => ({ ...l })) }
      : {}),
    origin: "ai_verified",
  }));

  const expectedBearSummary = canonicalBearArgs.length
    ? `${canonicalBearArgs.length} risk or contrast claim${canonicalBearArgs.length === 1 ? "" : "s"} verified against saved filings.`
    : "No risk evidence selected (absence of flags does not rule out undisclosed risk).";
  if (res.bearCase.summary !== expectedBearSummary) return null;
  if (res.stages.bear.claimCount !== canonicalBearArgs.length) return null;

  // --- Stage 3: Reconstruct & verify Judge verdict, topic, evidence & weighted refs ---
  const jv = res.judgeVerdict;
  if (jv.origin !== "ai_verified") return null;
  if (jv.evidenceQualityBasis !== "ai_interpretation") return null;
  const topic = jv.unresolvedQuestionTopic;
  if (!topic) return null;
  if (topic === "signal_divergence" && report.findings.length === 0) return null;
  if (topic === "missing_disclosures" && missingEvidence.length === 0) return null;

  if (jv.bullScore !== scores.bullScore || jv.bearScore !== scores.bearScore) return null;
  if (!sameJsonValue(jv.bullFactors, scores.bullFactors) || !sameJsonValue(jv.bearFactors, scores.bearFactors)) {
    return null;
  }

  if (jv.weighedBullRefs.length > 4 || !hasUniqueStrings(jv.weighedBullRefs)) return null;
  for (const ref of jv.weighedBullRefs) {
    if (!bullSelectedByRef.has(ref)) return null;
  }
  if (jv.weighedBearRefs.length > 4 || !hasUniqueStrings(jv.weighedBearRefs)) return null;
  for (const ref of jv.weighedBearRefs) {
    if (!bearSelectedByRef.has(ref)) return null;
  }

  const bullCount = canonicalBullArgs.length;
  const bearCount = canonicalBearArgs.length;
  if (bullCount === 0 && bearCount === 0 && jv.balance !== "insufficient_evidence") return null;
  if (jv.balance === "bull_stronger" && (bullCount === 0 || res.bullCase.stance !== "supported" || jv.weighedBullRefs.length === 0)) {
    return null;
  }
  if (jv.balance === "bear_stronger" && (bearCount === 0 || res.bearCase.stance !== "supported" || jv.weighedBearRefs.length === 0)) {
    return null;
  }
  if (jv.balance === "equivalent" && (bullCount === 0 || bearCount === 0 || jv.weighedBullRefs.length === 0 || jv.weighedBearRefs.length === 0)) {
    return null;
  }

  const prioritizedRefs = new Set<string>([...bullPrimaryRefs, ...bearPrimaryRefs]);
  const { options: questionOptions } = buildJudgeQuestionOptions(report, missingEvidence, prioritizedRefs);
  const topicOption = questionOptions.find((o) => o.topic === topic);
  if (!topicOption) return null;
  const allowedTopicRefs = new Set<string>();
  const { byId: questionById } = buildJudgeQuestionOptions(report, missingEvidence, prioritizedRefs);
  for (const ev of topicOption.evidenceOptions) {
    const resolved = questionById.get(ev.id);
    if (resolved) allowedTopicRefs.add(resolved.refId);
  }

  if (
    jv.unresolvedQuestionEvidenceRefs.length < 1 ||
    jv.unresolvedQuestionEvidenceRefs.length > 4 ||
    !hasUniqueStrings(jv.unresolvedQuestionEvidenceRefs)
  ) {
    return null;
  }
  for (const ref of jv.unresolvedQuestionEvidenceRefs) {
    if (!isValidReportRef(report, ref)) return null;
    if (!allowedTopicRefs.has(ref)) return null;
    if (!isRefRelatedToTopic(report, ref, topic, missingEvidence)) return null;
  }

  const canonicalJudgeEvidence = jv.unresolvedQuestionEvidenceRefs
    .map((ref) => buildJudgeEvidenceItem(report, ref))
    .filter((item): item is JudgeEvidenceItem => item !== null);
  if (canonicalJudgeEvidence.length !== jv.unresolvedQuestionEvidenceRefs.length) return null;
  if (!judgeEvidenceEqual(jv.unresolvedQuestionEvidence, canonicalJudgeEvidence)) return null;

  const expectedQuestion = renderQuestionFromTopic(topic, report.displayName, catalogue.periodLabel);
  if (jv.mostImportantUnresolvedQuestion !== expectedQuestion) return null;

  const expectedExplanation = renderJudgeExplanation(
    jv.balance,
    report.displayName,
    bullCount,
    bearCount,
    jv.weighedBullRefs.length,
    jv.weighedBearRefs.length,
    "ai_verified",
  );
  if (jv.explanation !== expectedExplanation) return null;
  if (res.stages.judge.claimCount !== jv.unresolvedQuestionEvidenceRefs.length) return null;

  return {
    company: report.company,
    displayName: report.displayName,
    runId,
    periodEnd: expectedPeriodEnd,
    currency: expectedCurrency,
    mode: "ai_verified",
    status: "complete",
    label: expectedLabel,
    notice: expectedNotice,
    generatedAt: res.generatedAt,
    cached: true,
    stages: {
      bull: {
        state: "verified",
        code: "ok",
        claimCount: canonicalBullArgs.length,
        ...(res.stages.bull.stats ? { stats: { ...res.stages.bull.stats } } : {}),
      },
      bear: {
        state: "verified",
        code: "ok",
        claimCount: canonicalBearArgs.length,
        ...(res.stages.bear.stats ? { stats: { ...res.stages.bear.stats } } : {}),
      },
      judge: {
        state: "verified",
        code: "ok",
        claimCount: jv.unresolvedQuestionEvidenceRefs.length,
        ...(res.stages.judge.stats ? { stats: { ...res.stages.judge.stats } } : {}),
      },
    },
    bullCase: {
      summary: expectedBullSummary,
      stance: bullExpectedStance,
      arguments: canonicalBullArgs,
      overallStrength: scores.bullScore,
      factors: structuredClone(scores.bullFactors),
    },
    bearCase: {
      summary: expectedBearSummary,
      stance: bearExpectedStance,
      arguments: canonicalBearArgs,
      overallStrength: scores.bearScore,
      factors: structuredClone(scores.bearFactors),
    },
    judgeVerdict: {
      balance: jv.balance,
      evidenceQuality: jv.evidenceQuality,
      mostImportantUnresolvedQuestion: expectedQuestion,
      unresolvedQuestionTopic: topic,
      explanation: expectedExplanation,
      unresolvedQuestionEvidenceRefs: [...jv.unresolvedQuestionEvidenceRefs],
      unresolvedQuestionEvidence: canonicalJudgeEvidence,
      weighedBullRefs: [...jv.weighedBullRefs],
      weighedBearRefs: [...jv.weighedBearRefs],
      bullScore: scores.bullScore,
      bearScore: scores.bearScore,
      bullFactors: structuredClone(scores.bullFactors),
      bearFactors: structuredClone(scores.bearFactors),
      evidenceQualityBasis: "ai_interpretation",
      origin: "ai_verified",
    },
    missingEvidence,
    scopeNote: SCOPE_NOTE,
  };
}

/**
 * Bounded per-process cache, per-key in-flight deduplication, and global
 * concurrency cap for immutable version-scoped AI debates.
 */
export class DebateCoordinator {
  private readonly cache = new Map<string, DebateResponse>();
  private readonly inFlight = new Map<string, Promise<DebateResponse>>();
  private activeCount = 0;

  constructor(
    private readonly maxCacheEntries = 50,
    private readonly maxConcurrent = 2,
  ) {}

  getCached(key: string): DebateResponse | undefined {
    const entry = this.cache.get(key);
    if (!entry) return undefined;
    // Refresh recency order for bounded LRU eviction.
    this.cache.delete(key);
    this.cache.set(key, entry);
    return structuredClone({ ...entry, cached: true });
  }

  async run(
    key: string,
    report: Investigation,
    options: DebateOptions = {},
  ): Promise<{ busy: true } | { busy: false; result: DebateResponse }> {
    const cached = this.getCached(key);
    if (cached) return { busy: false, result: cached };

    const pending = this.inFlight.get(key);
    if (pending) {
      const result = await pending;
      return { busy: false, result: structuredClone({ ...result, cached: true }) };
    }

    if (this.activeCount >= this.maxConcurrent) {
      return { busy: true };
    }

    this.activeCount++;
    const promise = generateStructuredAIDebate(report, options)
      .then((res) => {
        // Cache ONLY complete verified results — never cache partial/failed/fallback runs.
        if (res.status === "complete" && (res.mode === "ai_verified" || res.mode === "ai_mock_verified")) {
          if (this.cache.size >= this.maxCacheEntries) {
            const oldest = this.cache.keys().next().value;
            if (oldest !== undefined) this.cache.delete(oldest);
          }
          this.cache.set(key, structuredClone(res));
        }
        return res;
      })
      .finally(() => {
        this.activeCount--;
        this.inFlight.delete(key);
      });

    this.inFlight.set(key, promise);
    const result = await promise;
    return { busy: false, result: structuredClone(result) };
  }

  clear(): void {
    this.cache.clear();
  }
}

export function debateResponseToLegacyDebate(res: DebateResponse): import("../../../shared/types/index.js").Debate {
  return {
    bullCase: {
      arguments: res.bullCase.arguments.map((a) => ({
        argument: a.statement,
        evidence: a.evidence.map((e) => ({ metric: e.label, value: e.value, reference: e.reference })),
        caveat: a.caveat,
      })),
      overallStrength: res.bullCase.overallStrength,
      factors: res.bullCase.factors,
    },
    bearCase: {
      arguments: res.bearCase.arguments.map((a) => ({
        argument: a.statement,
        evidence: a.evidence.map((e) => ({ metric: e.label, value: e.value, reference: e.reference })),
        caveat: a.caveat,
      })),
      overallStrength: res.bearCase.overallStrength,
      factors: res.bearCase.factors,
    },
    judgeVerdict: {
      evidenceQuality: res.judgeVerdict.evidenceQuality,
      mostImportantUnresolvedQuestion: res.judgeVerdict.mostImportantUnresolvedQuestion,
      explanation: res.judgeVerdict.explanation,
      unresolvedQuestionEvidenceRefs: res.judgeVerdict.unresolvedQuestionEvidenceRefs,
      evidenceRefs: [...res.judgeVerdict.weighedBullRefs, ...res.judgeVerdict.weighedBearRefs],
      bullScore: res.judgeVerdict.bullScore,
      bearScore: res.judgeVerdict.bearScore,
      bullFactors: res.judgeVerdict.bullFactors,
      bearFactors: res.judgeVerdict.bearFactors,
    },
    mode: res.mode === "ai_verified" ? "ai_verified" : "deterministic_fallback",
    runId: res.runId,
  };
}
