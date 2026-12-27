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
import { FreeQuota, confirmedFreeModel, modelLimits, providerLimits } from "../../src/server/infrastructure/llm/free-quota.js";
import { PROMPT_FRAMING_OVERHEAD_BYTES, publicDebatePlan, routePlan, routedJSON } from "../../src/server/infrastructure/llm/provider.js";
import {
  PUBLIC_DEBATE_POLICY_VERSION,
  PUBLIC_DEBATE_PROMPT_VERSION,
  buildDebateFingerprint,
  buildStageLimitsFromConfig,
  computePublicDebateCacheKey,
  parsePublicAIConfig,
  type PublicAIStore,
} from "../../src/server/infrastructure/llm/public-ai-store.js";
import {
  STAGE_MAX_PROMPT_BYTES,
  generateStructuredAIDebate,
} from "../../src/server/infrastructure/llm/debate-pipeline.js";
import { app } from "../../src/server/api/server.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function configureThreeFreeEnv(bearModel = "nvidia/nemotron-3.5-lightning:free") {
  vi.stubEnv("PUBLIC_FREE_AI_DEBATE", "true");
  vi.stubEnv("LLM_FREE_ONLY", "true");
  vi.stubEnv("LLM_OFFLINE", "false");
  vi.stubEnv("LLM_BULL_PROVIDER", "gemini");
  vi.stubEnv("LLM_BULL_MODEL", "gemini-3.1-flash-lite");
  vi.stubEnv("LLM_BEAR_PROVIDER", "openrouter");
  vi.stubEnv("LLM_BEAR_MODEL", bearModel);
  vi.stubEnv("LLM_JUDGE_PROVIDER", "groq");
  vi.stubEnv("LLM_JUDGE_MODEL", "openai/gpt-oss-20b");
  // Set legacy fallback chains to prove explicit per-stage public routes ignore fallbacks completely.
  vi.stubEnv("LLM_FALLBACK_PROVIDERS", "openai@gpt-4o-mini,groq@openai/gpt-oss-120b");
  vi.stubEnv("LLM_REVIEW_FALLBACK_PROVIDERS", "openai@gpt-4o");
  vi.stubEnv("GEMINI_FREE_TIER", "true");
  vi.stubEnv("GEMINI_API_KEY", "test-gemini-placeholder");
  vi.stubEnv("OPENROUTER_FREE_TIER", "true");
  vi.stubEnv("OPENROUTER_API_KEY", "test-openrouter-placeholder");
  vi.stubEnv("GROQ_FREE_TIER", "true");
  vi.stubEnv("GROQ_API_KEY", "test-groq-placeholder");
  vi.stubEnv("PUBLIC_AI_GLOBAL_DAILY_RUNS", "20");
  vi.stubEnv("PUBLIC_AI_GLOBAL_CONCURRENCY", "2");
  vi.stubEnv("PUBLIC_AI_PER_MODEL_DAILY_REQUESTS", "20");
  vi.stubEnv("PUBLIC_AI_PER_MODEL_MINUTE_REQUESTS", "4");
  vi.stubEnv("PUBLIC_AI_PER_RUN_TIMEOUT_MS", "40000");
  vi.stubEnv("PUBLIC_AI_MAX_TOKENS_PER_STAGE", "");
  vi.stubEnv("LOCAL_FREE_AI", "false");
  vi.stubEnv("API_SECRET_KEY", "");
  vi.stubEnv("ENABLE_MODEL_DEBATES", "false");
}

function makeStructuredMockBody(model: string, sys: string, inputJson: string) {
  const input = JSON.parse(inputJson);
  let payload: unknown;
  if (sys.includes("Stage 1 (Bull)")) {
    payload = {
      stance: "supported",
      selectedIds: input.bullCandidates.slice(0, 2).map((c: { id: string }) => c.id),
    };
  } else if (sys.includes("Stage 2 (Bear)")) {
    const picks = input.bearCandidates.slice(0, 1);
    const challenges = [...new Set(picks.flatMap((p: { challengesBullIds: string[] }) => p.challengesBullIds))].slice(0, 4);
    payload = picks.length
      ? { stance: "supported", selectedIds: picks.map((p: { id: string }) => p.id), challengesBullIds: challenges }
      : { stance: "insufficient_evidence", selectedIds: [], challengesBullIds: [] };
  } else {
    const topic = input.questionOptions[0];
    const hasBull = input.bullCase.selected.length > 0;
    const hasBear = input.bearCase.selected.length > 0;
    payload = {
      balance: hasBull && hasBear ? "equivalent" : hasBull ? "bull_stronger" : "insufficient_evidence",
      evidenceQuality: "MEDIUM",
      weighedBullIds: input.bullCase.selected.slice(0, 2).map((x: { id: string }) => x.id),
      weighedBearIds: input.bearCase.selected.slice(0, 2).map((x: { id: string }) => x.id),
      unresolvedQuestionTopic: topic.topic,
      questionEvidenceIds: topic.evidenceOptions.slice(0, 2).map((e: { id: string }) => e.id),
    };
  }
  return {
    model,
    usage: { prompt_tokens: 700, completion_tokens: 90, total_tokens: 790 },
    choices: [{ finish_reason: "stop", message: { content: JSON.stringify(payload) } }],
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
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

describe("Three free providers explicit per-stage routing and strict fail-closed policy", () => {
  it("routes Gemini Bull, OpenRouter Bear, and Groq Judge with truthful per-stage budgets fitting Groq 8k TPM", () => {
    for (const bearModel of [
      "nvidia/nemotron-3.5-lightning:free",
      "prime-intellect/intellect-4:free",
      "z-ai/glm-5.3:free",
    ]) {
      configureThreeFreeEnv(bearModel);
      const parsed = parsePublicAIConfig();
      expect(parsed.ok, bearModel).toBe(true);
      if (!parsed.ok) throw new Error(parsed.reason);

      expect(parsed.config.routes.bull).toMatchObject({
        provider: "gemini",
        model: "gemini-3.1-flash-lite",
      });
      expect(parsed.config.routes.bear).toMatchObject({
        provider: "openrouter",
        model: bearModel,
      });
      expect(parsed.config.routes.judge).toMatchObject({
        provider: "groq",
        model: "openai/gpt-oss-20b",
      });

      expect(parsed.config.stageBudgets.bull).toEqual({
        maxPromptBytes: 6_000,
        maxOutputTokens: 768,
        estimatedTokens: 6_768,
      });
      expect(parsed.config.stageBudgets.bear).toEqual({
        maxPromptBytes: 6_000,
        maxOutputTokens: 1_024,
        estimatedTokens: 7_024,
      });
      expect(parsed.config.stageBudgets.judge).toEqual({
        maxPromptBytes: 6_200,
        maxOutputTokens: 1_024,
        estimatedTokens: 7_224,
      });
      expect(parsed.config.stageBudgets.judge.estimatedTokens).toBeLessThanOrEqual(8_000);

      // Verify known provider caps are never inflated.
      expect(modelLimits("openrouter", bearModel)).toEqual({ rpm: 20, rpd: 50, tpm: 100_000 });
      expect(providerLimits("openrouter")).toEqual({ rpm: 20, rpd: 50, tpm: 100_000 });
      expect(modelLimits("groq", "openai/gpt-oss-20b")).toEqual({
        rpm: 10,
        rpd: 100,
        tpm: 8_000,
        tpd: 200_000,
      });
      expect(providerLimits("groq")).toEqual({ rpm: 10, rpd: 100, tpm: 8_000, tpd: 200_000 });
      expect(modelLimits("gemini", "gemini-3.1-flash-lite")).toEqual({
        rpm: 15,
        rpd: 500,
        tpm: 250_000,
      });

      // Verify 20/day fits comfortably under every provider's daily request and token ceilings.
      expect(20 * parsed.config.stageBudgets.judge.estimatedTokens).toBeLessThanOrEqual(200_000);
      expect(20).toBeLessThanOrEqual(50);
      expect(20).toBeLessThanOrEqual(100);
      expect(20).toBeLessThanOrEqual(500);

      // Single-route plans contain no fallback entries.
      expect(routePlan("bull")).toHaveLength(1);
      expect(routePlan("bear")).toHaveLength(1);
      expect(routePlan("judge")).toHaveLength(1);
    }
  });

  it("rejects unsafe configs: missing free flags, auto-router, unlisted/paid models, invalid providers, non-distinct Judge, and over-TPM output caps", () => {
    configureThreeFreeEnv();
    expect(parsePublicAIConfig().ok).toBe(true);

    // Missing any required *_FREE_TIER flag fails closed
    for (const flag of ["GEMINI_FREE_TIER", "OPENROUTER_FREE_TIER", "GROQ_FREE_TIER"]) {
      vi.stubEnv(flag, "false");
      expect(parsePublicAIConfig().ok, `${flag}=false`).toBe(false);
      vi.stubEnv(flag, "true");
    }

    // OpenRouter auto-router, missing :free suffix, or unlisted :free model fail closed
    for (const badModel of [
      "openrouter/free",
      "nvidia/nemotron-3.5-lightning",
      "unknown-org/unverified-model:free",
      "openai/gpt-4o-mini",
    ]) {
      vi.stubEnv("LLM_BEAR_MODEL", badModel);
      expect(confirmedFreeModel("openrouter", badModel), badModel).toBe(false);
      expect(parsePublicAIConfig().ok, badModel).toBe(false);
    }
    vi.stubEnv("LLM_BEAR_MODEL", "nvidia/nemotron-3.5-lightning:free");

    // Paid / invalid explicit stage provider never falls back to LLM_PROVIDER
    vi.stubEnv("LLM_PROVIDER", "gemini");
    for (const badProvider of ["openai", "compatible", "ollama", "bogus"]) {
      vi.stubEnv("LLM_BULL_PROVIDER", badProvider);
      expect(routePlan("bull"), badProvider).toEqual(
        badProvider === "bogus" ? [] : expect.any(Array),
      );
      expect(parsePublicAIConfig().ok, `LLM_BULL_PROVIDER=${badProvider}`).toBe(false);
    }
    vi.stubEnv("LLM_BULL_PROVIDER", "gemini");

    // Non-distinct Judge matching Bear (with :free stripped) fails closed
    vi.stubEnv("LLM_BEAR_PROVIDER", "groq");
    vi.stubEnv("LLM_BEAR_MODEL", "openai/gpt-oss-20b");
    expect(publicDebatePlan().ok).toBe(false);
    expect(parsePublicAIConfig().ok).toBe(false);
    vi.stubEnv("LLM_BEAR_PROVIDER", "openrouter");
    vi.stubEnv("LLM_BEAR_MODEL", "nvidia/nemotron-3.5-lightning:free");

    // Non-free global mode fails closed
    vi.stubEnv("LLM_FREE_ONLY", "false");
    expect(parsePublicAIConfig().ok).toBe(false);
    vi.stubEnv("LLM_FREE_ONLY", "true");

    // Setting output cap so judge worst-case (6200 + 2048 = 8248) exceeds Groq 8000 TPM fails closed
    vi.stubEnv("PUBLIC_AI_MAX_TOKENS_PER_STAGE", "2048");
    const overTpm = parsePublicAIConfig();
    expect(overTpm.ok).toBe(false);
    if (!overTpm.ok) expect(overTpm.code).toBe("invalid_config");

    // Explicit 1500 fits Groq 8000 TPM (6200 + 1500 = 7700) and 20/day TPD (154,000 <= 200,000)
    vi.stubEnv("PUBLIC_AI_MAX_TOKENS_PER_STAGE", "1500");
    const ok1500 = parsePublicAIConfig();
    expect(ok1500.ok).toBe(true);
    if (ok1500.ok) {
      expect(ok1500.config.stageBudgets.judge.estimatedTokens).toBe(7_700);
      expect(20 * ok1500.config.stageBudgets.judge.estimatedTokens).toBeLessThanOrEqual(200_000);
    }
  });

  it("enforces OpenRouter max_price=0, require_parameters=true, allow_fallbacks=false, and blocks over-budget prompts before fetch", async () => {
    configureThreeFreeEnv("prime-intellect/intellect-4:free");
    const sentBodies: Record<string, any>[] = [];
    vi.stubGlobal("fetch", async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      sentBodies.push(body);
      return Response.json({
        model: body.model,
        usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
        choices: [{ finish_reason: "stop", message: { content: '{"ok":true}' } }],
      });
    });

    // 1. Intellect-4 sends strict zero-price provider guard with no speculative reasoning field
    const orRes = await routedJSON("bear", "sys", "{}", 5000, undefined, undefined, undefined, {
      pinnedRoute: { provider: "openrouter", model: "prime-intellect/intellect-4:free" },
      maxPromptBytes: 6_000,
      maxTokensCap: 1_024,
    });
    expect(orRes.error).toBeUndefined();
    expect(sentBodies[0].provider).toEqual({
      max_price: { prompt: 0, completion: 0, request: 0 },
      require_parameters: true,
      allow_fallbacks: false,
    });
    expect(sentBodies[0].reasoning).toBeUndefined();
    expect(sentBodies[0].max_tokens).toBe(1_024);

    // 2. Nemotron lightning keeps reasoning:{enabled:false} alongside strict zero-price guard
    vi.stubEnv("LLM_BEAR_MODEL", "nvidia/nemotron-3.5-lightning:free");
    const nemRes = await routedJSON("bear", "sys", "{}", 5000, undefined, undefined, undefined, {
      pinnedRoute: { provider: "openrouter", model: "nvidia/nemotron-3.5-lightning:free" },
      maxPromptBytes: 6_000,
      maxTokensCap: 1_024,
    });
    expect(nemRes.error).toBeUndefined();
    expect(sentBodies[1].provider).toEqual({
      max_price: { prompt: 0, completion: 0, request: 0 },
      require_parameters: true,
      allow_fallbacks: false,
    });
    expect(sentBodies[1].reasoning).toEqual({ enabled: false });

    // 3. Over-budget prompt blocked BEFORE fetch for both maxPromptBytes and Groq 8000 TPM ceiling
    const beforeBlocked = sentBodies.length;
    const hugeInput = "x".repeat(8_000);
    const blockedGroq = await routedJSON("judge", "sys", hugeInput, 5000, undefined, undefined, undefined, {
      pinnedRoute: { provider: "groq", model: "openai/gpt-oss-20b" },
      maxPromptBytes: 6_200,
      maxTokensCap: 1_024,
    });
    expect(blockedGroq.error).toBe("quota");
    expect(blockedGroq.stats.causeCode).toBe("pre_dispatch_error");
    expect(sentBodies).toHaveLength(beforeBlocked);

    // 4. FreeQuota enforces provider-wide OpenRouter cap (20 RPM / 50 RPD) across distinct :free models
    const q = new FreeQuota();
    for (let i = 0; i < 20; i++) {
      const id = i % 2 === 0
        ? "openrouter/prime-intellect/intellect-4:free"
        : "openrouter/z-ai/glm-5.3:free";
      expect(q.reserve(id, 100, 0), `req ${i}`).toBeDefined();
    }
    expect(q.reserve("openrouter/nvidia/nemotron-3.5-lightning:free", 100, 0)).toBeUndefined();
  });

  it("compacts oversized prompts within stage byte limits and rejects Judge actualModel aliasing", async () => {
    const dir = makeTempDir("finv-compact-");
    const db = new SqliteAdapter(join(dir, "t.db"));
    await db.init();
    await db.seedCuratedData();
    setRepositoryForTest(db);
    try {
      const nvda = await loadInvestigation("NVDA");
      const oversized = structuredClone(nvda);
      oversized.findings = Array.from({ length: 20 }, (_, i) => ({
        ...oversized.findings[0],
        findingId: `F-OVER-${i}`,
        signalName: `Extended Working Capital Signal ${i}`,
        claim: "Detailed filing observation requiring footnote review ".repeat(6),
        calculationRefs: oversized.calculations.slice(0, 1).map((c) => c.calcId),
      }));

      const seen: Record<string, { total: number; json: any }> = {};
      const ok = await generateStructuredAIDebate(oversized, {
        isMock: true,
        caller: async (stage, sys, input) => {
          const total = Buffer.byteLength(sys, "utf8") + Buffer.byteLength(input, "utf8") + PROMPT_FRAMING_OVERHEAD_BYTES;
          const p = JSON.parse(input);
          seen[stage] = { total, json: p };
          if (stage === "bull") {
            return { data: { stance: "supported", selectedIds: p.bullCandidates.slice(0, 2).map((c: any) => c.id) }, stats: { latencyMs: 1 } };
          }
          if (stage === "bear") {
            const picks = p.bearCandidates.slice(0, 1);
            const ch = [...new Set(picks.flatMap((x: any) => x.challengesBullIds))].slice(0, 4);
            return {
              data: picks.length
                ? { stance: "supported", selectedIds: picks.map((x: any) => x.id), challengesBullIds: ch }
                : { stance: "insufficient_evidence", selectedIds: [], challengesBullIds: [] },
              stats: { latencyMs: 1 },
            };
          }
          const t = p.questionOptions[0];
          return {
            data: {
              balance: "equivalent",
              evidenceQuality: "MEDIUM",
              weighedBullIds: p.bullCase.selected.slice(0, 2).map((x: any) => x.id),
              weighedBearIds: p.bearCase.selected.slice(0, 1).map((x: any) => x.id),
              unresolvedQuestionTopic: t.topic,
              questionEvidenceIds: t.evidenceOptions.slice(0, 2).map((e: any) => e.id),
            },
            stats: { latencyMs: 1 },
          };
        },
      });
      expect(ok.status).toBe("complete");
      expect(seen.bull.total).toBeLessThanOrEqual(STAGE_MAX_PROMPT_BYTES.bull);
      expect(seen.bear.total).toBeLessThanOrEqual(STAGE_MAX_PROMPT_BYTES.bear);
      expect(seen.judge.total).toBeLessThanOrEqual(STAGE_MAX_PROMPT_BYTES.judge);
      expect(seen.judge.json.questionOptions.length).toBeGreaterThanOrEqual(1);

      // Runtime Judge independence: if non-mock Judge reports actualModel matching Bear/Bull, reject safely!
      const aliased = await generateStructuredAIDebate(nvda, {
        isMock: false,
        pinnedRoutes: {
          bull: { provider: "gemini", model: "gemini-3.1-flash-lite" },
          bear: { provider: "openrouter", model: "nvidia/nemotron-3.5-lightning:free" },
          judge: { provider: "groq", model: "openai/gpt-oss-20b" },
        },
        caller: async (stage, _sys, input) => {
          const p = JSON.parse(input);
          if (stage === "bull") {
            return {
              data: { stance: "supported", selectedIds: p.bullCandidates.slice(0, 1).map((c: any) => c.id) },
              stats: { latencyMs: 1, provider: "gemini", requestedModel: "gemini-3.1-flash-lite", actualModel: "gemini-3.1-flash-lite" },
            };
          }
          if (stage === "bear") {
            return {
              data: { stance: "insufficient_evidence", selectedIds: [], challengesBullIds: [] },
              stats: { latencyMs: 1, provider: "openrouter", requestedModel: "nvidia/nemotron-3.5-lightning:free", actualModel: "nvidia/nemotron-3.5-lightning:free" },
            };
          }
          const t = p.questionOptions[0];
          return {
            data: {
              balance: "bull_stronger",
              evidenceQuality: "LOW",
              weighedBullIds: p.bullCase.selected.slice(0, 1).map((x: any) => x.id),
              weighedBearIds: [],
              unresolvedQuestionTopic: t.topic,
              questionEvidenceIds: t.evidenceOptions.slice(0, 1).map((e: any) => e.id),
            },
            // Sneaky upstream alias matching Bear without :free suffix!
            stats: { latencyMs: 1, provider: "groq", requestedModel: "openai/gpt-oss-20b", actualModel: "nvidia/nemotron-3.5-lightning" },
          };
        },
      });
      expect(aliased.status).toBe("partial");
      expect(aliased.mode).toBe("deterministic_fallback");
      expect(aliased.stages.judge.state).toBe("rejected");
      expect(aliased.stages.judge.code).toBe("disabled");
    } finally {
      await db.close();
    }
  });
});

async function runTwentyAdmissionsSuite(
  label: string,
  openStore: () => Promise<PublicAIStore & { close(): Promise<void> }>,
) {
  describe(`Three-provider durable quota & 20/day admission (${label})`, () => {
    it("admits 20 mocked full debates/day, enforces provider-wide OpenRouter cap, blocks 21st, and keeps cache hits free", async () => {
      configureThreeFreeEnv();
      const cfg = parsePublicAIConfig();
      if (!cfg.ok) throw new Error(cfg.reason);
      const stages = buildStageLimitsFromConfig(cfg.config);
      expect(stages.map((s) => s.providerKey)).toEqual([
        "provider:gemini",
        "provider:openrouter",
        "provider:groq",
      ]);

      const store = await openStore();
      try {
        const dayStart = Date.UTC(2026, 11, 27, 8, 0, 0);
        const admittedKeys: string[] = [];

        // Space 20 debates across separate minutes (1/min) to stay well inside 4 RPM/model and 8k TPM/Groq.
        for (let i = 0; i < 20; i++) {
          const nowMs = dayStart + i * 61_000;
          const cacheKey = `three-prov-20-${i}`;
          const res = await store.acquirePublicDebateAdmission({
            cacheKey,
            company: `CO${i}`,
            runId: `run-${i}`,
            fingerprintJson: "{}",
            nowMs,
            leaseMs: cfg.config.leaseMs,
            globalDailyCap: cfg.config.globalDailyRuns,
            globalConcurrencyCap: cfg.config.globalConcurrency,
            stages,
          });
          expect(res.kind, `debate #${i + 1}`).toBe("admitted");
          if (res.kind !== "admitted") throw new Error("unreachable");
          admittedKeys.push(cacheKey);
          const done = await store.completePublicDebateLease({
            cacheKey,
            company: `CO${i}`,
            runId: `run-${i}`,
            fingerprintJson: "{}",
            leaseToken: res.leaseToken,
            generation: res.generation,
            nowMs: nowMs + 500,
            responseJson: JSON.stringify({ run: i }),
            stageActualTokens: [
              { modelKey: "gemini/gemini-3.1-flash-lite", providerKey: "provider:gemini", actualTokens: 1_200 },
              { modelKey: "openrouter/nvidia/nemotron-3.5-lightning:free", providerKey: "provider:openrouter", actualTokens: 1_300 },
              { modelKey: "groq/openai/gpt-oss-20b", providerKey: "provider:groq", actualTokens: 7_500 },
            ],
          });
          expect(done.committed).toBe(true);
        }

        // 21st new debate hits non-bypassable global daily cap (20/day).
        const over = await store.acquirePublicDebateAdmission({
          cacheKey: "three-prov-21",
          company: "CO21",
          runId: "run-21",
          fingerprintJson: "{}",
          nowMs: dayStart + 21 * 61_000,
          leaseMs: cfg.config.leaseMs,
          globalDailyCap: cfg.config.globalDailyRuns,
          globalConcurrencyCap: cfg.config.globalConcurrency,
          stages,
        });
        expect(over.kind).toBe("daily_budget_exhausted");

        // Cached debate still returns cache_hit without consuming quota.
        const hit = await store.acquirePublicDebateAdmission({
          cacheKey: admittedKeys[0],
          company: "CO0",
          runId: "run-0",
          fingerprintJson: "{}",
          nowMs: dayStart + 22 * 61_000,
          leaseMs: cfg.config.leaseMs,
          globalDailyCap: cfg.config.globalDailyRuns,
          globalConcurrencyCap: cfg.config.globalConcurrency,
          stages,
        });
        expect(hit.kind).toBe("cache_hit");

        // Provider-wide cap across two DIFFERENT OpenRouter models is enforced atomically.
        const altStage = [
          {
            modelKey: "openrouter/prime-intellect/intellect-4:free",
            dailyRequestCap: 20,
            minuteRequestCap: 20,
            dailyTokenCap: null,
            minuteTokenCap: 100_000,
            estimatedTokens: 7_024,
            providerKey: "provider:openrouter",
            providerDailyRequestCap: 20, // Cap = 20 already consumed by nemotron-3.5-lightning:free above!
            providerMinuteRequestCap: 20,
            providerDailyTokenCap: null,
            providerMinuteTokenCap: 100_000,
          },
        ];
        const provDenied = await store.acquirePublicDebateAdmission({
          cacheKey: "or-shared-provider-check",
          company: "OR",
          runId: "run-or",
          fingerprintJson: "{}",
          nowMs: dayStart + 23 * 61_000,
          leaseMs: 10_000,
          globalDailyCap: 50,
          globalConcurrencyCap: 2,
          stages: altStage,
        });
        expect(provDenied).toMatchObject({
          kind: "model_budget_exhausted",
          modelKey: "provider:openrouter",
        });
      } finally {
        await store.close();
      }
    });
  });
}

runTwentyAdmissionsSuite("SQLite file", async () => {
  const dir = makeTempDir("finv-3p-sqlite-");
  const db = new SqliteAdapter(join(dir, "three-prov.db"));
  await db.init();
  return db;
});

runTwentyAdmissionsSuite("Turso/libSQL file", async () => {
  const dir = makeTempDir("finv-3p-libsql-");
  const url = pathToFileURL(join(dir, "three-prov-libsql.db")).href;
  const db = new TursoAdapter({ url });
  await db.initDedicated();
  return db;
});

describe("Three-provider HTTP end-to-end offline mocks (all verified & partial fallback)", () => {
  it("runs Gemini Bull -> OpenRouter Bear -> Groq Judge once each, caches result, and fails partial safely", async () => {
    const dir = makeTempDir("finv-3p-http-");
    const db = new SqliteAdapter(join(dir, "server.db"));
    await db.init();
    await db.seedCuratedData();
    setRepositoryForTest(db);
    const nvda = await loadInvestigation("NVDA");
    const aapl = await loadInvestigation("AAPL");

    const { server, port } = await listenOnFetchSafeServer(() => app.listen(0, "127.0.0.1"));
    const origin = `http://127.0.0.1:${port}`;
    const originalFetch = globalThis.fetch;

    try {
      configureThreeFreeEnv();
      vi.stubEnv("ALLOWED_ORIGINS", origin);

      const calls: Array<{ url: string; model: string; body: any }> = [];
      let failJudge = false;

      vi.stubGlobal("fetch", async (target: RequestInfo | URL, init?: RequestInit) => {
        const u = String(target);
        if (u.startsWith(origin)) return originalFetch(target, init);
        const body = JSON.parse(String(init?.body ?? "{}"));
        calls.push({ url: u, model: body.model, body });
        if (failJudge && u.includes("api.groq.com")) {
          return new Response(null, { status: 429, headers: { "retry-after": "60" } });
        }
        const sys = String(body.messages?.[0]?.content ?? "");
        const input = String(body.messages?.[1]?.content ?? "{}");
        return Response.json(makeStructuredMockBody(body.model, sys, input));
      });

      // 1. Full verified 3-provider run on NVDA
      const nvdaUrl = `${origin}/api/investigations/NVDA/versions/${nvda.runId}/debate`;
      const res1 = await originalFetch(nvdaUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: origin },
        body: "{}",
      });
      expect(res1.status).toBe(200);
      const body1 = await res1.json();
      expect(body1.mode).toBe("ai_verified");
      expect(body1.status).toBe("complete");
      expect(body1.aiStatus.publicState).toBe("cached");
      expect(body1.aiStatus.budgetNote).toContain("19 of 20 runs left today");

      expect(calls.map((c) => [c.url, c.model])).toEqual([
        ["https://generativelanguage.googleapis.com/v1beta/openai/chat/completions", "gemini-3.1-flash-lite"],
        ["https://openrouter.ai/api/v1/chat/completions", "nvidia/nemotron-3.5-lightning:free"],
        ["https://api.groq.com/openai/v1/chat/completions", "openai/gpt-oss-20b"],
      ]);
      expect(calls[1].body.provider).toEqual({
        max_price: { prompt: 0, completion: 0, request: 0 },
        require_parameters: true,
        allow_fallbacks: false,
      });
      expect(calls[1].body.reasoning).toEqual({ enabled: false });
      expect(calls[2].body.reasoning_effort).toBe("low");
      expect(calls[0].body.max_tokens).toBe(768);
      expect(calls[1].body.max_tokens).toBe(1_024);
      expect(calls[2].body.max_tokens).toBe(1_024);

      // Fingerprint binds exact routes and v2 policy/prompt versions
      const cfg = parsePublicAIConfig();
      if (!cfg.ok) throw new Error("expected ok");
      const fp1 = buildDebateFingerprint(nvda.company, nvda.runId!, cfg.config.routes);
      expect(fp1.policyVersion).toBe(PUBLIC_DEBATE_POLICY_VERSION);
      expect(fp1.promptVersion).toBe(PUBLIC_DEBATE_PROMPT_VERSION);
      const fpOther = buildDebateFingerprint(nvda.company, nvda.runId!, {
        ...cfg.config.routes,
        bear: { provider: "openrouter", model: "z-ai/glm-5.3:free" },
      });
      expect(computePublicDebateCacheKey(fp1)).not.toBe(computePublicDebateCacheKey(fpOther));

      // Repeat GET serves verified cache with zero additional outbound calls
      const get1 = await (await originalFetch(nvdaUrl)).json();
      expect(get1.mode).toBe("ai_verified");
      expect(get1.cached).toBe(true);
      expect(calls).toHaveLength(3);

      // 2a. Immediate second debate (AAPL) within the SAME rolling minute is blocked atomically
      // by Groq's 8,000 TPM ceiling (7,224 + 7,224 > 8,000) with ZERO outbound calls and NO extra charge!
      const aaplUrl = `${origin}/api/investigations/AAPL/versions/${aapl.runId}/debate`;
      const blockedSameMin = await originalFetch(aaplUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: origin },
        body: "{}",
      });
      expect(blockedSameMin.status).toBe(429);
      const blockedBody = await blockedSameMin.json();
      expect(blockedBody.code).toBe("quota");
      expect(blockedBody.aiStatus.publicState).toBe("budget_reached");
      expect(calls).toHaveLength(3);

      // 2b. Next rolling minute (+61s): Partial failure (Groq Judge returns 429) on AAPL:
      // deterministic fallback, no refund (18/20 left), exact 1 attempt per stage.
      const realNow = Date.now();
      const nowSpy = vi.spyOn(Date, "now").mockReturnValue(realNow + 61_000);
      try {
        failJudge = true;
        const res2 = await originalFetch(aaplUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json", Origin: origin },
          body: "{}",
        });
        expect(res2.status).toBe(429);
        const body2 = await res2.json();
        expect(body2.status, JSON.stringify(body2.stages)).toBe("partial");
        expect(body2.mode).toBe("deterministic_fallback");
        expect(body2.stages.bull.state).toBe("verified");
        expect(body2.stages.bear.state).toBe("verified");
        expect(body2.stages.judge.state).toBe("failed");
        expect(body2.stages.judge.code).toBe("quota");
        expect(body2.aiStatus.budgetNote).toContain("18 of 20 runs left today");
        expect(body2.aiStatus.publicState).toBe("budget_reached");
        expect(calls).toHaveLength(6); // Exact 1 attempt per stage, zero retry storms!
      } finally {
        nowSpy.mockRestore();
      }
    } finally {
      server.close();
      await db.close();
    }
  });
});
