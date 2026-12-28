import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { listenOnFetchSafeServer } from "../../scripts/safe-port.mjs";
import { SqliteAdapter } from "../../src/server/infrastructure/db/sqlite-adapter.js";
import { TursoAdapter } from "../../src/server/infrastructure/db/turso-adapter.js";
import { setRepositoryForTest } from "../../src/server/infrastructure/db/repository.js";
import { loadInvestigation } from "../../src/server/application/evidence-store.js";
import { publicDebatePlan, validPublicPins } from "../../src/server/infrastructure/llm/provider.js";
import {
  buildDebateFingerprint,
  buildStageLimitsFromConfig,
  computePublicDebateCacheKey,
  parsePublicAIConfig,
  reservationSlots,
  sanitizeDebateForPersistence,
  verifyCachedDebate,
  verifyDebateFingerprint,
  type PublicAIStore,
} from "../../src/server/infrastructure/llm/public-ai-store.js";
import {
  MAX_BACKED_ATTEMPT_MS,
  MIN_BACKUP_SLOT_MS,
  TARGET_SLOT_RESERVE_MS,
  classifyTransientFallback,
  computeAttemptBudgetMs,
  generateStructuredAIDebate,
  type DebateModelCaller,
} from "../../src/server/infrastructure/llm/debate-pipeline.js";
import { app, logger as apiLogger } from "../../src/server/api/server.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const GEMINI_KEY = "test-gemini-secret-all-stage";
const OPENROUTER_KEY = "test-openrouter-secret-all-stage";
const GROQ_KEY = "test-groq-secret-all-stage";

const RECOMMENDED_ROUTES = {
  bull: { provider: "gemini" as const, model: "gemini-3.1-flash-lite" },
  bullFallback: { provider: "openrouter" as const, model: "prime-intellect/intellect-4:free" },
  bear: { provider: "openrouter" as const, model: "prime-intellect/intellect-4:free" },
  bearFallback: { provider: "gemini" as const, model: "gemini-3.1-flash-lite" },
  judge: { provider: "groq" as const, model: "openai/gpt-oss-20b" },
  judgeFallback: { provider: "gemini" as const, model: "gemini-3.5-flash-lite" },
};

function configureAllStageEnv(overrides: Record<string, string> = {}) {
  vi.stubEnv("PUBLIC_FREE_AI_DEBATE", "true");
  vi.stubEnv("LLM_FREE_ONLY", "true");
  vi.stubEnv("LLM_ALLOW_PAID", "false");
  vi.stubEnv("LOCAL_PAID_AI", "false");
  vi.stubEnv("LOCAL_FREE_AI", "false");
  vi.stubEnv("LLM_OFFLINE", "false");
  vi.stubEnv("LLM_BULL_PROVIDER", "gemini");
  vi.stubEnv("LLM_BULL_MODEL", "gemini-3.1-flash-lite");
  vi.stubEnv("LLM_BULL_FALLBACK_PROVIDER", "openrouter");
  vi.stubEnv("LLM_BULL_FALLBACK_MODEL", "prime-intellect/intellect-4:free");
  vi.stubEnv("LLM_BEAR_PROVIDER", "openrouter");
  vi.stubEnv("LLM_BEAR_MODEL", "prime-intellect/intellect-4:free");
  vi.stubEnv("LLM_BEAR_FALLBACK_PROVIDER", "gemini");
  vi.stubEnv("LLM_BEAR_FALLBACK_MODEL", "gemini-3.1-flash-lite");
  vi.stubEnv("LLM_JUDGE_PROVIDER", "groq");
  vi.stubEnv("LLM_JUDGE_MODEL", "openai/gpt-oss-20b");
  vi.stubEnv("LLM_JUDGE_FALLBACK_PROVIDER", "gemini");
  vi.stubEnv("LLM_JUDGE_FALLBACK_MODEL", "gemini-3.5-flash-lite");
  vi.stubEnv("LLM_FALLBACK_PROVIDERS", "openai@gpt-4o-mini");
  vi.stubEnv("LLM_REVIEW_FALLBACK_PROVIDERS", "openai@gpt-4o");
  vi.stubEnv("GEMINI_FREE_TIER", "true");
  vi.stubEnv("GEMINI_API_KEY", GEMINI_KEY);
  vi.stubEnv("OPENROUTER_FREE_TIER", "true");
  vi.stubEnv("OPENROUTER_API_KEY", OPENROUTER_KEY);
  vi.stubEnv("GROQ_FREE_TIER", "true");
  vi.stubEnv("GROQ_API_KEY", GROQ_KEY);
  vi.stubEnv("PUBLIC_AI_GLOBAL_DAILY_RUNS", "20");
  vi.stubEnv("PUBLIC_AI_GLOBAL_CONCURRENCY", "2");
  vi.stubEnv("PUBLIC_AI_PER_MODEL_DAILY_REQUESTS", "40");
  vi.stubEnv("PUBLIC_AI_PER_MODEL_MINUTE_REQUESTS", "4");
  vi.stubEnv("PUBLIC_AI_PER_RUN_TIMEOUT_MS", "90000");
  vi.stubEnv("LLM_ATTEMPT_TIMEOUT_MS", "30000");
  vi.stubEnv("PUBLIC_AI_MAX_TOKENS_PER_STAGE", "");
  vi.stubEnv("API_SECRET_KEY", "");
  vi.stubEnv("ENABLE_MODEL_DEBATES", "false");
  for (const [k, v] of Object.entries(overrides)) {
    vi.stubEnv(k, v);
  }
}

function makeStructuredMockPayload(sys: string, inputJson: string) {
  const input = JSON.parse(inputJson);
  if (sys.includes("Stage 1 (Bull)")) {
    return {
      stance: "supported",
      selectedIds: input.bullCandidates.slice(0, 2).map((c: { id: string }) => c.id),
    };
  }
  if (sys.includes("Stage 2 (Bear)")) {
    const picks = input.bearCandidates.slice(0, 1);
    const challenges = [...new Set(picks.flatMap((p: { challengesBullIds: string[] }) => p.challengesBullIds))].slice(0, 4);
    return picks.length
      ? { stance: "supported", selectedIds: picks.map((p: { id: string }) => p.id), challengesBullIds: challenges }
      : { stance: "insufficient_evidence", selectedIds: [], challengesBullIds: [] };
  }
  const topic = input.questionOptions[0];
  const hasBull = input.bullCase.selected.length > 0;
  const hasBear = input.bearCase.selected.length > 0;
  return {
    balance: hasBull && hasBear ? "equivalent" : hasBull ? "bull_stronger" : "insufficient_evidence",
    evidenceQuality: "MEDIUM",
    weighedBullIds: input.bullCase.selected.slice(0, 2).map((x: { id: string }) => x.id),
    weighedBearIds: input.bearCase.selected.slice(0, 2).map((x: { id: string }) => x.id),
    unresolvedQuestionTopic: topic.topic,
    questionEvidenceIds: topic.evidenceOptions.slice(0, 2).map((e: { id: string }) => e.id),
  };
}

function makeStructuredMockBody(model: string, sys: string, inputJson: string, totalTokens = 790) {
  return {
    model,
    usage: { prompt_tokens: totalTokens - 90, completion_tokens: 90, total_tokens: totalTokens },
    choices: [{ finish_reason: "stop", message: { content: JSON.stringify(makeStructuredMockPayload(sys, inputJson)) } }],
  };
}

async function createSeededReport(db: SqliteAdapter | TursoAdapter) {
  await db.init();
  await db.seedCuratedData();
  setRepositoryForTest(db);
  return { nvda: await loadInvestigation("NVDA") };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  setRepositoryForTest(null);
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore Windows cleanup race
    }
  }
});

describe("All-stage free fallback configuration, limits, and Judge independence", () => {
  it("validates the confirmed 6-pin plan math (OpenRouter 40/50 RPD, Groq 7224/8000 TPM, Gemini 60/500 RPD, lease 105s)", () => {
    configureAllStageEnv();
    const plan = publicDebatePlan();
    expect(plan.ok).toBe(true);
    if (!plan.ok) throw new Error(plan.reason);
    expect(plan.bullFallback).toMatchObject(RECOMMENDED_ROUTES.bullFallback);
    expect(plan.bearFallback).toMatchObject(RECOMMENDED_ROUTES.bearFallback);
    expect(plan.judgeFallback).toMatchObject(RECOMMENDED_ROUTES.judgeFallback);

    const cfg = parsePublicAIConfig();
    expect(cfg.ok).toBe(true);
    if (!cfg.ok) throw new Error(cfg.reason);
    expect(cfg.config.globalDailyRuns).toBe(20);
    expect(cfg.config.perModelDailyRequests).toBe(40);
    expect(cfg.config.perRunTimeoutMs).toBe(90_000);
    expect(cfg.config.leaseMs).toBe(105_000);
    expect(cfg.config.leaseMs).toBeLessThan(120_000);

    const slots = reservationSlots(cfg.config);
    expect(slots).toHaveLength(6);
    const limits = buildStageLimitsFromConfig(cfg.config);
    expect(limits).toHaveLength(6);

    const openrouterSlots = limits.filter((l) => l.modelKey === "openrouter/prime-intellect/intellect-4:free");
    expect(openrouterSlots).toHaveLength(2);
    expect(openrouterSlots[0].providerDailyRequestCap).toBe(50);
    expect(openrouterSlots.length * cfg.config.globalDailyRuns).toBe(40);

    const geminiBullBearSlots = limits.filter((l) => l.modelKey === "gemini/gemini-3.1-flash-lite");
    expect(geminiBullBearSlots).toHaveLength(2);
    expect(geminiBullBearSlots.length * cfg.config.globalDailyRuns).toBe(40);

    const geminiJudgeSlots = limits.filter((l) => l.modelKey === "gemini/gemini-3.5-flash-lite");
    expect(geminiJudgeSlots).toHaveLength(1);
    expect(geminiJudgeSlots[0].dailyRequestCap).toBe(40);

    const geminiProviderSlots = limits.filter((l) => l.providerKey === "provider:gemini");
    expect(geminiProviderSlots).toHaveLength(3);
    expect(geminiProviderSlots.length * cfg.config.globalDailyRuns).toBe(60);
    expect(geminiProviderSlots[0].providerDailyRequestCap).toBe(500);

    const groqSlots = limits.filter((l) => l.modelKey === "groq/openai/gpt-oss-20b");
    expect(groqSlots).toHaveLength(1);
    expect(groqSlots[0].estimatedTokens).toBe(7_224);
    expect(groqSlots[0].minuteTokenCap).toBe(8_000);
    expect(groqSlots[0].estimatedTokens * cfg.config.globalDailyRuns).toBe(144_480);
    expect(groqSlots[0].dailyTokenCap).toBe(200_000);
  });

  it("fails closed when per-model daily cap is omitted (20), below 40, or global runs exceed 20, or Groq TPM overflows", () => {
    const cases: Array<[string, Record<string, string>]> = [
      ["default cap 20 does not silently double", { PUBLIC_AI_PER_MODEL_DAILY_REQUESTS: "" }],
      ["cap 39 cannot cover 40 worst-case OpenRouter/Gemini requests", { PUBLIC_AI_PER_MODEL_DAILY_REQUESTS: "39" }],
      ["global daily runs > 20 rejected", { PUBLIC_AI_GLOBAL_DAILY_RUNS: "21" }],
      ["Groq max output tokens pushing past 8k TPM rejected", { PUBLIC_AI_MAX_TOKENS_PER_STAGE: "1801" }],
      ["invalid LLM_ATTEMPT_TIMEOUT_MS rejected", { LLM_ATTEMPT_TIMEOUT_MS: "0" }],
      ["unworkable 6-pin run timeout below 6*3000ms rejected", { PUBLIC_AI_PER_RUN_TIMEOUT_MS: String(6 * MIN_BACKUP_SLOT_MS - 1) }],
      ["partial bull backup rejected", { LLM_BULL_FALLBACK_MODEL: "" }],
      ["partial judge backup rejected", { LLM_JUDGE_FALLBACK_PROVIDER: "" }],
      ["implicit free_only rejected", { LLM_FREE_ONLY: "" }],
      ["paid override rejected", { LLM_ALLOW_PAID: "true", LLM_FREE_ONLY: "false" }],
      ["same-provider bull backup rejected", { LLM_BULL_FALLBACK_PROVIDER: "gemini", LLM_BULL_FALLBACK_MODEL: "gemini-3.5-flash-lite" }],
      ["same-provider judge backup rejected", { LLM_JUDGE_FALLBACK_PROVIDER: "groq", LLM_JUDGE_FALLBACK_MODEL: "openai/gpt-oss-120b" }],
      ["openrouter auto-router backup rejected", { LLM_BULL_FALLBACK_PROVIDER: "openrouter", LLM_BULL_FALLBACK_MODEL: "openrouter/free" }],
      ["openrouter non-free backup rejected", { LLM_BULL_FALLBACK_PROVIDER: "openrouter", LLM_BULL_FALLBACK_MODEL: "prime-intellect/intellect-4" }],
      ["missing judge backup free flag or unlisted model", { LLM_JUDGE_FALLBACK_MODEL: "gemini-2.5-pro" }],
      ["missing openrouter provider RPD for 3 OpenRouter slots (60 > 50)", {
        LLM_JUDGE_PROVIDER: "openrouter",
        LLM_JUDGE_MODEL: "z-ai/glm-5.3:free",
        LLM_JUDGE_FALLBACK_PROVIDER: "groq",
        LLM_JUDGE_FALLBACK_MODEL: "openai/gpt-oss-20b",
      }],
    ];
    for (const [label, overrides] of cases) {
      vi.unstubAllEnvs();
      configureAllStageEnv(overrides);
      expect(parsePublicAIConfig().ok, label).toBe(false);
    }

    // Reduced global daily runs (10) fits within default 20/model/day cap without raising it.
    vi.unstubAllEnvs();
    configureAllStageEnv({ PUBLIC_AI_GLOBAL_DAILY_RUNS: "10", PUBLIC_AI_PER_MODEL_DAILY_REQUESTS: "" });
    const tenRuns = parsePublicAIConfig();
    expect(tenRuns.ok).toBe(true);
    if (tenRuns.ok) expect(tenRuns.config.perModelDailyRequests).toBe(20);

    // Exact minimum 6*MIN_BACKUP_SLOT_MS (18000ms) is accepted for full 6-pin plan.
    vi.unstubAllEnvs();
    configureAllStageEnv({ PUBLIC_AI_PER_RUN_TIMEOUT_MS: String(6 * MIN_BACKUP_SLOT_MS) });
    expect(parsePublicAIConfig().ok).toBe(true);
  });

  it("rejects every Judge primary or backup collision against any Bull or Bear candidate", () => {
    const collisions: Array<[string, Parameters<typeof validPublicPins>[0]]> = [
      ["judge primary == bull primary", { ...RECOMMENDED_ROUTES, judge: RECOMMENDED_ROUTES.bull }],
      ["judge primary == bull backup", { ...RECOMMENDED_ROUTES, judge: RECOMMENDED_ROUTES.bullFallback }],
      ["judge primary == bear primary", { ...RECOMMENDED_ROUTES, judge: RECOMMENDED_ROUTES.bear }],
      ["judge primary == bear backup", { ...RECOMMENDED_ROUTES, judge: RECOMMENDED_ROUTES.bearFallback }],
      ["judge backup == bull primary", { ...RECOMMENDED_ROUTES, judgeFallback: RECOMMENDED_ROUTES.bull }],
      ["judge backup == bull backup", { ...RECOMMENDED_ROUTES, judgeFallback: RECOMMENDED_ROUTES.bullFallback }],
      ["judge backup == bear primary", { ...RECOMMENDED_ROUTES, judgeFallback: RECOMMENDED_ROUTES.bear }],
      ["judge backup == bear backup", { ...RECOMMENDED_ROUTES, judgeFallback: RECOMMENDED_ROUTES.bearFallback }],
      ["judge backup == judge primary", { ...RECOMMENDED_ROUTES, judgeFallback: RECOMMENDED_ROUTES.judge }],
      ["bull backup same provider as bull primary", { ...RECOMMENDED_ROUTES, bullFallback: { provider: "gemini", model: "gemini-3.5-flash-lite" } }],
      ["bear backup same provider as bear primary", { ...RECOMMENDED_ROUTES, bearFallback: { provider: "openrouter", model: "z-ai/glm-5.3:free" } }],
      ["judge backup same provider as judge primary", { ...RECOMMENDED_ROUTES, judgeFallback: { provider: "groq", model: "openai/gpt-oss-120b" } }],
    ];
    for (const [label, plan] of collisions) {
      expect(validPublicPins(plan), label).toBe(false);
    }
    expect(validPublicPins(RECOMMENDED_ROUTES)).toBe(true);
  });

  it("keeps transient errors distinct from validation and policy failures", () => {
    expect(classifyTransientFallback({ data: null, error: "quota", stats: { status: undefined, causeCode: "rate_limited" } })).toBe("rate_limited");
    expect(classifyTransientFallback({ data: null, error: "quota", stats: { status: 429 } })).toBe("quota_429");
    expect(classifyTransientFallback({ data: null, error: "http", stats: { status: 502 } })).toBe("upstream_5xx");
    expect(classifyTransientFallback({ data: null, error: "network", stats: { causeCode: "connection_reset" } })).toBe("network");
    expect(classifyTransientFallback({ data: null, error: "timeout", stats: { causeCode: "timeout" } })).toBe("timeout");

    // Non-retryable
    expect(classifyTransientFallback({ data: {}, error: "timeout", stats: { causeCode: "timeout" } })).toBeNull();
    expect(classifyTransientFallback({ data: null, error: "quota", stats: { status: 429, causeCode: "rate_limited" } })).toBeNull();
    expect(classifyTransientFallback({ data: null, error: "network", stats: { causeCode: "rate_limited" } })).toBeNull();
    expect(classifyTransientFallback({ data: null, error: "http", stats: { status: 500, causeCode: "abort" } })).toBeNull();
    expect(classifyTransientFallback({ data: null, error: "quota", stats: { status: 429, causeCode: "pre_dispatch_error" } })).toBeNull();
    expect(classifyTransientFallback({ data: null, error: "timeout", stats: { causeCode: "abort" } })).toBeNull();
    expect(classifyTransientFallback({ data: null, error: "network", stats: { causeCode: "tls_error" } })).toBeNull();
    expect(classifyTransientFallback({ data: null, error: "network", stats: { causeCode: "redirect_blocked" } })).toBeNull();
    expect(classifyTransientFallback({ data: null, error: "auth", stats: { status: 401 } })).toBeNull();
    expect(classifyTransientFallback({ data: null, error: "invalid_json", stats: { status: 200 } })).toBeNull();
  });
});

describe("All-stage pipeline failover, deadlines, non-retryables, and safe exhaustion", () => {
  it.each(["bull", "bear", "judge"] as const)(
    "recovers when %s primary hits deterministic fake-timer timeout and uses its single backup",
    async (timeoutStage) => {
      configureAllStageEnv();
      const db = new SqliteAdapter(join(makeTempDir(`all-timeout-${timeoutStage}-`), "app.db"));
      try {
        const { nvda } = await createSeededReport(db);
        vi.useFakeTimers();
        const callLog: string[] = [];
        const caller: DebateModelCaller = async (stage, sys, input, timeoutMs, _a, routeOverride) => {
          const route = routeOverride ?? RECOMMENDED_ROUTES[stage];
          callLog.push(`${stage}:${routeOverride ? "backup" : "primary"}:${route.provider}/${route.model}:${timeoutMs}`);
          if (stage === timeoutStage && !routeOverride) {
            return new Promise<never>(() => {});
          }
          return {
            data: makeStructuredMockPayload(sys, input),
            stats: { latencyMs: 5, provider: route.provider, requestedModel: route.model, actualModel: route.model },
          };
        };

        const pending = generateStructuredAIDebate(nvda, {
          totalTimeoutMs: 90_000,
          pinnedRoutes: RECOMMENDED_ROUTES,
          caller,
        });
        await vi.advanceTimersByTimeAsync(15_000);
        // Must NOT time out at 12s or 15s when 90s budget is available.
        expect(callLog).toHaveLength(timeoutStage === "bull" ? 1 : timeoutStage === "bear" ? 2 : 3);
        await vi.advanceTimersByTimeAsync(15_000);
        const result = await pending;

        expect(result.status).toBe("complete");
        expect(result.mode).toBe("ai_verified");
        expect(callLog).toHaveLength(4);
        expect(result.stages[timeoutStage].state).toBe("verified");
        expect(result.stages[timeoutStage].stats).toMatchObject({
          attempts: 2,
          fallbackUsed: true,
          fallbackReason: "timeout",
          primaryProvider: RECOMMENDED_ROUTES[timeoutStage].provider,
          primaryRequestedModel: RECOMMENDED_ROUTES[timeoutStage].model,
        });
        const backupRoute = RECOMMENDED_ROUTES[`${timeoutStage}Fallback` as const];
        expect(result.stages[timeoutStage].stats?.provider).toBe(backupRoute.provider);
        expect(result.stages[timeoutStage].stats?.actualModel).toBe(backupRoute.model);
      } finally {
        vi.useRealTimers();
        await db.close();
      }
    },
  );

  it("allocates adaptive bounded per-attempt budgets with fake clocks (30s primary, backup recovery, released time, 6-call 90s cap, no late dispatch)", async () => {
    // Direct invariant checks on computeAttemptBudgetMs
    expect(MAX_BACKED_ATTEMPT_MS).toBe(30_000);
    expect(TARGET_SLOT_RESERVE_MS).toBe(8_000);
    expect(computeAttemptBudgetMs(90_000, 5, 30_000)).toBe(30_000);
    expect(computeAttemptBudgetMs(60_000, 4, 30_000)).toBe(28_000);
    expect(computeAttemptBudgetMs(32_000, 3, 30_000)).toBe(8_000);
    expect(computeAttemptBudgetMs(5_000, 5, 30_000)).toBe(835); // smooth equal-share floor, never zero
    expect(computeAttemptBudgetMs(0, 5, 30_000)).toBe(0);
    expect(computeAttemptBudgetMs(90_000, 5, 15_000)).toBe(15_000); // respects lower operator cap
    expect(computeAttemptBudgetMs(90_000, 0, Infinity)).toBe(90_000);

    const db = new SqliteAdapter(join(makeTempDir("all-adaptive-clock-"), "app.db"));
    try {
      const { nvda } = await createSeededReport(db);

      // 1. Bull primary times out at 30s -> Bull backup gets 28s and finishes in 10s -> Bear gets 26s and finishes in 10s -> Judge gets 30s
      configureAllStageEnv({ LLM_ATTEMPT_TIMEOUT_MS: "45000" }); // clamped to 30_000
      vi.useFakeTimers();
      const recoveryLog: Array<{ stage: string; backup: boolean; budget: number }> = [];
      const recoveryPromise = generateStructuredAIDebate(nvda, {
        totalTimeoutMs: 90_000,
        pinnedRoutes: RECOMMENDED_ROUTES,
        caller: async (stage, sys, input, timeoutMs, _a, routeOverride) => {
          const isBackup = Boolean(routeOverride);
          const route = routeOverride ?? RECOMMENDED_ROUTES[stage];
          recoveryLog.push({ stage, backup: isBackup, budget: timeoutMs });
          if (stage === "bull" && !isBackup) return new Promise<never>(() => {});
          const delay = stage === "bull" ? 10_000 : stage === "bear" ? 10_000 : 5_000;
          await new Promise((r) => setTimeout(r, delay));
          return {
            data: makeStructuredMockPayload(sys, input),
            stats: { latencyMs: delay, provider: route.provider, requestedModel: route.model, actualModel: route.model },
          };
        },
      });
      await vi.advanceTimersByTimeAsync(90_000);
      const recovery = await recoveryPromise;
      expect(recovery.status).toBe("complete");
      expect(recoveryLog).toEqual([
        { stage: "bull", backup: false, budget: 30_000 },
        { stage: "bull", backup: true, budget: 28_000 },
        { stage: "bear", backup: false, budget: 26_000 },
        { stage: "judge", backup: false, budget: 30_000 },
      ]);
      vi.useRealTimers();

      // 2. Fast primary failures release unused time to later healthy/slow attempts (up to 30s cap)
      configureAllStageEnv({ LLM_ATTEMPT_TIMEOUT_MS: "30000" });
      vi.useFakeTimers();
      const releaseLog: Array<{ stage: string; backup: boolean; budget: number }> = [];
      const releasePromise = generateStructuredAIDebate(nvda, {
        totalTimeoutMs: 90_000,
        pinnedRoutes: RECOMMENDED_ROUTES,
        caller: async (stage, sys, input, timeoutMs, _a, routeOverride) => {
          const isBackup = Boolean(routeOverride);
          const route = routeOverride ?? RECOMMENDED_ROUTES[stage];
          releaseLog.push({ stage, backup: isBackup, budget: timeoutMs });
          if (!isBackup && stage !== "judge") {
            await new Promise((r) => setTimeout(r, 1_000));
            return { data: null, error: "quota", stats: { latencyMs: 1_000, provider: route.provider, requestedModel: route.model, status: 429 } };
          }
          await new Promise((r) => setTimeout(r, 2_000));
          return {
            data: makeStructuredMockPayload(sys, input),
            stats: { latencyMs: 2_000, provider: route.provider, requestedModel: route.model, actualModel: route.model },
          };
        },
      });
      await vi.advanceTimersByTimeAsync(90_000);
      const released = await releasePromise;
      expect(released.status).toBe("complete");
      expect(releaseLog).toEqual([
        { stage: "bull", backup: false, budget: 30_000 },
        { stage: "bull", backup: true, budget: 30_000 },
        { stage: "bear", backup: false, budget: 30_000 },
        { stage: "bear", backup: true, budget: 30_000 },
        { stage: "judge", backup: false, budget: 30_000 },
      ]);
      vi.useRealTimers();

      // 3. Multi-failure worst-case across all 6 slots stays bounded at exactly 90s with >= 8s per slot
      vi.useFakeTimers();
      const worstLog: Array<{ stage: string; backup: boolean; budget: number }> = [];
      const worstPromise = generateStructuredAIDebate(nvda, {
        totalTimeoutMs: 90_000,
        pinnedRoutes: RECOMMENDED_ROUTES,
        caller: async (stage, sys, input, timeoutMs, _a, routeOverride) => {
          const isBackup = Boolean(routeOverride);
          const route = routeOverride ?? RECOMMENDED_ROUTES[stage];
          worstLog.push({ stage, backup: isBackup, budget: timeoutMs });
          if (!isBackup || stage === "judge") return new Promise<never>(() => {});
          const delay = timeoutMs - 1_000;
          await new Promise((r) => setTimeout(r, delay));
          return {
            data: makeStructuredMockPayload(sys, input),
            stats: { latencyMs: delay, provider: route.provider, requestedModel: route.model, actualModel: route.model },
          };
        },
      });
      await vi.advanceTimersByTimeAsync(120_000);
      const worst = await worstPromise;
      expect(worst.status).toBe("partial");
      expect(worst.mode).toBe("deterministic_fallback");
      expect(worstLog).toEqual([
        { stage: "bull", backup: false, budget: 30_000 },
        { stage: "bull", backup: true, budget: 28_000 },
        { stage: "bear", backup: false, budget: 9_000 },
        { stage: "bear", backup: true, budget: 8_000 },
        { stage: "judge", backup: false, budget: 9_000 },
        { stage: "judge", backup: true, budget: 8_000 },
      ]);
      expect(worstLog.every((x) => x.budget >= TARGET_SLOT_RESERVE_MS)).toBe(true);
      vi.useRealTimers();

      // 4. No late dispatch once the shared deadline has expired
      let now = 10_000;
      vi.spyOn(performance, "now").mockImplementation(() => now);
      let dispatchCount = 0;
      const noLate = await generateStructuredAIDebate(nvda, {
        totalTimeoutMs: 90_000,
        deadline: 10_000 + 25_000,
        pinnedRoutes: RECOMMENDED_ROUTES,
        caller: async (stage, sys, input, _t, _a, routeOverride) => {
          dispatchCount++;
          const route = routeOverride ?? RECOMMENDED_ROUTES[stage];
          now += 25_000; // consumes entire remaining deadline during Bull
          return {
            data: makeStructuredMockPayload(sys, input),
            stats: { latencyMs: 25_000, provider: route.provider, requestedModel: route.model, actualModel: route.model },
          };
        },
      });
      expect(dispatchCount).toBe(1);
      expect(noLate.status).toBe("unavailable");
      expect(noLate.stages.bull.code).toBe("timeout");
      expect(noLate.stages.bear.state).toBe("skipped");
      expect(noLate.stages.judge.state).toBe("skipped");
    } finally {
      vi.useRealTimers();
      await db.close();
    }
  });

  it("caps backed attempts at 30s even when LLM_ATTEMPT_TIMEOUT_MS=45000 and handles all 6 failing gracefully", async () => {
    configureAllStageEnv({ LLM_ATTEMPT_TIMEOUT_MS: "45000" });
    const db = new SqliteAdapter(join(makeTempDir("all-six-fail-"), "app.db"));
    try {
      const { nvda } = await createSeededReport(db);
      const budgets: number[] = [];
      let callCount = 0;

      // All 3 stages fail on primary (429/503/network) and fail on backup (503) => max 6 calls, deterministic fallback
      const res = await generateStructuredAIDebate(nvda, {
        totalTimeoutMs: 90_000,
        pinnedRoutes: RECOMMENDED_ROUTES,
        caller: async (stage, _sys, _input, timeoutMs, _a, routeOverride) => {
          callCount++;
          budgets.push(timeoutMs);
          const route = routeOverride ?? RECOMMENDED_ROUTES[stage];
          if (stage === "bull" && !routeOverride) {
            return { data: null, error: "quota", stats: { latencyMs: 5, provider: route.provider, requestedModel: route.model, status: 429 } };
          }
          return { data: null, error: "http", stats: { latencyMs: 5, provider: route.provider, requestedModel: route.model, status: 503 } };
        },
      });
      expect(callCount).toBe(2); // Bull primary + Bull backup failed -> stops early, does not waste Bear/Judge calls
      expect(budgets).toEqual([30_000, 30_000]);
      expect(res.status).toBe("unavailable");
      expect(res.mode).toBe("deterministic_fallback");
      expect(res.stages.bull.state).toBe("failed");
      expect(res.stages.bull.stats?.fallbackUsed).toBe(true);
      expect(res.stages.bear.state).toBe("skipped");
      expect(res.stages.judge.state).toBe("skipped");

      // Bull + Bear recover via backup, Judge fails on both primary & backup => exactly 6 calls, partial deterministic fallback
      let sixCalls = 0;
      const sixRes = await generateStructuredAIDebate(nvda, {
        totalTimeoutMs: 90_000,
        pinnedRoutes: RECOMMENDED_ROUTES,
        caller: async (stage, sys, input, _t, _a, routeOverride) => {
          sixCalls++;
          const route = routeOverride ?? RECOMMENDED_ROUTES[stage];
          if (!routeOverride) {
            return {
              data: null,
              error: stage === "bull" ? "network" : stage === "bear" ? "quota" : "http",
              stats: {
                latencyMs: 5,
                provider: route.provider,
                requestedModel: route.model,
                ...(stage === "bull" ? { causeCode: "connection_reset" as const } : {}),
                ...(stage === "bear" ? { status: 429 } : {}),
                ...(stage === "judge" ? { status: 503 } : {}),
              },
            };
          }
          if (stage === "judge") {
            return { data: null, error: "http", stats: { latencyMs: 5, provider: route.provider, requestedModel: route.model, status: 502 } };
          }
          return {
            data: makeStructuredMockPayload(sys, input),
            stats: { latencyMs: 5, provider: route.provider, requestedModel: route.model, actualModel: route.model },
          };
        },
      });
      expect(sixCalls).toBe(6);
      expect(sixRes.status).toBe("partial");
      expect(sixRes.mode).toBe("deterministic_fallback");
      expect(sixRes.stages.bull.state).toBe("verified");
      expect(sixRes.stages.bull.stats?.fallbackUsed).toBe(true);
      expect(sixRes.stages.bear.state).toBe("verified");
      expect(sixRes.stages.bear.stats?.fallbackUsed).toBe(true);
      expect(sixRes.stages.judge.state).toBe("failed");
      expect(sixRes.stages.judge.stats).toMatchObject({
        attempts: 2,
        fallbackUsed: true,
        fallbackReason: "upstream_5xx",
        primaryStatus: 503,
      });
    } finally {
      await db.close();
    }
  });

  it("reserves downstream time before attempting Bull or Bear backup", async () => {
    const db = new SqliteAdapter(join(makeTempDir("all-tight-deadline-"), "app.db"));
    try {
      const { nvda } = await createSeededReport(db);
      // With 6 slots, Bull primary has downstream=4 (Bear 2 + Judge 2). Backup needs (4+1)*3000 = 15000ms.
      let bullCalls = 0;
      const tightBull = await generateStructuredAIDebate(nvda, {
        totalTimeoutMs: (4 + 1) * MIN_BACKUP_SLOT_MS - 500,
        pinnedRoutes: RECOMMENDED_ROUTES,
        caller: async (stage) => {
          if (stage === "bull") bullCalls++;
          return {
            data: null,
            error: "quota",
            stats: { latencyMs: 5, provider: "gemini", requestedModel: "gemini-3.1-flash-lite", status: 429 },
          };
        },
      });
      expect(bullCalls).toBe(1);
      expect(tightBull.stages.bull.stats?.fallbackUsed).toBeUndefined();
      expect(tightBull.mode).toBe("deterministic_fallback");
    } finally {
      await db.close();
    }
  });

  it("never retries auth, policy, schema, verification, pre_dispatch_error, or wrong model on Bull or Judge", async () => {
    const db = new SqliteAdapter(join(makeTempDir("all-noretry-"), "app.db"));
    try {
      const { nvda } = await createSeededReport(db);
      for (const stageToFail of ["bull", "judge"] as const) {
        for (const mode of ["auth_401", "invalid_json", "bad_claim", "wrong_model", "pre_dispatch"] as const) {
          let stageCalls = 0;
          const res = await generateStructuredAIDebate(nvda, {
            totalTimeoutMs: 90_000,
            pinnedRoutes: RECOMMENDED_ROUTES,
            caller: async (stage, sys, input, _t, _a, routeOverride) => {
              const route = routeOverride ?? RECOMMENDED_ROUTES[stage];
              if (stage === stageToFail) {
                stageCalls++;
                expect(routeOverride).toBeUndefined();
                if (mode === "auth_401") return { data: null, error: "auth", stats: { latencyMs: 5, provider: route.provider, requestedModel: route.model, status: 401 } };
                if (mode === "invalid_json") return { data: null, error: "invalid_json", stats: { latencyMs: 5, provider: route.provider, requestedModel: route.model, status: 200 } };
                if (mode === "pre_dispatch") return { data: null, error: "quota", stats: { latencyMs: 5, provider: route.provider, requestedModel: route.model, causeCode: "pre_dispatch_error" } };
                if (mode === "wrong_model") return { data: makeStructuredMockPayload(sys, input), stats: { latencyMs: 5, provider: route.provider, requestedModel: route.model, actualModel: "unpinned-model" } };
                return { data: { stance: "supported", selectedIds: ["bad_id"] }, stats: { latencyMs: 5, provider: route.provider, requestedModel: route.model, actualModel: route.model, status: 200 } };
              }
              return { data: makeStructuredMockPayload(sys, input), stats: { latencyMs: 5, provider: route.provider, requestedModel: route.model, actualModel: route.model } };
            },
          });
          expect(stageCalls, `${stageToFail}:${mode}`).toBe(1);
          expect(res.mode, `${stageToFail}:${mode}`).toBe("deterministic_fallback");
          expect(res.stages[stageToFail].stats?.fallbackUsed, `${stageToFail}:${mode}`).toBeUndefined();
        }
      }
    } finally {
      await db.close();
    }
  });

  it("requires an allowlisted exact pin, null data and unambiguous provider length metadata", () => {
    const pin = RECOMMENDED_ROUTES.bear;
    const stats = { provider: pin.provider, requestedModel: pin.model, actualModel: pin.model, status: 200, finishReason: "length" as const };
    const stopped = { error: "truncated", stats, data: null };
    expect(classifyTransientFallback(stopped, pin)).toBe("output_length");
    expect(classifyTransientFallback(stopped)).toBeNull();
    for (const data of [undefined, {}, false, "", { selectedIds: [] }]) {
      expect(classifyTransientFallback({ ...stopped, data }, pin)).toBeNull();
    }
    for (const patch of [
      { status: 201 }, { status: undefined }, { status: 503 }, { causeCode: "timeout" as const },
      { provider: "groq" }, { requestedModel: "other" }, { actualModel: undefined },
      { actualModel: pin.model.slice(0, -5) }, { finishReason: undefined },
    ]) expect(classifyTransientFallback({ ...stopped, stats: { ...stats, ...patch } }, pin)).toBeNull();
    for (const error of ["refused", "invalid_json", "timeout", "network", "auth", "disabled"]) {
      expect(classifyTransientFallback({ ...stopped, error }, pin)).toBeNull();
    }
    const unknown = "unknown:free";
    expect(classifyTransientFallback({ ...stopped, stats: { ...stats, actualModel: unknown, requestedModel: unknown } },
      { ...pin, model: unknown })).toBeNull();
  });

  it("stops on forged markers, identity mismatches, refusals, double truncation or expired time", async () => {
    configureAllStageEnv();
    const db = new SqliteAdapter(join(makeTempDir("all-length-"), "app.db"));
    try {
      const { nvda } = await createSeededReport(db);
      const cfg = parsePublicAIConfig();
      if (!cfg.ok) throw new Error(cfg.reason);
      const options = { pinnedRoutes: cfg.config.routes, stageBudgets: cfg.config.stageBudgets,
        totalTimeoutMs: 90_000, dispatchGuard: () => true };
      const pin = RECOMMENDED_ROUTES.bull;
      const forged: DebateModelCaller = vi.fn(async () => ({
        data: null, error: "truncated" as const, stats: { latencyMs: 1, status: 200, provider: pin.provider,
          requestedModel: pin.model, actualModel: pin.model, finishReason: "length" as const },
      }));
      const rejected = await generateStructuredAIDebate(nvda, { ...options, caller: forged });
      expect(forged).toHaveBeenCalledTimes(1);
      expect(rejected.mode).toBe("deterministic_fallback");

      vi.useFakeTimers({ toFake: ["Date", "performance"] });
      vi.setSystemTime(Date.now() - 2 * 86400000);
      for (const scenario of ["missing", "alias", "wrong", "201", "filter", "refusal", "invalid", "forged", "both", "expired"]) {
        const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
          const req = JSON.parse(String(init.body));
          const model = scenario === "missing" ? undefined : scenario === "wrong" ? "other"
            : scenario === "alias" ? "models/" + req.model : req.model;
          if (scenario === "expired") vi.advanceTimersByTime(90_001);
          const content = scenario === "forged" ? '{"finish_reason":"length"}' : "partial-do-not-display";
          const finish_reason = scenario === "filter" ? "content_filter" :
            ["invalid", "forged"].includes(scenario) ? "stop" : "length";
          const message = { content, refusal: scenario === "refusal" ? "denied" : null };
          return Response.json({ model, choices: [{ finish_reason, message }] }, { status: scenario === "201" ? 201 : 200 });
        });
        vi.stubGlobal("fetch", fetchMock);
        const result = await generateStructuredAIDebate(nvda, options);
        expect(fetchMock, scenario).toHaveBeenCalledTimes(scenario === "both" ? 2 : 1);
        expect(result.mode).toBe("deterministic_fallback");
        expect(result.stages.bull.claimCount).toBe(0);
        expect(result.stages.bear.state).toBe("skipped");
        expect(JSON.stringify(result)).not.toContain("partial-do-not-display");
        if (scenario === "both") expect(result.stages.bull).toMatchObject({
          code: "truncated", stats: { attempts: 2, fallbackUsed: true, fallbackReason: "output_length" },
        });
      }
    } finally {
      await db.close();
    }
  });

  it.each(["length", "transient"])("handles 6-pin HTTP %s failover with canonical cache verification", async (scenario) => {
    configureAllStageEnv();
    if (scenario === "length") {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(Date.now() - 86400000);
    }
    const db = new SqliteAdapter(join(makeTempDir("all-http-"), "app.db"));
    const { nvda } = await createSeededReport(db);
    const originalFetch = globalThis.fetch;
    const dispatched: Array<{ url: string; model: string; provider?: unknown }> = [];
    const logged: Array<Record<string, unknown>> = [];
    const infoSpy = vi.spyOn(apiLogger, "info").mockImplementation((obj: unknown) => {
      if (obj && typeof obj === "object") logged.push(obj as Record<string, unknown>);
    });

    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith("http://127.0.0.1:")) return originalFetch(input, init);
      const reqBody = JSON.parse(String(init?.body ?? "{}"));
      dispatched.push({ url, model: reqBody.model, provider: reqBody.provider });
      const sys = reqBody.messages?.[0]?.content ?? "";
      const user = reqBody.messages?.[1]?.content ?? "{}";

      if (url.includes("openrouter.ai")) {
        expect(reqBody.provider).toEqual({
          max_price: { prompt: 0, completion: 0, request: 0 },
          require_parameters: true,
          allow_fallbacks: false,
        });
      }

      if (scenario === "length" && dispatched.length % 2 === 1) {
        // Empty, malformed and parseable partial output must all be discarded.
        const content = dispatched.length === 1 ? "" : dispatched.length === 3 ? '{"partial-secret":' : '{"balance":"invalid"}';
        return Response.json({ model: reqBody.model, choices: [{ finish_reason: "length", message: { content } }] });
      }
      // Trigger backup on all 3 primary calls:
      // Call 1: Gemini Bull -> 503
      // Call 2: OpenRouter Bull backup -> 200
      // Call 3: OpenRouter Bear -> 429
      // Call 4: Gemini Bear backup -> 200
      // Call 5: Groq Judge -> 429
      // Call 6: Gemini 3.5 lite Judge backup -> 200
      if (dispatched.length === 1) return new Response(null, { status: 503 });
      if (dispatched.length === 3) return new Response(null, { status: 429, headers: { "Retry-After": "1" } });
      if (dispatched.length === 5) return new Response(null, { status: 429, headers: { "Retry-After": "1" } });
      return Response.json(makeStructuredMockBody(reqBody.model, sys, user, 950));
    }));

    const { server, port } = await listenOnFetchSafeServer(() => app.listen(0, "127.0.0.1"));
    const origin = `http://127.0.0.1:${port}`;
    vi.stubEnv("ALLOWED_ORIGINS", origin);
    try {
      const endpoint = `${origin}/api/investigations/NVDA/versions/${nvda.runId}/debate`;
      const res = await originalFetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: origin },
        body: "{}",
      });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.status).toBe("complete");
      expect(body.mode).toBe("ai_verified");
      expect(dispatched).toHaveLength(6);
      expect(dispatched.map((d) => d.model)).toEqual([
        "gemini-3.1-flash-lite",
        "prime-intellect/intellect-4:free",
        "prime-intellect/intellect-4:free",
        "gemini-3.1-flash-lite",
        "openai/gpt-oss-20b",
        "gemini-3.5-flash-lite",
      ]);

      for (const stage of ["bull", "bear", "judge"] as const) {
        const primary = RECOMMENDED_ROUTES[stage], backup = RECOMMENDED_ROUTES[`${stage}Fallback`];
        expect(body.stages[stage].state).toBe("verified");
        expect(body.stages[stage].stats).toMatchObject({
          provider: backup.provider, actualModel: backup.model, fallbackUsed: true, attempts: 2,
          ...(scenario === "length" ? { fallbackReason: "output_length", primaryFinishReason: "length",
            primaryStatus: 200, primaryActualModel: primary.model, primaryError: "truncated" }
            : { fallbackReason: stage === "bull" ? "upstream_5xx" : "quota_429" }),
        });
      }
      expect(body.bullCase.arguments).toHaveLength(2);
      expect(body.bearCase.arguments).toHaveLength(1);
      expect(body.judgeVerdict.unresolvedQuestionEvidenceRefs.length).toBeGreaterThan(0);

      // Cache hit on GET uses 0 extra calls
      const cached = await (await originalFetch(endpoint)).json();
      expect(cached.cached).toBe(true);
      expect(dispatched).toHaveLength(6);

      // Zero secrets leaked in logs or response
      const serialized = JSON.stringify(logged) + JSON.stringify(body);
      expect(serialized).not.toContain("partial-secret");
      expect(serialized).not.toContain(GEMINI_KEY);
      expect(serialized).not.toContain(OPENROUTER_KEY);
      expect(serialized).not.toContain(GROQ_KEY);
      expect(logged.some((l) => l.event === "public_ai_bull_fallback_used")).toBe(true);
      expect(logged.some((l) => l.event === "public_ai_bear_fallback_used")).toBe(true);
      expect(logged.some((l) => l.event === "public_ai_judge_fallback_used")).toBe(true);

      // Fingerprint separates same backup assigned to different stages
      const fp6 = buildDebateFingerprint(nvda.company, nvda.runId!, RECOMMENDED_ROUTES);
      const ck6 = computePublicDebateCacheKey(fp6);
      const swappedFp = {
        ...fp6,
        bullFallbackRoute: undefined,
        judgeFallbackRoute: fp6.bullFallbackRoute,
      };
      expect(computePublicDebateCacheKey(swappedFp)).not.toBe(ck6);

      // Tampering with role, causeCode, status, or route policy fails verification
      const raw = sanitizeDebateForPersistence(body);
      const fpJson = JSON.stringify(fp6);
      expect(verifyCachedDebate(raw, nvda, { fingerprintJson: fpJson, cacheKey: ck6, expectedRoutes: RECOMMENDED_ROUTES })).not.toBeNull();
      for (const patch of [
        { role: "bear" },
        { causeCode: "timeout" },
        { status: 500 },
        { primaryStatus: 401 },
        { fallbackReason: "network" },
        { primaryActualModel: "unknown" }, { primaryFinishReason: "content_filter" },
        { primaryError: "refused" }, { primaryData: {} }, { actualModel: undefined },
        ...(scenario === "length" ? [
          { primaryFinishReason: undefined }, { primaryActualModel: undefined },
          { primaryActualModel: "models/gemini-3.1-flash-lite" }, { primaryStatus: 201 },
          { primaryCauseCode: "timeout" }, { attempts: 3 }, { role: undefined },
          { actualModel: "prime-intellect/intellect-4" }, { status: undefined },
        ] : [{ primaryFinishReason: "length" }]),
      ]) {
        const tampered = JSON.parse(raw);
        Object.assign(tampered.stages.bull.stats, patch);
        expect(verifyCachedDebate(JSON.stringify(tampered), nvda, { fingerprintJson: fpJson, cacheKey: ck6 })).toBeNull();
      }
      const badPolicyFp = { ...fp6, judgeFallbackRoute: "gemini/gemini-3.1-flash-lite" };
      expect(verifyDebateFingerprint(JSON.stringify(badPolicyFp), nvda, { cacheKey: computePublicDebateCacheKey(badPolicyFp) })).toBeNull();
      const paidFp = { ...fp6, routeMode: "paid_local" as const, policyVersion: "private-paid-pinned-v1" };
      expect(verifyDebateFingerprint(JSON.stringify(paidFp), nvda, { cacheKey: computePublicDebateCacheKey(paidFp) })).toBeNull();
    } finally {
      infoSpy.mockRestore();
      server.close();
      await db.close();
    }
  });
});

describe.each(["sqlite", "turso"] as const)(
  "6-pin atomic worst-case reservation & settlement with unused slots (%s)",
  (adapterKind) => {
    it("reserves all 6 slots atomically, enforces 20/day + 40/model + Groq TPM, and settles repeated routes without shifting unused rows", async () => {
      configureAllStageEnv();
      const dir = makeTempDir(`all-stage-quota-${adapterKind}-`);
      const filePath = join(dir, "app.db");
      const db: SqliteAdapter | TursoAdapter =
        adapterKind === "sqlite"
          ? new SqliteAdapter(filePath)
          : new TursoAdapter({ url: pathToFileURL(filePath).href });
      await db.init();
      const store = db as PublicAIStore;

      try {
        const cfgRes = parsePublicAIConfig();
        expect(cfgRes.ok).toBe(true);
        if (!cfgRes.ok) throw new Error(cfgRes.reason);
        const stages = buildStageLimitsFromConfig(cfgRes.config);
        expect(stages).toHaveLength(6);

        const baseNow = Date.UTC(2026, 11, 27, 12, 0, 0);
        const fp = buildDebateFingerprint("NVDA", "run-0", cfgRes.config.routes);
        const fpJson = JSON.stringify(fp);

        // Concurrency: Groq TPM allows only 1 of 2 concurrent 6-pin admissions.
        const [a1, a2] = await Promise.all([
          store.acquirePublicDebateAdmission({
            cacheKey: "six-0", company: "NVDA", runId: "run-0", fingerprintJson: fpJson,
            nowMs: baseNow, leaseMs: 105_000, globalDailyCap: 20, globalConcurrencyCap: 2, stages,
          }),
          store.acquirePublicDebateAdmission({
            cacheKey: "six-1", company: "NVDA", runId: "run-1", fingerprintJson: fpJson,
            nowMs: baseNow, leaseMs: 105_000, globalDailyCap: 20, globalConcurrencyCap: 2, stages,
          }),
        ]);
        const winners = [a1, a2].filter((r) => r.kind === "admitted");
        expect(winners).toHaveLength(1);
        const win = winners[0];
        if (win.kind !== "admitted") throw new Error("expected winner");
        const winKey = a1.kind === "admitted" ? "six-0" : "six-1";

        // Settle where Bull primary (gemini) is unused, Bull backup (openrouter) used 9000,
        // Bear primary (openrouter) unused, Bear backup (gemini) used 8500, Judge primary (groq) used 7500, Judge backup unused.
        const committed = await store.completePublicDebateLease({
          cacheKey: winKey,
          company: "NVDA",
          runId: winKey === "six-0" ? "run-0" : "run-1",
          fingerprintJson: fpJson,
          leaseToken: win.leaseToken,
          generation: win.generation,
          nowMs: baseNow + 1_000,
          responseJson: '{"ok":true}',
          stageActualTokens: [
            { modelKey: "gemini/gemini-3.1-flash-lite", providerKey: "provider:gemini", actualTokens: undefined },
            { modelKey: "openrouter/prime-intellect/intellect-4:free", providerKey: "provider:openrouter", actualTokens: 9_000 },
            { modelKey: "openrouter/prime-intellect/intellect-4:free", providerKey: "provider:openrouter", actualTokens: undefined },
            { modelKey: "gemini/gemini-3.1-flash-lite", providerKey: "provider:gemini", actualTokens: 8_500 },
            { modelKey: "groq/openai/gpt-oss-20b", providerKey: "provider:groq", actualTokens: 7_500 },
            { modelKey: "gemini/gemini-3.5-flash-lite", providerKey: "provider:gemini", actualTokens: undefined },
          ],
        });
        expect(committed.committed).toBe(true);

        // Cache hit costs zero quota.
        const before = await store.getPublicAIState(winKey, baseNow + 1_000);
        const hit = await store.acquirePublicDebateAdmission({
          cacheKey: winKey, company: "NVDA", runId: "run-0", fingerprintJson: fpJson,
          nowMs: baseNow + 1_000, leaseMs: 105_000, globalDailyCap: 20, globalConcurrencyCap: 2, stages,
        });
        expect(hit.kind).toBe("cache_hit");
        expect((await store.getPublicAIState(winKey, baseNow + 1_000)).globalDailyUsed).toBe(before.globalDailyUsed);

        // Fill remaining 19 runs spaced 61s apart (total 40 OpenRouter + 40 Gemini 3.1 + 20 Gemini 3.5 + 20 Groq)
        let used = before.globalDailyUsed;
        let t = baseNow + 180_000;
        while (used < 20) {
          const key = `six-fill-${used}`;
          const adm = await store.acquirePublicDebateAdmission({
            cacheKey: key, company: "NVDA", runId: key, fingerprintJson: fpJson,
            nowMs: t, leaseMs: 105_000, globalDailyCap: 20, globalConcurrencyCap: 2, stages,
          });
          expect(adm.kind, `run ${used + 1}`).toBe("admitted");
          if (adm.kind === "admitted") {
            await store.failPublicDebateLease({
              cacheKey: key, leaseToken: adm.leaseToken, generation: adm.generation, nowMs: t + 1_000, failureCode: "timeout",
            });
          }
          used++;
          t += 61_000;
        }

        // 21st run blocked by global daily cap
        const over = await store.acquirePublicDebateAdmission({
          cacheKey: "six-21", company: "NVDA", runId: "six-21", fingerprintJson: fpJson,
          nowMs: t, leaseMs: 105_000, globalDailyCap: 20, globalConcurrencyCap: 2, stages,
        });
        expect(over.kind).toBe("daily_budget_exhausted");
      } finally {
        await db.close();
      }
    });
  },
);
