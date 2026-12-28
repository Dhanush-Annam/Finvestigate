import { z } from "zod";
import { ScoreFactorSchema, SeveritySchema } from "./types/index.js";

const candidateId = z.string().trim().min(1).max(64).regex(/^[a-zA-Z0-9_-]+$/);

export const DebateStageNameSchema = z.enum(["bull", "bear", "judge"]);
export type DebateStageName = z.infer<typeof DebateStageNameSchema>;

export const DebateBalanceSchema = z.enum([
  "bull_stronger",
  "bear_stronger",
  "equivalent",
  "insufficient_evidence",
]);
export type DebateBalance = z.infer<typeof DebateBalanceSchema>;

export const UnresolvedQuestionTopicSchema = z.enum([
  "cash_earnings_gap",
  "receivables_collection",
  "margin_sustainability",
  "capex_intensity",
  "revenue_durability",
  "balance_sheet_leverage",
  "signal_divergence",
  "missing_disclosures",
]);
export type UnresolvedQuestionTopic = z.infer<typeof UnresolvedQuestionTopicSchema>;

/**
 * Strict structured output required from Stage 1 (Bull).
 * Bull selects opaque prevalidated candidate IDs only — never raw numbers,
 * reference structures, or free-form prose.
 */
export const StructuredBullOutputSchema = z.object({
  stance: z.enum(["supported", "insufficient_evidence"]),
  selectedIds: z.array(candidateId).max(4),
}).strict();
export type StructuredBullOutput = z.infer<typeof StructuredBullOutputSchema>;

/**
 * Strict structured output required from Stage 2 (Bear).
 * Bear selects opaque prevalidated candidate IDs and may cite verified Bull
 * selection IDs in challengesBullIds only when a selected Bear claim has a
 * valid contrast relationship to that Bull claim.
 */
export const StructuredBearOutputSchema = z.object({
  stance: z.enum(["supported", "insufficient_evidence"]),
  selectedIds: z.array(candidateId).max(4),
  challengesBullIds: z.array(candidateId).max(4).default([]),
}).strict();
export type StructuredBearOutput = z.infer<typeof StructuredBearOutputSchema>;

/**
 * Strict structured output required from Stage 3 (Judge).
 * Judge weighs verified Bull and Bear selection IDs and picks an allowed
 * typed unresolved question topic plus opaque evidence IDs scoped to that topic.
 * The Judge is never relied on alone as a truth checker.
 */
export const StructuredJudgeOutputSchema = z.object({
  balance: DebateBalanceSchema,
  evidenceQuality: SeveritySchema,
  weighedBullIds: z.array(candidateId).max(4).default([]),
  weighedBearIds: z.array(candidateId).max(4).default([]),
  unresolvedQuestionTopic: UnresolvedQuestionTopicSchema,
  questionEvidenceIds: z.array(candidateId).min(1).max(4),
}).strict();
export type StructuredJudgeOutput = z.infer<typeof StructuredJudgeOutputSchema>;

export const DebateModeSchema = z.enum([
  "ai_verified",
  "ai_mock_verified",
  "deterministic_fallback",
]);
export type DebateMode = z.infer<typeof DebateModeSchema>;

export const DebateOverallStatusSchema = z.enum([
  "complete",
  "partial",
  "unavailable",
  "fallback",
]);
export type DebateOverallStatus = z.infer<typeof DebateOverallStatusSchema>;

export const DebateStageStateSchema = z.enum([
  "verified",
  "rejected",
  "failed",
  "skipped",
  "deterministic",
]);
export type DebateStageState = z.infer<typeof DebateStageStateSchema>;

export const DebateNetworkCauseSchema = z.enum([
  "timeout",
  "abort",
  "rate_limited",
  "pre_dispatch_error",
  "redirect_blocked",
  "dns_error",
  "connection_refused",
  "connection_reset",
  "socket_error",
  "tls_error",
  "headers_timeout",
  "body_timeout",
  "connect_timeout",
  "response_read_error",
  "unknown_network",
]);
export type DebateNetworkCause = z.infer<typeof DebateNetworkCauseSchema>;

export const DebateFallbackReasonSchema = z.enum([
  "output_length",
  "rate_limited",
  "quota_429",
  "upstream_5xx",
  "network",
  "timeout",
]);
export type DebateFallbackReason = z.infer<typeof DebateFallbackReasonSchema>;

export const DebateCallStatsSchema = z.object({
  latencyMs: z.number(),
  role: z.string().optional(),
  attempts: z.number().optional(),
  totalLatencyMs: z.number().optional(),
  promptTokens: z.number().optional(),
  candidatesTokens: z.number().optional(),
  totalTokens: z.number().optional(),
  provider: z.string().optional(),
  requestedModel: z.string().optional(),
  actualModel: z.string().optional(),
  status: z.number().optional(),
  causeCode: DebateNetworkCauseSchema.optional(),
  fallbackUsed: z.boolean().optional(),
  fallbackReason: DebateFallbackReasonSchema.optional(),
  primaryProvider: z.string().optional(),
  primaryRequestedModel: z.string().optional(),
  primaryActualModel: z.string().optional(),
  primaryFinishReason: z.literal("length").optional(),
  primaryStatus: z.number().optional(),
  primaryError: z.string().optional(),
  primaryCauseCode: DebateNetworkCauseSchema.optional(),
}).strict();
export type DebateCallStats = z.infer<typeof DebateCallStatsSchema>;

export const DebateRejectionItemSchema = z.object({
  code: z.string(),
  reason: z.string(),
});

export const DebateStageStatusSchema = z.object({
  state: DebateStageStateSchema,
  code: z.string().optional(),
  reason: z.string().optional(),
  claimCount: z.number().int().min(0).default(0),
  rejectedChecks: z.array(DebateRejectionItemSchema).optional(),
  stats: DebateCallStatsSchema.optional(),
}).strict();
export type DebateStageStatus = z.infer<typeof DebateStageStatusSchema>;

export const VerifiedEvidenceChipSchema = z.object({
  metric: z.string(),
  label: z.string(),
  value: z.string(),
  period: z.string(),
  reference: z.string(),
  refType: z.enum(["FACT", "CALCULATION"]),
  role: z.enum(["primary", "input"]).optional(),
});
export type VerifiedEvidenceChip = z.infer<typeof VerifiedEvidenceChipSchema>;

export const ChallengeLabelSchema = z.object({
  ref: z.string(),
  argId: z.string(),
  label: z.string(),
});
export type ChallengeLabel = z.infer<typeof ChallengeLabelSchema>;

export const VerifiedDebateArgumentSchema = z.object({
  id: z.string(),
  statement: z.string(),
  evidence: z.array(VerifiedEvidenceChipSchema).min(1),
  caveat: z.string(),
  challengesRefs: z.array(z.string()).optional(),
  challengeLabels: z.array(ChallengeLabelSchema).optional(),
  origin: z.enum(["ai_verified", "ai_mock_verified", "deterministic"]),
});
export type VerifiedDebateArgument = z.infer<typeof VerifiedDebateArgumentSchema>;

export const JudgeEvidenceItemSchema = z.object({
  ref: z.string(),
  label: z.string(),
  period: z.string(),
  value: z.string(),
});
export type JudgeEvidenceItem = z.infer<typeof JudgeEvidenceItemSchema>;

export const DebateResponseSchema = z.object({
  company: z.string(),
  displayName: z.string(),
  runId: z.string(),
  periodEnd: z.string().nullable(),
  currency: z.string(),
  mode: DebateModeSchema,
  status: DebateOverallStatusSchema,
  label: z.string(),
  notice: z.string(),
  generatedAt: z.string(),
  cached: z.boolean().optional(),
  stages: z.object({
    bull: DebateStageStatusSchema,
    bear: DebateStageStatusSchema,
    judge: DebateStageStatusSchema,
  }),
  bullCase: z.object({
    summary: z.string(),
    stance: z.enum(["supported", "insufficient_evidence"]),
    arguments: z.array(VerifiedDebateArgumentSchema),
    overallStrength: z.number().min(0).max(10),
    factors: z.array(ScoreFactorSchema).default([]),
  }),
  bearCase: z.object({
    summary: z.string(),
    stance: z.enum(["supported", "insufficient_evidence"]),
    arguments: z.array(VerifiedDebateArgumentSchema),
    overallStrength: z.number().min(0).max(10),
    factors: z.array(ScoreFactorSchema).default([]),
  }),
  judgeVerdict: z.object({
    balance: DebateBalanceSchema,
    evidenceQuality: SeveritySchema,
    mostImportantUnresolvedQuestion: z.string(),
    unresolvedQuestionTopic: UnresolvedQuestionTopicSchema.optional(),
    explanation: z.string(),
    unresolvedQuestionEvidenceRefs: z.array(z.string()),
    unresolvedQuestionEvidence: z.array(JudgeEvidenceItemSchema).optional(),
    weighedBullRefs: z.array(z.string()),
    weighedBearRefs: z.array(z.string()),
    bullScore: z.number().min(0).max(10),
    bearScore: z.number().min(0).max(10),
    bullFactors: z.array(ScoreFactorSchema).default([]),
    bearFactors: z.array(ScoreFactorSchema).default([]),
    evidenceQualityBasis: z.enum(["ai_interpretation", "deterministic_coverage"]).optional(),
    origin: z.enum(["ai_verified", "ai_mock_verified", "deterministic"]),
  }),
  missingEvidence: z.array(z.string()),
  scopeNote: z.string(),
  aiStatus: z.object({
    enabled: z.boolean(),
    ready: z.boolean(),
    freeOnly: z.boolean(),
    canRunFromBrowser: z.boolean().optional(),
    mode: z.enum(["local_preview", "authenticated", "public_free", "disabled"]),
    publicState: z.enum(["disabled", "eligible", "cached", "running", "budget_reached", "unavailable"]).optional(),
    retryAfterSeconds: z.number().int().min(0).optional(),
    budgetNote: z.string().optional(),
    reason: z.string().optional(),
  }).optional(),
});
export type DebateResponse = z.infer<typeof DebateResponseSchema>;
