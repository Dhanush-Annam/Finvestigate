import { CURRENT_SQL, PUBLISHED_SQL, VERSIONS_SQL, migrations, versionList, preparePublication, freshEnough } from "./publication.js";
import type { SaveOptions } from "./repository-interface.js";
import {quarantineStatements} from "./fixture-quarantine.js";
import { createClient, type Client } from "@libsql/client";
import { resolve } from "node:path";
import { randomUUID } from "node:crypto";
import type { InvestigationRepository } from "./repository-interface.js";
import type { Investigation, CompanyRow, VerificationLog, InvestigationRun } from "../../types/index.js";
import type { Fact, Calculation, ClaimCheck, Finding, Debate, Period } from "../../../shared/types/index.js";
import { FactSchema, CalculationSchema, ClaimCheckSchema, FindingSchema, DebateSchema } from "../../../shared/types/index.js";
import { VerificationLogSchema, InvestigationRunSchema } from "../../types/index.js";

export interface TursoConfig {
  url: string;
  authToken?: string;
}

export class TursoAdapter implements InvestigationRepository {
  private client: Client;

  constructor(config?: TursoConfig) {
    const url = config?.url || process.env.TURSO_DATABASE_URL || "file:data/finvestigate.db";
    const authToken = config?.authToken || process.env.TURSO_AUTH_TOKEN;
    this.client = createClient({ url, authToken });
  }

  /**
   * Internal accessor for integration and forensic testing
   */
  getClient(): Client {
    return this.client;
  }

  async init(): Promise<void> {
    // Enable foreign keys
    try {
      await this.client.execute("PRAGMA foreign_keys = ON;");
    } catch {
      // Ignored if remote environment handles PRAGMAs differently
    }

    const factTableInfo = await this.client.execute("PRAGMA table_info(facts)");
    const hasFactRunId = factTableInfo.rows.some((col: any) => col.name === "run_id");
    if (factTableInfo.rows.length > 0 && !hasFactRunId) {
      throw new Error("Legacy database requires a backed-up migration before opening.");
    }

    const debateInfo = await this.client.execute("PRAGMA table_info(debates)");
    const hasDebateId = debateInfo.rows.some((col: any) => col.name === "debate_id");
    if (debateInfo.rows.length > 0 && !hasDebateId) {
      throw new Error("Legacy database requires a backed-up migration before opening.");
    }

    // DDL: Create tables and indexes preserving exact relational schema
    await this.client.executeMultiple(`
      CREATE TABLE IF NOT EXISTS companies (
        ticker            TEXT PRIMARY KEY,
        cik               TEXT NOT NULL,
        display_name      TEXT NOT NULL,
        is_live_mode      INTEGER NOT NULL DEFAULT 0,
        last_fetched_at   TEXT,
        created_at        TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at        TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS investigation_runs (
        run_id            TEXT PRIMARY KEY,
        company_ticker    TEXT NOT NULL REFERENCES companies(ticker) ON DELETE CASCADE,
        run_timestamp     TEXT NOT NULL,
        is_live_mode      INTEGER NOT NULL DEFAULT 0,
        is_current        INTEGER NOT NULL DEFAULT 1,
        run_type          TEXT NOT NULL DEFAULT 'live'
      );
      CREATE INDEX IF NOT EXISTS idx_runs_company ON investigation_runs(company_ticker, is_current);

      CREATE TABLE IF NOT EXISTS facts (
        fact_id           TEXT NOT NULL,
        run_id            TEXT NOT NULL REFERENCES investigation_runs(run_id) ON DELETE CASCADE,
        company_ticker    TEXT NOT NULL REFERENCES companies(ticker) ON DELETE CASCADE,
        metric            TEXT NOT NULL,
        period_label      TEXT NOT NULL,
        period_end_date   TEXT,
        period_kind       TEXT NOT NULL,
        value             REAL,
        unit              TEXT,
        source            TEXT NOT NULL,
        source_url        TEXT,
        statement         TEXT,
        line_item         TEXT,
        accounting_def    TEXT,
        accession_number  TEXT,
        filing_date       TEXT,
        source_page       TEXT,
        reported_value    REAL,
        normalized_value  REAL,
        currency          TEXT,
        type              TEXT NOT NULL DEFAULT 'FACT',
        availability      TEXT NOT NULL DEFAULT 'available',
        PRIMARY KEY (run_id, fact_id)
      );
      CREATE INDEX IF NOT EXISTS idx_facts_company_metric ON facts(company_ticker, metric);
      CREATE INDEX IF NOT EXISTS idx_facts_run ON facts(run_id);

      CREATE TABLE IF NOT EXISTS calculations (
        calc_id           TEXT NOT NULL,
        run_id            TEXT NOT NULL REFERENCES investigation_runs(run_id) ON DELETE CASCADE,
        company_ticker    TEXT NOT NULL REFERENCES companies(ticker) ON DELETE CASCADE,
        metric            TEXT NOT NULL,
        period_label      TEXT NOT NULL,
        period_end_date   TEXT,
        period_kind       TEXT NOT NULL,
        formula           TEXT NOT NULL,
        input_fact_ids    TEXT NOT NULL,
        value             REAL,
        sign_flip_label   TEXT,
        unit              TEXT,
        type              TEXT NOT NULL DEFAULT 'CALCULATION',
        PRIMARY KEY (run_id, calc_id)
      );
      CREATE INDEX IF NOT EXISTS idx_calc_company_metric ON calculations(company_ticker, metric);
      CREATE INDEX IF NOT EXISTS idx_calc_run ON calculations(run_id);

      CREATE TABLE IF NOT EXISTS claim_checks (
        claim_id            TEXT NOT NULL,
        run_id              TEXT NOT NULL REFERENCES investigation_runs(run_id) ON DELETE CASCADE,
        company_ticker      TEXT NOT NULL REFERENCES companies(ticker) ON DELETE CASCADE,
        quote               TEXT NOT NULL,
        source              TEXT NOT NULL,
        source_url          TEXT,
        date                TEXT,
        topic               TEXT,
        guidance_vs_actual  TEXT NOT NULL,
        assessment          TEXT NOT NULL,
        type                TEXT NOT NULL DEFAULT 'CLAIM_CHECK',
        PRIMARY KEY (run_id, claim_id)
      );
      CREATE INDEX IF NOT EXISTS idx_claims_run ON claim_checks(run_id);

      CREATE TABLE IF NOT EXISTS findings (
        finding_id            TEXT NOT NULL,
        run_id                TEXT NOT NULL REFERENCES investigation_runs(run_id) ON DELETE CASCADE,
        company_ticker        TEXT NOT NULL REFERENCES companies(ticker) ON DELETE CASCADE,
        claim                 TEXT NOT NULL,
        evidence              TEXT NOT NULL,
        observation_id        TEXT,
        calculation_refs       TEXT NOT NULL,
        evidence_strength     TEXT NOT NULL,
        severity              TEXT NOT NULL,
        status                 TEXT NOT NULL,
        category               TEXT NOT NULL,
        contradictory_evidence TEXT,
        type                   TEXT NOT NULL DEFAULT 'FINDING',
        PRIMARY KEY (run_id, finding_id)
      );
      CREATE INDEX IF NOT EXISTS idx_findings_company ON findings(company_ticker);
      CREATE INDEX IF NOT EXISTS idx_findings_run ON findings(run_id);

      CREATE TABLE IF NOT EXISTS debates (
        debate_id         TEXT NOT NULL,
        run_id            TEXT NOT NULL REFERENCES investigation_runs(run_id) ON DELETE CASCADE,
        company_ticker    TEXT NOT NULL REFERENCES companies(ticker) ON DELETE CASCADE,
        investigated_at   TEXT NOT NULL DEFAULT (datetime('now')),
        bull_case         TEXT NOT NULL,
        bear_case         TEXT NOT NULL,
        judge_verdict     TEXT NOT NULL,
        mode              TEXT,
        PRIMARY KEY (run_id, debate_id)
      );
      CREATE INDEX IF NOT EXISTS idx_debates_company ON debates(company_ticker);
      CREATE INDEX IF NOT EXISTS idx_debates_run ON debates(run_id);

      CREATE TABLE IF NOT EXISTS verification_log (
        verification_id    TEXT NOT NULL,
        run_id             TEXT NOT NULL REFERENCES investigation_runs(run_id) ON DELETE CASCADE,
        company_ticker     TEXT NOT NULL,
        claim_text         TEXT NOT NULL,
        ref_id             TEXT,
        result             TEXT NOT NULL,
        detail             TEXT,
        source_type        TEXT NOT NULL DEFAULT 'production',
        surface            TEXT,
        verification_level TEXT,
        created_at         TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (run_id, verification_id)
      );
      CREATE INDEX IF NOT EXISTS idx_verification_log_company ON verification_log(company_ticker);
      CREATE INDEX IF NOT EXISTS idx_verification_log_source ON verification_log(source_type);
      CREATE INDEX IF NOT EXISTS idx_verification_log_run ON verification_log(run_id);
    `);

    // Ensure columns exist if tables were created previously
    try {
      const debateTableInfo = await this.client.execute("PRAGMA table_info(debates)");
      const hasMode = debateTableInfo.rows.some((col: any) => col.name === "mode");
      if (!hasMode) {
        await this.client.execute("ALTER TABLE debates ADD COLUMN mode TEXT");
      }
      const hasRunId = debateTableInfo.rows.some((col: any) => col.name === "run_id");
      if (!hasRunId) {
        await this.client.execute("ALTER TABLE debates ADD COLUMN run_id TEXT");
      }

      const tableInfo = await this.client.execute("PRAGMA table_info(verification_log)");
      const hasSourceType = tableInfo.rows.some((col: any) => col.name === "source_type");
      if (!hasSourceType) {
        await this.client.execute("ALTER TABLE verification_log ADD COLUMN source_type TEXT NOT NULL DEFAULT 'production'");
      }
      const hasSurface = tableInfo.rows.some((col: any) => col.name === "surface");
      if (!hasSurface) {
        await this.client.execute("ALTER TABLE verification_log ADD COLUMN surface TEXT");
      }
      const hasVerificationLevel = tableInfo.rows.some((col: any) => col.name === "verification_level");
      if (!hasVerificationLevel) {
        await this.client.execute("ALTER TABLE verification_log ADD COLUMN verification_level TEXT");
      }
      const hasRunIdVerif = tableInfo.rows.some((col: any) => col.name === "run_id");
      if (!hasRunIdVerif) {
        await this.client.execute("ALTER TABLE verification_log ADD COLUMN run_id TEXT");
      }
      await this.client.execute("CREATE INDEX IF NOT EXISTS idx_verification_log_source ON verification_log(source_type)");
      await this.client.execute("CREATE INDEX IF NOT EXISTS idx_verification_log_run ON verification_log(run_id)");
    } catch {
      // Column or index already exists
    }

    const columns = await this.client.execute("PRAGMA table_info(facts)");
    if (!columns.rows.some(c=>c.name==="provenance_json")) await this.client.execute("ALTER TABLE facts ADD COLUMN provenance_json TEXT");
    const runs = await this.client.execute("PRAGMA table_info(investigation_runs)");
    if (!runs.rows.some(c => c.name === "screening_json"))
      await this.client.execute("ALTER TABLE investigation_runs ADD COLUMN screening_json TEXT");
    await this.client.batch([...quarantineStatements, ...migrations],"write");
  }

  async getCompany(ticker: string): Promise<CompanyRow | null> {
    const res = await this.client.execute({
      sql: "SELECT * FROM companies WHERE ticker = ?",
      args: [ticker.toUpperCase()],
    });
    const row = res.rows[0];
    if (!row) return null;
    return {
      ticker: String(row.ticker),
      cik: String(row.cik),
      displayName: String(row.display_name),
      isLiveMode: Boolean(row.is_live_mode),
      lastFetchedAt: row.last_fetched_at ? String(row.last_fetched_at) : null,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  async getFact(factId: string, runId?: string): Promise<Fact | null> {
    let r: any;
    if (runId) {
      const res = await this.client.execute({
        sql: "SELECT * FROM facts WHERE fact_id = ? AND run_id = ?",
        args: [factId, runId],
      });
      r = res.rows[0];
    } else {
      const res = await this.client.execute({
        sql: `
          SELECT f.* FROM facts f
          JOIN investigation_runs r ON f.run_id = r.run_id
          WHERE f.fact_id = ? AND r.is_current = 1
          LIMIT 1
        `,
        args: [factId],
      });
      r = res.rows[0];

    }
    if (!r) return null;

    return FactSchema.parse({
      factId: String(r.fact_id),
      runId: String(r.run_id),
      company: String(r.company_ticker),
      metric: String(r.metric),
      period: {
        label: String(r.period_label),
        endDate: r.period_end_date ? String(r.period_end_date) : undefined,
        kind: String(r.period_kind) as any,
      },
      value: r.value !== null && r.value !== undefined ? Number(r.value) : null,
      unit: r.unit ? String(r.unit) : null,
      source: String(r.source),
      sourceUrl: r.source_url ? String(r.source_url) : undefined,
      type: r.type,
      availability: r.availability,
      statement: r.statement ? String(r.statement) : undefined,
      lineItem: r.line_item ? String(r.line_item) : undefined,
      accountingDefinition: r.accounting_def ? String(r.accounting_def) : undefined,
      accessionNumber: r.accession_number ? String(r.accession_number) : undefined,
      filingDate: r.filing_date ? String(r.filing_date) : undefined,
      provenance: r.provenance_json ? JSON.parse(String(r.provenance_json)) : undefined,
      sourcePage: r.source_page ? String(r.source_page) : undefined,
      reportedValue: r.reported_value !== null && r.reported_value !== undefined ? Number(r.reported_value) : (r.value !== null && r.value !== undefined ? Number(r.value) : null),
      normalizedValue: r.normalized_value !== null && r.normalized_value !== undefined ? Number(r.normalized_value) : (r.value !== null && r.value !== undefined ? Number(r.value) : null),
    });
  }

  async getCalculation(calcId: string, runId?: string): Promise<Calculation | null> {
    let r: any;
    if (runId) {
      const res = await this.client.execute({
        sql: "SELECT * FROM calculations WHERE calc_id = ? AND run_id = ?",
        args: [calcId, runId],
      });
      r = res.rows[0];
    } else {
      const res = await this.client.execute({
        sql: `
          SELECT c.* FROM calculations c
          JOIN investigation_runs r ON c.run_id = r.run_id
          WHERE c.calc_id = ? AND r.is_current = 1
          LIMIT 1
        `,
        args: [calcId],
      });
      r = res.rows[0];

    }
    if (!r) return null;

    return CalculationSchema.parse({
      calcId: String(r.calc_id),
      runId: String(r.run_id),
      company: String(r.company_ticker),
      metric: String(r.metric),
      period: {
        label: String(r.period_label),
        endDate: r.period_end_date ? String(r.period_end_date) : undefined,
        kind: String(r.period_kind) as any,
      },
      formula: String(r.formula),
      inputFactIds: JSON.parse(String(r.input_fact_ids)),
      value: r.value !== null && r.value !== undefined ? Number(r.value) : null,
      unit: r.unit ? String(r.unit) : null,
      type: r.type,
    });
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
    let sql = "SELECT * FROM verification_log";
    const conditions: string[] = ["NOT EXISTS (SELECT 1 FROM demo_verification_backup b WHERE b.verification_id=verification_log.verification_id AND b.run_id=verification_log.run_id AND b.company_ticker=verification_log.company_ticker)"];
    const params: any[] = [];

    if (ticker) {
      conditions.push("company_ticker = ?");
      params.push(ticker.toUpperCase());
    }
    if (sourceType) {
      conditions.push("source_type = ?");
      params.push(sourceType);
    }
    if (runId) {
      conditions.push("run_id = ?");
      params.push(runId);
    }

    if (conditions.length > 0) {
      sql += ` WHERE ${conditions.join(" AND ")}`;
    }
    sql += " ORDER BY created_at DESC";

    const res = await this.client.execute({ sql, args: params });
    return res.rows.map((r: any) =>
      VerificationLogSchema.parse({
        id: String(r.verification_id),
        companyTicker: String(r.company_ticker),
        claimText: String(r.claim_text),
        refId: r.ref_id ? String(r.ref_id) : null,
        result: String(r.result),
        detail: r.detail ? String(r.detail) : null,
        sourceType: (r.source_type as "production" | "adversarial") || "production",
        surface: r.surface ? String(r.surface) : null,
        verificationLevel: r.verification_level ? String(r.verification_level) : null,
        runId: r.run_id ? String(r.run_id) : null,
        createdAt: String(r.created_at),
      })
    );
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
    const facts: Fact[] = factRowsRes.rows.map((r: any) =>
      FactSchema.parse({
        factId: String(r.fact_id),
        runId: String(r.run_id),
        company: String(r.company_ticker),
        metric: String(r.metric),
        period: {
          label: String(r.period_label),
          endDate: r.period_end_date ? String(r.period_end_date) : undefined,
          kind: String(r.period_kind) as any,
        },
        value: r.value !== null && r.value !== undefined ? Number(r.value) : null,
        unit: r.unit ? String(r.unit) : null,
        source: String(r.source),
        sourceUrl: r.source_url ? String(r.source_url) : undefined,
        type: r.type,
        availability: r.availability,
        statement: r.statement ? String(r.statement) : undefined,
        lineItem: r.line_item ? String(r.line_item) : undefined,
        accountingDefinition: r.accounting_def ? String(r.accounting_def) : undefined,
        accessionNumber: r.accession_number ? String(r.accession_number) : undefined,
        filingDate: r.filing_date ? String(r.filing_date) : undefined,
        provenance: r.provenance_json ? JSON.parse(String(r.provenance_json)) : undefined,
        sourcePage: r.source_page ? String(r.source_page) : undefined,
        reportedValue: r.reported_value !== null && r.reported_value !== undefined ? Number(r.reported_value) : (r.value !== null && r.value !== undefined ? Number(r.value) : null),
        normalizedValue: r.normalized_value !== null && r.normalized_value !== undefined ? Number(r.normalized_value) : (r.value !== null && r.value !== undefined ? Number(r.value) : null),
      })
    );

    // Load Calculations filtered by run_id
    const calcRowsRes = await this.client.execute({
      sql: "SELECT * FROM calculations WHERE company_ticker = ? AND run_id = ?",
      args: [normalized, targetRunId],
    });
    const calculations: Calculation[] = calcRowsRes.rows.map((r: any) =>
      CalculationSchema.parse({
        calcId: String(r.calc_id),
        runId: String(r.run_id),
        company: String(r.company_ticker),
        metric: String(r.metric),
        period: {
          label: String(r.period_label),
          endDate: r.period_end_date ? String(r.period_end_date) : undefined,
          kind: String(r.period_kind) as any,
        },
        formula: String(r.formula),
        inputFactIds: JSON.parse(String(r.input_fact_ids)),
        value: r.value !== null && r.value !== undefined ? Number(r.value) : null,
        unit: r.unit ? String(r.unit) : null,
        type: r.type,
      })
    );

    // Load Claim Checks filtered by run_id
    const claimRowsRes = await this.client.execute({
      sql: "SELECT * FROM claim_checks WHERE company_ticker = ? AND run_id = ?",
      args: [normalized, targetRunId],
    });
    const claimChecks: ClaimCheck[] = claimRowsRes.rows.map((r: any) =>
      ClaimCheckSchema.parse({
        claimId: String(r.claim_id),
        runId: String(r.run_id),
        company: String(r.company_ticker),
        quote: String(r.quote),
        source: String(r.source),
        sourceUrl: r.source_url ? String(r.source_url) : undefined,
        date: r.date ? String(r.date) : undefined,
        topic: r.topic ? String(r.topic) : undefined,
        guidanceVsActual: JSON.parse(String(r.guidance_vs_actual)),
        assessment: r.assessment ? String(r.assessment) : "",
        type: r.type,
      })
    );

    // Load Findings filtered by run_id
    const findingRowsRes = await this.client.execute({
      sql: "SELECT * FROM findings WHERE company_ticker = ? AND run_id = ?",
      args: [normalized, targetRunId],
    });
    const findings: Finding[] = findingRowsRes.rows.map((r: any) =>
      FindingSchema.parse({
        findingId: String(r.finding_id),
        runId: String(r.run_id),
        company: String(r.company_ticker),
        claim: String(r.claim),
        evidence: JSON.parse(String(r.evidence)),
        observationId: r.observation_id ? String(r.observation_id) : undefined,
        calculationRefs: JSON.parse(String(r.calculation_refs)),
        evidenceStrength: r.evidence_strength,
        severity: r.severity,
        status: r.status,
        category: r.category,
        contradictoryEvidence: r.contradictory_evidence ? String(r.contradictory_evidence) : undefined,
        type: r.type,
      })
    );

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
    let row: any;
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

    if (!row) return null;

    return DebateSchema.parse({
      bullCase: JSON.parse(String(row.bull_case)),
      bearCase: JSON.parse(String(row.bear_case)),
      judgeVerdict: JSON.parse(String(row.judge_verdict)),
      mode: row.mode ? String(row.mode) : undefined,
      runId: row.run_id ? String(row.run_id) : undefined,
    });
  }

  async getDebateHistory(ticker: string): Promise<Debate[]> {
    const res = await this.client.execute({
      sql: "SELECT * FROM debates WHERE company_ticker = ? ORDER BY investigated_at DESC",
      args: [ticker.toUpperCase()],
    });

    return res.rows.map((row: any) =>
      DebateSchema.parse({
        bullCase: JSON.parse(String(row.bull_case)),
        bearCase: JSON.parse(String(row.bear_case)),
        judgeVerdict: JSON.parse(String(row.judge_verdict)),
        mode: row.mode ? String(row.mode) : undefined,
        runId: row.run_id ? String(row.run_id) : undefined,
      })
    );
  }

  async getInvestigationRuns(ticker: string): Promise<InvestigationRun[]> {
    const res = await this.client.execute({
      sql: "SELECT * FROM investigation_runs WHERE company_ticker = ? ORDER BY run_timestamp DESC, rowid DESC",
      args: [ticker.toUpperCase()],
    });

    return res.rows.map((r: any) =>
      InvestigationRunSchema.parse({
        runId: String(r.run_id),
        companyTicker: String(r.company_ticker),
        runTimestamp: String(r.run_timestamp),
        isLiveMode: Boolean(r.is_live_mode),
        isCurrent: Boolean(r.is_current),
        runType: String(r.run_type),
      })
    );
  }

  async seedCuratedData(): Promise<void> {
    const { runFullPipeline } = await import("../../application/investigation-service.js");
    for (const ticker of ["NVDA","AAPL"]) {
      if (await this.getCompany(ticker)) continue;
      await this.saveInvestigation(await runFullPipeline(ticker),{isSeed:true,runId:"filing-v4-"+ticker,expectedCurrent:null,publish:true});
    }
  }

  async close(): Promise<void> {
    this.client.close();
  }
}
