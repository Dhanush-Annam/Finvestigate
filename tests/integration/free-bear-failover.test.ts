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
import { publicDebatePlan } from "../../src/server/infrastructure/llm/provider.js";
import {
  buildDebateFingerprint,
  buildStageLimitsFromConfig,
  computePublicDebateCacheKey,
  parsePublicAIConfig,
  sanitizeDebateForPersistence,
  verifyCachedDebate,
  verifyDebateFingerprint,
  type PublicAIStore,
} from "../../src/server/infrastructure/llm/public-ai-store.js";
import {
  MIN_BACKUP_SLOT_MS,
  classifyTransientFallback,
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

const BULL_KEY = "test-gemini-secret-value-do-not-log";
const BEAR_KEY = "test-openrouter-secret-value-do-not-log";
const JUDGE_KEY = "test-groq-secret-value-do-not-log";

function configureFailoverEnv(overrides: Record<string, string> = {}) {
  vi.stubEnv("PUBLIC_FREE_AI_DEBATE", "true");
  vi.stubEnv("LLM_FREE_ONLY", "true");
  vi.stubEnv("LLM_OFFLINE", "false");
  vi.stubEnv("LLM_BULL_PROVIDER", "gemini");
  vi.stubEnv("LLM_BULL_MODEL", "gemini-3.1-flash-lite");
  vi.stubEnv("LLM_BEAR_PROVIDER", "openrouter");
  vi.stubEnv("LLM_BEAR_MODEL", "prime-intellect/intellect-4:free");
  vi.stubEnv("LLM_BEAR_FALLBACK_PROVIDER", "gemini");
  vi.stubEnv("LLM_BEAR_FALLBACK_MODEL", "gemini-3.1-flash-lite");
  vi.stubEnv("LLM_JUDGE_PROVIDER", "groq");
  vi.stubEnv("LLM_JUDGE_MODEL", "openai/gpt-oss-20b");
  vi.stubEnv("LLM_FALLBACK_PROVIDERS", "openai@gpt-4o-mini");
  vi.stubEnv("LLM_REVIEW_FALLBACK_PROVIDERS", "openai@gpt-4o");
  vi.stubEnv("GEMINI_FREE_TIER", "true");
  vi.stubEnv("GEMINI_API_KEY", BULL_KEY);
  vi.stubEnv("OPENROUTER_FREE_TIER", "true");
  vi.stubEnv("OPENROUTER_API_KEY", BEAR_KEY);
  vi.stubEnv("GROQ_FREE_TIER", "true");
  vi.stubEnv("GROQ_API_KEY", JUDGE_KEY);
  vi.stubEnv("PUBLIC_AI_GLOBAL_DAILY_RUNS", "20");
  vi.stubEnv("PUBLIC_AI_GLOBAL_CONCURRENCY", "2");
  vi.stubEnv("PUBLIC_AI_PER_MODEL_DAILY_REQUESTS", "");
  vi.stubEnv("PUBLIC_AI_PER_MODEL_MINUTE_REQUESTS", "4");
  vi.stubEnv("PUBLIC_AI_PER_RUN_TIMEOUT_MS", "40000");
  vi.stubEnv("PUBLIC_AI_MAX_TOKENS_PER_STAGE", "");
  vi.stubEnv("LOCAL_FREE_AI", "false");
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

function makeStructuredMockBody(model: string, sys: string, inputJson: string) {
  return {
    model,
    usage: { prompt_tokens: 700, completion_tokens: 90, total_tokens: 790 },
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

describe("Opt-in free Bear failover configuration & safety guards", () => {
  it("accepts exact pinned Gemini Bear fallback and defaults per-model daily cap to 40 for 20 debates", () => {
    configureFailoverEnv();
    const plan = publicDebatePlan();
    expect(plan.ok).toBe(true);
    if (!plan.ok) throw new Error(plan.reason);
    expect(plan.bearFallback).toMatchObject({ provider: "gemini", model: "gemini-3.1-flash-lite" });

    const cfg = parsePublicAIConfig();
    expect(cfg.ok).toBe(true);
    if (!cfg.ok) throw new Error(cfg.reason);
    expect(cfg.config.globalDailyRuns).toBe(20);
    expect(cfg.config.perModelDailyRequests).toBe(40);
    expect(cfg.config.routes.bearFallback).toMatchObject({
      provider: "gemini",
      model: "gemini-3.1-flash-lite",
    });
    expect(cfg.config.stageBudgets.bearFallback).toEqual(cfg.config.stageBudgets.bear);

    const limits = buildStageLimitsFromConfig(cfg.config);
    expect(limits).toHaveLength(4);
    const geminiLimits = limits.filter((l) => l.modelKey === "gemini/gemini-3.1-flash-lite");
    expect(geminiLimits).toHaveLength(2);
    expect(geminiLimits.every((l) => l.dailyRequestCap === 40 && l.minuteRequestCap === 4)).toBe(true);
    expect(limits.find((l) => l.modelKey === "openrouter/prime-intellect/intellect-4:free")?.dailyRequestCap).toBe(40);
    expect(limits.find((l) => l.modelKey === "groq/openai/gpt-oss-20b")?.dailyRequestCap).toBe(40);
  });

  it("respects explicit PUBLIC_AI_PER_MODEL_DAILY_REQUESTS and rejects impossible shared-model caps", () => {
    configureFailoverEnv({ PUBLIC_AI_PER_MODEL_DAILY_REQUESTS: "40" });
    const explicit40 = parsePublicAIConfig();
    expect(explicit40.ok).toBe(true);
    if (explicit40.ok) expect(explicit40.config.perModelDailyRequests).toBe(40);

    configureFailoverEnv({ PUBLIC_AI_PER_MODEL_MINUTE_REQUESTS: "1" });
    expect(parsePublicAIConfig().ok).toBe(false);

    // Explicit cap of 1 cannot cover Bull + Bear fallback sharing Gemini (needs 2)
    configureFailoverEnv({ PUBLIC_AI_PER_MODEL_DAILY_REQUESTS: "1" });
    expect(parsePublicAIConfig().ok).toBe(false);

    // Explicit cap of 3 is allowed at config time so admission enforces remaining budget
    configureFailoverEnv({ PUBLIC_AI_PER_MODEL_DAILY_REQUESTS: "3" });
    expect(parsePublicAIConfig().ok).toBe(true);
  });

  it("does not grant legacy 40/day default to non-legacy Bear backup plans", () => {
    // Non-legacy Bear backup using a distinct Gemini model stays at the default 20/model/day cap.
    configureFailoverEnv({ LLM_BEAR_FALLBACK_MODEL: "gemini-3.5-flash-lite" });
    const distinctBackup = parsePublicAIConfig();
    expect(distinctBackup.ok).toBe(true);
    if (distinctBackup.ok) expect(distinctBackup.config.perModelDailyRequests).toBe(20);

    // Non-legacy Bear primary reusing Bull's model fails closed against the default 20/model/day cap.
    configureFailoverEnv({ LLM_BEAR_MODEL: "z-ai/glm-5.3:free" });
    expect(parsePublicAIConfig().ok).toBe(false);
  });

  it("rejects unsafe fallback configs (partial env, non-public, unlisted, paid, auto-router, Judge/Bear collision, missing key/flag)", () => {
    const cases: Array<[string, Record<string, string>]> = [
      ["implicit free only", { LLM_FREE_ONLY: "" }],
      ["above daily limit", { PUBLIC_AI_GLOBAL_DAILY_RUNS: "21" }],
      ["provider only", { LLM_BEAR_FALLBACK_MODEL: "" }],
      ["model only", { LLM_BEAR_FALLBACK_PROVIDER: "" }],
      ["openai provider", { LLM_BEAR_FALLBACK_PROVIDER: "openai", LLM_BEAR_FALLBACK_MODEL: "gpt-4o-mini", OPENAI_API_KEY: "test" }],
      ["ollama provider", { LLM_BEAR_FALLBACK_PROVIDER: "ollama", LLM_BEAR_FALLBACK_MODEL: "llama3.2" }],
      ["compatible provider", { LLM_BEAR_FALLBACK_PROVIDER: "compatible", LLM_BEAR_FALLBACK_MODEL: "custom-model" }],
      ["unlisted gemini model", { LLM_BEAR_FALLBACK_MODEL: "gemini-2.5-pro" }],
      ["missing gemini free flag", { GEMINI_FREE_TIER: "false" }],
      ["missing gemini key", { GEMINI_API_KEY: "" }],
      ["same as primary bear", { LLM_BEAR_FALLBACK_PROVIDER: "openrouter", LLM_BEAR_FALLBACK_MODEL: "prime-intellect/intellect-4:free" }],
      ["same as judge", { LLM_BEAR_FALLBACK_PROVIDER: "groq", LLM_BEAR_FALLBACK_MODEL: "openai/gpt-oss-20b" }],
      ["openrouter auto-router", { LLM_BEAR_FALLBACK_PROVIDER: "openrouter", LLM_BEAR_FALLBACK_MODEL: "openrouter/free" }],
      ["openrouter non-free", { LLM_BEAR_FALLBACK_PROVIDER: "openrouter", LLM_BEAR_FALLBACK_MODEL: "z-ai/glm-5.3" }],
      ["free_only disabled", { LLM_FREE_ONLY: "false" }],
    ];
    for (const [label, overrides] of cases) {
      vi.unstubAllEnvs();
      configureFailoverEnv(overrides);
      const res = parsePublicAIConfig();
      expect(res.ok, label).toBe(false);
    }
  });

  it("classifies only transient upstream 429, 5xx, network, and timeout for Bear fallback", () => {
    expect(classifyTransientFallback({ data: null, error: "quota", stats: { latencyMs: 1, status: 429 } })).toBe("quota_429");
    expect(classifyTransientFallback({ data: null, error: "http", stats: { latencyMs: 1, status: 500 } })).toBe("upstream_5xx");
    expect(classifyTransientFallback({ data: null, error: "http", stats: { latencyMs: 1, status: 503 } })).toBe("upstream_5xx");
    expect(classifyTransientFallback({ data: null, error: "network", stats: { latencyMs: 1, causeCode: "connection_reset" } })).toBe("network");
    expect(classifyTransientFallback({ data: null, error: "timeout", stats: { latencyMs: 1, causeCode: "timeout" } })).toBe("timeout");

    // Must NOT trigger fallback
    expect(classifyTransientFallback({ data: null, error: "quota", stats: { latencyMs: 1, causeCode: "pre_dispatch_error" } })).toBeNull();
    for (const causeCode of ["tls_error", "abort", "pre_dispatch_error"] as const) {
      expect(classifyTransientFallback({ error: "network", stats: { causeCode } })).toBeNull();
    }
    expect(classifyTransientFallback({ data: null, error: "http", stats: { latencyMs: 1, status: 400 } })).toBeNull();
    expect(classifyTransientFallback({ data: null, error: "http", stats: { latencyMs: 1, status: 422 } })).toBeNull();
    expect(classifyTransientFallback({ data: null, error: "auth", stats: { latencyMs: 1, status: 401 } })).toBeNull();
    expect(classifyTransientFallback({ data: null, error: "auth", stats: { latencyMs: 1, status: 403 } })).toBeNull();
    expect(classifyTransientFallback({ data: null, error: "invalid_json", stats: { latencyMs: 1, status: 200 } })).toBeNull();
    expect(classifyTransientFallback({ data: null, error: "truncated", stats: { latencyMs: 1, status: 200 } })).toBeNull();
    expect(classifyTransientFallback({ data: null, error: "disabled", stats: { latencyMs: 1 } })).toBeNull();
    expect(classifyTransientFallback({ data: null, error: "internal", stats: { latencyMs: 1 } })).toBeNull();
    expect(classifyTransientFallback({ data: null, error: "network", stats: { latencyMs: 1, causeCode: "redirect_blocked" } })).toBeNull();
    expect(classifyTransientFallback({ data: null, error: "timeout", stats: { latencyMs: 1, causeCode: "pre_dispatch_error" } })).toBeNull();
  });
});

describe("End-to-end HTTP failover, caching, independence, and safe logging", () => {
  it("bounds provider attempts, preserves lease grace and rejects late results", async () => {
    configureFailoverEnv({ LLM_ATTEMPT_TIMEOUT_MS: "30000" });
    for (const ms of [5_000, 30_000, 45_000, 90_000]) {
      vi.stubEnv("PUBLIC_AI_PER_RUN_TIMEOUT_MS", String(ms));
      const parsed = parsePublicAIConfig();
      expect(parsed).toMatchObject({ ok: true, config: { perRunTimeoutMs: ms, leaseMs: ms + 15_000 } });
    }
    const cfg = parsePublicAIConfig();
    if (!cfg.ok) throw new Error(cfg.reason);
    vi.stubEnv("PUBLIC_AI_PER_RUN_TIMEOUT_MS", "90001");
    expect(parsePublicAIConfig().ok).toBe(false);

    const db = new SqliteAdapter(join(makeTempDir("debate-time-"), "app.db"));
    try {
      const { nvda } = await createSeededReport(db);
      let now = 0;
      vi.spyOn(performance, "now").mockImplementation(() => now);
      const timers = vi.spyOn(globalThis, "setTimeout");
      const budgets: number[] = [];
      vi.stubGlobal("fetch", async (_url: unknown, init: RequestInit) => {
        budgets.push(Number(timers.mock.calls.at(-1)?.[1]));
        const { model, messages } = JSON.parse(String(init.body));
        if (budgets.length === 2) return new Response(null, { status: 503 });
        return Response.json(makeStructuredMockBody(model, messages[0].content, messages[1].content));
      });
      const options = {
        totalTimeoutMs: cfg.config.perRunTimeoutMs,
        pinnedRoutes: cfg.config.routes,
        dispatchGuard: () => true,
        stageBudgets: cfg.config.stageBudgets,
      };
      const result = await generateStructuredAIDebate(nvda, options);
      expect(budgets).toEqual([30_000, 30_000, 30_000, 30_000]);
      expect(result.status).toBe("complete");

      const calls: number[] = [];
      const late = await generateStructuredAIDebate(nvda, {
        ...options,
        deadline: 45_000,
        caller: async (stage, sys, input, ms) => {
          calls.push(ms);
          now += stage === "bull" ? 9_000 : stage === "bear" ? 10_000 : 26_000;
          const route = cfg.config.routes[stage];
          return { data: makeStructuredMockPayload(sys, input),
            stats: { latencyMs: 1, ...route, requestedModel: route.model, actualModel: route.model } };
        },
      });
      expect(calls).toEqual([21_000, 20_000, 26_000]);
      expect(late.stages.judge.code).toBe("timeout");
      expect(late.status).toBe("partial");
    } finally {
      await db.close();
    }
  });

  it("stops waiting at the shared deadline even if a caller never settles", async () => {
    const db = new SqliteAdapter(join(makeTempDir("debate-stall-"), "app.db"));
    try {
      const { nvda } = await createSeededReport(db);
      vi.useFakeTimers();
      const caller = vi.fn(() => new Promise<never>(() => {}));
      const pending = generateStructuredAIDebate(nvda, {
        totalTimeoutMs: 90_000, deadline: performance.now() + 5_000, caller,
      });
      await vi.advanceTimersByTimeAsync(5_000);
      expect((await pending).stages.bull.code).toBe("timeout");
      expect(caller).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
      await db.close();
    }
  });

  it("uses healthy OpenRouter primary for all 3 without calling Bear fallback", async () => {
    configureFailoverEnv();
    const dir = makeTempDir("finvestigate-bear-healthy-");
    const db = new SqliteAdapter(join(dir, "app.db"));
    const { nvda } = await createSeededReport(db);
    setRepositoryForTest(db);

    const originalFetch = globalThis.fetch;
    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith("http://127.0.0.1:")) return originalFetch(input, init);
      const reqBody = JSON.parse(String(init?.body ?? "{}"));
      calls.push(reqBody.model);
      const sys = reqBody.messages?.[0]?.content ?? "";
      const user = reqBody.messages?.[1]?.content ?? "{}";
      return new Response(JSON.stringify(makeStructuredMockBody(reqBody.model, sys, user)), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }));

    const { server, port } = await listenOnFetchSafeServer(() => app.listen(0, "127.0.0.1"));
    const origin = `http://127.0.0.1:${port}`;
    vi.stubEnv("ALLOWED_ORIGINS", origin);
    try {
      const res = await originalFetch(`${origin}/api/investigations/NVDA/versions/${nvda.runId}/debate`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: origin },
        body: "{}",
      });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.status).toBe("complete");
      expect(body.mode).toBe("ai_verified");
      expect(body.stages.bear.stats.provider).toBe("openrouter");
      expect(body.stages.bear.stats.fallbackUsed).toBeUndefined();
      expect(calls).toEqual([
        "gemini-3.1-flash-lite",
        "prime-intellect/intellect-4:free",
        "openai/gpt-oss-20b",
      ]);
    } finally {
      server.close();
      await db.close();
    }
  });

  it("handles OpenRouter 429 -> Gemini Bear fallback -> Groq Judge complete & cached without secrets", async () => {
    configureFailoverEnv();
    const dir = makeTempDir("finvestigate-bear-429-");
    const db = new SqliteAdapter(join(dir, "app.db"));
    const { nvda } = await createSeededReport(db);
    setRepositoryForTest(db);

    const originalFetch = globalThis.fetch;
    const calls: Array<{ url: string; model: string; maxTokens: number }> = [];
    const logged: Array<{ level: string; payload: Record<string, unknown> }> = [];
    const infoSpy = vi.spyOn(apiLogger, "info").mockImplementation((obj: unknown) => {
      if (obj && typeof obj === "object") logged.push({ level: "info", payload: obj as Record<string, unknown> });
    });
    const warnSpy = vi.spyOn(apiLogger, "warn").mockImplementation((obj: unknown) => {
      if (obj && typeof obj === "object") logged.push({ level: "warn", payload: obj as Record<string, unknown> });
    });

    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith("http://127.0.0.1:")) return originalFetch(input, init);
      const reqBody = JSON.parse(String(init?.body ?? "{}"));
      calls.push({ url, model: reqBody.model, maxTokens: reqBody.max_tokens });
      const sys = reqBody.messages?.[0]?.content ?? "";
      const user = reqBody.messages?.[1]?.content ?? "{}";

      if (url.includes("openrouter.ai")) {
        return new Response(
          JSON.stringify({ error: { message: `Secret upstream detail ${BEAR_KEY}` } }),
          { status: 429, headers: { "Content-Type": "application/json", "Retry-After": "1" } },
        );
      }
      return new Response(JSON.stringify(makeStructuredMockBody(reqBody.model, sys, user)), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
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
      expect(body.aiStatus.publicState).toBe("cached");
      expect(body.aiStatus.budgetNote).toContain("19 of 20 runs left today");

      // Exact 4 calls: Gemini Bull -> OpenRouter Bear (429) -> Gemini Bear fallback -> Groq Judge
      expect(calls).toEqual([
        { url: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions", model: "gemini-3.1-flash-lite", maxTokens: 768 },
        { url: "https://openrouter.ai/api/v1/chat/completions", model: "prime-intellect/intellect-4:free", maxTokens: 1024 },
        { url: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions", model: "gemini-3.1-flash-lite", maxTokens: 1024 },
        { url: "https://api.groq.com/openai/v1/chat/completions", model: "openai/gpt-oss-20b", maxTokens: 1024 },
      ]);

      // Transparent actual provider & fallback metadata
      expect(body.stages.bull.stats.provider).toBe("gemini");
      expect(body.stages.bear.state).toBe("verified");
      expect(body.stages.bear.stats).toMatchObject({
        provider: "gemini",
        requestedModel: "gemini-3.1-flash-lite",
        actualModel: "gemini-3.1-flash-lite",
        attempts: 2,
        fallbackUsed: true,
        fallbackReason: "quota_429",
        primaryProvider: "openrouter",
        primaryRequestedModel: "prime-intellect/intellect-4:free",
        primaryStatus: 429,
        primaryError: "quota",
      });
      expect(body.stages.judge.stats.provider).toBe("groq");
      expect(body.stages.judge.stats.actualModel).toBe("openai/gpt-oss-20b");

      // Repeat GET serves verified cache with zero outbound calls and zero quota consumed
      const getRes = await originalFetch(endpoint);
      expect(getRes.status).toBe(200);
      const getBody = await getRes.json();
      expect(getBody.cached).toBe(true);
      expect(getBody.mode).toBe("ai_verified");
      expect(getBody.stages.bear.stats.fallbackUsed).toBe(true);
      expect(getBody.stages.bear.stats.provider).toBe("gemini");
      expect(getBody.aiStatus.budgetNote).toContain("19 of 20 runs left today");
      expect(calls).toHaveLength(4);

      // Repeat POST also hits cache without extra calls or quota
      const post2 = await originalFetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: origin },
        body: "{}",
      });
      expect(post2.status).toBe(200);
      expect(calls).toHaveLength(4);

      // A live no-backup configuration must not promote the prior failover cache entry.
      vi.stubEnv("LLM_BEAR_FALLBACK_PROVIDER", "");
      vi.stubEnv("LLM_BEAR_FALLBACK_MODEL", "");
      const changed = await (await originalFetch(endpoint)).json();
      expect(changed.mode).toBe("deterministic_fallback");
      expect(calls).toHaveLength(4);

      // Safe logs contain only allowed codes/statuses and zero secrets
      const fallbackLog = logged.find((l) => l.payload.event === "public_ai_bear_fallback_used");
      expect(fallbackLog).toBeDefined();
      expect(fallbackLog?.payload).toMatchObject({
        event: "public_ai_bear_fallback_used",
        provider: "gemini",
        requestedModel: "gemini-3.1-flash-lite",
        actualModel: "gemini-3.1-flash-lite",
        fallbackReason: "quota_429",
        primaryProvider: "openrouter",
        primaryRequestedModel: "prime-intellect/intellect-4:free",
        primaryStatus: 429,
        primaryError: "quota",
      });
      const serialized = JSON.stringify(logged) + JSON.stringify(body);
      expect(serialized).not.toContain(BULL_KEY);
      expect(serialized).not.toContain(BEAR_KEY);
      expect(serialized).not.toContain(JUDGE_KEY);
      expect(serialized).not.toContain("Secret upstream detail");
    } finally {
      infoSpy.mockRestore();
      warnSpy.mockRestore();
      server.close();
      await db.close();
    }
  });

  it("does NOT fallback when OpenRouter returns rejected claims, invalid JSON, or auth error", async () => {
    const dir = makeTempDir("finvestigate-bear-noretry-");
    const db = new SqliteAdapter(join(dir, "app.db"));
    const { nvda } = await createSeededReport(db);

    const pinnedRoutes = {
      bull: { provider: "gemini" as const, model: "gemini-3.1-flash-lite" },
      bear: { provider: "openrouter" as const, model: "prime-intellect/intellect-4:free" },
      judge: { provider: "groq" as const, model: "openai/gpt-oss-20b" },
    };

    for (const mode of ["bad_claims", "bad_schema", "auth_401", "http_400", "invalid_json"] as const) {
      let bearCalls = 0;
      const caller: DebateModelCaller = async (stage, sys, input, _t, _a, routeOverride) => {
        if (stage === "bull") {
          return {
            data: makeStructuredMockPayload(sys, input),
            stats: { latencyMs: 10, provider: "gemini", requestedModel: pinnedRoutes.bull.model, actualModel: pinnedRoutes.bull.model },
          };
        }
        if (stage === "bear") {
          bearCalls++;
          expect(routeOverride).toBeUndefined();
          if (mode === "bad_claims") {
            return {
              data: { stance: "supported", selectedIds: ["r_doesnotexist"], challengesBullIds: [] },
              stats: { latencyMs: 10, provider: "openrouter", requestedModel: pinnedRoutes.bear.model, actualModel: pinnedRoutes.bear.model, status: 200 },
            };
          }
          if (mode === "bad_schema") {
            return {
              data: { stance: "supported", selectedIds: [], extraProse: "nope" },
              stats: { latencyMs: 10, provider: "openrouter", requestedModel: pinnedRoutes.bear.model, actualModel: pinnedRoutes.bear.model, status: 200 },
            };
          }
          if (mode === "auth_401") {
            return {
              data: null,
              error: "auth",
              stats: { latencyMs: 10, provider: "openrouter", requestedModel: pinnedRoutes.bear.model, status: 401 },
            };
          }
          if (mode === "http_400") {
            return {
              data: null,
              error: "http",
              stats: { latencyMs: 10, provider: "openrouter", requestedModel: pinnedRoutes.bear.model, status: 400 },
            };
          }
          return {
            data: null,
            error: "invalid_json",
            stats: { latencyMs: 10, provider: "openrouter", requestedModel: pinnedRoutes.bear.model, status: 200 },
          };
        }
        throw new Error("Judge should not be reached");
      };

      const res = await generateStructuredAIDebate(nvda, {
        caller,
        totalTimeoutMs: 40_000,
        pinnedRoutes: { ...pinnedRoutes, bearFallback: pinnedRoutes.bull },
      });
      expect(bearCalls, mode).toBe(1);
      expect(res.status, mode).toBe("partial");
      expect(res.mode, mode).toBe("deterministic_fallback");
      expect(res.stages.bear.stats?.fallbackUsed, mode).toBeUndefined();
      expect(res.stages.judge.state, mode).toBe("skipped");
    }
    await db.close();
  });

  it("enforces max 1 fallback attempt on 5xx, skips when insufficient time remains, and enforces Judge independence against fallback", async () => {
    const dir = makeTempDir("finvestigate-bear-bounds-");
    const db = new SqliteAdapter(join(dir, "app.db"));
    const { nvda } = await createSeededReport(db);

    const pinnedRoutes = {
      bull: { provider: "gemini" as const, model: "gemini-3.1-flash-lite" },
      bear: { provider: "openrouter" as const, model: "prime-intellect/intellect-4:free" },
      judge: { provider: "groq" as const, model: "openai/gpt-oss-20b" },
    };

    // 1. Primary 503 + fallback 503 => exactly 2 Bear attempts, deterministic fallback returned
    let bearAttempts = 0;
    const bothFailRes = await generateStructuredAIDebate(nvda, {
      totalTimeoutMs: 40_000,
      pinnedRoutes: { ...pinnedRoutes, bearFallback: pinnedRoutes.bull },
      caller: async (stage, sys, input, timeoutMs, _a, routeOverride) => {
        if (stage === "bull") {
          return {
            data: makeStructuredMockPayload(sys, input),
            stats: { latencyMs: 5, provider: "gemini", requestedModel: pinnedRoutes.bull.model, actualModel: pinnedRoutes.bull.model },
          };
        }
        if (stage === "bear") {
          bearAttempts++;
          if (bearAttempts === 2) {
            expect(routeOverride).toEqual(pinnedRoutes.bull);
            expect(timeoutMs).toBeLessThanOrEqual(40_000 - MIN_BACKUP_SLOT_MS);
          }
          return {
            data: null,
            error: "http",
            stats: {
              latencyMs: 5,
              provider: routeOverride?.provider ?? "openrouter",
              requestedModel: routeOverride?.model ?? pinnedRoutes.bear.model,
              status: 503,
            },
          };
        }
        throw new Error("Judge should not be reached");
      },
    });
    expect(bearAttempts).toBe(2);
    expect(bothFailRes.status).toBe("partial");
    expect(bothFailRes.mode).toBe("deterministic_fallback");
    expect(bothFailRes.stages.bear.stats).toMatchObject({
      provider: "gemini",
      requestedModel: "gemini-3.1-flash-lite",
      attempts: 2,
      fallbackUsed: true,
      fallbackReason: "upstream_5xx",
      primaryProvider: "openrouter",
      primaryStatus: 503,
    });

    // 2. Insufficient remaining time (< MIN_BACKUP_SLOT_MS + MIN_BACKUP_SLOT_MS) skips fallback
    let tightBearAttempts = 0;
    const tightRes = await generateStructuredAIDebate(nvda, {
      totalTimeoutMs: MIN_BACKUP_SLOT_MS + MIN_BACKUP_SLOT_MS - 500,
      pinnedRoutes: { ...pinnedRoutes, bearFallback: pinnedRoutes.bull },
      caller: async (stage, sys, input) => {
        if (stage === "bull") {
          return {
            data: makeStructuredMockPayload(sys, input),
            stats: { latencyMs: 5, provider: "gemini", requestedModel: pinnedRoutes.bull.model, actualModel: pinnedRoutes.bull.model },
          };
        }
        tightBearAttempts++;
        return {
          data: null,
          error: "quota",
          stats: { latencyMs: 5, provider: "openrouter", requestedModel: pinnedRoutes.bear.model, status: 429 },
        };
      },
    });
    expect(tightBearAttempts).toBe(1);
    expect(tightRes.status).toBe("partial");
    expect(tightRes.stages.bear.stats?.fallbackUsed).toBeUndefined();

    // 3. Judge actualModel colliding with Bear fallback/Bull model is rejected
    const collisionRes = await generateStructuredAIDebate(nvda, {
      totalTimeoutMs: 40_000,
      pinnedRoutes: { ...pinnedRoutes, bearFallback: pinnedRoutes.bull },
      caller: async (stage, sys, input, _t, _a, routeOverride) => {
        if (stage === "bull") {
          return {
            data: makeStructuredMockPayload(sys, input),
            stats: { latencyMs: 5, provider: "gemini", requestedModel: pinnedRoutes.bull.model, actualModel: pinnedRoutes.bull.model },
          };
        }
        if (stage === "bear" && !routeOverride) {
          return { data: null, error: "quota", stats: { latencyMs: 5, provider: "openrouter", requestedModel: pinnedRoutes.bear.model, status: 429 } };
        }
        if (stage === "bear" && routeOverride) {
          return {
            data: makeStructuredMockPayload(sys, input),
            stats: { latencyMs: 5, provider: "gemini", requestedModel: routeOverride.model, actualModel: routeOverride.model },
          };
        }
        // Groq Judge unexpectedly reports gemini-3.1-flash-lite as actualModel
        return {
          data: makeStructuredMockPayload(sys, input),
          stats: { latencyMs: 5, provider: "groq", requestedModel: pinnedRoutes.judge.model, actualModel: "gemini-3.1-flash-lite" },
        };
      },
    });
    expect(collisionRes.status).toBe("partial");
    expect(collisionRes.mode).toBe("deterministic_fallback");
    expect(collisionRes.stages.judge.state).toBe("rejected");
    expect(collisionRes.stages.judge.code).toBe("disabled");

    await db.close();
  });

  it("binds cache fingerprint to exact Bear fallback and rejects unsafe cache promotion", async () => {
    configureFailoverEnv();
    const dir = makeTempDir("finvestigate-bear-cache-");
    const db = new SqliteAdapter(join(dir, "app.db"));
    const { nvda } = await createSeededReport(db);

    const cfgWithFallback = parsePublicAIConfig();
    expect(cfgWithFallback.ok).toBe(true);
    if (!cfgWithFallback.ok) throw new Error("expected ok");

    const fpWithFallback = buildDebateFingerprint(nvda.company, nvda.runId!, cfgWithFallback.config.routes);
    expect(fpWithFallback.bearFallbackRoute).toBe("gemini/gemini-3.1-flash-lite");
    const ckWithFallback = computePublicDebateCacheKey(fpWithFallback);

    const fpNoFallback = buildDebateFingerprint(nvda.company, nvda.runId!, {
      bull: cfgWithFallback.config.routes.bull,
      bear: cfgWithFallback.config.routes.bear,
      judge: cfgWithFallback.config.routes.judge,
    });
    expect(fpNoFallback.bearFallbackRoute).toBeUndefined();
    expect(computePublicDebateCacheKey(fpNoFallback)).not.toBe(ckWithFallback);

    // Unsafe fallback routes in stored fingerprints are rejected even without expectedRoutes
    for (const unsafe of ["openai/gpt-4o", "openrouter/free", "groq/openai/gpt-oss-20b", "openrouter/prime-intellect/intellect-4:free"]) {
      const badFp = { ...fpWithFallback, bearFallbackRoute: unsafe };
      expect(
        verifyDebateFingerprint(JSON.stringify(badFp), nvda, { cacheKey: computePublicDebateCacheKey(badFp) }),
        unsafe,
      ).toBeNull();
    }

    // Build a valid fallback complete DebateResponse
    const fallbackDebate = await generateStructuredAIDebate(nvda, {
      totalTimeoutMs: 40_000,
      pinnedRoutes: {
        bull: { provider: "gemini", model: "gemini-3.1-flash-lite" },
        bear: { provider: "openrouter", model: "prime-intellect/intellect-4:free" },
        judge: { provider: "groq", model: "openai/gpt-oss-20b" },
        bearFallback: { provider: "gemini", model: "gemini-3.1-flash-lite" },
      },
      caller: async (stage, sys, input, _t, _a, routeOverride) => {
        if (stage === "bull") {
          return { data: makeStructuredMockPayload(sys, input), stats: { latencyMs: 5, provider: "gemini", requestedModel: "gemini-3.1-flash-lite", actualModel: "gemini-3.1-flash-lite" } };
        }
        if (stage === "bear" && !routeOverride) {
          return { data: null, error: "quota", stats: { latencyMs: 5, provider: "openrouter", requestedModel: "prime-intellect/intellect-4:free", status: 429 } };
        }
        if (stage === "bear") {
          return { data: makeStructuredMockPayload(sys, input), stats: { latencyMs: 5, provider: "gemini", requestedModel: "gemini-3.1-flash-lite", actualModel: "gemini-3.1-flash-lite" } };
        }
        return { data: makeStructuredMockPayload(sys, input), stats: { latencyMs: 5, provider: "groq", requestedModel: "openai/gpt-oss-20b", actualModel: "openai/gpt-oss-20b" } };
      },
    });
    expect(fallbackDebate.status).toBe("complete");
    const rawFallback = sanitizeDebateForPersistence(fallbackDebate);
    const fpJson = JSON.stringify(fpWithFallback);

    // Accepted when fingerprint matches fallback config
    expect(
      verifyCachedDebate(rawFallback, nvda, { fingerprintJson: fpJson, cacheKey: ckWithFallback, expectedRoutes: cfgWithFallback.config.routes }),
    ).not.toBeNull();

    // Rejected when promoted into a config with NO fallback or DIFFERENT fallback
    expect(
      verifyCachedDebate(rawFallback, nvda, {
        fingerprintJson: fpJson,
        cacheKey: ckWithFallback,
        expectedRoutes: {
          bull: cfgWithFallback.config.routes.bull,
          bear: cfgWithFallback.config.routes.bear,
          judge: cfgWithFallback.config.routes.judge,
        },
      }),
    ).toBeNull();
    expect(
      verifyCachedDebate(rawFallback, nvda, {
        fingerprintJson: fpJson,
        cacheKey: ckWithFallback,
        expectedRoutes: {
          ...cfgWithFallback.config.routes,
          bearFallback: { provider: "gemini", model: "gemini-3.5-flash-lite" },
        },
      }),
    ).toBeNull();

    // Rejected when stored under a fingerprint without bearFallbackRoute
    expect(
      verifyCachedDebate(rawFallback, nvda, {
        fingerprintJson: JSON.stringify(fpNoFallback),
        cacheKey: computePublicDebateCacheKey(fpNoFallback),
      }),
    ).toBeNull();

    for (const patch of [
      { actualModel: undefined }, { actualModel: "gemini-3.5-flash-lite" },
      { primaryProvider: undefined }, { primaryStatus: 401 }, { attempts: 3 },
      { primaryError: "invalid_json" }, { fallbackReason: "timeout" },
    ]) {
      const tampered = JSON.parse(rawFallback);
      Object.assign(tampered.stages.bear.stats, patch);
      expect(verifyCachedDebate(JSON.stringify(tampered), nvda, { fingerprintJson: fpJson, cacheKey: ckWithFallback })).toBeNull();
    }

    // Rejected when Judge actualModel collides with Bear fallback in cache
    const spoofed = JSON.parse(rawFallback);
    spoofed.stages.judge.stats.actualModel = "gemini-3.1-flash-lite";
    expect(
      verifyCachedDebate(JSON.stringify(spoofed), nvda, { fingerprintJson: fpJson, cacheKey: ckWithFallback }),
    ).toBeNull();

    await db.close();
  });
});

describe.each(["sqlite", "turso"] as const)(
  "Durable worst-case failover quota, rolling limits, concurrency, and cache hits (%s)",
  (adapterKind) => {
    it("reserves 2 Gemini requests per debate, enforces <=20/day and rolling/concurrency limits, and serves cache with 0 quota", async () => {
      configureFailoverEnv({ PUBLIC_AI_GLOBAL_DAILY_RUNS: "20", PUBLIC_AI_GLOBAL_CONCURRENCY: "2" });
      const dir = makeTempDir(`finvestigate-failover-${adapterKind}-`);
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
        if (!cfgRes.ok) throw new Error("expected ok");
        const stages = buildStageLimitsFromConfig(cfgRes.config);
        expect(stages).toHaveLength(4);

        const baseNow = Date.UTC(2026, 11, 27, 12, 0, 0);
        const fp = buildDebateFingerprint("NVDA", "run-1", cfgRes.config.routes);
        const fpJson = JSON.stringify(fp);

        // Groq TPM allows only one concurrent admission, reserving both Gemini slots.
        const [a1, a2, a3] = await Promise.all([
          store.acquirePublicDebateAdmission({
            cacheKey: "k-0",
            company: "NVDA",
            runId: "run-0",
            fingerprintJson: fpJson,
            nowMs: baseNow,
            leaseMs: 50_000,
            globalDailyCap: 20,
            globalConcurrencyCap: 2,
            stages,
          }),
          store.acquirePublicDebateAdmission({
            cacheKey: "k-1",
            company: "NVDA",
            runId: "run-1",
            fingerprintJson: fpJson,
            nowMs: baseNow,
            leaseMs: 50_000,
            globalDailyCap: 20,
            globalConcurrencyCap: 2,
            stages,
          }),
          store.acquirePublicDebateAdmission({
            cacheKey: "k-2",
            company: "NVDA",
            runId: "run-2",
            fingerprintJson: fpJson,
            nowMs: baseNow,
            leaseMs: 50_000,
            globalDailyCap: 20,
            globalConcurrencyCap: 2,
            stages,
          }),
        ]);
        const admitted = [a1, a2, a3].filter((r) => r.kind === "admitted");
        expect(admitted.length).toBe(1);

        // A duplicate of the winner joins its lease even when the minute budget is full.
        const winner = [a1, a2, a3].findIndex((r) => r.kind === "admitted");
        const duplicate = await store.acquirePublicDebateAdmission({
          cacheKey: `k-${winner}`,
          company: "NVDA",
          runId: `run-${winner}`,
          fingerprintJson: fpJson,
          nowMs: baseNow + 500,
          leaseMs: 50_000,
          globalDailyCap: 20,
          globalConcurrencyCap: 2,
          stages,
        });
        expect(duplicate.kind).toBe("already_running");

        let firstKey = "";
        for (const [idx, r] of [a1, a2, a3].entries()) {
          if (r.kind === "admitted") {
            const key = `k-${idx}`;
            if (!firstKey) firstKey = key;
            const c = await store.completePublicDebateLease({
              cacheKey: key,
              company: "NVDA",
              runId: `run-${idx}`,
              fingerprintJson: fpJson,
              leaseToken: r.leaseToken,
              generation: r.generation,
              nowMs: baseNow + 1_000,
              responseJson: "{\"ok\":true}",
            });
            expect(c.committed).toBe(true);
          }
        }

        // Cache hit consumes ZERO quota
        const stateBeforeHit = await store.getPublicAIState(firstKey, baseNow + 1_000);
        const hit = await store.acquirePublicDebateAdmission({
          cacheKey: firstKey,
          company: "NVDA",
          runId: "run-0",
          fingerprintJson: fpJson,
          nowMs: baseNow + 1_000,
          leaseMs: 50_000,
          globalDailyCap: 20,
          globalConcurrencyCap: 2,
          stages,
        });
        expect(hit.kind).toBe("cache_hit");
        const stateAfterHit = await store.getPublicAIState(firstKey, baseNow + 1_000);
        expect(stateAfterHit.globalDailyUsed).toBe(stateBeforeHit.globalDailyUsed);

        // Same rolling-minute burst blocked by Groq TPM ceiling (or Gemini minute ceiling)
        const burst = await store.acquirePublicDebateAdmission({
          cacheKey: "k-burst",
          company: "NVDA",
          runId: "run-burst",
          fingerprintJson: fpJson,
          nowMs: baseNow + 1_000,
          leaseMs: 50_000,
          globalDailyCap: 20,
          globalConcurrencyCap: 2,
          stages,
        });
        expect(burst.kind).toBe("model_budget_exhausted");

        // Run remaining debates spaced 61s apart up to exactly 20/day (40 Gemini reqs)
        let used = stateAfterHit.globalDailyUsed;
        let t = baseNow + 180_000;
        while (used < 20) {
          const key = `k-fill-${used}`;
          const adm = await store.acquirePublicDebateAdmission({
            cacheKey: key,
            company: "NVDA",
            runId: key,
            fingerprintJson: fpJson,
            nowMs: t,
            leaseMs: 50_000,
            globalDailyCap: 20,
            globalConcurrencyCap: 2,
            stages,
          });
          expect(adm.kind, `debate ${used + 1}`).toBe("admitted");
          if (adm.kind === "admitted") {
            await store.failPublicDebateLease({
              cacheKey: key,
              leaseToken: adm.leaseToken,
              generation: adm.generation,
              nowMs: t + 1000,
              failureCode: "quota",
            });
          }
          used++;
          t += 61_000;
        }

        // 21st debate is blocked by global daily cap (20/day)
        const over20 = await store.acquirePublicDebateAdmission({
          cacheKey: "k-21",
          company: "NVDA",
          runId: "k-21",
          fingerprintJson: fpJson,
          nowMs: t,
          leaseMs: 50_000,
          globalDailyCap: 20,
          globalConcurrencyCap: 2,
          stages,
        });
        expect(over20.kind).toBe("daily_budget_exhausted");

        // Separate check: explicit cap 3 allows 1st debate (2 Gemini reqs) and atomically denies 2nd (1 left < 2 needed)
        const dir2 = makeTempDir(`finvestigate-failover-cap3-${adapterKind}-`);
        const file2 = join(dir2, "cap3.db");
        const db2: SqliteAdapter | TursoAdapter =
          adapterKind === "sqlite"
            ? new SqliteAdapter(file2)
            : new TursoAdapter({ url: pathToFileURL(file2).href });
        await db2.init();
        try {
          configureFailoverEnv({ PUBLIC_AI_PER_MODEL_DAILY_REQUESTS: "3" });
          const cap3Cfg = parsePublicAIConfig();
          expect(cap3Cfg.ok).toBe(true);
          if (!cap3Cfg.ok) throw new Error("expected ok");
          const cap3Stages = buildStageLimitsFromConfig(cap3Cfg.config);
          const s1 = await (db2 as PublicAIStore).acquirePublicDebateAdmission({
            cacheKey: "c1",
            company: "NVDA",
            runId: "c1",
            fingerprintJson: fpJson,
            nowMs: baseNow,
            leaseMs: 50_000,
            globalDailyCap: 20,
            globalConcurrencyCap: 2,
            stages: cap3Stages,
          });
          expect(s1.kind).toBe("admitted");
          if (s1.kind === "admitted") {
            await (db2 as PublicAIStore).failPublicDebateLease({
              cacheKey: "c1",
              leaseToken: s1.leaseToken,
              generation: s1.generation,
              nowMs: baseNow + 1000,
              failureCode: "quota",
            });
          }
          const s2 = await (db2 as PublicAIStore).acquirePublicDebateAdmission({
            cacheKey: "c2",
            company: "NVDA",
            runId: "c2",
            fingerprintJson: fpJson,
            nowMs: baseNow + 61_000,
            leaseMs: 50_000,
            globalDailyCap: 20,
            globalConcurrencyCap: 2,
            stages: cap3Stages,
          });
          expect(s2.kind).toBe("model_budget_exhausted");
          if (s2.kind === "model_budget_exhausted") {
            expect(s2.modelKey).toBe("gemini/gemini-3.1-flash-lite");
          }
          const finalState = await (db2 as PublicAIStore).getPublicAIState("c2", baseNow + 61_000);
          expect(finalState.globalDailyUsed).toBe(1);
        } finally {
          await db2.close();
        }
      } finally {
        await db.close();
      }
    });
  },
);
