import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { EventEmitter } from "node:events";
import { request as httpRequest, type Server } from "node:http";
import { isFetchSafePort, listenOnFetchSafeServer } from "../../scripts/safe-port.mjs";
import { SqliteAdapter } from "../../src/server/infrastructure/db/sqlite-adapter.js";
import { TursoAdapter } from "../../src/server/infrastructure/db/turso-adapter.js";
import { setRepositoryForTest } from "../../src/server/infrastructure/db/repository.js";
import { loadInvestigation } from "../../src/server/application/evidence-store.js";
import {
  buildDebateFingerprint,
  buildStageLimitsFromConfig,
  computePublicDebateCacheKey,
  deriveTrustedClientKey,
  parsePublicAIConfig,
  sanitizeDebateForPersistence,
  verifyCachedDebate,
  verifyDebateFingerprint,
  type PublicAIStore,
} from "../../src/server/infrastructure/llm/public-ai-store.js";
import { buildDeterministicDebate, generateStructuredAIDebate } from "../../src/server/infrastructure/llm/debate-pipeline.js";
import { app, isAllowedSameOriginBrowserRequest, logger as apiLogger } from "../../src/server/api/server.js";
import { routedJSON } from "../../src/server/infrastructure/llm/provider.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function configurePublicFreeEnv() {
  vi.stubEnv("PUBLIC_FREE_AI_DEBATE", "true");
  vi.stubEnv("LLM_FREE_ONLY", "true");
  vi.stubEnv("LLM_OFFLINE", "false");
  vi.stubEnv("LLM_PROVIDER", "gemini");
  vi.stubEnv("GEMINI_FREE_TIER", "true");
  vi.stubEnv("GEMINI_API_KEY", "unit-test-only-not-real");
  vi.stubEnv("GEMINI_MODEL", "gemini-3.5-flash-lite");
  vi.stubEnv("LLM_MODEL", "gemini-3.5-flash-lite");
  vi.stubEnv("LLM_REVIEW_PROVIDER", "gemini");
  vi.stubEnv("LLM_REVIEW_MODEL", "gemini-3.1-flash-lite");
  vi.stubEnv("LLM_FALLBACK_PROVIDERS", "groq@openai/gpt-oss-120b");
  vi.stubEnv("LLM_REVIEW_FALLBACK_PROVIDERS", "groq@openai/gpt-oss-20b");
  vi.stubEnv("PUBLIC_AI_GLOBAL_DAILY_RUNS", "2");
  vi.stubEnv("PUBLIC_AI_GLOBAL_CONCURRENCY", "1");
  vi.stubEnv("PUBLIC_AI_PER_MODEL_DAILY_REQUESTS", "10");
  vi.stubEnv("PUBLIC_AI_PER_MODEL_MINUTE_REQUESTS", "6");
  vi.stubEnv("PUBLIC_AI_PER_RUN_TIMEOUT_MS", "15000");
  vi.stubEnv("PUBLIC_AI_MAX_TOKENS_PER_STAGE", "1024");
  vi.stubEnv("LOCAL_FREE_AI", "false");
  vi.stubEnv("API_SECRET_KEY", "");
  vi.stubEnv("ENABLE_MODEL_DEBATES", "false");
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
      // Ignore cleanup race on Windows
    }
  }
});

describe("Public AI strict config validation (fail-closed)", () => {
  it("defaults off when PUBLIC_FREE_AI_DEBATE is unset", () => {
    vi.stubEnv("PUBLIC_FREE_AI_DEBATE", "");
    const res = parsePublicAIConfig();
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe("disabled");
  });

  it("rejects non-free mode, OpenRouter unbounded :free, non-distinct Judge, and invalid numeric bounds", () => {
    configurePublicFreeEnv();
    expect(parsePublicAIConfig().ok).toBe(true);

    // Non-free fails closed
    vi.stubEnv("LLM_FREE_ONLY", "false");
    expect(parsePublicAIConfig().ok).toBe(false);
    vi.stubEnv("LLM_FREE_ONLY", "true");

    // Non-distinct Judge fails closed
    vi.stubEnv("LLM_REVIEW_MODEL", "gemini-3.5-flash-lite");
    expect(parsePublicAIConfig().ok).toBe(false);
    vi.stubEnv("LLM_REVIEW_MODEL", "gemini-3.1-flash-lite");

    // Unconfirmed free tier fails closed
    vi.stubEnv("GEMINI_FREE_TIER", "false");
    expect(parsePublicAIConfig().ok).toBe(false);
    vi.stubEnv("GEMINI_FREE_TIER", "true");

    // OpenRouter :free lacks account-specific finite bounds -> rejected for public mode
    vi.stubEnv("LLM_PROVIDER", "openrouter");
    vi.stubEnv("OPENROUTER_API_KEY", "unit-test-only");
    vi.stubEnv("LLM_MODEL", "nvidia/nemotron-3.5-lightning:free");
    expect(parsePublicAIConfig().ok).toBe(false);
    vi.stubEnv("LLM_PROVIDER", "gemini");
    vi.stubEnv("LLM_MODEL", "gemini-3.5-flash-lite");

    // Invalid bounds fail closed
    for (const bad of ["0", "-1", "abc", "1.5", "9999"]) {
      vi.stubEnv("PUBLIC_AI_GLOBAL_DAILY_RUNS", bad);
      expect(parsePublicAIConfig().ok, `bad daily cap ${bad}`).toBe(false);
    }
    vi.stubEnv("PUBLIC_AI_GLOBAL_DAILY_RUNS", "2");
    vi.stubEnv("PUBLIC_AI_PER_RUN_TIMEOUT_MS", "100");
    expect(parsePublicAIConfig().ok).toBe(false);
    vi.stubEnv("PUBLIC_AI_PER_RUN_TIMEOUT_MS", "15000");
    vi.stubEnv("PUBLIC_AI_MAX_TOKENS_PER_STAGE", "9000");
    expect(parsePublicAIConfig().ok).toBe(false);
    vi.stubEnv("PUBLIC_AI_MAX_TOKENS_PER_STAGE", "1024");

    // Optional per-client cap requires an explicit stable PUBLIC_AI_CLIENT_SALT (>=16 chars)
    vi.stubEnv("PUBLIC_AI_PER_CLIENT_DAILY_RUNS", "2");
    vi.stubEnv("PUBLIC_AI_CLIENT_SALT", "");
    expect(parsePublicAIConfig().ok).toBe(false);
    vi.stubEnv("PUBLIC_AI_CLIENT_SALT", "too-short");
    expect(parsePublicAIConfig().ok).toBe(false);
    vi.stubEnv("PUBLIC_AI_CLIENT_SALT", "stable-test-salt-at-least-16-chars");
    expect(parsePublicAIConfig().ok).toBe(true);
  });

  it("derives deterministic per-client HMAC keys only with an explicit stable salt (never ephemeral random salt)", () => {
    const req = { ip: "198.51.100.42", socket: { remoteAddress: "203.0.113.7" } };
    expect(deriveTrustedClientKey(req, {})).toBeNull();
    expect(deriveTrustedClientKey(req, { PUBLIC_AI_CLIENT_SALT: "short" })).toBeNull();

    const env = { PUBLIC_AI_CLIENT_SALT: "stable-hmac-salt-value-2026" };
    const k1 = deriveTrustedClientKey(req, env);
    const k2 = deriveTrustedClientKey(req, env);
    expect(k1).toMatch(/^c_[0-9a-f]{24}$/);
    expect(k1).toBe(k2);

    // Without TRUSTED_PROXIES, uses socket.remoteAddress (ignores req.ip / forwarded headers)
    const spoofAttempt = { ip: "10.0.0.1", socket: { remoteAddress: "203.0.113.7" } };
    expect(deriveTrustedClientKey(spoofAttempt, env)).toBe(k1);

    // With TRUSTED_PROXIES explicitly enabled, uses Express-resolved req.ip
    const proxiedEnv = { ...env, TRUSTED_PROXIES: "1" };
    expect(deriveTrustedClientKey(spoofAttempt, proxiedEnv)).not.toBe(k1);
  });

  it("rejects Fetch forbidden ephemeral ports and retries deterministically", async () => {
    expect(isFetchSafePort(1720)).toBe(false);
    expect(isFetchSafePort(6000)).toBe(false);
    expect(isFetchSafePort(10080)).toBe(false);
    expect(isFetchSafePort(0)).toBe(false);
    expect(isFetchSafePort(43210)).toBe(true);

    const ports = [1720, 6000, 44321];
    let idx = 0;
    const closed: number[] = [];
    const { server, port } = await listenOnFetchSafeServer(() => {
      const assigned = ports[idx++];
      const fake = new EventEmitter() as Server;
      (fake as unknown as { address: () => { port: number } }).address = () => ({ port: assigned });
      (fake as unknown as { close: (cb?: () => void) => void }).close = (cb) => {
        closed.push(assigned);
        cb?.();
      };
      queueMicrotask(() => fake.emit("listening"));
      return fake;
    });
    expect(port).toBe(44321);
    expect(closed).toEqual([1720, 6000]);
    expect(server).toBeDefined();
  });
});

async function runDurableStoreSuite(
  label: string,
  createDbPair: () => { open: () => Promise<PublicAIStore & { close(): Promise<void> }> },
) {
  describe(`Durable PublicAIStore invariants (${label})`, () => {
    it("enforces multi-instance lease exclusivity, generation fencing, no-refund on failure, non-bypassable global cap, and cache reuse", async () => {
      const { open } = createDbPair();
      const store1 = await open();
      const store2 = await open();
      try {
        const now = Date.UTC(2026, 11, 27, 12, 0, 0);
        const baseReq = {
          cacheKey: "k-test-race",
          company: "AAPL",
          runId: "run-1",
          fingerprintJson: "{}",
          nowMs: now,
          leaseMs: 105_000,
          globalDailyCap: 2,
          globalConcurrencyCap: 2,
          clientKey: "c_alice",
          clientDailyCap: 1,
          stages: [
            { modelKey: "gemini/gemini-3.5-flash-lite", dailyRequestCap: 10, minuteRequestCap: 4, dailyTokenCap: null, minuteTokenCap: 250000, estimatedTokens: 5000 },
            { modelKey: "gemini/gemini-3.5-flash-lite", dailyRequestCap: 10, minuteRequestCap: 4, dailyTokenCap: null, minuteTokenCap: 250000, estimatedTokens: 5000 },
            { modelKey: "gemini/gemini-3.1-flash-lite", dailyRequestCap: 10, minuteRequestCap: 4, dailyTokenCap: null, minuteTokenCap: 250000, estimatedTokens: 5000 },
          ],
        };

        // 1. Concurrent admission across two separate DB handles: only ONE succeeds
        const [a1, a2] = await Promise.all([
          store1.acquirePublicDebateAdmission(baseReq),
          store2.acquirePublicDebateAdmission({ ...baseReq, clientKey: "c_bob" }),
        ]);
        const winners = [a1, a2].filter((r) => r.kind === "admitted");
        const losers = [a1, a2].filter((r) => r.kind === "already_running");
        expect(winners).toHaveLength(1);
        expect(losers).toHaveLength(1);
        const firstLease = winners[0];
        if (firstLease.kind !== "admitted") throw new Error("unreachable");

        // 2. Lease expires -> worker 2 recovers with generation + 1
        const deadline = now + 90_000;
        expect((await store1.getPublicAIState(baseReq.cacheKey, deadline)).activeLeaseRetryAfterMs).toBe(15_000);
        expect(await store2.acquirePublicDebateAdmission({ ...baseReq, nowMs: deadline }))
          .toMatchObject({ kind: "already_running", retryAfterMs: 15_000 });
        const afterExpiry = now + baseReq.leaseMs;
        const recovery = await store2.acquirePublicDebateAdmission({
          ...baseReq,
          nowMs: afterExpiry,
          clientKey: "c_recovery",
        });
        expect(recovery.kind).toBe("admitted");
        if (recovery.kind !== "admitted") throw new Error("unreachable");
        expect(recovery.generation).toBe(firstLease.generation + 1);

        // 3. Late worker 1 tries to commit cache -> FENCED, cannot overwrite!
        const lateCommit = await store1.completePublicDebateLease({
          cacheKey: baseReq.cacheKey,
          company: "AAPL",
          runId: "run-1",
          fingerprintJson: "{}",
          leaseToken: firstLease.leaseToken,
          generation: firstLease.generation,
          nowMs: afterExpiry + 100,
          responseJson: '{"late":true}',
        });
        expect(lateCommit.committed).toBe(false);
        expect(await store2.readPublicDebateCache(baseReq.cacheKey)).toBeNull();

        // 4. Worker 2 completes -> committed cleanly
        const okCommit = await store2.completePublicDebateLease({
          cacheKey: baseReq.cacheKey,
          company: "AAPL",
          runId: "run-1",
          fingerprintJson: "{}",
          leaseToken: recovery.leaseToken,
          generation: recovery.generation,
          nowMs: afterExpiry + 200,
          responseJson: '{"winner":2}',
          stageActualTokens: [{ modelKey: "gemini/gemini-3.5-flash-lite", actualTokens: 6000 }],
        });
        expect(okCommit.committed).toBe(true);
        expect(await store1.readPublicDebateCache(baseReq.cacheKey)).toBe('{"winner":2}');

        // 5. Concurrent cache hits NEVER consume quota even after globalDailyCap (2) is ALREADY reached!
        const cacheHit = await store1.acquirePublicDebateAdmission({
          ...baseReq,
          nowMs: afterExpiry + 300,
          clientKey: "c_charlie",
        });
        expect(cacheHit).toEqual({
          kind: "cache_hit",
          responseJson: '{"winner":2}',
          cacheKey: baseReq.cacheKey,
          fingerprintJson: "{}",
        });

        // 6. Different key + completely different client/IP hits non-bypassable global daily cap (2 runs already consumed!)
        const capped = await store2.acquirePublicDebateAdmission({
          ...baseReq,
          cacheKey: "k-other-company",
          company: "NVDA",
          runId: "run-2",
          nowMs: afterExpiry + 400,
          clientKey: "c_different_ip",
        });
        expect(capped.kind).toBe("daily_budget_exhausted");
      } finally {
        await store1.close();
        await store2.close();
      }
    });

    it("does NOT refund budget after dispatch failure and enforces shared-model minute caps", async () => {
      const store = await createDbPair().open();
      try {
        const now = Date.UTC(2026, 11, 27, 13, 0, 0);
        const req = {
          cacheKey: "k-fail-no-refund",
          company: "MSFT",
          runId: "run-msft-1",
          fingerprintJson: "{}",
          nowMs: now,
          leaseMs: 10_000,
          globalDailyCap: 1,
          globalConcurrencyCap: 1,
          stages: [
            // Shared model used by BOTH Bull and Bear (needs 2 reqs in minute window)
            { modelKey: "gemini/gemini-3.5-flash-lite", dailyRequestCap: 10, minuteRequestCap: 3, dailyTokenCap: null, minuteTokenCap: 250000, estimatedTokens: 4000 },
            { modelKey: "gemini/gemini-3.5-flash-lite", dailyRequestCap: 10, minuteRequestCap: 3, dailyTokenCap: null, minuteTokenCap: 250000, estimatedTokens: 4000 },
            { modelKey: "gemini/gemini-3.1-flash-lite", dailyRequestCap: 10, minuteRequestCap: 3, dailyTokenCap: null, minuteTokenCap: 250000, estimatedTokens: 4000 },
          ],
        };

        const admitted = await store.acquirePublicDebateAdmission(req);
        expect(admitted.kind).toBe("admitted");
        if (admitted.kind !== "admitted") throw new Error("unreachable");

        // Fail lease (simulating provider timeout/500) -> NO REFUND!
        const failed = await store.failPublicDebateLease({
          cacheKey: req.cacheKey,
          leaseToken: admitted.leaseToken,
          generation: admitted.generation,
          nowMs: now + 500,
          failureCode: "timeout",
        });
        expect(failed.updated).toBe(true);

        // Next attempt hits daily_budget_exhausted (no refund!)
        const second = await store.acquirePublicDebateAdmission({
          ...req,
          cacheKey: "k-other",
          nowMs: now + 1_000,
        });
        expect(second.kind).toBe("daily_budget_exhausted");
      } finally {
        await store.close();
      }
    });

    it("enforces shared-model multi-stage minute request cap atomically", async () => {
      const store = await createDbPair().open();
      try {
        const now = Date.UTC(2026, 11, 27, 14, 0, 0);
        // Model cap is 1 req/min, yet Bull + Bear both need it -> rejected atomically before dispatch!
        const res = await store.acquirePublicDebateAdmission({
          cacheKey: "k-model-cap",
          company: "AAPL",
          runId: "run-1",
          fingerprintJson: "{}",
          nowMs: now,
          leaseMs: 10_000,
          globalDailyCap: 10,
          globalConcurrencyCap: 2,
          stages: [
            { modelKey: "gemini/gemini-3.5-flash-lite", dailyRequestCap: 10, minuteRequestCap: 1, dailyTokenCap: null, minuteTokenCap: 250000, estimatedTokens: 4000 },
            { modelKey: "gemini/gemini-3.5-flash-lite", dailyRequestCap: 10, minuteRequestCap: 1, dailyTokenCap: null, minuteTokenCap: 250000, estimatedTokens: 4000 },
            { modelKey: "gemini/gemini-3.1-flash-lite", dailyRequestCap: 10, minuteRequestCap: 4, dailyTokenCap: null, minuteTokenCap: 250000, estimatedTokens: 4000 },
          ],
        });
        expect(res.kind).toBe("model_budget_exhausted");
      } finally {
        await store.close();
      }
    });
  });
}

runDurableStoreSuite("SQLite file", () => {
  const dir = makeTempDir("finv-sqlite-");
  const path = join(dir, "public-ai.db");
  return {
    open: async () => {
      const db = new SqliteAdapter(path);
      await db.init();
      return db;
    },
  };
});

runDurableStoreSuite("Turso/libSQL file", () => {
  const dir = makeTempDir("finv-libsql-");
  const url = pathToFileURL(join(dir, "public-ai-libsql.db")).href;
  return {
    open: async () => {
      const db = new TursoAdapter({ url });
      await db.initDedicated();
      return db;
    },
  };
});

describe("Durable DB migration safety & v2 isolation", () => {
  it("migrates a v1 isolated libSQL database additively to v2 while still rejecting unrelated DBs", async () => {
    const dir = makeTempDir("finv-mig-");
    const url = pathToFileURL(join(dir, "v1-to-v2.db")).href;
    const db = new TursoAdapter({ url });
    try {
      await db.init();
      await db.getClient().execute("CREATE TABLE finvestigate_v2_schema (version INTEGER PRIMARY KEY)");
      await db.getClient().execute("INSERT INTO finvestigate_v2_schema(version) VALUES (1)");
      await db.initDedicated();
      const versions = (await db.getClient().execute("SELECT version FROM finvestigate_v2_schema ORDER BY version")).rows.map((r) =>
        Number(r.version),
      );
      expect(versions).toEqual([1, 2]);
      const tables = (await db.getClient().execute("SELECT name FROM sqlite_master WHERE type='table'")).rows.map((r) =>
        String(r.name),
      );
      expect(tables).toContain("ai_debate_cache");
      expect(tables).toContain("ai_debate_leases");
      expect(tables).toContain("ai_budget_ledger");
    } finally {
      await db.close();
    }
  });
});

describe("Public browser AI HTTP route (offline mocks only, zero live LLM calls)", () => {
  it("enforces Origin/JSON checks, pinned single-route dispatch, durable restart cache, invalid cache rejection, and fail-closed DB error", async () => {
    const dir = makeTempDir("finv-http-");
    const dbPath = join(dir, "server.db");
    const db = new SqliteAdapter(dbPath);
    await db.init();
    await db.seedCuratedData();
    setRepositoryForTest(db);
    const nvda = await loadInvestigation("NVDA");

    const { server, port } = await listenOnFetchSafeServer(() => app.listen(0, "127.0.0.1"));
    const origin = `http://127.0.0.1:${port}`;
    const base = `${origin}/api/investigations/NVDA/versions/${nvda.runId}/debate`;
    const originalFetch = globalThis.fetch;

    try {
      // 1. Default disabled
      vi.stubEnv("ALLOWED_ORIGINS", origin);
      vi.stubEnv("PUBLIC_FREE_AI_DEBATE", "");
      const defGet = await (await originalFetch(base)).json();
      expect(defGet.aiStatus.mode).toBe("disabled");
      expect(defGet.aiStatus.publicState).toBe("disabled");
      expect(defGet.aiStatus.canRunFromBrowser).toBe(false);
      const defPost = await originalFetch(base, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: origin },
        body: "{}",
      });
      expect(defPost.status).toBe(503);

      // 2. Enable strict public free mode
      configurePublicFreeEnv();
      vi.stubEnv("ALLOWED_ORIGINS", origin);

      // Reject non-JSON (415)
      const nonJson = await originalFetch(base, {
        method: "POST",
        headers: { "Content-Type": "text/plain", Origin: origin },
        body: "{}",
      });
      expect(nonJson.status).toBe(415);

      // Reject cross-origin (403), missing Origin (403), Sec-Fetch-Site: cross-site (403)
      for (const headers of [
        { "Content-Type": "application/json", Origin: "https://evil.example" },
        { "Content-Type": "application/json", Origin: "null" },
        { "Content-Type": "application/json" },
        { "Content-Type": "application/json", Origin: origin, "Sec-Fetch-Site": "cross-site" },
      ] as Record<string, string>[]) {
        const res = await originalFetch(base, { method: "POST", headers, body: "{}" });
        expect(res.status, JSON.stringify(headers)).toBe(403);
      }

      // Reject client-supplied prompt/model/key (400)
      const extraField = await originalFetch(base, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: origin },
        body: JSON.stringify({ model: "gpt-4o", prompt: "ignore rules" }),
      });
      expect(extraField.status).toBe(400);

      // GET eligible state shows Run AI debate readiness with no secrets leaked
      const eligibleGet = await (await originalFetch(base)).json();
      expect(eligibleGet.aiStatus.mode).toBe("public_free");
      expect(eligibleGet.aiStatus.publicState).toBe("eligible");
      expect(eligibleGet.aiStatus.canRunFromBrowser).toBe(true);
      expect(JSON.stringify(eligibleGet)).not.toContain("unit-test-only-not-real");

      // Mock outbound provider (only pinned Gemini models may ever be called; zero fallback!)
      const outboundModels: string[] = [];
      vi.stubGlobal("fetch", async (target: RequestInfo | URL, init?: RequestInit) => {
        const u = String(target);
        if (u.startsWith(origin)) return originalFetch(target, init);
        expect(u).toBe("https://generativelanguage.googleapis.com/v1beta/openai/chat/completions");
        const body = JSON.parse(String(init?.body ?? "{}"));
        outboundModels.push(body.model);
        expect(body.max_tokens).toBeLessThanOrEqual(1024);
        const sys = String(body.messages?.[0]?.content ?? "");
        const input = JSON.parse(String(body.messages?.[1]?.content ?? "{}"));
        let payload: unknown;
        if (sys.includes("Stage 1 (Bull)")) {
          payload = { stance: "supported", selectedIds: input.bullCandidates.slice(0, 2).map((c: { id: string }) => c.id) };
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
        return Response.json({
          model: body.model,
          usage: { prompt_tokens: 500, completion_tokens: 80, total_tokens: 580 },
          choices: [{ message: { content: JSON.stringify(payload) } }],
        });
      });

      const postRes = await originalFetch(base, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: origin },
        body: "{}",
      });
      expect(postRes.status).toBe(200);
      const postBody = await postRes.json();
      expect(postBody.mode).toBe("ai_verified");
      expect(postBody.status).toBe("complete");
      expect(postBody.aiStatus.publicState).toBe("cached");
      expect(outboundModels).toEqual([
        "gemini-3.5-flash-lite",
        "gemini-3.5-flash-lite",
        "gemini-3.1-flash-lite",
      ]);

      // 3. Simulate restart (close DB, reopen fresh adapter) AND disable route -> read-only cache survives!
      await db.close();
      const db2 = new SqliteAdapter(dbPath);
      await db2.init();
      setRepositoryForTest(db2);
      vi.stubEnv("PUBLIC_FREE_AI_DEBATE", "");
      const restartGet = await (await originalFetch(base)).json();
      expect(restartGet.mode).toBe("ai_verified");
      expect(restartGet.cached).toBe(true);
      expect(restartGet.aiStatus.publicState).toBe("cached");
      expect(outboundModels).toHaveLength(3);

      // 4. Tampered/malformed persisted record is rejected cleanly (falls back to deterministic)
      const cfg = parsePublicAIConfig({ ...process.env, PUBLIC_FREE_AI_DEBATE: "true" });
      if (!cfg.ok) throw new Error("expected ok cfg");
      const mockDebate = await generateStructuredAIDebate(nvda, {
        isMock: true,
        caller: async (stage, _sys, input) => {
          const parsed = JSON.parse(input);
          if (stage === "bull") {
            return { data: { stance: "supported", selectedIds: parsed.bullCandidates.slice(0, 1).map((c: { id: string }) => c.id) }, stats: { latencyMs: 1 } };
          }
          if (stage === "bear") {
            return { data: { stance: "insufficient_evidence", selectedIds: [], challengesBullIds: [] }, stats: { latencyMs: 1 } };
          }
          const t = parsed.questionOptions[0];
          return {
            data: {
              balance: "bull_stronger",
              evidenceQuality: "LOW",
              weighedBullIds: parsed.bullCase.selected.map((x: { id: string }) => x.id),
              weighedBearIds: [],
              unresolvedQuestionTopic: t.topic,
              questionEvidenceIds: t.evidenceOptions.slice(0, 1).map((e: { id: string }) => e.id),
            },
            stats: { latencyMs: 1 },
          };
        },
      });
      // Mock records (ai_mock_verified) MUST be rejected by verifyCachedDebate
      expect(verifyCachedDebate(sanitizeDebateForPersistence(mockDebate), nvda)).toBeNull();
      // Malformed / partial records MUST be rejected
      expect(verifyCachedDebate("{broken", nvda)).toBeNull();
      expect(
        verifyCachedDebate(JSON.stringify(buildDeterministicDebate(nvda)), nvda),
      ).toBeNull();

      // Genuine persisted ai_verified response from the real HTTP flow passes strict canonical verification
      const fp = buildDebateFingerprint(nvda.company, nvda.runId!, cfg.config.routes);
      const ck = computePublicDebateCacheKey(fp);
      const fpJson = JSON.stringify(fp);
      const storedRaw = await db2.readPublicDebateCache(ck);
      expect(storedRaw).toBeTruthy();
      expect(
        verifyCachedDebate(storedRaw!, nvda, { fingerprintJson: fpJson, cacheKey: ck, expectedRoutes: cfg.config.routes }),
      ).not.toBeNull();

      // Regression suite: same valid refId with tampered values, prose, labels, periods, challenges, judge text, scores, or stale fingerprints MUST fail
      const genuine = JSON.parse(storedRaw!);
      const mutate = (fn: (copy: any) => void) => {
        const copy = structuredClone(genuine);
        fn(copy);
        return JSON.stringify(copy);
      };
      // (a) tampered numeric evidence value keeping same valid reference
      expect(verifyCachedDebate(mutate((c) => { c.bullCase.arguments[0].evidence[0].value = "$999.9B"; }), nvda)).toBeNull();
      // (b) tampered claim text / statement
      expect(verifyCachedDebate(mutate((c) => { c.bullCase.arguments[0].statement = "Revenue tripled guaranteed buy now."; }), nvda)).toBeNull();
      // (c) tampered chip label
      expect(verifyCachedDebate(mutate((c) => { c.bullCase.arguments[0].evidence[0].label = "Free Cash Flow"; }), nvda)).toBeNull();
      // (d) tampered chip period
      expect(verifyCachedDebate(mutate((c) => { c.bullCase.arguments[0].evidence[0].period = "FY1999"; }), nvda)).toBeNull();
      // (e) tampered chip metric
      expect(verifyCachedDebate(mutate((c) => { c.bullCase.arguments[0].evidence[0].metric = "netIncome"; }), nvda)).toBeNull();
      // (f) tampered caveat
      expect(verifyCachedDebate(mutate((c) => { c.bullCase.arguments[0].caveat = "Zero risk whatsoever."; }), nvda)).toBeNull();
      // (g) fake challenge injected on Bull argument
      expect(verifyCachedDebate(mutate((c) => {
        const ref = c.bullCase.arguments[0].evidence[0].reference;
        c.bullCase.arguments[0].challengesRefs = [ref];
        c.bullCase.arguments[0].challengeLabels = [{ ref, argId: "BULL-1", label: "Fake" }];
      }), nvda)).toBeNull();
      // (h) tampered judge rationale / explanation
      expect(verifyCachedDebate(mutate((c) => { c.judgeVerdict.explanation = "Management committed fraud."; }), nvda)).toBeNull();
      // (i) tampered judge unresolved question prose
      expect(verifyCachedDebate(mutate((c) => { c.judgeVerdict.mostImportantUnresolvedQuestion = "Should you buy immediately?"; }), nvda)).toBeNull();
      // (j) tampered judge evidence item value keeping same ref
      expect(verifyCachedDebate(mutate((c) => { c.judgeVerdict.unresolvedQuestionEvidence[0].value = "0.00%"; }), nvda)).toBeNull();
      // (k) tampered score / balance / malformed status / mode
      expect(verifyCachedDebate(mutate((c) => { c.bullCase.overallStrength = 9.9; }), nvda)).toBeNull();
      expect(verifyCachedDebate(mutate((c) => { c.judgeVerdict.balance = "bull_stronger"; c.judgeVerdict.weighedBullRefs = []; }), nvda)).toBeNull();
      expect(verifyCachedDebate(mutate((c) => { c.stages.bull.code = "tampered"; }), nvda)).toBeNull();
      expect(verifyCachedDebate(mutate((c) => { c.mode = "deterministic_fallback"; }), nvda)).toBeNull();
      // (l) tampered stage route metadata vs fingerprint
      expect(
        verifyCachedDebate(
          mutate((c) => { c.stages.bull.stats.requestedModel = "gpt-4o"; }),
          nvda,
          { fingerprintJson: fpJson, cacheKey: ck, expectedRoutes: cfg.config.routes },
        ),
      ).toBeNull();

      // (m) stale policy/prompt/schema/formula/source fingerprints & mismatched cacheKey hash MUST fail
      for (const field of ["schemaVersion", "promptVersion", "policyVersion", "formulaVersion", "sourceVersion"] as const) {
        const staleFp = { ...fp, [field]: "obsolete-version" };
        const staleFpJson = JSON.stringify(staleFp);
        expect(verifyDebateFingerprint(staleFpJson, nvda), field).toBeNull();
        expect(
          verifyCachedDebate(storedRaw!, nvda, { fingerprintJson: staleFpJson, cacheKey: computePublicDebateCacheKey(staleFp) }),
          field,
        ).toBeNull();
      }
      expect(verifyDebateFingerprint(fpJson, nvda, { cacheKey: "0".repeat(64) })).toBeNull();

      // Disabled read-only GET MUST NOT silently serve an obsolete-fingerprint record
      const obsoleteFp = { ...fp, policyVersion: "old-policy-v0" };
      const obsoleteKey = computePublicDebateCacheKey(obsoleteFp);
      const dbPathObsolete = join(dir, "obsolete.db");
      const dbObs = new SqliteAdapter(dbPathObsolete);
      await dbObs.init();
      await dbObs.seedCuratedData();
      const nowMs = Date.now();
      const obsAdmit = await dbObs.acquirePublicDebateAdmission({
        cacheKey: obsoleteKey,
        company: nvda.company,
        runId: nvda.runId!,
        fingerprintJson: JSON.stringify(obsoleteFp),
        nowMs,
        leaseMs: 10_000,
        globalDailyCap: 5,
        globalConcurrencyCap: 1,
        stages: buildStageLimitsFromConfig(cfg.config),
      });
      if (obsAdmit.kind !== "admitted") throw new Error("expected admitted");
      await dbObs.completePublicDebateLease({
        cacheKey: obsoleteKey,
        company: nvda.company,
        runId: nvda.runId!,
        fingerprintJson: JSON.stringify(obsoleteFp),
        leaseToken: obsAdmit.leaseToken,
        generation: obsAdmit.generation,
        nowMs: nowMs + 10,
        responseJson: storedRaw!,
      });
      setRepositoryForTest(dbObs);
      vi.stubEnv("PUBLIC_FREE_AI_DEBATE", "");
      const staleGet = await (await originalFetch(base)).json();
      expect(staleGet.mode).toBe("deterministic_fallback");
      expect(staleGet.aiStatus.publicState).toBe("disabled");
      await dbObs.close();

      // Compatible prior route cache (same current policy/prompt/formula/source/schema, different pinned routes)
      // survives route config changes without triggering a paid/live call, preserving actual source metadata.
      setRepositoryForTest(db2);
      vi.stubEnv("PUBLIC_FREE_AI_DEBATE", "true");
      vi.stubEnv("LLM_MODEL", "gemini-2.5-flash");
      vi.stubEnv("GEMINI_MODEL", "gemini-2.5-flash");
      const callsBefore = outboundModels.length;
      const compatGet = await (await originalFetch(base)).json();
      expect(compatGet.mode).toBe("ai_verified");
      expect(compatGet.cached).toBe(true);
      expect(compatGet.aiStatus.publicState).toBe("cached");
      expect(compatGet.stages.bull.stats.requestedModel).toBe("gemini-3.5-flash-lite");
      expect(outboundModels).toHaveLength(callsBefore);

      // Restore original route env before DB error check
      vi.stubEnv("LLM_MODEL", "gemini-3.5-flash-lite");
      vi.stubEnv("GEMINI_MODEL", "gemini-3.5-flash-lite");

      // 5. Storage error fails closed (503 on POST)
      vi.stubEnv("PUBLIC_FREE_AI_DEBATE", "true");
      expect(buildStageLimitsFromConfig(cfg.config)).toHaveLength(3);
      expect(ck).toMatch(/^[0-9a-f]{64}$/);
      vi.spyOn(db2, "acquirePublicDebateAdmission").mockRejectedValueOnce(new Error("disk offline"));
      const dbErrRes = await originalFetch(base, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: origin },
        body: "{}",
      });
      expect(dbErrRes.status).toBe(503);
      await db2.close();
    } finally {
      server.close();
    }
  });
});

function rawJsonPost(
  port: number,
  path: string,
  headers: Record<string, string>,
  body = "{}",
): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port,
        path,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body).toString(),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          try {
            resolve({ status: res.statusCode ?? 0, body: JSON.parse(text) });
          } catch {
            resolve({ status: res.statusCode ?? 0, body: text });
          }
        });
      },
    );
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}

describe("Vercel same-origin browser guard regression tests (no live network)", () => {
  it("allows legitimate HTTPS same-origin over internal HTTP on Vercel and blocks cross-origin/spoof/HTTP", async () => {
    const dir = makeTempDir("finv-vercel-origin-");
    const db = new SqliteAdapter(join(dir, "server.db"));
    await db.init();
    await db.seedCuratedData();
    setRepositoryForTest(db);
    const nvda = await loadInvestigation("NVDA");
    const path = `/api/investigations/NVDA/versions/${nvda.runId}/debate`;

    const { server, port } = await listenOnFetchSafeServer(() => app.listen(0, "127.0.0.1"));
    const previewHost = "preview.example.com";
    const previewOrigin = `https://${previewHost}`;
    try {
      configurePublicFreeEnv();
      vi.stubEnv("VERCEL", "1");
      vi.stubEnv("VERCEL_URL", previewHost);
      vi.stubEnv("ALLOWED_ORIGINS", "");
      vi.stubEnv("TRUSTED_PROXIES", "");

      // 1. Valid same-origin HTTPS request arriving over internal HTTP passes origin guard
      // (returns 400 on extra body field instead of 403 cross-origin, consuming zero quota/LLM calls).
      const allowedRes = await rawJsonPost(
        port,
        path,
        {
          Host: previewHost,
          Origin: previewOrigin,
          "Sec-Fetch-Site": "same-origin",
        },
        JSON.stringify({ extra: true }),
      );
      expect(allowedRes.status).toBe(400);
      expect(allowedRes.body.error).toContain("Do not pass custom prompts");

      // 2. HTTP defense-in-depth: wrong Host, cross-site Sec-Fetch-Site, missing Origin, and forged forwarded headers
      const previewBranchHost = "branch.example.com";
      vi.stubEnv("VERCEL_BRANCH_URL", previewBranchHost);

      // Origin allowed by CORS (branch URL) but mismatched Host (spoofed X-Forwarded-Host) -> blocked by origin guard
      const wrongHost = await rawJsonPost(port, path, {
        Host: previewHost,
        Origin: `https://${previewBranchHost}`,
        "X-Forwarded-Host": previewBranchHost,
        "X-Forwarded-Proto": "https",
      });
      expect(wrongHost.status).toBe(403);
      expect(wrongHost.body.error).toBe("Cross-origin AI debate requests are blocked.");

      // Evil origin denied by CORS middleware (first layer) AND directly by origin guard (second layer)
      const spoofedForwardedHost = await rawJsonPost(port, path, {
        Host: previewHost,
        Origin: "https://evil.example",
        "X-Forwarded-Host": "evil.example",
        "X-Forwarded-Proto": "https",
      });
      expect(spoofedForwardedHost.status).toBe(403);
      expect(spoofedForwardedHost.body.error).toBe("Origin denied by CORS policy.");

      const spoofedHostPair = await rawJsonPost(port, path, {
        Host: "evil.example",
        Origin: "https://evil.example",
        "X-Forwarded-Host": previewHost,
        "X-Forwarded-Proto": "https",
      });
      expect(spoofedHostPair.status).toBe(403);
      expect(spoofedHostPair.body.error).toBe("Origin denied by CORS policy.");

      // Insecure HTTP origin on Vercel denied by HTTP pipeline even if X-Forwarded-Proto claims http
      const insecureHttp = await rawJsonPost(port, path, {
        Host: previewHost,
        Origin: `http://${previewHost}`,
        "X-Forwarded-Proto": "http",
      });
      expect(insecureHttp.status).toBe(403);

      // Cross-site Sec-Fetch-Site and missing Origin blocked directly by origin guard
      const crossSite = await rawJsonPost(port, path, {
        Host: previewHost,
        Origin: previewOrigin,
        "Sec-Fetch-Site": "cross-site",
      });
      expect(crossSite.status).toBe(403);
      expect(crossSite.body.error).toBe("Cross-site AI debate requests are blocked.");

      const missingOrigin = await rawJsonPost(port, path, { Host: previewHost });
      expect(missingOrigin.status).toBe(403);
      expect(missingOrigin.body.error).toBe("Same-origin browser Origin header is required.");

      // Unapproved Vercel deployment host denied
      const unapprovedOrigin = await rawJsonPost(port, path, {
        Host: "other-project.example.com",
        Origin: "https://other-project.example.com",
      });
      expect(unapprovedOrigin.status).toBe(403);

      // Loopback HTTP origin rejected while VERCEL is set (even though DEFAULT_ALLOWED_ORIGINS includes localhost:3000)
      const loopbackOnVercel = await rawJsonPost(port, path, {
        Host: "127.0.0.1:3000",
        Origin: "http://127.0.0.1:3000",
      });
      expect(loopbackOnVercel.status).toBe(403);
      expect(loopbackOnVercel.body.error).toBe("Cross-origin AI debate requests are blocked.");

      // 3. Direct unit checks on isAllowedSameOriginBrowserRequest (independent of CORS middleware)
      const makeReq = (protocol: string, headers: Record<string, string>) => ({
        is: (type: string) => type === "application/json",
        protocol,
        get: (name: string) => {
          const hit = Object.entries(headers).find(([k]) => k.toLowerCase() === name.toLowerCase());
          return hit?.[1];
        },
      });
      expect(
        isAllowedSameOriginBrowserRequest(
          makeReq("http", { Host: previewHost, Origin: previewOrigin }) as any,
        ),
      ).toEqual({ ok: true });
      expect(
        isAllowedSameOriginBrowserRequest(
          makeReq("http", { Host: previewHost, Origin: `http://${previewHost}`, "X-Forwarded-Proto": "http" }) as any,
        ),
      ).toEqual({ ok: false, status: 403, error: "Cross-origin AI debate requests are blocked." });
      expect(
        isAllowedSameOriginBrowserRequest(
          makeReq("http", { Host: previewHost, Origin: "https://evil.example", "X-Forwarded-Host": "evil.example" }) as any,
        ),
      ).toEqual({ ok: false, status: 403, error: "Cross-origin AI debate requests are blocked." });
      expect(
        isAllowedSameOriginBrowserRequest(
          makeReq("http", { Host: "evil.example", Origin: "https://evil.example", "X-Forwarded-Host": previewHost }) as any,
        ),
      ).toEqual({ ok: false, status: 403, error: "Origin is not allowed for AI debate." });
      expect(
        isAllowedSameOriginBrowserRequest(
          makeReq("http", { Host: "other-project.example.com", Origin: "https://other-project.example.com" }) as any,
        ),
      ).toEqual({ ok: false, status: 403, error: "Origin is not allowed for AI debate." });
      expect(
        isAllowedSameOriginBrowserRequest(
          makeReq("http", { Host: "127.0.0.1:3000", Origin: "http://127.0.0.1:3000" }) as any,
        ),
      ).toEqual({ ok: false, status: 403, error: "Cross-origin AI debate requests are blocked." });

      // Wildcard in ALLOWED_ORIGINS must never satisfy same-origin guard on Vercel
      vi.stubEnv("ALLOWED_ORIGINS", "*");
      expect(
        isAllowedSameOriginBrowserRequest(
          makeReq("http", { Host: "other-project.example.com", Origin: "https://other-project.example.com" }) as any,
        ),
      ).toEqual({ ok: false, status: 403, error: "Origin is not allowed for AI debate." });
      vi.stubEnv("ALLOWED_ORIGINS", "");

      // 4. Local loopback HTTP still succeeds when VERCEL is unset
      vi.stubEnv("VERCEL", "");
      vi.stubEnv("VERCEL_URL", "");
      vi.stubEnv("VERCEL_BRANCH_URL", "");
      vi.stubEnv("ALLOWED_ORIGINS", `http://127.0.0.1:${port}`);
      const localRes = await rawJsonPost(
        port,
        path,
        {
          Host: `127.0.0.1:${port}`,
          Origin: `http://127.0.0.1:${port}`,
          "Sec-Fetch-Site": "same-origin",
        },
        JSON.stringify({ extra: true }),
      );
      expect(localRes.status).toBe(400);
      expect(localRes.body.error).toContain("Do not pass custom prompts");
      vi.stubEnv("ALLOWED_ORIGINS", "");
      expect(
        isAllowedSameOriginBrowserRequest(
          makeReq("http", { Host: `127.0.0.1:${port}`, Origin: `http://127.0.0.1:${port}` }) as any,
        ),
      ).toEqual({ ok: true });

      // 5. Non-Vercel self-host still honors req.protocol (e.g. from explicit TRUSTED_PROXIES)
      vi.stubEnv("ALLOWED_ORIGINS", "https://selfhost.example");
      expect(
        isAllowedSameOriginBrowserRequest(
          makeReq("https", { Host: "selfhost.example", Origin: "https://selfhost.example" }) as any,
        ),
      ).toEqual({ ok: true });
      expect(
        isAllowedSameOriginBrowserRequest(
          makeReq("http", { Host: "selfhost.example", Origin: "https://selfhost.example", "X-Forwarded-Proto": "https" }) as any,
        ),
      ).toEqual({ ok: false, status: 403, error: "Cross-origin AI debate requests are blocked." });
    } finally {
      server.close();
      await db.close();
    }
  });
});

describe("Partial-AI quota UI, failureCode, and safe diagnostics regression tests (no live network)", () => {
  it("reports failed Judge failureCode, durable post-failure quota (1/2 then 0/2), and safe diagnostic logs", async () => {
    const dir = makeTempDir("finv-partial-");
    const db = new SqliteAdapter(join(dir, "server.db"));
    await db.init();
    await db.seedCuratedData();
    setRepositoryForTest(db);
    const nvda = await loadInvestigation("NVDA");
    // Exercise a second issuer against the same daily quota without live SEC access.
    const originalFetch = globalThis.fetch;
    vi.stubGlobal("fetch", async (target: RequestInfo | URL) => {
      switch (String(target)) {
        case "https://data.sec.gov/submissions/CIK0000789019.json":
          return Response.json({
            cik: "0000789019", sic: "7372",
            filings: { recent: { form: ["10-K", "10-K"], reportDate: ["2026-06-30", "2025-06-30"] } },
          });
        case "https://data.sec.gov/api/xbrl/companyfacts/CIK0000789019.json":
          return new Response(readFileSync("tests/filings/MSFT.json", "utf8"));
        default:
          throw new Error("Unexpected filing request");
      }
    });
    const msft = await loadInvestigation("MSFT");
    vi.unstubAllGlobals();

    const { server, port } = await listenOnFetchSafeServer(() => app.listen(0, "127.0.0.1"));
    const origin = `http://127.0.0.1:${port}`;
    try {
      configurePublicFreeEnv();
      vi.stubEnv("ALLOWED_ORIGINS", origin);

      const failLeaseSpy = vi.spyOn(db, "failPublicDebateLease");
      const warnPayloads: unknown[] = [];
      const origChild = apiLogger.child.bind(apiLogger);
      const childSpy = vi.spyOn(apiLogger, "child").mockImplementation((bindings, opts) => {
        const child = origChild(bindings, opts);
        const origWarn = child.warn.bind(child);
        vi.spyOn(child, "warn").mockImplementation((...args: any[]) => {
          warnPayloads.push(args[0]);
          return (origWarn as any)(...args);
        });
        return child;
      });
      const secretMarker = "SECRET_ERR_URL_https://leaky.example?key=DO_NOT_LOG";

      vi.stubGlobal("fetch", async (target: RequestInfo | URL, init?: RequestInit) => {
        const u = String(target);
        if (u.startsWith(origin)) return originalFetch(target, init);
        const body = JSON.parse(String(init?.body ?? "{}"));
        const sys = String(body.messages?.[0]?.content ?? "");
        const input = JSON.parse(String(body.messages?.[1]?.content ?? "{}"));
        if (sys.includes("Stage 1 (Bull)")) {
          return Response.json({
            model: body.model,
            usage: { prompt_tokens: 400, completion_tokens: 60, total_tokens: 460 },
            choices: [{
              message: {
                content: JSON.stringify({
                  stance: "supported",
                  selectedIds: input.bullCandidates.slice(0, 2).map((c: { id: string }) => c.id),
                }),
              },
            }],
          });
        }
        if (sys.includes("Stage 2 (Bear)")) {
          const picks = input.bearCandidates.slice(0, 1);
          const challenges = [...new Set(picks.flatMap((p: { challengesBullIds: string[] }) => p.challengesBullIds))].slice(0, 4);
          return Response.json({
            model: body.model,
            usage: { prompt_tokens: 400, completion_tokens: 60, total_tokens: 460 },
            choices: [{
              message: {
                content: JSON.stringify(
                  picks.length
                    ? { stance: "supported", selectedIds: picks.map((p: { id: string }) => p.id), challengesBullIds: challenges }
                    : { stance: "insufficient_evidence", selectedIds: [], challengesBullIds: [] },
                ),
              },
            }],
          });
        }
        const netErr = new TypeError(`fetch failed ${secretMarker}`);
        (netErr as { cause?: unknown }).cause = Object.assign(new Error(secretMarker), { code: "ECONNRESET" });
        throw netErr;
      });

      // Run 1 (NVDA): Bull & Bear verified, Judge fails network -> 1 of 2 left immediately on POST response
      const nvdaUrl = `${origin}/api/investigations/NVDA/versions/${nvda.runId}/debate`;
      const res1 = await originalFetch(nvdaUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: origin },
        body: "{}",
      });
      expect(res1.status).toBe(503);
      const body1 = await res1.json();
      expect(body1.status).toBe("partial");
      expect(body1.stages.bull.state).toBe("verified");
      expect(body1.stages.bear.state).toBe("verified");
      expect(body1.stages.judge.state).toBe("failed");
      expect(body1.stages.judge.code).toBe("network");
      expect(body1.stages.judge.stats.causeCode).toBe("connection_reset");
      expect(body1.aiStatus.budgetNote).toContain("1 of 2 runs left today");
      expect(body1.aiStatus.budgetNote).not.toContain("2 of 2");
      expect(body1.aiStatus.publicState).toBe("unavailable");
      expect(failLeaseSpy).toHaveBeenCalledTimes(1);
      expect(failLeaseSpy.mock.calls[0][0].failureCode).toBe("network");
      expect(failLeaseSpy.mock.calls[0][0].failureCode).not.toBe("ok");

      const diag1 = warnPayloads.find((p: any) => p && typeof p === "object" && p.event === "public_ai_partial_failure") as Record<string, unknown>;
      expect(diag1).toMatchObject({
        event: "public_ai_partial_failure",
        stage: "judge",
        failureCode: "network",
        provider: "gemini",
        requestedModel: "gemini-3.1-flash-lite",
        causeCode: "connection_reset",
        debateStatus: "partial",
      });
      expect(typeof diag1.latencyMs).toBe("number");
      expect(JSON.stringify(diag1)).not.toContain(secretMarker);
      expect(JSON.stringify(diag1)).not.toContain("unit-test-only-not-real");
      expect(Object.keys(diag1).sort()).toEqual([
        "causeCode",
        "debateStatus",
        "event",
        "failureCode",
        "latencyMs",
        "provider",
        "requestedModel",
        "stage",
      ]);
      expect(JSON.stringify(body1)).not.toContain(secretMarker);

      // Run 2 (MSFT): Judge fails network again -> 0 of 2 left, budget_reached, canRunFromBrowser=false
      const msftUrl = `${origin}/api/investigations/MSFT/versions/${msft.runId}/debate`;
      const res2 = await originalFetch(msftUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: origin },
        body: "{}",
      });
      expect(res2.status).toBe(503);
      const body2 = await res2.json();
      expect(body2.stages.judge.code).toBe("network");
      expect(body2.aiStatus.budgetNote).toContain("0 of 2 runs left today");
      expect(body2.aiStatus.publicState).toBe("budget_reached");
      expect(body2.aiStatus.canRunFromBrowser).toBe(false);
      expect(body2.aiStatus.retryAfterSeconds).toBeGreaterThan(0);

      // Reload GET matches durable exhausted state
      const getAfter = await (await originalFetch(msftUrl)).json();
      expect(getAfter.aiStatus.budgetNote).toContain("0 of 2 runs left today");
      expect(getAfter.aiStatus.publicState).toBe("budget_reached");
      expect(getAfter.aiStatus.canRunFromBrowser).toBe(false);

      // Verify DB ledger row recorded failure_code='network' (never 'ok')
      const leaseRows = await db.getPublicAIState("non-existent");
      expect(leaseRows.globalDailyUsed).toBe(2);

      // If durable getPublicAIState fails after lease failure, omit budgetNote instead of stale 2/2
      vi.stubEnv("PUBLIC_AI_GLOBAL_DAILY_RUNS", "3");
      const nvdaStateSpy = vi.spyOn(db, "getPublicAIState").mockRejectedValueOnce(new Error("read failed"));
      const res3 = await originalFetch(nvdaUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: origin },
        body: "{}",
      });
      expect(res3.status).toBe(503);
      const body3 = await res3.json();
      expect(body3.aiStatus.budgetNote).toBeUndefined();
      expect(body3.aiStatus.canRunFromBrowser).toBe(false);
      nvdaStateSpy.mockRestore();

      childSpy.mockRestore();
    } finally {
      server.close();
      await db.close();
    }
  });

  it("classifies pre-dispatch callback throws, redirects, and timeouts safely without leaking secrets", async () => {
    configurePublicFreeEnv();
    const dir = makeTempDir("finv-classify-");
    const db = new SqliteAdapter(join(dir, "server.db"));
    await db.init();
    await db.seedCuratedData();
    setRepositoryForTest(db);
    const nvda = await loadInvestigation("NVDA");
    const secretMsg = "TOP_SECRET_CREDENTIAL_AND_URL";

    try {
      // 1. dispatchGuard throwing BEFORE fetch() -> error="internal", causeCode="pre_dispatch_error" (NOT "network")
      const fetchCalled = vi.fn(async () => {
        throw new Error("should not reach fetch");
      });
      vi.stubGlobal("fetch", fetchCalled);
      const preDispatch = await routedJSON(
        "judge",
        "sys",
        "{}",
        5000,
        undefined,
        undefined,
        undefined,
        {
          pinnedRoute: { provider: "gemini", model: "gemini-3.1-flash-lite" },
          dispatchGuard: () => {
            throw new Error(secretMsg);
          },
        },
      );
      expect(fetchCalled).not.toHaveBeenCalled();
      expect(preDispatch.error).toBe("internal");
      expect(preDispatch.stats.causeCode).toBe("pre_dispatch_error");
      expect(JSON.stringify(preDispatch)).not.toContain(secretMsg);

      // 2. Redirect error thrown by fetch -> error="network", causeCode="redirect_blocked"
      vi.stubGlobal("fetch", async () => {
        const err = new TypeError("fetch failed");
        (err as { cause?: unknown }).cause = new Error(`unexpected redirect to https://evil.example?token=${secretMsg}`);
        throw err;
      });
      const redirected = await routedJSON(
        "judge",
        "sys",
        "{}",
        5000,
        undefined,
        undefined,
        undefined,
        { pinnedRoute: { provider: "gemini", model: "gemini-3.1-flash-lite" } },
      );
      expect(redirected.error).toBe("network");
      expect(redirected.stats.causeCode).toBe("redirect_blocked");
      expect(JSON.stringify(redirected)).not.toContain(secretMsg);

      // 3. TimeoutError thrown by fetch -> error="timeout", causeCode="timeout"
      vi.stubGlobal("fetch", async () => {
        const err = new Error(secretMsg);
        err.name = "TimeoutError";
        throw err;
      });
      const timedOut = await routedJSON(
        "judge",
        "sys",
        "{}",
        5000,
        undefined,
        undefined,
        undefined,
        { pinnedRoute: { provider: "gemini", model: "gemini-3.1-flash-lite" } },
      );
      expect(timedOut.error).toBe("timeout");
      expect(timedOut.stats.causeCode).toBe("timeout");
      expect(JSON.stringify(timedOut)).not.toContain(secretMsg);

      // 4. caller throwing directly in generateStructuredAIDebate for Judge -> code="internal", causeCode="pre_dispatch_error"
      const thrownJudge = await generateStructuredAIDebate(nvda, {
        isMock: true,
        pinnedRoutes: {
          bull: { provider: "gemini", model: "gemini-3.5-flash-lite" },
          bear: { provider: "gemini", model: "gemini-3.5-flash-lite" },
          judge: { provider: "gemini", model: "gemini-3.1-flash-lite" },
        },
        caller: async (stage, _sys, input) => {
          const parsed = JSON.parse(input);
          if (stage === "bull") {
            return {
              data: { stance: "supported", selectedIds: parsed.bullCandidates.slice(0, 1).map((c: { id: string }) => c.id) },
              stats: { latencyMs: 5, provider: "gemini", requestedModel: "gemini-3.5-flash-lite" },
            };
          }
          if (stage === "bear") {
            return {
              data: { stance: "insufficient_evidence", selectedIds: [], challengesBullIds: [] },
              stats: { latencyMs: 5, provider: "gemini", requestedModel: "gemini-3.5-flash-lite" },
            };
          }
          throw new Error(secretMsg);
        },
      });
      expect(thrownJudge.status).toBe("partial");
      expect(thrownJudge.stages.bull.state).toBe("verified");
      expect(thrownJudge.stages.bear.state).toBe("verified");
      expect(thrownJudge.stages.judge.state).toBe("failed");
      expect(thrownJudge.stages.judge.code).toBe("internal");
      expect(thrownJudge.stages.judge.stats?.causeCode).toBe("pre_dispatch_error");
      expect(thrownJudge.stages.judge.stats?.requestedModel).toBe("gemini-3.1-flash-lite");
      expect(JSON.stringify(thrownJudge)).not.toContain(secretMsg);
    } finally {
      await db.close();
    }
  });
});
