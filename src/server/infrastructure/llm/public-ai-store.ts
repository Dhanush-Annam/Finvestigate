import { createHash, createHmac } from "node:crypto";
import { z } from "zod";
import { DebateResponseSchema, type DebateResponse } from "../../../shared/debate.js";
import type { Investigation } from "../../types/index.js";
import { FORMULA_VERSION, SOURCE_VERSION } from "../db/publication.js";
import { classifyTransientBearFallback, STAGE_MAX_PROMPT_BYTES, verifyCanonicalDebateResponse, type DebateStageBudget } from "./debate-pipeline.js";
import { modelLimits } from "./free-quota.js";
import { exactBearFailover, matchesReportedModel, freeOnly, modelIdentity, publicDebatePlan, privateDebatePlan, type PrivateMode, type MeteredRoute } from "./provider.js";

const PRIVATE_POLICY_VERSION = "private-paid-pinned-v1";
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
    bearFallback?: StageBudget;
    judge: StageBudget;
  };
  leaseMs: number;
  routes: {
    bull: MeteredRoute;
    bear: MeteredRoute;
    bearFallback?: MeteredRoute;
    judge: MeteredRoute;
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
 * - Requires a valid free policy with no private paid opt-ins.
 * - Requires exactly ONE confirmed free-tier model with finite known limits per stage
 *   (no unbounded OpenRouter :free, no fallback chains) and a distinct Judge model.
 */
export function parsePublicAIConfig(env: NodeJS.ProcessEnv = process.env): PublicAIConfigResult {
  if (env.PUBLIC_FREE_AI_DEBATE?.trim() !== "true") {
    return { ok: false, code: "disabled", reason: "Public AI debate is turned off on this server." };
  }
  if (!freeOnly(env)) {
    return {
      ok: false,
      code: "free_only_required",
      reason: "Public AI debate is unavailable. This demo accepts only approved free models.",
    };
  }

  const plan = publicDebatePlan();
  if (!plan.ok) return { ok: false, code: "routes_unavailable", reason: plan.reason };
  return boundedConfig(env, plan);
}

export function parsePrivateAIConfig(mode: PrivateMode): PublicAIConfigResult {
  const plan = privateDebatePlan(mode);
  if (!plan) return { ok: false, code: "routes_unavailable", reason: "Private AI debate is unavailable. Check the server configuration." };
  return boundedConfig(process.env, plan);
}

// Both policies reserve the same durable counters. Switching policy or model
// must not reset the operator's global daily or concurrency ceiling.
function boundedConfig(env: NodeJS.ProcessEnv, plan: PublicAIConfig["routes"]): PublicAIConfigResult {
  const globalDaily = parseBoundedInt(env.PUBLIC_AI_GLOBAL_DAILY_RUNS, 20, 1, 100, "PUBLIC_AI_GLOBAL_DAILY_RUNS");
  if (!globalDaily.ok) return { ok: false, code: "invalid_config", reason: globalDaily.reason };

  const concurrency = parseBoundedInt(env.PUBLIC_AI_GLOBAL_CONCURRENCY, 2, 1, 4, "PUBLIC_AI_GLOBAL_CONCURRENCY");
  if (!concurrency.ok) return { ok: false, code: "invalid_config", reason: concurrency.reason };

  const perModelMinute = parseBoundedInt(
    env.PUBLIC_AI_PER_MODEL_MINUTE_REQUESTS,
    4,
    1,
    10,
    "PUBLIC_AI_PER_MODEL_MINUTE_REQUESTS",
  );
  if (!perModelMinute.ok) return { ok: false, code: "invalid_config", reason: perModelMinute.reason };

  const timeoutMs = parseBoundedInt(env.PUBLIC_AI_PER_RUN_TIMEOUT_MS, 30_000, 5_000, 90_000, "PUBLIC_AI_PER_RUN_TIMEOUT_MS");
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

  if (plan.bearFallback && globalDaily.value > 20) {
    return { ok: false, code: "invalid_config", reason: "Bear failover supports at most 20 public runs per day." };
  }
  const perModelDailyDefault = plan.bearFallback ? globalDaily.value * 2 : 20;
  const perModelDaily = parseBoundedInt(
    env.PUBLIC_AI_PER_MODEL_DAILY_REQUESTS,
    perModelDailyDefault,
    1,
    100,
    "PUBLIC_AI_PER_MODEL_DAILY_REQUESTS",
  );
  if (!perModelDaily.ok) return { ok: false, code: "invalid_config", reason: perModelDaily.reason };

  const buildBudget = (stage: "bull" | "bear" | "judge"): StageBudget => {
    const def = STAGE_BUDGET_DEFAULTS[stage];
    const maxOutputTokens = explicitMaxTokens ? maxTokens.value : def.defaultMaxOutputTokens;
    return {
      maxPromptBytes: def.maxPromptBytes,
      maxOutputTokens,
      estimatedTokens: def.maxPromptBytes + maxOutputTokens,
    };
  };
  const stageBudgets: PublicAIConfig["stageBudgets"] = {
    bull: buildBudget("bull"),
    bear: buildBudget("bear"),
    ...(plan.bearFallback ? { bearFallback: buildBudget("bear") } : {}),
    judge: buildBudget("judge"),
  };

  // Validate per-stage and combined (shared model/provider) upper-bound request & token budgets.
  const entries: Array<{ route: MeteredRoute; budget: StageBudget }> = [
    { route: plan.bull, budget: stageBudgets.bull },
    { route: plan.bear, budget: stageBudgets.bear },
    ...(plan.bearFallback && stageBudgets.bearFallback
      ? [{ route: plan.bearFallback, budget: stageBudgets.bearFallback }]
      : []),
    { route: plan.judge, budget: stageBudgets.judge },
  ];
  const modelTotals = new Map<string, { reqs: number; tokens: number; route: MeteredRoute }>();
  const providerTotals = new Map<string, { reqs: number; tokens: number; route: MeteredRoute }>();
  for (const { route, budget } of entries) {
    const est = budget.estimatedTokens;
    const mk = `${route.provider}/${route.model}`;
    const m = modelTotals.get(mk) ?? { reqs: 0, tokens: 0, route };
    m.reqs += 1;
    m.tokens += est;
    modelTotals.set(mk, m);

    const p = providerTotals.get(route.provider) ?? { reqs: 0, tokens: 0, route };
    p.reqs += 1;
    p.tokens += est;
    providerTotals.set(route.provider, p);
  }
  for (const { reqs, tokens, route } of modelTotals.values()) {
    const effectiveDaily = Math.min(perModelDaily.value, route.limits.rpd);
    const effectiveMinute = Math.min(perModelMinute.value, route.limits.rpm);
    if (reqs > effectiveDaily || reqs > effectiveMinute) {
      return {
        ok: false,
        code: "invalid_config",
        reason: `Configured request budget (${reqs}) exceeds limit for ${route.provider}/${route.model}.`,
      };
    }
    if (tokens > route.limits.tpm || (route.limits.tpd !== undefined && tokens > route.limits.tpd)) {
      return {
        ok: false,
        code: "invalid_config",
        reason: `Configured token budget (${tokens}) exceeds limit for ${route.provider}/${route.model}.`,
      };
    }
  }
  for (const { reqs, tokens, route } of providerTotals.values()) {
    if (reqs > route.providerLimits.rpd || reqs > route.providerLimits.rpm) {
      return {
        ok: false,
        code: "invalid_config",
        reason: `Configured provider request budget (${reqs}) exceeds limit for ${route.provider}.`,
      };
    }
    if (tokens > route.providerLimits.tpm || (route.providerLimits.tpd !== undefined && tokens > route.providerLimits.tpd)) {
      return {
        ok: false,
        code: "invalid_config",
        reason: `Configured provider token budget (${tokens}) exceeds limit for ${route.provider}.`,
      };
    }
  }

  const estimatedTokensPerStage = Math.max(
    stageBudgets.bull.estimatedTokens,
    stageBudgets.bear.estimatedTokens,
    stageBudgets.bearFallback?.estimatedTokens ?? 0,
    stageBudgets.judge.estimatedTokens,
  );
  const maxTokensPerStage = Math.max(
    stageBudgets.bull.maxOutputTokens,
    stageBudgets.bear.maxOutputTokens,
    stageBudgets.bearFallback?.maxOutputTokens ?? 0,
    stageBudgets.judge.maxOutputTokens,
  );

  // The validated 5–90s run always has another 15s for fenced persistence.
  const leaseMs = timeoutMs.value + 15_000;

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
        ...(plan.bearFallback ? { bearFallback: plan.bearFallback } : {}),
        judge: plan.judge,
      },
    },
  };
}

export interface DebateCacheFingerprint {
  schemaVersion: string;
  company: string;
  runId: string;
  routeMode: "public_free" | PrivateMode;
  promptVersion: string;
  policyVersion: string;
  formulaVersion: string;
  sourceVersion: string;
  bullRoute: string;
  bearRoute: string;
  bearFallbackRoute?: string;
  judgeRoute: string;
}

export function buildDebateFingerprint(
  company: string,
  runId: string,
  routes: {
    bull: { provider: string; model: string };
    bear: { provider: string; model: string };
    bearFallback?: { provider: string; model: string };
    judge: { provider: string; model: string };
  },
  formulaVersion = FORMULA_VERSION,
  sourceVersion = SOURCE_VERSION,
  privateMode?: PrivateMode,
): DebateCacheFingerprint {
  return {
    schemaVersion: PUBLIC_CACHE_SCHEMA_VERSION,
    company: company.toUpperCase(),
    runId,
    routeMode: privateMode ?? "public_free",
    promptVersion: PUBLIC_DEBATE_PROMPT_VERSION,
    policyVersion: privateMode ? PRIVATE_POLICY_VERSION : PUBLIC_DEBATE_POLICY_VERSION,
    formulaVersion,
    sourceVersion,
    bullRoute: `${routes.bull.provider}/${routes.bull.model}`,
    bearRoute: `${routes.bear.provider}/${routes.bear.model}`,
    ...(routes.bearFallback
      ? { bearFallbackRoute: `${routes.bearFallback.provider}/${routes.bearFallback.model}` }
      : {}),
    judgeRoute: `${routes.judge.provider}/${routes.judge.model}`,
  };
}

export function computePublicDebateCacheKey(fingerprint: DebateCacheFingerprint): string {
  const canonical: string[] = [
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
  ];
  if (fingerprint.bearFallbackRoute !== undefined) {
    canonical.push(fingerprint.bearFallbackRoute);
  }
  return createHash("sha256").update(JSON.stringify(canonical), "utf8").digest("hex");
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
  bearFallbackRoute: z.string().regex(ROUTE_ID_PATTERN).optional(),
  judgeRoute: z.string().regex(ROUTE_ID_PATTERN),
}).strict();

function splitRouteId(route: string): { provider: string; model: string } | null {
  const slash = route.indexOf("/");
  if (slash <= 0 || slash >= route.length - 1) return null;
  return { provider: route.slice(0, slash), model: route.slice(slash + 1) };
}

function isAllowlistedPublicRouteId(route: string): boolean {
  const parts = splitRouteId(route);
  if (!parts) return false;
  if (parts.provider !== "gemini" && parts.provider !== "groq" && parts.provider !== "openrouter") {
    return false;
  }
  if (parts.provider === "openrouter" && (parts.model === "openrouter/free" || !parts.model.endsWith(":free"))) {
    return false;
  }
  return Boolean(modelLimits(parts.provider, parts.model));
}

const PrivateFingerprintSchema = DebateCacheFingerprintSchema.extend({
  routeMode: z.enum(["paid_local", "paid_authenticated"]),
  bearFallbackRoute: z.never().optional(),
});

export interface VerifyCachedDebateContext {
  privateMode?: PrivateMode;
  fingerprintJson?: string | null;
  cacheKey?: string | null;
  expectedRoutes?: {
    bull: { provider: string; model: string };
    bear: { provider: string; model: string };
    bearFallback?: { provider: string; model: string };
    judge: { provider: string; model: string };
  };
}

/**
 * Validates that a persisted cache fingerprint matches the current schema,
 * prompt, policy, formula, and source versions, binds to the exact company/runId,
 * enforces a distinct Judge route (including against Bear fallback), validates
 * any Bear fallback against the static free allowlist, and matches its stored SHA-256 cache key.
 */
export function verifyDebateFingerprint(
  fingerprintJson: string | null | undefined,
  report: Investigation,
  options?: VerifyCachedDebateContext,
): DebateCacheFingerprint | null {
  if (!fingerprintJson || !report.runId) return null;
  let parsedRaw: unknown;
  try {
    parsedRaw = JSON.parse(fingerprintJson);
  } catch {
    return null;
  }
  // A persisted row cannot choose its own validation policy. Public and
  // disabled-mode reads always use the original public-only schema.
  const mode = options?.privateMode;
  if (mode) {
    const current = privateDebatePlan(mode);
    if (!options.expectedRoutes || !options.cacheKey || !current) return null;
    const expected = buildDebateFingerprint(report.company, report.runId, current, undefined, undefined, mode);
    if (computePublicDebateCacheKey(expected) !== options.cacheKey) return null;
  }
  const checked = (mode ? PrivateFingerprintSchema : DebateCacheFingerprintSchema).safeParse(parsedRaw);
  if (!checked.success) return null;
  const fp = checked.data;

  const bullParts = splitRouteId(fp.bullRoute);
  const bearParts = splitRouteId(fp.bearRoute);
  const judgeParts = splitRouteId(fp.judgeRoute);
  const fallbackParts = fp.bearFallbackRoute ? splitRouteId(fp.bearFallbackRoute) : null;
  if (!bullParts || !bearParts || !judgeParts || (fp.bearFallbackRoute && !fallbackParts)) {
    return null;
  }
  const bullId = modelIdentity(bullParts.model);
  const bearId = modelIdentity(bearParts.model);
  const judgeId = modelIdentity(judgeParts.model);
  const fallbackId = fallbackParts ? modelIdentity(fallbackParts.model) : undefined;

  if (
    fp.schemaVersion !== PUBLIC_CACHE_SCHEMA_VERSION ||
    fp.promptVersion !== PUBLIC_DEBATE_PROMPT_VERSION ||
    fp.routeMode !== (mode ?? "public_free") ||
    fp.policyVersion !== (mode ? PRIVATE_POLICY_VERSION : PUBLIC_DEBATE_POLICY_VERSION) ||
    fp.formulaVersion !== FORMULA_VERSION ||
    fp.sourceVersion !== SOURCE_VERSION ||
    fp.company !== report.company.toUpperCase() ||
    fp.runId !== report.runId ||
    (!mode && ![fp.bullRoute, fp.bearRoute, fp.judgeRoute].every(isAllowlistedPublicRouteId)) ||
    !bullId || !bearId || !judgeId ||
    fp.bullRoute === fp.judgeRoute ||
    fp.bearRoute === fp.judgeRoute ||
    bullId === judgeId ||
    bearId === judgeId
  ) {
    return null;
  }

  if (fp.bearFallbackRoute !== undefined) {
    if (
      !exactBearFailover(fp.bullRoute, fp.bearRoute, fp.bearFallbackRoute, fp.judgeRoute) ||
      fp.bearFallbackRoute === fp.bearRoute ||
      fp.bearFallbackRoute === fp.judgeRoute ||
      !fallbackId ||
      fallbackId === judgeId
    ) {
      return null;
    }
  }

  if (options?.expectedRoutes) {
    const bull = `${options.expectedRoutes.bull.provider}/${options.expectedRoutes.bull.model}`;
    const bear = `${options.expectedRoutes.bear.provider}/${options.expectedRoutes.bear.model}`;
    const bearFallback = options.expectedRoutes.bearFallback
      ? `${options.expectedRoutes.bearFallback.provider}/${options.expectedRoutes.bearFallback.model}`
      : undefined;
    const judge = `${options.expectedRoutes.judge.provider}/${options.expectedRoutes.judge.model}`;
    if (
      fp.bullRoute !== bull ||
      fp.bearRoute !== bear ||
      fp.bearFallbackRoute !== bearFallback ||
      fp.judgeRoute !== judge
    ) {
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
      privateMode: context.privateMode,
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

  for (const stage of ["bull", "bear", "judge"] as const) {
    const stats = canonical.stages[stage].stats;
    if (!verifiedFp) {
      if (stats?.fallbackUsed) return null;
      continue;
    }
    if (!stats?.provider || stats.provider.includes("/") || !stats.requestedModel ||
        !matchesReportedModel(stats.provider, stats.requestedModel, stats.actualModel)) return null;
    let expected = verifiedFp[`${stage}Route`];
    if (stats.fallbackUsed) {
      if (stage !== "bear" || !verifiedFp.bearFallbackRoute || stats.attempts !== 2 ||
          !stats.fallbackReason || !stats.primaryProvider || !stats.primaryRequestedModel ||
          `${stats.primaryProvider}/${stats.primaryRequestedModel}` !== verifiedFp.bearRoute ||
          classifyTransientBearFallback({
            error: stats.primaryError,
            stats: { status: stats.primaryStatus, causeCode: stats.primaryCauseCode },
          }) !== stats.fallbackReason) return null;
      expected = verifiedFp.bearFallbackRoute;
    } else if (stats.fallbackReason !== undefined || stats.primaryProvider !== undefined ||
               stats.primaryRequestedModel !== undefined || stats.primaryStatus !== undefined ||
               stats.primaryError !== undefined || stats.primaryCauseCode !== undefined ||
               (stats.attempts !== undefined && stats.attempts !== 1)) return null;
    if (`${stats.provider}/${stats.requestedModel}` !== expected) return null;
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
  const toLimit = (route: MeteredRoute, budget: StageBudget): PublicStageLimit => ({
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
  });
  const limits: PublicStageLimit[] = [
    toLimit(config.routes.bull, config.stageBudgets.bull),
    toLimit(config.routes.bear, config.stageBudgets.bear),
  ];
  if (config.routes.bearFallback) {
    if (!config.stageBudgets.bearFallback) throw new Error("Missing Bear fallback reservation budget.");
    limits.push(toLimit(config.routes.bearFallback, config.stageBudgets.bearFallback));
  }
  limits.push(toLimit(config.routes.judge, config.stageBudgets.judge));
  return limits;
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
