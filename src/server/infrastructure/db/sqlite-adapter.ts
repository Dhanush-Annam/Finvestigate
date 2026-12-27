import { CURRENT_SQL, PUBLISHED_SQL, VERSIONS_SQL, migrations, versionList, preparePublication, freshEnough } from "./publication.js";
import type { SaveOptions } from "./repository-interface.js";
import {quarantineStatements} from "./fixture-quarantine.js";
import {
  SCHEMA_DDL,
  PUBLIC_AI_SCHEMA_DDL,
  LEGACY_DEBATE_COLUMNS,
  LEGACY_VERIFICATION_LOG_COLUMNS,
  LEGACY_VERIFICATION_LOG_INDEXES,
  ADDITIVE_COLUMN_UPGRADES,
  assertSupportedLegacySchema,
  buildVerificationLogQuery,
  mapCompanyRow,
  mapFactRow,
  mapCalculationRow,
  mapClaimCheckRow,
  mapFindingRow,
  mapDebateRow,
  mapInvestigationRunRow,
  mapVerificationLogRow,
} from "./schema.js";
import {
  msUntilNextUtcDay,
  utcDayKey,
  type AdmissionRequest,
  type AdmissionResult,
  type CachedDebateEntry,
  type LeaseCompletionRequest,
  type LeaseFailureRequest,
  type PublicAIStateSnapshot,
  type PublicAIStore,
} from "../llm/public-ai-store.js";
import Database from "better-sqlite3";
import { resolve } from "node:path";
import { randomUUID } from "node:crypto";
import type { InvestigationRepository } from "./repository-interface.js";
import type { Investigation } from "../../types/index.js";
import type { Fact, Calculation, ClaimCheck, Finding, Debate } from "../../../shared/types/index.js";
import type { CompanyRow, VerificationLog, InvestigationRun } from "../../types/index.js";

export class SqliteAdapter implements InvestigationRepository, PublicAIStore {
  private db: Database.Database;

  constructor(dbPath?: string) {
    const finalPath = dbPath || resolve(process.cwd(), "data", "finvestigate.db");
    this.db = new Database(finalPath);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("busy_timeout = 5000");
    this.db.pragma("foreign_keys = ON");
  }

  async init(): Promise<void> {
    const factCols = (this.db.prepare("PRAGMA table_info(facts)").all() as { name: string }[]).map((c) => c.name);
    const debateCols = (this.db.prepare("PRAGMA table_info(debates)").all() as { name: string }[]).map((c) => c.name);
    assertSupportedLegacySchema(factCols, debateCols);

    this.db.exec(SCHEMA_DDL);
    this.db.exec(PUBLIC_AI_SCHEMA_DDL);

    // Ensure columns exist if tables were created previously
    try {
      const debateTableCols = (this.db.prepare("PRAGMA table_info(debates)").all() as { name: string }[]).map((c) => c.name);
      for (const col of LEGACY_DEBATE_COLUMNS) {
        if (!debateTableCols.includes(col.name)) this.db.exec(col.sql);
      }

      const logTableCols = (this.db.prepare("PRAGMA table_info(verification_log)").all() as { name: string }[]).map((c) => c.name);
      for (const col of LEGACY_VERIFICATION_LOG_COLUMNS) {
        if (!logTableCols.includes(col.name)) this.db.exec(col.sql);
      }
      for (const idxSql of LEGACY_VERIFICATION_LOG_INDEXES) this.db.exec(idxSql);
    } catch {
      // Column or index already exists
    }

    for (const upgrade of ADDITIVE_COLUMN_UPGRADES) {
      const cols = this.db.prepare(`PRAGMA table_info(${upgrade.table})`).all() as { name: string }[];
      if (!cols.some((c) => c.name === upgrade.name)) this.db.exec(upgrade.sql);
    }
    this.db.transaction(()=>[...quarantineStatements, ...migrations].forEach(sql=>this.db.exec(sql)))();
  }

  async getCompany(ticker: string): Promise<CompanyRow | null> {
    const row = this.db.prepare("SELECT * FROM companies WHERE ticker = ?").get(ticker.toUpperCase()) as Record<string, unknown> | undefined;
    return row ? mapCompanyRow(row) : null;
  }

  async getFact(factId: string, runId?: string): Promise<Fact | null> {
    const r = runId
      ? this.db.prepare("SELECT * FROM facts WHERE fact_id = ? AND run_id = ?").get(factId, runId)
      : this.db.prepare(`
          SELECT f.* FROM facts f
          JOIN investigation_runs r ON f.run_id = r.run_id
          WHERE f.fact_id = ? AND r.is_current = 1
          LIMIT 1
        `).get(factId);
    return r ? mapFactRow(r as Record<string, unknown>) : null;
  }

  async getCalculation(calcId: string, runId?: string): Promise<Calculation | null> {
    const r = runId
      ? this.db.prepare("SELECT * FROM calculations WHERE calc_id = ? AND run_id = ?").get(calcId, runId)
      : this.db.prepare(`
          SELECT c.* FROM calculations c
          JOIN investigation_runs r ON c.run_id = r.run_id
          WHERE c.calc_id = ? AND r.is_current = 1
          LIMIT 1
        `).get(calcId);
    return r ? mapCalculationRow(r as Record<string, unknown>) : null;
  }

  async logVerification(log: Omit<VerificationLog, "id" | "createdAt">): Promise<void> {
    const sourceType = log.sourceType || "production";
    const verificationId = (log as any).id || randomUUID();
    let runId = (log as any).runId;
    if (!runId) {
      const currentRun = this.db.prepare(
        "SELECT run_id FROM investigation_runs WHERE company_ticker = ? AND is_current = 1"
      ).get(log.companyTicker.toUpperCase()) as any;
      if (currentRun) {
        runId = currentRun.run_id;
      } else {
        runId = `run-${log.companyTicker.toLowerCase()}-audit`;
        const nowIso = new Date().toISOString();
        this.db.prepare("INSERT OR IGNORE INTO companies (ticker, cik, display_name) VALUES (?, ?, ?)").run(
          log.companyTicker.toUpperCase(),
          "AUDIT",
          log.companyTicker.toUpperCase()
        );
        this.db.prepare("INSERT OR IGNORE INTO investigation_runs (run_id, company_ticker, run_timestamp, is_current, run_type) VALUES (?, ?, ?, 0, 'live')").run(
          runId,
          log.companyTicker.toUpperCase(),
          nowIso
        );
      }
    }
    this.db.prepare(`
      INSERT INTO verification_log (verification_id, run_id, company_ticker, claim_text, ref_id, result, detail, source_type, surface, verification_level, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(run_id, verification_id) DO UPDATE SET
        result = excluded.result,
        detail = excluded.detail
    `).run(
      verificationId,
      runId,
      log.companyTicker.toUpperCase(),
      log.claimText,
      log.refId,
      log.result,
      log.detail,
      sourceType,
      log.surface || null,
      log.verificationLevel || null,
      new Date().toISOString()
    );
  }

  async getVerificationLogs(ticker?: string, sourceType?: "production" | "adversarial", runId?: string): Promise<VerificationLog[]> {
    const { sql, params } = buildVerificationLogQuery(ticker, sourceType, runId);
    const rows = this.db.prepare(sql).all(...params) as Record<string, unknown>[];
    return rows.map(mapVerificationLogRow);
  }

  async isCacheStale(ticker: string, ttlDays: number): Promise<boolean> {
    const company = await this.getCompany(ticker);
    if (!company) return true;
    if (!company.isLiveMode) return false;
    return !freshEnough(company.lastFetchedAt, ttlDays);
  }

  async publishedReport(ticker: string, cik: string, runId: string): Promise<Investigation | null> {
    const row = this.db.prepare(PUBLISHED_SQL).get(ticker.toUpperCase(), cik, runId) as {report_json:string} | undefined;
    return row ? JSON.parse(String(row.report_json)) as Investigation : null;
  }

  async currentRunId(ticker: string): Promise<string | null> {
    const row = this.db.prepare(CURRENT_SQL).get(ticker.toUpperCase()) as {run_id:string} | undefined;
    return row?.run_id ?? null;
  }

  async listVersions(ticker: string, cik: string) {
    return versionList(this.db.prepare(VERSIONS_SQL).all(ticker.toUpperCase(), cik) as {version_json:string;is_current:number}[]);
  }

  async saveInvestigation(investigation: Investigation, options: SaveOptions = {}): Promise<void> {
    const {batchStatements, report} = preparePublication(investigation, options);
    this.db.transaction(() => {
      for (const {sql,args} of batchStatements) this.db.prepare(sql).run(...args);
    }).immediate();
    Object.assign(investigation, report);
  }

  async getInvestigation(ticker: string, runId?: string): Promise<Investigation | null> {
    const normalized = ticker.toUpperCase();
    const targetRunId = runId ?? await this.currentRunId(normalized);
    if (!targetRunId) return null;
    const query = `SELECT s.report_json, r.screening_json FROM investigation_runs r
      LEFT JOIN report_snapshots s ON r.run_id=s.run_id
      WHERE r.run_id=? AND r.company_ticker=?`;
    const snapshot = this.db.prepare(query).get(targetRunId, normalized) as
      {report_json?:string; screening_json?:string} | undefined;
    if (!snapshot) return null;
    if (snapshot.report_json) return JSON.parse(String(snapshot.report_json)) as Investigation;

    // Legacy rows predate snapshots. Keep them accessible to internal tools only.
    const company = await this.getCompany(normalized);
    if (!company) return null;
    const screening = JSON.parse(String(snapshot.screening_json ?? "null")) ?? undefined;

    // Load Facts filtered by run_id
    const factRows = this.db.prepare("SELECT * FROM facts WHERE company_ticker = ? AND run_id = ?").all(normalized, targetRunId) as Record<string, unknown>[];
    const facts: Fact[] = factRows.map(mapFactRow);

    // Load Calculations filtered by run_id
    const calcRows = this.db.prepare("SELECT * FROM calculations WHERE company_ticker = ? AND run_id = ?").all(normalized, targetRunId) as Record<string, unknown>[];
    const calculations: Calculation[] = calcRows.map(mapCalculationRow);

    // Load Claim Checks filtered by run_id
    const claimRows = this.db.prepare("SELECT * FROM claim_checks WHERE company_ticker = ? AND run_id = ?").all(normalized, targetRunId) as Record<string, unknown>[];
    const claimChecks: ClaimCheck[] = claimRows.map(mapClaimCheckRow);

    // Load Findings filtered by run_id
    const findingRows = this.db.prepare("SELECT * FROM findings WHERE company_ticker = ? AND run_id = ?").all(normalized, targetRunId) as Record<string, unknown>[];
    const findings: Finding[] = findingRows.map(mapFindingRow);

    // Load Latest Debate for this run
    const debate = await this.getLatestDebate(normalized, targetRunId);
    const anomalies: Investigation["anomalies"] = [];

    return {
      company: company.ticker,
      displayName: company.displayName,
      cik: company.cik,
      runId: targetRunId,
      screening,
      facts,
      claimChecks,
      findings,
      debate: debate || undefined,
      calculations,
      anomalies,
      isLiveMode: company.isLiveMode,
    };
  }

  async getLatestDebate(ticker: string, runId?: string): Promise<Debate | null> {
    let row: Record<string, unknown> | undefined;
    if (runId) {
      row = this.db.prepare(
        "SELECT * FROM debates WHERE company_ticker = ? AND run_id = ? ORDER BY investigated_at DESC LIMIT 1"
      ).get(ticker.toUpperCase(), runId) as Record<string, unknown> | undefined;
    }
    if (!row) {
      row = this.db.prepare(
        "SELECT * FROM debates WHERE company_ticker = ? AND run_id IN (SELECT run_id FROM investigation_runs WHERE is_current=1) LIMIT 1"
      ).get(ticker.toUpperCase()) as Record<string, unknown> | undefined;
    }

    return row ? mapDebateRow(row) : null;
  }

  async getDebateHistory(ticker: string): Promise<Debate[]> {
    const rows = this.db.prepare(
      "SELECT * FROM debates WHERE company_ticker = ? ORDER BY investigated_at DESC"
    ).all(ticker.toUpperCase()) as Record<string, unknown>[];

    return rows.map(mapDebateRow);
  }

  async getInvestigationRuns(ticker: string): Promise<InvestigationRun[]> {
    const rows = this.db.prepare(
      "SELECT * FROM investigation_runs WHERE company_ticker = ? ORDER BY run_timestamp DESC, rowid DESC"
    ).all(ticker.toUpperCase()) as Record<string, unknown>[];

    return rows.map(mapInvestigationRunRow);
  }

  async seedCuratedData(): Promise<void> {
    const { runFullPipeline } = await import("../../application/investigation-service.js");
    for (const ticker of ["NVDA","AAPL"]) {
      if (await this.getCompany(ticker)) continue;
      await this.saveInvestigation(await runFullPipeline(ticker),{isSeed:true,runId:"filing-v4-"+ticker,expectedCurrent:null,publish:true});
    }
  }

  async readPublicDebateCache(cacheKey: string): Promise<string | null> {
    const row = this.db
      .prepare("SELECT response_json FROM ai_debate_cache WHERE cache_key = ?")
      .get(cacheKey) as { response_json?: unknown } | undefined;
    return typeof row?.response_json === "string" ? row.response_json : null;
  }

  async readLatestPublicDebateCacheForRun(company: string, runId: string): Promise<string | null> {
    const row = this.db
      .prepare(
        "SELECT response_json FROM ai_debate_cache WHERE company_ticker = ? AND run_id = ? AND CASE WHEN json_valid(fingerprint_json) THEN json_extract(fingerprint_json, '$.routeMode') END = 'public_free' ORDER BY updated_at DESC LIMIT 1",
      )
      .get(company.toUpperCase(), runId) as { response_json?: unknown } | undefined;
    return typeof row?.response_json === "string" ? row.response_json : null;
  }

  async readRecentPublicDebateCacheEntriesForRun(
    company: string,
    runId: string,
    limit = 10,
  ): Promise<CachedDebateEntry[]> {
    const safeLimit = Math.max(1, Math.min(25, Math.floor(limit)));
    const rows = this.db
      .prepare(
        "SELECT cache_key, fingerprint_json, response_json FROM ai_debate_cache WHERE company_ticker = ? AND run_id = ? AND CASE WHEN json_valid(fingerprint_json) THEN json_extract(fingerprint_json, '$.routeMode') END = 'public_free' ORDER BY updated_at DESC LIMIT ?",
      )
      .all(company.toUpperCase(), runId, safeLimit) as Array<{
      cache_key?: unknown;
      fingerprint_json?: unknown;
      response_json?: unknown;
    }>;
    return rows
      .filter(
        (r): r is { cache_key: string; fingerprint_json: string; response_json: string } =>
          typeof r.cache_key === "string" &&
          typeof r.fingerprint_json === "string" &&
          typeof r.response_json === "string",
      )
      .map((r) => ({
        cacheKey: r.cache_key,
        fingerprintJson: r.fingerprint_json,
        responseJson: r.response_json,
      }));
  }

  async getPublicAIState(cacheKey: string, nowMs = Date.now()): Promise<PublicAIStateSnapshot> {
    const day = utcDayKey(nowMs);
    const cacheRow = this.db
      .prepare("SELECT cache_key, fingerprint_json, response_json FROM ai_debate_cache WHERE cache_key = ?")
      .get(cacheKey) as { cache_key?: unknown; fingerprint_json?: unknown; response_json?: unknown } | undefined;
    const leaseRow = this.db
      .prepare("SELECT state, expires_at FROM ai_debate_leases WHERE cache_key = ?")
      .get(cacheKey) as { state?: string; expires_at?: number } | undefined;
    const dailyRow = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM ai_budget_ledger WHERE scope_type = 'global_run' AND scope_key = 'public' AND window_day = ?")
      .get(day) as { cnt?: number };
    const activeRow = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM ai_debate_leases WHERE state = 'running' AND expires_at > ?")
      .get(nowMs) as { cnt?: number };
    return {
      cachedResponseJson: typeof cacheRow?.response_json === "string" ? cacheRow.response_json : null,
      cachedFingerprintJson: typeof cacheRow?.fingerprint_json === "string" ? cacheRow.fingerprint_json : null,
      cachedCacheKey: typeof cacheRow?.cache_key === "string" ? cacheRow.cache_key : null,
      activeLeaseRetryAfterMs:
        leaseRow?.state === "running" && Number(leaseRow.expires_at) > nowMs
          ? Math.max(1_000, Number(leaseRow.expires_at) - nowMs)
          : null,
      globalDailyUsed: Number(dailyRow?.cnt ?? 0),
      globalActiveLeases: Number(activeRow?.cnt ?? 0),
    };
  }

  async acquirePublicDebateAdmission(req: AdmissionRequest): Promise<AdmissionResult> {
    const day = utcDayKey(req.nowMs);
    const minuteAgo = req.nowMs - 60_000;
    const run = this.db.transaction((): AdmissionResult => {
      // 1. Concurrent cache hits never consume model quota.
      const cached = this.db
        .prepare("SELECT cache_key, fingerprint_json, response_json FROM ai_debate_cache WHERE cache_key = ?")
        .get(req.cacheKey) as { cache_key?: unknown; fingerprint_json?: unknown; response_json?: unknown } | undefined;
      if (typeof cached?.response_json === "string") {
        return {
          kind: "cache_hit",
          responseJson: cached.response_json,
          cacheKey: typeof cached.cache_key === "string" ? cached.cache_key : req.cacheKey,
          fingerprintJson: typeof cached.fingerprint_json === "string" ? cached.fingerprint_json : "",
        };
      }

      // 2. Active lease check (prevents duplicate dispatch across instances).
      const lease = this.db
        .prepare("SELECT generation, state, expires_at FROM ai_debate_leases WHERE cache_key = ?")
        .get(req.cacheKey) as { generation?: number; state?: string; expires_at?: number } | undefined;
      if (lease?.state === "running" && Number(lease.expires_at) > req.nowMs) {
        return { kind: "already_running", retryAfterMs: Math.max(1_000, Number(lease.expires_at) - req.nowMs) };
      }

      // 3. Global concurrency cap across active unexpired leases.
      const activeCount = Number(
        (this.db
          .prepare("SELECT COUNT(*) AS cnt FROM ai_debate_leases WHERE state = 'running' AND expires_at > ?")
          .get(req.nowMs) as { cnt: number }).cnt,
      );
      if (activeCount >= req.globalConcurrencyCap) {
        return { kind: "busy", retryAfterMs: 5_000 };
      }

      // 4. Non-bypassable global daily run cap (independent of client/IP).
      const globalDailyUsed = Number(
        (this.db
          .prepare("SELECT COUNT(*) AS cnt FROM ai_budget_ledger WHERE scope_type = 'global_run' AND scope_key = 'public' AND window_day = ?")
          .get(day) as { cnt: number }).cnt,
      );
      if (globalDailyUsed >= req.globalDailyCap) {
        return { kind: "daily_budget_exhausted", retryAfterMs: msUntilNextUtcDay(req.nowMs) };
      }

      // 5. Optional best-effort per-client cap when a trustworthy identifier exists.
      if (req.clientKey && req.clientDailyCap && req.clientDailyCap > 0) {
        const clientUsed = Number(
          (this.db
            .prepare("SELECT COUNT(*) AS cnt FROM ai_budget_ledger WHERE scope_type = 'client_run' AND scope_key = ? AND window_day = ?")
            .get(req.clientKey, day) as { cnt: number }).cnt,
        );
        if (clientUsed >= req.clientDailyCap) {
          return { kind: "client_budget_exhausted", retryAfterMs: msUntilNextUtcDay(req.nowMs) };
        }
      }

      // 6. Per-model and provider-wide daily & rolling-minute request/token caps (accounts for shared models/providers across stages).
      const pending = new Map<string, { reqs: number; tokens: number }>();
      const checkBucket = (
        key: string,
        dailyReqCap: number,
        minuteReqCap: number,
        dailyTokCap: number | null,
        minuteTokCap: number,
        estimatedTokens: number,
      ): AdmissionResult | null => {
        const acc = pending.get(key) ?? { reqs: 0, tokens: 0 };
        acc.reqs += 1;
        acc.tokens += estimatedTokens;
        pending.set(key, acc);

        const dayRow = this.db
          .prepare(
            "SELECT COUNT(*) AS cnt, COALESCE(SUM(tokens), 0) AS tok FROM ai_budget_ledger WHERE scope_type = 'model_req' AND scope_key = ? AND window_day = ?",
          )
          .get(key, day) as { cnt: number; tok: number };
        if (Number(dayRow.cnt) + acc.reqs > dailyReqCap) {
          return {
            kind: "model_budget_exhausted",
            modelKey: key,
            retryAfterMs: msUntilNextUtcDay(req.nowMs),
          };
        }
        if (dailyTokCap !== null && Number(dayRow.tok) + acc.tokens > dailyTokCap) {
          return {
            kind: "model_budget_exhausted",
            modelKey: key,
            retryAfterMs: msUntilNextUtcDay(req.nowMs),
          };
        }

        const minRow = this.db
          .prepare(
            "SELECT COUNT(*) AS cnt, COALESCE(SUM(tokens), 0) AS tok FROM ai_budget_ledger WHERE scope_type = 'model_req' AND scope_key = ? AND created_at > ?",
          )
          .get(key, minuteAgo) as { cnt: number; tok: number };
        if (
          Number(minRow.cnt) + acc.reqs > minuteReqCap ||
          Number(minRow.tok) + acc.tokens > minuteTokCap
        ) {
          const oldest = this.db
            .prepare(
              "SELECT MIN(created_at) AS min_at FROM ai_budget_ledger WHERE scope_type = 'model_req' AND scope_key = ? AND created_at > ?",
            )
            .get(key, minuteAgo) as { min_at?: number | null };
          const waitMs = oldest?.min_at ? Math.max(1_000, Number(oldest.min_at) + 60_000 - req.nowMs) : 60_000;
          return { kind: "model_budget_exhausted", modelKey: key, retryAfterMs: waitMs };
        }
        return null;
      };

      for (const stage of req.stages) {
        const modelDenied = checkBucket(
          stage.modelKey,
          stage.dailyRequestCap,
          stage.minuteRequestCap,
          stage.dailyTokenCap,
          stage.minuteTokenCap,
          stage.estimatedTokens,
        );
        if (modelDenied) return modelDenied;

        if (
          stage.providerKey &&
          stage.providerDailyRequestCap !== undefined &&
          stage.providerMinuteRequestCap !== undefined &&
          stage.providerMinuteTokenCap !== undefined
        ) {
          const provDenied = checkBucket(
            stage.providerKey,
            stage.providerDailyRequestCap,
            stage.providerMinuteRequestCap,
            stage.providerDailyTokenCap ?? null,
            stage.providerMinuteTokenCap,
            stage.estimatedTokens,
          );
          if (provDenied) return provDenied;
        }
      }

      // 7. All checks passed: acquire fenced lease and insert non-refundable ledger reservations atomically.
      const generation = Number(lease?.generation ?? 0) + 1;
      const leaseToken = randomUUID();
      const expiresAt = req.nowMs + req.leaseMs;

      this.db
        .prepare(
          `INSERT INTO ai_debate_leases (cache_key, lease_token, generation, state, expires_at, started_at, updated_at, failure_code, retry_after_ms)
           VALUES (?, ?, ?, 'running', ?, ?, ?, NULL, NULL)
           ON CONFLICT(cache_key) DO UPDATE SET
             lease_token = excluded.lease_token,
             generation = excluded.generation,
             state = 'running',
             expires_at = excluded.expires_at,
             started_at = excluded.started_at,
             updated_at = excluded.updated_at,
             failure_code = NULL,
             retry_after_ms = NULL`,
        )
        .run(req.cacheKey, leaseToken, generation, expiresAt, req.nowMs, req.nowMs);

      const insertLedger = this.db.prepare(
        `INSERT INTO ai_budget_ledger (entry_id, scope_type, scope_key, window_day, created_at, tokens, cache_key, generation, state)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'reserved')`,
      );
      insertLedger.run(randomUUID(), "global_run", "public", day, req.nowMs, 0, req.cacheKey, generation);
      if (req.clientKey && req.clientDailyCap && req.clientDailyCap > 0) {
        insertLedger.run(randomUUID(), "client_run", req.clientKey, day, req.nowMs, 0, req.cacheKey, generation);
      }
      for (const stage of req.stages) {
        insertLedger.run(
          randomUUID(),
          "model_req",
          stage.modelKey,
          day,
          req.nowMs,
          stage.estimatedTokens,
          req.cacheKey,
          generation,
        );
        if (stage.providerKey) {
          insertLedger.run(
            randomUUID(),
            "model_req",
            stage.providerKey,
            day,
            req.nowMs,
            stage.estimatedTokens,
            req.cacheKey,
            generation,
          );
        }
      }

      return { kind: "admitted", leaseToken, generation, expiresAt };
    });
    return run.immediate();
  }

  async completePublicDebateLease(
    req: LeaseCompletionRequest,
  ): Promise<{ committed: boolean; reason?: "fenced" | "expired" }> {
    const commit = this.db.transaction((): { committed: boolean; reason?: "fenced" | "expired" } => {
      const lease = this.db
        .prepare("SELECT lease_token, generation, state, expires_at FROM ai_debate_leases WHERE cache_key = ?")
        .get(req.cacheKey) as
        | { lease_token?: string; generation?: number; state?: string; expires_at?: number }
        | undefined;
      if (
        !lease ||
        lease.state !== "running" ||
        lease.lease_token !== req.leaseToken ||
        Number(lease.generation) !== req.generation
      ) {
        return { committed: false, reason: "fenced" };
      }
      if (Number(lease.expires_at) <= req.nowMs) {
        return { committed: false, reason: "expired" };
      }

      this.db
        .prepare(
          `INSERT INTO ai_debate_cache (cache_key, company_ticker, run_id, fingerprint_json, response_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(cache_key) DO UPDATE SET
             response_json = excluded.response_json,
             fingerprint_json = excluded.fingerprint_json,
             updated_at = excluded.updated_at`,
        )
        .run(
          req.cacheKey,
          req.company.toUpperCase(),
          req.runId,
          req.fingerprintJson,
          req.responseJson,
          req.nowMs,
          req.nowMs,
        );

      this.db
        .prepare(
          "UPDATE ai_debate_leases SET state = 'completed', updated_at = ?, failure_code = NULL, retry_after_ms = NULL WHERE cache_key = ? AND generation = ? AND lease_token = ?",
        )
        .run(req.nowMs, req.cacheKey, req.generation, req.leaseToken);

      this.db
        .prepare("UPDATE ai_budget_ledger SET state = 'settled' WHERE cache_key = ? AND generation = ?")
        .run(req.cacheKey, req.generation);

      // Reconcile actual tokens only upward (never refund below conservative reservation if usage unknown/missing).
      if (req.stageActualTokens?.length) {
        const modelRows = this.db
          .prepare(
            "SELECT entry_id, scope_key, tokens FROM ai_budget_ledger WHERE cache_key = ? AND generation = ? AND scope_type = 'model_req' ORDER BY rowid ASC",
          )
          .all(req.cacheKey, req.generation) as { entry_id: string; scope_key: string; tokens: number }[];
        const usedIds = new Set<string>();
        const upd = this.db.prepare("UPDATE ai_budget_ledger SET tokens = ? WHERE entry_id = ?");
        for (const s of req.stageActualTokens) {
          // Consume the matching row even when this reserved slot went unused.
          const actual = Number.isSafeInteger(s.actualTokens) ? s.actualTokens! : 0;
          const match = modelRows.find((r) => r.scope_key === s.modelKey && !usedIds.has(r.entry_id));
          if (match) {
            usedIds.add(match.entry_id);
            if (actual > match.tokens) upd.run(actual, match.entry_id);
          }
          if (s.providerKey) {
            const provMatch = modelRows.find((r) => r.scope_key === s.providerKey && !usedIds.has(r.entry_id));
            if (provMatch) {
              usedIds.add(provMatch.entry_id);
              if (actual > provMatch.tokens) upd.run(actual, provMatch.entry_id);
            }
          }
        }
      }

      return { committed: true };
    });
    return commit.immediate();
  }

  async failPublicDebateLease(req: LeaseFailureRequest): Promise<{ updated: boolean }> {
    const fail = this.db.transaction((): { updated: boolean } => {
      const res = this.db
        .prepare(
          "UPDATE ai_debate_leases SET state = 'failed', updated_at = ?, failure_code = ?, retry_after_ms = ? WHERE cache_key = ? AND generation = ? AND lease_token = ? AND state = 'running'",
        )
        .run(
          req.nowMs,
          req.failureCode.slice(0, 64),
          req.retryAfterMs ?? null,
          req.cacheKey,
          req.generation,
          req.leaseToken,
        );
      if (res.changes === 0) return { updated: false };
      // No refund after dispatch: ledger rows remain counted against daily/minute limits.
      this.db
        .prepare("UPDATE ai_budget_ledger SET state = 'failed_consumed' WHERE cache_key = ? AND generation = ?")
        .run(req.cacheKey, req.generation);
      return { updated: true };
    });
    return fail.immediate();
  }

  async close(): Promise<void> {
    this.db.close();
  }
}
