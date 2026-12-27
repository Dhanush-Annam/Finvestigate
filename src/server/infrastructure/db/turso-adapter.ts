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
import { createClient, type Client } from "@libsql/client";
import { randomUUID } from "node:crypto";
import type { InvestigationRepository } from "./repository-interface.js";
import type { Investigation, CompanyRow, VerificationLog, InvestigationRun } from "../../types/index.js";
import type { Fact, Calculation, ClaimCheck, Finding, Debate } from "../../../shared/types/index.js";

export interface TursoConfig {
  url: string;
  authToken?: string;
}

const localFileLocks = new Map<string, Promise<void>>();

async function withLocalFileLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = localFileLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => gate);
  localFileLocks.set(key, chained);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (localFileLocks.get(key) === chained) localFileLocks.delete(key);
  }
}

export class TursoAdapter implements InvestigationRepository, PublicAIStore {
  private client: Client;
  private readonly isLocalFile: boolean;
  private readonly localLockKey: string | null;

  constructor(config?: TursoConfig) {
    const url = config?.url || "file:data/finvestigate.db";
    const authToken = config?.authToken;
    this.isLocalFile = url.startsWith("file:");
    this.localLockKey = this.isLocalFile && !url.includes(":memory:") ? url : null;
    this.client = createClient({ url, authToken });
  }

  /**
   * Internal accessor for integration and forensic testing
   */
  getClient(): Client {
    return this.client;
  }

  // Hosted cold starts must never migrate an existing 1.0 or unrelated database.
  async initDedicated(): Promise<void> {
    try {
      // On local file: libSQL handles, avoid a synchronous C busy_timeout that would
      // block the single Node event loop while another async transaction commits.
      await this.client.execute(this.isLocalFile ? "PRAGMA busy_timeout = 0;" : "PRAGMA busy_timeout = 5000;");
    } catch {
      // Ignored if remote environment handles PRAGMAs differently
    }
    const objects = await this.client.execute(
      "SELECT name FROM sqlite_master WHERE type IN ('table','view') AND name NOT GLOB 'sqlite_*' AND name NOT GLOB 'libsql_*'"
    );
    if (objects.rows.length && !objects.rows.some(row => row.name === "finvestigate_v2_schema"))
      throw Error("Expected an empty database or a Finvestigate 2.0 database.");
    await this.client.execute("CREATE TABLE IF NOT EXISTS finvestigate_v2_schema (version INTEGER PRIMARY KEY)");
    const stamp = await this.client.execute("SELECT MAX(version) AS version FROM finvestigate_v2_schema");
    const version = Number(stamp.rows[0]?.version ?? 0);
    if (version > 2) throw Error("This database requires a newer server.");
    if (version === 2) return;
    if (version === 1) {
      await this.client.executeMultiple(PUBLIC_AI_SCHEMA_DDL);
      await this.client.execute("INSERT OR IGNORE INTO finvestigate_v2_schema(version) VALUES (2)");
      return;
    }
    await this.init();
    await this.client.execute("INSERT OR IGNORE INTO finvestigate_v2_schema(version) VALUES (1)");
    await this.client.execute("INSERT OR IGNORE INTO finvestigate_v2_schema(version) VALUES (2)");
  }

  async init(): Promise<void> {
    // Enable foreign keys
    try {
      await this.client.execute(this.isLocalFile ? "PRAGMA busy_timeout = 0;" : "PRAGMA busy_timeout = 5000;");
      await this.client.execute("PRAGMA foreign_keys = ON;");
    } catch {
      // Ignored if remote environment handles PRAGMAs differently
    }

    const factTableInfo = await this.client.execute("PRAGMA table_info(facts)");
    const debateInfo = await this.client.execute("PRAGMA table_info(debates)");
    assertSupportedLegacySchema(
      factTableInfo.rows.map((col) => String(col.name)),
      debateInfo.rows.map((col) => String(col.name)),
    );

    // DDL: Create tables and indexes preserving exact relational schema
    await this.client.executeMultiple(SCHEMA_DDL);
    await this.client.executeMultiple(PUBLIC_AI_SCHEMA_DDL);

    // Ensure columns exist if tables were created previously
    try {
      const debateTableCols = (await this.client.execute("PRAGMA table_info(debates)")).rows.map((col) => String(col.name));
      for (const col of LEGACY_DEBATE_COLUMNS) {
        if (!debateTableCols.includes(col.name)) await this.client.execute(col.sql);
      }

      const logTableCols = (await this.client.execute("PRAGMA table_info(verification_log)")).rows.map((col) => String(col.name));
      for (const col of LEGACY_VERIFICATION_LOG_COLUMNS) {
        if (!logTableCols.includes(col.name)) await this.client.execute(col.sql);
      }
      for (const idxSql of LEGACY_VERIFICATION_LOG_INDEXES) await this.client.execute(idxSql);
    } catch {
      // Column or index already exists
    }

    for (const upgrade of ADDITIVE_COLUMN_UPGRADES) {
      const cols = await this.client.execute(`PRAGMA table_info(${upgrade.table})`);
      if (!cols.rows.some((c) => c.name === upgrade.name)) await this.client.execute(upgrade.sql);
    }
    await this.client.batch([...quarantineStatements, ...migrations],"write");
  }

  async getCompany(ticker: string): Promise<CompanyRow | null> {
    const res = await this.client.execute({
      sql: "SELECT * FROM companies WHERE ticker = ?",
      args: [ticker.toUpperCase()],
    });
    const row = res.rows[0];
    return row ? mapCompanyRow(row) : null;
  }

  async getFact(factId: string, runId?: string): Promise<Fact | null> {
    const res = runId
      ? await this.client.execute({
          sql: "SELECT * FROM facts WHERE fact_id = ? AND run_id = ?",
          args: [factId, runId],
        })
      : await this.client.execute({
          sql: `
            SELECT f.* FROM facts f
            JOIN investigation_runs r ON f.run_id = r.run_id
            WHERE f.fact_id = ? AND r.is_current = 1
            LIMIT 1
          `,
          args: [factId],
        });
    const r = res.rows[0];
    return r ? mapFactRow(r) : null;
  }

  async getCalculation(calcId: string, runId?: string): Promise<Calculation | null> {
    const res = runId
      ? await this.client.execute({
          sql: "SELECT * FROM calculations WHERE calc_id = ? AND run_id = ?",
          args: [calcId, runId],
        })
      : await this.client.execute({
          sql: `
            SELECT c.* FROM calculations c
            JOIN investigation_runs r ON c.run_id = r.run_id
            WHERE c.calc_id = ? AND r.is_current = 1
            LIMIT 1
          `,
          args: [calcId],
        });
    const r = res.rows[0];
    return r ? mapCalculationRow(r) : null;
  }

  async logVerification(log: Omit<VerificationLog, "id" | "createdAt">): Promise<void> {
    const sourceType = log.sourceType || "production";
    const verificationId = (log as any).id || randomUUID();
    let runId = (log as any).runId;

    if (!runId) {
      const currentRunRes = await this.client.execute({
        sql: "SELECT run_id FROM investigation_runs WHERE company_ticker = ? AND is_current = 1",
        args: [log.companyTicker.toUpperCase()],
      });
      const currentRun = currentRunRes.rows[0];
      if (currentRun) {
        runId = String(currentRun.run_id);
      } else {
        runId = `run-${log.companyTicker.toLowerCase()}-audit`;
        const nowIso = new Date().toISOString();
        await this.client.execute({
          sql: "INSERT OR IGNORE INTO companies (ticker, cik, display_name) VALUES (?, ?, ?)",
          args: [log.companyTicker.toUpperCase(), "AUDIT", log.companyTicker.toUpperCase()],
        });
        await this.client.execute({
          sql: "INSERT OR IGNORE INTO investigation_runs (run_id, company_ticker, run_timestamp, is_current, run_type) VALUES (?, ?, ?, 0, 'live')",
          args: [runId, log.companyTicker.toUpperCase(), nowIso],
        });
      }
    }

    await this.client.execute({
      sql: `
        INSERT INTO verification_log (verification_id, run_id, company_ticker, claim_text, ref_id, result, detail, source_type, surface, verification_level, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(run_id, verification_id) DO UPDATE SET
          result = excluded.result,
          detail = excluded.detail
      `,
      args: [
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
        new Date().toISOString(),
      ],
    });
  }

  async getVerificationLogs(ticker?: string, sourceType?: "production" | "adversarial", runId?: string): Promise<VerificationLog[]> {
    const { sql, params } = buildVerificationLogQuery(ticker, sourceType, runId);
    const res = await this.client.execute({ sql, args: params });
    return res.rows.map(mapVerificationLogRow);
  }

  async isCacheStale(ticker: string, ttlDays: number): Promise<boolean> {
    const company = await this.getCompany(ticker);
    if (!company) return true;
    if (!company.isLiveMode) return false;
    return !freshEnough(company.lastFetchedAt, ttlDays);
  }

  async publishedReport(ticker: string, cik: string, runId: string): Promise<Investigation | null> {
    const row = (await this.client.execute({sql:PUBLISHED_SQL, args:[ticker.toUpperCase(),cik,runId]})).rows[0];
    return row ? JSON.parse(String(row.report_json)) as Investigation : null;
  }

  async currentRunId(ticker: string): Promise<string | null> {
    const {rows} = await this.client.execute({sql:CURRENT_SQL,args:[ticker.toUpperCase()]});
    return rows.length ? String(rows[0].run_id) : null;
  }

  async listVersions(ticker: string, cik: string) {
    const {rows} = await this.client.execute({sql:VERSIONS_SQL,args:[ticker.toUpperCase(), cik]});
    return versionList(rows);
  }

  async saveInvestigation(investigation: Investigation, options: SaveOptions = {}): Promise<void> {
    const {batchStatements, report} = preparePublication(investigation, options);
    await this.client.batch(batchStatements, "write");
    Object.assign(investigation, report);
  }

  async getInvestigation(ticker: string, runId?: string): Promise<Investigation | null> {
    const normalized = ticker.toUpperCase();
    const targetRunId = runId ?? await this.currentRunId(normalized);
    if (!targetRunId) return null;
    const query = `SELECT s.report_json, r.screening_json FROM investigation_runs r
      LEFT JOIN report_snapshots s ON r.run_id=s.run_id
      WHERE r.run_id=? AND r.company_ticker=?`;
    const snapshot = (await this.client.execute({sql:query,args:[targetRunId,normalized]})).rows[0];
    if (!snapshot) return null;
    if (snapshot.report_json) return JSON.parse(String(snapshot.report_json)) as Investigation;

    // Legacy rows predate snapshots. Keep them accessible to internal tools only.
    const company = await this.getCompany(normalized);
    if (!company) return null;
    const screening = JSON.parse(String(snapshot.screening_json ?? "null")) ?? undefined;

    // Load Facts filtered by run_id
    const factRowsRes = await this.client.execute({
      sql: "SELECT * FROM facts WHERE company_ticker = ? AND run_id = ?",
      args: [normalized, targetRunId],
    });
    const facts: Fact[] = factRowsRes.rows.map(mapFactRow);

    // Load Calculations filtered by run_id
    const calcRowsRes = await this.client.execute({
      sql: "SELECT * FROM calculations WHERE company_ticker = ? AND run_id = ?",
      args: [normalized, targetRunId],
    });
    const calculations: Calculation[] = calcRowsRes.rows.map(mapCalculationRow);

    // Load Claim Checks filtered by run_id
    const claimRowsRes = await this.client.execute({
      sql: "SELECT * FROM claim_checks WHERE company_ticker = ? AND run_id = ?",
      args: [normalized, targetRunId],
    });
    const claimChecks: ClaimCheck[] = claimRowsRes.rows.map(mapClaimCheckRow);

    // Load Findings filtered by run_id
    const findingRowsRes = await this.client.execute({
      sql: "SELECT * FROM findings WHERE company_ticker = ? AND run_id = ?",
      args: [normalized, targetRunId],
    });
    const findings: Finding[] = findingRowsRes.rows.map(mapFindingRow);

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
      const res = await this.client.execute({
        sql: "SELECT * FROM debates WHERE company_ticker = ? AND run_id = ? ORDER BY investigated_at DESC LIMIT 1",
        args: [ticker.toUpperCase(), runId],
      });
      row = res.rows[0];
    }
    if (!row) {
      const res = await this.client.execute({
        sql: "SELECT * FROM debates WHERE company_ticker = ? AND run_id IN (SELECT run_id FROM investigation_runs WHERE is_current=1) LIMIT 1",
        args: [ticker.toUpperCase()],
      });
      row = res.rows[0];
    }

    return row ? mapDebateRow(row) : null;
  }

  async getDebateHistory(ticker: string): Promise<Debate[]> {
    const res = await this.client.execute({
      sql: "SELECT * FROM debates WHERE company_ticker = ? ORDER BY investigated_at DESC",
      args: [ticker.toUpperCase()],
    });

    return res.rows.map(mapDebateRow);
  }

  async getInvestigationRuns(ticker: string): Promise<InvestigationRun[]> {
    const res = await this.client.execute({
      sql: "SELECT * FROM investigation_runs WHERE company_ticker = ? ORDER BY run_timestamp DESC, rowid DESC",
      args: [ticker.toUpperCase()],
    });

    return res.rows.map(mapInvestigationRunRow);
  }

  async seedCuratedData(): Promise<void> {
    const { runFullPipeline } = await import("../../application/investigation-service.js");
    for (const ticker of ["NVDA","AAPL"]) {
      if (await this.getCompany(ticker)) continue;
      await this.saveInvestigation(await runFullPipeline(ticker),{isSeed:true,runId:"filing-v4-"+ticker,expectedCurrent:null,publish:true});
    }
  }

  async readPublicDebateCache(cacheKey: string): Promise<string | null> {
    const res = await this.client.execute({
      sql: "SELECT response_json FROM ai_debate_cache WHERE cache_key = ?",
      args: [cacheKey],
    });
    const val = res.rows[0]?.response_json;
    return typeof val === "string" ? val : null;
  }

  async readLatestPublicDebateCacheForRun(company: string, runId: string): Promise<string | null> {
    const res = await this.client.execute({
      sql: "SELECT response_json FROM ai_debate_cache WHERE company_ticker = ? AND run_id = ? AND CASE WHEN json_valid(fingerprint_json) THEN json_extract(fingerprint_json, '$.routeMode') END = 'public_free' ORDER BY updated_at DESC LIMIT 1",
      args: [company.toUpperCase(), runId],
    });
    const val = res.rows[0]?.response_json;
    return typeof val === "string" ? val : null;
  }

  async readRecentPublicDebateCacheEntriesForRun(
    company: string,
    runId: string,
    limit = 10,
  ): Promise<CachedDebateEntry[]> {
    const safeLimit = Math.max(1, Math.min(25, Math.floor(limit)));
    const res = await this.client.execute({
      sql: "SELECT cache_key, fingerprint_json, response_json FROM ai_debate_cache WHERE company_ticker = ? AND run_id = ? AND CASE WHEN json_valid(fingerprint_json) THEN json_extract(fingerprint_json, '$.routeMode') END = 'public_free' ORDER BY updated_at DESC LIMIT ?",
      args: [company.toUpperCase(), runId, safeLimit],
    });
    return res.rows
      .filter(
        (r) =>
          typeof r.cache_key === "string" &&
          typeof r.fingerprint_json === "string" &&
          typeof r.response_json === "string",
      )
      .map((r) => ({
        cacheKey: String(r.cache_key),
        fingerprintJson: String(r.fingerprint_json),
        responseJson: String(r.response_json),
      }));
  }

  async getPublicAIState(cacheKey: string, nowMs = Date.now()): Promise<PublicAIStateSnapshot> {
    const day = utcDayKey(nowMs);
    const [cacheRes, leaseRes, dailyRes, activeRes] = await Promise.all([
      this.client.execute({
        sql: "SELECT cache_key, fingerprint_json, response_json FROM ai_debate_cache WHERE cache_key = ?",
        args: [cacheKey],
      }),
      this.client.execute({ sql: "SELECT state, expires_at FROM ai_debate_leases WHERE cache_key = ?", args: [cacheKey] }),
      this.client.execute({
        sql: "SELECT COUNT(*) AS cnt FROM ai_budget_ledger WHERE scope_type = 'global_run' AND scope_key = 'public' AND window_day = ?",
        args: [day],
      }),
      this.client.execute({
        sql: "SELECT COUNT(*) AS cnt FROM ai_debate_leases WHERE state = 'running' AND expires_at > ?",
        args: [nowMs],
      }),
    ]);
    const cacheRow = cacheRes.rows[0];
    const cachedVal = cacheRow?.response_json;
    const leaseRow = leaseRes.rows[0];
    return {
      cachedResponseJson: typeof cachedVal === "string" ? cachedVal : null,
      cachedFingerprintJson: typeof cacheRow?.fingerprint_json === "string" ? cacheRow.fingerprint_json : null,
      cachedCacheKey: typeof cacheRow?.cache_key === "string" ? cacheRow.cache_key : null,
      activeLeaseRetryAfterMs:
        leaseRow && String(leaseRow.state) === "running" && Number(leaseRow.expires_at) > nowMs
          ? Math.max(1_000, Number(leaseRow.expires_at) - nowMs)
          : null,
      globalDailyUsed: Number(dailyRes.rows[0]?.cnt ?? 0),
      globalActiveLeases: Number(activeRes.rows[0]?.cnt ?? 0),
    };
  }

  private async withWriteTx<T>(fn: (tx: Awaited<ReturnType<Client["transaction"]>>) => Promise<{ result: T; commit: boolean }>): Promise<T> {
    const run = async (): Promise<T> => {
      const maxAttempts = 12;
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        let tx: Awaited<ReturnType<Client["transaction"]>> | undefined;
        try {
          tx = await this.client.transaction("write");
          const { result, commit } = await fn(tx);
          if (commit) await tx.commit();
          else await tx.rollback();
          return result;
        } catch (error) {
          if (tx) await tx.rollback().catch(() => {});
          const msg = error instanceof Error ? error.message : String(error);
          const code = (error as { code?: string })?.code ?? "";
          const isBusy = code === "SQLITE_BUSY" || /database is locked|SQLITE_BUSY/i.test(msg);
          if (!isBusy || attempt === maxAttempts - 1) throw error;
          await new Promise((r) => setTimeout(r, 10 + Math.floor(Math.random() * 25) * (attempt + 1)));
        } finally {
          tx?.close();
        }
      }
      throw new Error("Write transaction exhausted retries.");
    };
    return this.localLockKey ? withLocalFileLock(this.localLockKey, run) : run();
  }

  async acquirePublicDebateAdmission(req: AdmissionRequest): Promise<AdmissionResult> {
    const day = utcDayKey(req.nowMs);
    const minuteAgo = req.nowMs - 60_000;
    return this.withWriteTx<AdmissionResult>(async (tx) => {
      // 1. Concurrent cache hits never consume model quota.
      const cachedRes = await tx.execute({
        sql: "SELECT cache_key, fingerprint_json, response_json FROM ai_debate_cache WHERE cache_key = ?",
        args: [req.cacheKey],
      });
      const cachedRow = cachedRes.rows[0];
      const cachedJson = cachedRow?.response_json;
      if (typeof cachedJson === "string") {
        return {
          commit: false,
          result: {
            kind: "cache_hit",
            responseJson: cachedJson,
            cacheKey: typeof cachedRow?.cache_key === "string" ? cachedRow.cache_key : req.cacheKey,
            fingerprintJson: typeof cachedRow?.fingerprint_json === "string" ? cachedRow.fingerprint_json : "",
          },
        };
      }

      // 2. Active lease check (prevents duplicate dispatch across instances).
      const leaseRes = await tx.execute({
        sql: "SELECT generation, state, expires_at FROM ai_debate_leases WHERE cache_key = ?",
        args: [req.cacheKey],
      });
      const lease = leaseRes.rows[0];
      if (lease && String(lease.state) === "running" && Number(lease.expires_at) > req.nowMs) {
        return { commit: false, result: { kind: "already_running", retryAfterMs: Math.max(1_000, Number(lease.expires_at) - req.nowMs) } };
      }

      // 3. Global concurrency cap across active unexpired leases.
      const activeRes = await tx.execute({
        sql: "SELECT COUNT(*) AS cnt FROM ai_debate_leases WHERE state = 'running' AND expires_at > ?",
        args: [req.nowMs],
      });
      if (Number(activeRes.rows[0]?.cnt ?? 0) >= req.globalConcurrencyCap) {
        return { commit: false, result: { kind: "busy", retryAfterMs: 5_000 } };
      }

      // 4. Non-bypassable global daily run cap (independent of client/IP).
      const globalDailyRes = await tx.execute({
        sql: "SELECT COUNT(*) AS cnt FROM ai_budget_ledger WHERE scope_type = 'global_run' AND scope_key = 'public' AND window_day = ?",
        args: [day],
      });
      if (Number(globalDailyRes.rows[0]?.cnt ?? 0) >= req.globalDailyCap) {
        return { commit: false, result: { kind: "daily_budget_exhausted", retryAfterMs: msUntilNextUtcDay(req.nowMs) } };
      }

      // 5. Optional best-effort per-client cap when a trustworthy identifier exists.
      if (req.clientKey && req.clientDailyCap && req.clientDailyCap > 0) {
        const clientRes = await tx.execute({
          sql: "SELECT COUNT(*) AS cnt FROM ai_budget_ledger WHERE scope_type = 'client_run' AND scope_key = ? AND window_day = ?",
          args: [req.clientKey, day],
        });
        if (Number(clientRes.rows[0]?.cnt ?? 0) >= req.clientDailyCap) {
          return { commit: false, result: { kind: "client_budget_exhausted", retryAfterMs: msUntilNextUtcDay(req.nowMs) } };
        }
      }

      // 6. Per-model and provider-wide daily & rolling-minute request/token caps (accounts for shared models/providers across stages).
      const pending = new Map<string, { reqs: number; tokens: number }>();
      const checkBucket = async (
        key: string,
        dailyReqCap: number,
        minuteReqCap: number,
        dailyTokCap: number | null,
        minuteTokCap: number,
        estimatedTokens: number,
      ): Promise<AdmissionResult | null> => {
        const acc = pending.get(key) ?? { reqs: 0, tokens: 0 };
        acc.reqs += 1;
        acc.tokens += estimatedTokens;
        pending.set(key, acc);

        const dayRes = await tx.execute({
          sql: "SELECT COUNT(*) AS cnt, COALESCE(SUM(tokens), 0) AS tok FROM ai_budget_ledger WHERE scope_type = 'model_req' AND scope_key = ? AND window_day = ?",
          args: [key, day],
        });
        if (Number(dayRes.rows[0]?.cnt ?? 0) + acc.reqs > dailyReqCap) {
          return {
            kind: "model_budget_exhausted",
            modelKey: key,
            retryAfterMs: msUntilNextUtcDay(req.nowMs),
          };
        }
        if (dailyTokCap !== null && Number(dayRes.rows[0]?.tok ?? 0) + acc.tokens > dailyTokCap) {
          return {
            kind: "model_budget_exhausted",
            modelKey: key,
            retryAfterMs: msUntilNextUtcDay(req.nowMs),
          };
        }

        const minRes = await tx.execute({
          sql: "SELECT COUNT(*) AS cnt, COALESCE(SUM(tokens), 0) AS tok FROM ai_budget_ledger WHERE scope_type = 'model_req' AND scope_key = ? AND created_at > ?",
          args: [key, minuteAgo],
        });
        if (
          Number(minRes.rows[0]?.cnt ?? 0) + acc.reqs > minuteReqCap ||
          Number(minRes.rows[0]?.tok ?? 0) + acc.tokens > minuteTokCap
        ) {
          const oldestRes = await tx.execute({
            sql: "SELECT MIN(created_at) AS min_at FROM ai_budget_ledger WHERE scope_type = 'model_req' AND scope_key = ? AND created_at > ?",
            args: [key, minuteAgo],
          });
          const minAt = oldestRes.rows[0]?.min_at;
          const waitMs = minAt !== null && minAt !== undefined ? Math.max(1_000, Number(minAt) + 60_000 - req.nowMs) : 60_000;
          return { kind: "model_budget_exhausted", modelKey: key, retryAfterMs: waitMs };
        }
        return null;
      };

      for (const stage of req.stages) {
        const modelDenied = await checkBucket(
          stage.modelKey,
          stage.dailyRequestCap,
          stage.minuteRequestCap,
          stage.dailyTokenCap,
          stage.minuteTokenCap,
          stage.estimatedTokens,
        );
        if (modelDenied) return { commit: false, result: modelDenied };

        if (
          stage.providerKey &&
          stage.providerDailyRequestCap !== undefined &&
          stage.providerMinuteRequestCap !== undefined &&
          stage.providerMinuteTokenCap !== undefined
        ) {
          const provDenied = await checkBucket(
            stage.providerKey,
            stage.providerDailyRequestCap,
            stage.providerMinuteRequestCap,
            stage.providerDailyTokenCap ?? null,
            stage.providerMinuteTokenCap,
            stage.estimatedTokens,
          );
          if (provDenied) return { commit: false, result: provDenied };
        }
      }

      // 7. All checks passed: acquire fenced lease and insert non-refundable ledger reservations atomically.
      const generation = Number(lease?.generation ?? 0) + 1;
      const leaseToken = randomUUID();
      const expiresAt = req.nowMs + req.leaseMs;

      await tx.execute({
        sql: `INSERT INTO ai_debate_leases (cache_key, lease_token, generation, state, expires_at, started_at, updated_at, failure_code, retry_after_ms)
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
        args: [req.cacheKey, leaseToken, generation, expiresAt, req.nowMs, req.nowMs],
      });

      const insertSql = `INSERT INTO ai_budget_ledger (entry_id, scope_type, scope_key, window_day, created_at, tokens, cache_key, generation, state)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'reserved')`;
      await tx.execute({
        sql: insertSql,
        args: [randomUUID(), "global_run", "public", day, req.nowMs, 0, req.cacheKey, generation],
      });
      if (req.clientKey && req.clientDailyCap && req.clientDailyCap > 0) {
        await tx.execute({
          sql: insertSql,
          args: [randomUUID(), "client_run", req.clientKey, day, req.nowMs, 0, req.cacheKey, generation],
        });
      }
      for (const stage of req.stages) {
        await tx.execute({
          sql: insertSql,
          args: [randomUUID(), "model_req", stage.modelKey, day, req.nowMs, stage.estimatedTokens, req.cacheKey, generation],
        });
        if (stage.providerKey) {
          await tx.execute({
            sql: insertSql,
            args: [randomUUID(), "model_req", stage.providerKey, day, req.nowMs, stage.estimatedTokens, req.cacheKey, generation],
          });
        }
      }

      return { commit: true, result: { kind: "admitted", leaseToken, generation, expiresAt } };
    });
  }

  async completePublicDebateLease(
    req: LeaseCompletionRequest,
  ): Promise<{ committed: boolean; reason?: "fenced" | "expired" }> {
    return this.withWriteTx<{ committed: boolean; reason?: "fenced" | "expired" }>(async (tx) => {
      const res = await tx.execute({
        sql: "SELECT lease_token, generation, state, expires_at FROM ai_debate_leases WHERE cache_key = ?",
        args: [req.cacheKey],
      });
      const lease = res.rows[0];
      if (
        !lease ||
        String(lease.state) !== "running" ||
        String(lease.lease_token) !== req.leaseToken ||
        Number(lease.generation) !== req.generation
      ) {
        return { commit: false, result: { committed: false, reason: "fenced" as const } };
      }
      if (Number(lease.expires_at) <= req.nowMs) {
        return { commit: false, result: { committed: false, reason: "expired" as const } };
      }

      await tx.execute({
        sql: `INSERT INTO ai_debate_cache (cache_key, company_ticker, run_id, fingerprint_json, response_json, created_at, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(cache_key) DO UPDATE SET
                response_json = excluded.response_json,
                fingerprint_json = excluded.fingerprint_json,
                updated_at = excluded.updated_at`,
        args: [
          req.cacheKey,
          req.company.toUpperCase(),
          req.runId,
          req.fingerprintJson,
          req.responseJson,
          req.nowMs,
          req.nowMs,
        ],
      });

      await tx.execute({
        sql: "UPDATE ai_debate_leases SET state = 'completed', updated_at = ?, failure_code = NULL, retry_after_ms = NULL WHERE cache_key = ? AND generation = ? AND lease_token = ?",
        args: [req.nowMs, req.cacheKey, req.generation, req.leaseToken],
      });

      await tx.execute({
        sql: "UPDATE ai_budget_ledger SET state = 'settled' WHERE cache_key = ? AND generation = ?",
        args: [req.cacheKey, req.generation],
      });

      if (req.stageActualTokens?.length) {
        const modelRowsRes = await tx.execute({
          sql: "SELECT entry_id, scope_key, tokens FROM ai_budget_ledger WHERE cache_key = ? AND generation = ? AND scope_type = 'model_req' ORDER BY rowid ASC",
          args: [req.cacheKey, req.generation],
        });
        const usedIds = new Set<string>();
        for (const s of req.stageActualTokens) {
          // Consume the matching row even when this reserved slot went unused.
          const actual = Number.isSafeInteger(s.actualTokens) ? s.actualTokens! : 0;
          const match = modelRowsRes.rows.find(
            (r) => String(r.scope_key) === s.modelKey && !usedIds.has(String(r.entry_id)),
          );
          if (match) {
            const id = String(match.entry_id);
            usedIds.add(id);
            if (actual > Number(match.tokens)) {
              await tx.execute({
                sql: "UPDATE ai_budget_ledger SET tokens = ? WHERE entry_id = ?",
                args: [actual, id],
              });
            }
          }
          if (s.providerKey) {
            const provMatch = modelRowsRes.rows.find(
              (r) => String(r.scope_key) === s.providerKey && !usedIds.has(String(r.entry_id)),
            );
            if (provMatch) {
              const id = String(provMatch.entry_id);
              usedIds.add(id);
              if (actual > Number(provMatch.tokens)) {
                await tx.execute({
                  sql: "UPDATE ai_budget_ledger SET tokens = ? WHERE entry_id = ?",
                  args: [actual, id],
                });
              }
            }
          }
        }
      }

      return { commit: true, result: { committed: true } };
    });
  }

  async failPublicDebateLease(req: LeaseFailureRequest): Promise<{ updated: boolean }> {
    return this.withWriteTx<{ updated: boolean }>(async (tx) => {
      const res = await tx.execute({
        sql: "UPDATE ai_debate_leases SET state = 'failed', updated_at = ?, failure_code = ?, retry_after_ms = ? WHERE cache_key = ? AND generation = ? AND lease_token = ? AND state = 'running'",
        args: [
          req.nowMs,
          req.failureCode.slice(0, 64),
          req.retryAfterMs ?? null,
          req.cacheKey,
          req.generation,
          req.leaseToken,
        ],
      });
      if (!res.rowsAffected) {
        return { commit: false, result: { updated: false } };
      }
      // No refund after dispatch: ledger rows remain counted against daily/minute limits.
      await tx.execute({
        sql: "UPDATE ai_budget_ledger SET state = 'failed_consumed' WHERE cache_key = ? AND generation = ?",
        args: [req.cacheKey, req.generation],
      });
      return { commit: true, result: { updated: true } };
    });
  }

  async close(): Promise<void> {
    this.client.close();
  }
}
