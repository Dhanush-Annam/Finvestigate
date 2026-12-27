import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { EventEmitter } from "node:events";
import type { Server } from "node:http";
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
import { app } from "../../src/server/api/server.js";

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
          leaseMs: 10_000,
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
        const afterExpiry = now + 11_000;
        const recovery = await store2.acquirePublicDebateAdmission({
          ...baseReq,
          nowMs: afterExpiry,
          clientKey: "c_bob",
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

      // GET eligible state shows Run AI analysis readiness with no secrets leaked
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
