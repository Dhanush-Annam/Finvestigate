import { createHash, createHmac } from "node:crypto";
import { z } from "zod";
import { DebateResponseSchema, type DebateResponse } from "../../../shared/debate.js";
import type { Investigation } from "../../types/index.js";
import { FORMULA_VERSION, SOURCE_VERSION } from "../db/publication.js";
import { STAGE_MAX_PROMPT_BYTES, verifyCanonicalDebateResponse, type DebateStageBudget } from "./debate-pipeline.js";
import { freeOnly, publicDebatePlan, type PinnedPublicRoute } from "./provider.js";

export const PUBLIC_CACHE_SCHEMA_VERSION = "public-debate-cache-v1";
export const PUBLIC_DEBATE_PROMPT_VERSION = "opaque-id-3stage-v2";
export const PUBLIC_DEBATE_POLICY_VERSION = "public-free-strict-v2";
export const MIN_CLIENT_SALT_LENGTH = 16;

export interface StageBudget extends DebateStageBudget {
  estimatedTokens: number;
}

/**
 * Truthful stage-specific upper bounds covering full system + user UTF-8 bytes
 * + message framing overhead (128 bytes) + max output tokens.
 * Structured selection responses are tiny (~30–100 JSON tokens); defaults leave
 * headroom for light reasoning while staying strictly inside Groq's 8,000 TPM cap.
 */
export const STAGE_BUDGET_DEFAULTS = {
  bull: { maxPromptBytes: STAGE_MAX_PROMPT_BYTES.bull, defaultMaxOutputTokens: 768 },
  bear: { maxPromptBytes: STAGE_MAX_PROMPT_BYTES.bear, defaultMaxOutputTokens: 1_024 },
  judge: { maxPromptBytes: STAGE_MAX_PROMPT_BYTES.judge, defaultMaxOutputTokens: 1_024 },
} as const;

export interface PublicAIConfig {
  enabled: boolean;
  globalDailyRuns: number;
  globalConcurrency: number;
  perModelDailyRequests: number;
  perModelMinuteRequests: number;
  perClientDailyRuns: number | null;
  perRunTimeoutMs: number;
  maxTokensPerStage: number;
  estimatedTokensPerStage: number;
  stageBudgets: {
    bull: StageBudget;
    bear: StageBudget;
    judge: StageBudget;
  };
  leaseMs: number;
  routes: {
    bull: PinnedPublicRoute;
    bear: PinnedPublicRoute;
    judge: PinnedPublicRoute;
  };
}

export type PublicAIConfigResult =
  | { ok: true; config: PublicAIConfig }
  | { ok: false; code: "disabled" | "invalid_config" | "free_only_required" | "routes_unavailable"; reason: string };

function parseBoundedInt(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
  name: string,
): { ok: true; value: number } | { ok: false; reason: string } {
  const trimmed = raw?.trim();
  if (!trimmed) return { ok: true, value: fallback };
  if (!/^\d+$/.test(trimmed)) {
    return { ok: false, reason: `${name} must be a positive integer.` };
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    return { ok: false, reason: `${name} must be an integer between ${min} and ${max}.` };
  }
  return { ok: true, value };
}

/**
 * Strictly validates server-side opt-in configuration for public free-tier AI debate.
 * - Default OFF unless PUBLIC_FREE_AI_DEBATE === "true".
 * - Fails closed on any invalid/out-of-range numeric bound.
 * - Fails closed unless LLM_FREE_ONLY !== "false".
 * - Requires exactly ONE confirmed free-tier model with finite known limits per stage
 *   (no unbounded OpenRouter :free, no fallback chains) and a distinct Judge model.
 */
export function parsePublicAIConfig(env: NodeJS.ProcessEnv = process.env): PublicAIConfigResult {
  if (env.PUBLIC_FREE_AI_DEBATE?.trim() !== "true") {
    return { ok: false, code: "disabled", reason: "Public AI analysis is turned off on this server." };
  }
  if (!freeOnly()) {
    return {
      ok: false,
      code: "free_only_required",
      reason: "Public AI analysis failed closed because free-only routing is required.",
    };
  }

  const globalDaily = parseBoundedInt(env.PUBLIC_AI_GLOBAL_DAILY_RUNS, 20, 1, 100, "PUBLIC_AI_GLOBAL_DAILY_RUNS");
  if (!globalDaily.ok) return { ok: false, code: "invalid_config", reason: globalDaily.reason };

  const concurrency = parseBoundedInt(env.PUBLIC_AI_GLOBAL_CONCURRENCY, 2, 1, 4, "PUBLIC_AI_GLOBAL_CONCURRENCY");
  if (!concurrency.ok) return { ok: false, code: "invalid_config", reason: concurrency.reason };

  const perModelDaily = parseBoundedInt(
    env.PUBLIC_AI_PER_MODEL_DAILY_REQUESTS,
    20,
    1,
    100,
    "PUBLIC_AI_PER_MODEL_DAILY_REQUESTS",
  );
  if (!perModelDaily.ok) return { ok: false, code: "invalid_config", reason: perModelDaily.reason };

  const perModelMinute = parseBoundedInt(
    env.PUBLIC_AI_PER_MODEL_MINUTE_REQUESTS,
    4,
    1,
    10,
    "PUBLIC_AI_PER_MODEL_MINUTE_REQUESTS",
  );
  if (!perModelMinute.ok) return { ok: false, code: "invalid_config", reason: perModelMinute.reason };

  const timeoutMs = parseBoundedInt(env.PUBLIC_AI_PER_RUN_TIMEOUT_MS, 30_000, 5_000, 45_000, "PUBLIC_AI_PER_RUN_TIMEOUT_MS");
  if (!timeoutMs.ok) return { ok: false, code: "invalid_config", reason: timeoutMs.reason };

  const explicitMaxTokens = Boolean(env.PUBLIC_AI_MAX_TOKENS_PER_STAGE?.trim());
  const maxTokens = parseBoundedInt(env.PUBLIC_AI_MAX_TOKENS_PER_STAGE, 1_024, 256, 2_048, "PUBLIC_AI_MAX_TOKENS_PER_STAGE");
  if (!maxTokens.ok) return { ok: false, code: "invalid_config", reason: maxTokens.reason };

  let perClientDailyRuns: number | null = null;
  if (env.PUBLIC_AI_PER_CLIENT_DAILY_RUNS?.trim()) {
    const clientCap = parseBoundedInt(
      env.PUBLIC_AI_PER_CLIENT_DAILY_RUNS,
      3,
      1,
      20,
      "PUBLIC_AI_PER_CLIENT_DAILY_RUNS",
    );
    if (!clientCap.ok) return { ok: false, code: "invalid_config", reason: clientCap.reason };
    const clientSalt = env.PUBLIC_AI_CLIENT_SALT?.trim();
    if (!clientSalt || clientSalt.length < MIN_CLIENT_SALT_LENGTH) {
      return {
        ok: false,
        code: "invalid_config",
        reason: `PUBLIC_AI_CLIENT_SALT (at least ${MIN_CLIENT_SALT_LENGTH} characters) is required when PUBLIC_AI_PER_CLIENT_DAILY_RUNS is configured.`,
      };
    }
    perClientDailyRuns = clientCap.value;
  }

  const plan = publicDebatePlan();
  if (!plan.ok) {
    return { ok: false, code: "routes_unavailable", reason: plan.reason };
  }

  const buildBudget = (stage: "bull" | "bear" | "judge"): StageBudget => {
    const def = STAGE_BUDGET_DEFAULTS[stage];
    const maxOutputTokens = explicitMaxTokens ? maxTokens.value : def.defaultMaxOutputTokens;
    return {
      maxPromptBytes: def.maxPromptBytes,
      maxOutputTokens,
      estimatedTokens: def.maxPromptBytes + maxOutputTokens,
    };
  };
  const stageBudgets = {
    bull: buildBudget("bull"),
    bear: buildBudget("bear"),
    judge: buildBudget("judge"),
  };

  // Ensure each stage's truthful upper-bound token reservation fits inside both model and provider limits.
  for (const stage of ["bull", "bear", "judge"] as const) {
    const r = plan[stage];
    const est = stageBudgets[stage].estimatedTokens;
    if (
      est > r.limits.tpm ||
      est > r.providerLimits.tpm ||
      (r.limits.tpd !== undefined && est > r.limits.tpd) ||
      (r.providerLimits.tpd !== undefined && est > r.providerLimits.tpd)
    ) {
      return {
        ok: false,
        code: "invalid_config",
        reason: `Configured token budget (${est}) exceeds limit for ${r.provider}/${r.model}.`,
      };
    }
  }

  const estimatedTokensPerStage = Math.max(
    stageBudgets.bull.estimatedTokens,
    stageBudgets.bear.estimatedTokens,
    stageBudgets.judge.estimatedTokens,
  );
  const maxTokensPerStage = Math.max(
    stageBudgets.bull.maxOutputTokens,
    stageBudgets.bear.maxOutputTokens,
    stageBudgets.judge.maxOutputTokens,
  );

  // Bounded lease = per-run timeout + 15s grace (20s..90s).
  const leaseMs = Math.min(90_000, Math.max(20_000, timeoutMs.value + 15_000));

  return {
    ok: true,
    config: {
      enabled: true,
      globalDailyRuns: globalDaily.value,
      globalConcurrency: concurrency.value,
      perModelDailyRequests: perModelDaily.value,
      perModelMinuteRequests: perModelMinute.value,
      perClientDailyRuns,
      perRunTimeoutMs: timeoutMs.value,
      maxTokensPerStage,
      estimatedTokensPerStage,
      stageBudgets,
      leaseMs,
      routes: {
        bull: plan.bull,
        bear: plan.bear,
        judge: plan.judge,
      },
    },
  };
}

export interface DebateCacheFingerprint {
  schemaVersion: string;
  company: string;
  runId: string;
  routeMode: "public_free";
  promptVersion: string;
  policyVersion: string;
  formulaVersion: string;
  sourceVersion: string;
  bullRoute: string;
  bearRoute: string;
  judgeRoute: string;
}

export function buildDebateFingerprint(
  company: string,
  runId: string,
  routes: { bull: { provider: string; model: string }; bear: { provider: string; model: string }; judge: { provider: string; model: string } },
  formulaVersion = FORMULA_VERSION,
  sourceVersion = SOURCE_VERSION,
): DebateCacheFingerprint {
  return {
    schemaVersion: PUBLIC_CACHE_SCHEMA_VERSION,
    company: company.toUpperCase(),
    runId,
    routeMode: "public_free",
    promptVersion: PUBLIC_DEBATE_PROMPT_VERSION,
    policyVersion: PUBLIC_DEBATE_POLICY_VERSION,
    formulaVersion,
    sourceVersion,
    bullRoute: `${routes.bull.provider}/${routes.bull.model}`,
    bearRoute: `${routes.bear.provider}/${routes.bear.model}`,
    judgeRoute: `${routes.judge.provider}/${routes.judge.model}`,
  };
}

export function computePublicDebateCacheKey(fingerprint: DebateCacheFingerprint): string {
  const canonical = JSON.stringify([
    fingerprint.schemaVersion,
    fingerprint.company,
    fingerprint.runId,
    fingerprint.routeMode,
    fingerprint.promptVersion,
    fingerprint.policyVersion,
    fingerprint.formulaVersion,
    fingerprint.sourceVersion,
    fingerprint.bullRoute,
    fingerprint.bearRoute,
    fingerprint.judgeRoute,
  ]);
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

export function utcDayKey(nowMs = Date.now()): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

export function msUntilNextUtcDay(nowMs = Date.now()): number {
  const d = new Date(nowMs);
  const next = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 0, 0, 0, 0);
  return Math.max(1_000, next - nowMs);
}

const ROUTE_ID_PATTERN = /^[a-z0-9_-]+\/[a-zA-Z0-9._:/-]+$/;

export const DebateCacheFingerprintSchema = z.object({
  schemaVersion: z.string().min(1),
  company: z.string().min(1),
  runId: z.string().min(1),
  routeMode: z.literal("public_free"),
  promptVersion: z.string().min(1),
  policyVersion: z.string().min(1),
  formulaVersion: z.string().min(1),
  sourceVersion: z.string().min(1),
  bullRoute: z.string().regex(ROUTE_ID_PATTERN),
  bearRoute: z.string().regex(ROUTE_ID_PATTERN),
  judgeRoute: z.string().regex(ROUTE_ID_PATTERN),
}).strict();

export interface VerifyCachedDebateContext {
  fingerprintJson?: string | null;
  cacheKey?: string | null;
  expectedRoutes?: {
    bull: { provider: string; model: string };
    bear: { provider: string; model: string };
    judge: { provider: string; model: string };
  };
}

/**
 * Validates that a persisted cache fingerprint matches the current schema,
 * prompt, policy, formula, and source versions, binds to the exact company/runId,
 * enforces a distinct Judge route, and matches its stored SHA-256 cache key.
 */
export function verifyDebateFingerprint(
  fingerprintJson: string | null | undefined,
  report: Investigation,
  options?: {
    cacheKey?: string | null;
    expectedRoutes?: VerifyCachedDebateContext["expectedRoutes"];
  },
): DebateCacheFingerprint | null {
  if (!fingerprintJson || !report.runId) return null;
  let parsedRaw: unknown;
  try {
    parsedRaw = JSON.parse(fingerprintJson);
  } catch {
    return null;
  }
  const checked = DebateCacheFingerprintSchema.safeParse(parsedRaw);
  if (!checked.success) return null;
  const fp = checked.data;

  if (
    fp.schemaVersion !== PUBLIC_CACHE_SCHEMA_VERSION ||
    fp.promptVersion !== PUBLIC_DEBATE_PROMPT_VERSION ||
    fp.policyVersion !== PUBLIC_DEBATE_POLICY_VERSION ||
    fp.formulaVersion !== FORMULA_VERSION ||
    fp.sourceVersion !== SOURCE_VERSION ||
    fp.company !== report.company.toUpperCase() ||
    fp.runId !== report.runId ||
    fp.bullRoute === fp.judgeRoute ||
    fp.bearRoute === fp.judgeRoute
  ) {
    return null;
  }

  if (options?.expectedRoutes) {
    const bull = `${options.expectedRoutes.bull.provider}/${options.expectedRoutes.bull.model}`;
    const bear = `${options.expectedRoutes.bear.provider}/${options.expectedRoutes.bear.model}`;
    const judge = `${options.expectedRoutes.judge.provider}/${options.expectedRoutes.judge.model}`;
    if (fp.bullRoute !== bull || fp.bearRoute !== bear || fp.judgeRoute !== judge) {
      return null;
    }
  }

  if (options?.cacheKey !== undefined && options?.cacheKey !== null) {
    if (computePublicDebateCacheKey(fp) !== options.cacheKey) {
      return null;
    }
  }

  return fp;
}

/**
 * Strictly validates a persisted public debate cache JSON record against:
 * 1) the canonical DebateResponseSchema,
 * 2) the stored fingerprint & SHA-256 cache key (when context is provided), and
 * 3) the exact canonical catalogue & deterministic rendering derived from the
 *    immutable current report snapshot (buildDebateCatalogue + checkAssertion).
 *
 * Rejects malformed JSON, partial/fallback/mock records, stale fingerprints,
 * tampered values/statements/labels/periods/challenges/judge rationale,
 * wrong metrics/refs, malformed statuses, and inconsistent route metadata.
 */
export function verifyCachedDebate(
  rawJson: string,
  report: Investigation,
  context?: VerifyCachedDebateContext,
): DebateResponse | null {
  let verifiedFp: DebateCacheFingerprint | null = null;
  if (context) {
    verifiedFp = verifyDebateFingerprint(context.fingerprintJson, report, {
      cacheKey: context.cacheKey,
      expectedRoutes: context.expectedRoutes,
    });
    if (!verifiedFp) return null;
  }

  let parsedRaw: unknown;
  try {
    parsedRaw = JSON.parse(rawJson);
  } catch {
    return null;
  }
  const checked = DebateResponseSchema.safeParse(parsedRaw);
  if (!checked.success) return null;

  const canonical = verifyCanonicalDebateResponse(checked.data, report);
  if (!canonical) return null;

  if (verifiedFp) {
    const routeByStage = {
      bull: verifiedFp.bullRoute,
      bear: verifiedFp.bearRoute,
      judge: verifiedFp.judgeRoute,
    } as const;
    for (const stage of ["bull", "bear", "judge"] as const) {
      const stats = canonical.stages[stage].stats;
      if (stats?.provider && stats?.requestedModel) {
        if (`${stats.provider}/${stats.requestedModel}` !== routeByStage[stage]) {
          return null;
        }
      }
    }
  }

  return canonical;
}

/**
 * Strip any potentially sensitive or non-essential internal details before persisting.
 * Stored records NEVER contain API keys, auth headers, client prompts, or raw model text.
 */
export function sanitizeDebateForPersistence(response: DebateResponse): string {
  const { aiStatus: _dropStatus, cached: _dropCached, ...clean } = response;
  return JSON.stringify(clean);
}

/**
 * Derives an optional HMAC-hashed client identifier ONLY when:
 * - the request IP comes from a trustworthy source (direct non-proxied socket, OR
 *   Express `trust proxy` explicitly configured via TRUSTED_PROXIES), AND
 * - a stable PUBLIC_AI_CLIENT_SALT (>= 16 chars) is explicitly configured.
 * Never falls back to an ephemeral random per-process salt and never reads raw
 * spoofable forwarding headers. Global daily cap remains authoritative.
 */
export function deriveTrustedClientKey(
  req: { ip?: string; socket?: { remoteAddress?: string } },
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const salt = env.PUBLIC_AI_CLIENT_SALT?.trim();
  if (!salt || salt.length < MIN_CLIENT_SALT_LENGTH) return null;
  const hasTrustedProxies = Boolean(env.TRUSTED_PROXIES?.trim());
  const raw = hasTrustedProxies ? req.ip : req.socket?.remoteAddress;
  if (!raw || typeof raw !== "string" || !raw.trim()) return null;
  return "c_" + createHmac("sha256", salt).update(raw.trim(), "utf8").digest("hex").slice(0, 24);
}

export interface PublicStageLimit {
  modelKey: string;
  dailyRequestCap: number;
  minuteRequestCap: number;
  dailyTokenCap: number | null;
  minuteTokenCap: number;
  estimatedTokens: number;
  /** Optional provider-wide aggregate key (e.g. "provider:openrouter") enforced atomically alongside modelKey. */
  providerKey?: string;
  providerDailyRequestCap?: number;
  providerMinuteRequestCap?: number;
  providerDailyTokenCap?: number | null;
  providerMinuteTokenCap?: number;
}

export interface AdmissionRequest {
  cacheKey: string;
  company: string;
  runId: string;
  fingerprintJson: string;
  nowMs: number;
  leaseMs: number;
  globalDailyCap: number;
  globalConcurrencyCap: number;
  clientKey?: string | null;
  clientDailyCap?: number | null;
  stages: PublicStageLimit[];
}

export type AdmissionResult =
  | { kind: "cache_hit"; responseJson: string; cacheKey?: string; fingerprintJson?: string }
  | {
      kind: "admitted";
      leaseToken: string;
      generation: number;
      expiresAt: number;
    }
  | { kind: "already_running"; retryAfterMs: number }
  | { kind: "busy"; retryAfterMs: number }
  | { kind: "daily_budget_exhausted"; retryAfterMs: number }
  | { kind: "client_budget_exhausted"; retryAfterMs: number }
  | { kind: "model_budget_exhausted"; modelKey: string; retryAfterMs: number };

export interface CachedDebateEntry {
  cacheKey: string;
  fingerprintJson: string;
  responseJson: string;
}

export interface LeaseCompletionRequest {
  cacheKey: string;
  company: string;
  runId: string;
  fingerprintJson: string;
  leaseToken: string;
  generation: number;
  nowMs: number;
  responseJson: string;
  stageActualTokens?: { modelKey: string; providerKey?: string; actualTokens?: number }[];
}

export interface LeaseFailureRequest {
  cacheKey: string;
  leaseToken: string;
  generation: number;
  nowMs: number;
  failureCode: string;
  retryAfterMs?: number;
}

export interface PublicAIStateSnapshot {
  cachedResponseJson: string | null;
  cachedFingerprintJson?: string | null;
  cachedCacheKey?: string | null;
  activeLeaseRetryAfterMs: number | null;
  globalDailyUsed: number;
  globalActiveLeases: number;
}

export interface PublicAIStore {
  readPublicDebateCache(cacheKey: string): Promise<string | null>;
  readLatestPublicDebateCacheForRun(company: string, runId: string): Promise<string | null>;
  readRecentPublicDebateCacheEntriesForRun?(company: string, runId: string, limit?: number): Promise<CachedDebateEntry[]>;
  getPublicAIState(cacheKey: string, nowMs?: number): Promise<PublicAIStateSnapshot>;
  acquirePublicDebateAdmission(req: AdmissionRequest): Promise<AdmissionResult>;
  completePublicDebateLease(req: LeaseCompletionRequest): Promise<{ committed: boolean; reason?: "fenced" | "expired" }>;
  failPublicDebateLease(req: LeaseFailureRequest): Promise<{ updated: boolean }>;
}

/**
 * Shared validation helper used by both SQLite and Turso/libSQL admission logic
 * to ensure exact multi-stage reservation semantics (including when two stages share a model).
 */
export function buildStageLimitsFromConfig(config: PublicAIConfig): PublicStageLimit[] {
  return (["bull", "bear", "judge"] as const).map((stage) => {
    const route = config.routes[stage];
    const budget = config.stageBudgets[stage];
    return {
      modelKey: `${route.provider}/${route.model}`,
      dailyRequestCap: Math.min(config.perModelDailyRequests, route.limits.rpd),
      minuteRequestCap: Math.min(config.perModelMinuteRequests, route.limits.rpm),
      dailyTokenCap: route.limits.tpd ?? null,
      minuteTokenCap: route.limits.tpm,
      estimatedTokens: budget.estimatedTokens,
      providerKey: `provider:${route.provider}`,
      providerDailyRequestCap: route.providerLimits.rpd,
      providerMinuteRequestCap: route.providerLimits.rpm,
      providerDailyTokenCap: route.providerLimits.tpd ?? null,
      providerMinuteTokenCap: route.providerLimits.tpm,
    };
  });
}

export function isPublicAIStore(repo: unknown): repo is PublicAIStore {
  return Boolean(
    repo &&
      typeof repo === "object" &&
      typeof (repo as PublicAIStore).acquirePublicDebateAdmission === "function" &&
      typeof (repo as PublicAIStore).completePublicDebateLease === "function" &&
      typeof (repo as PublicAIStore).failPublicDebateLease === "function" &&
      typeof (repo as PublicAIStore).readPublicDebateCache === "function",
  );
}
