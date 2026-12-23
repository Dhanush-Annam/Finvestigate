import { CURRENT_SQL, PUBLISHED_SQL, VERSIONS_SQL, migrations, versionList, preparePublication, freshEnough } from "./publication.js";
import type { SaveOptions } from "./repository-interface.js";
import {quarantineStatements} from "./fixture-quarantine.js";
import Database from "better-sqlite3";
import { resolve } from "node:path";
import { randomUUID } from "node:crypto";
import type { InvestigationRepository } from "./repository-interface.js";
import type { Investigation } from "../../types/index.js";
import type { Fact, Calculation, ClaimCheck, Finding, Debate, Period } from "../../../shared/types/index.js";
import type { CompanyRow, VerificationLog, InvestigationRun } from "../../types/index.js";
import { FactSchema, CalculationSchema, ClaimCheckSchema, FindingSchema, DebateSchema } from "../../../shared/types/index.js";
import { VerificationLogSchema, InvestigationRunSchema } from "../../types/index.js";

export class SqliteAdapter implements InvestigationRepository {
  private db: Database.Database;

  constructor(dbPath?: string) {
    const finalPath = dbPath || resolve(process.cwd(), "data", "finvestigate.db");
    this.db = new Database(finalPath);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("foreign_keys = ON");
  }

  async init(): Promise<void> {
    const factTableInfo = this.db.prepare("PRAGMA table_info(facts)").all() as any[];
    const hasFactRunId = factTableInfo.some((col) => col.name === "run_id");
    if (factTableInfo.length > 0 && !hasFactRunId) {
      throw new Error("Legacy database requires a backed-up migration before opening.");
    }

    const debateInfo = this.db.prepare("PRAGMA table_info(debates)").all() as any[];
    const hasDebateId = debateInfo.some((col) => col.name === "debate_id");
    if (debateInfo.length > 0 && !hasDebateId) {
      throw new Error("Legacy database requires a backed-up migration before opening.");
    }

    this.db.exec(`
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
      CREATE INDEX IF NOT EXISTS idx_verification_log_company ON verification_log(company_ticker);
    `);

    // Ensure columns exist if tables were created previously
    try {
      const debateTableInfo = this.db.prepare("PRAGMA table_info(debates)").all() as any[];
      const hasMode = debateTableInfo.some((col) => col.name === "mode");
      if (!hasMode) {
        this.db.exec("ALTER TABLE debates ADD COLUMN mode TEXT");
      }
      const hasRunId = debateTableInfo.some((col) => col.name === "run_id");
      if (!hasRunId) {
        this.db.exec("ALTER TABLE debates ADD COLUMN run_id TEXT");
      }

      const tableInfo = this.db.prepare("PRAGMA table_info(verification_log)").all() as any[];
      const hasSourceType = tableInfo.some((col) => col.name === "source_type");
      if (!hasSourceType) {
        this.db.exec("ALTER TABLE verification_log ADD COLUMN source_type TEXT NOT NULL DEFAULT 'production'");
      }
      const hasSurface = tableInfo.some((col) => col.name === "surface");
      if (!hasSurface) {
        this.db.exec("ALTER TABLE verification_log ADD COLUMN surface TEXT");
      }
      const hasVerificationLevel = tableInfo.some((col) => col.name === "verification_level");
      if (!hasVerificationLevel) {
        this.db.exec("ALTER TABLE verification_log ADD COLUMN verification_level TEXT");
      }
      const hasRunIdVerif = tableInfo.some((col) => col.name === "run_id");
      if (!hasRunIdVerif) {
        this.db.exec("ALTER TABLE verification_log ADD COLUMN run_id TEXT");
      }
      this.db.exec("CREATE INDEX IF NOT EXISTS idx_verification_log_source ON verification_log(source_type)");
      this.db.exec("CREATE INDEX IF NOT EXISTS idx_verification_log_run ON verification_log(run_id)");
    } catch {
      // Column or index already exists
    }

    const columns = this.db.prepare("PRAGMA table_info(facts)").all() as {name:string}[];
    if (!columns.some(c=>c.name==="provenance_json")) this.db.exec("ALTER TABLE facts ADD COLUMN provenance_json TEXT");
    const runs = this.db.prepare("PRAGMA table_info(investigation_runs)").all() as {name:string}[];
    if (!runs.some(c => c.name === "screening_json"))
      this.db.exec("ALTER TABLE investigation_runs ADD COLUMN screening_json TEXT");
    this.db.transaction(()=>[...quarantineStatements, ...migrations].forEach(sql=>this.db.exec(sql)))();
  }

  async getCompany(ticker: string): Promise<CompanyRow | null> {
    const row = this.db.prepare("SELECT * FROM companies WHERE ticker = ?").get(ticker.toUpperCase()) as any;
    if (!row) return null;
    return {
      ticker: row.ticker,
      cik: row.cik,
      displayName: row.display_name,
      isLiveMode: Boolean(row.is_live_mode),
      lastFetchedAt: row.last_fetched_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  async getFact(factId: string, runId?: string): Promise<Fact | null> {
    let r: any;
    if (runId) {
      r = this.db.prepare("SELECT * FROM facts WHERE fact_id = ? AND run_id = ?").get(factId, runId);
    } else {
      r = this.db.prepare(`
        SELECT f.* FROM facts f
        JOIN investigation_runs r ON f.run_id = r.run_id
        WHERE f.fact_id = ? AND r.is_current = 1
        LIMIT 1
      `).get(factId);

    }
    if (!r) return null;
    return FactSchema.parse({
      factId: r.fact_id,
      runId: r.run_id,
      company: r.company_ticker,
      metric: r.metric,
      period: { label: r.period_label, endDate: r.period_end_date, kind: r.period_kind },
      value: r.value,
      unit: r.unit,
      source: r.source,
      sourceUrl: r.source_url,
      type: r.type,
      availability: r.availability,
      statement: r.statement || undefined,
      lineItem: r.line_item || undefined,
      accountingDefinition: r.accounting_def || undefined,
      accessionNumber: r.accession_number || undefined,
      filingDate: r.filing_date || undefined,
      provenance: r.provenance_json ? JSON.parse(String(r.provenance_json)) : undefined,
      sourcePage: r.source_page || undefined,
      normalizedValue: r.normalized_value ?? r.value,
    });
  }

  async getCalculation(calcId: string, runId?: string): Promise<Calculation | null> {
    let r: any;
    if (runId) {
      r = this.db.prepare("SELECT * FROM calculations WHERE calc_id = ? AND run_id = ?").get(calcId, runId);
    } else {
      r = this.db.prepare(`
        SELECT c.* FROM calculations c
        JOIN investigation_runs r ON c.run_id = r.run_id
        WHERE c.calc_id = ? AND r.is_current = 1
        LIMIT 1
      `).get(calcId);

    }
    if (!r) return null;
    return CalculationSchema.parse({
      calcId: r.calc_id,
      runId: r.run_id,
      company: r.company_ticker,
      metric: r.metric,
      period: { label: r.period_label, endDate: r.period_end_date, kind: r.period_kind },
      formula: r.formula,
      inputFactIds: JSON.parse(r.input_fact_ids),
      value: r.value,
      unit: r.unit,
      type: r.type,
    });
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

    const rows = this.db.prepare(sql).all(...params) as any[];
    return rows.map((r) =>
      VerificationLogSchema.parse({
        id: r.verification_id,
        companyTicker: r.company_ticker,
        claimText: r.claim_text,
        refId: r.ref_id,
        result: r.result,
        detail: r.detail,
        sourceType: r.source_type || "production",
        surface: r.surface || null,
        verificationLevel: r.verification_level || null,
        runId: r.run_id || null,
        createdAt: r.created_at,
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
    const factRows = this.db.prepare("SELECT * FROM facts WHERE company_ticker = ? AND run_id = ?").all(normalized, targetRunId) as any[];
    const facts: Fact[] = factRows.map((r) =>
      FactSchema.parse({
        factId: r.fact_id,
        runId: r.run_id,
        company: r.company_ticker,
        metric: r.metric,
        period: { label: r.period_label, endDate: r.period_end_date, kind: r.period_kind },
        value: r.value,
        unit: r.unit,
        source: r.source,
        sourceUrl: r.source_url,
        type: r.type,
        availability: r.availability,
        statement: r.statement || undefined,
        lineItem: r.line_item || undefined,
        accountingDefinition: r.accounting_def || undefined,
        accessionNumber: r.accession_number || undefined,
        filingDate: r.filing_date || undefined,
        provenance: r.provenance_json ? JSON.parse(String(r.provenance_json)) : undefined,
        sourcePage: r.source_page || undefined,
        normalizedValue: r.normalized_value ?? r.value,
      })
    );

    // Load Calculations filtered by run_id
    const calcRows = this.db.prepare("SELECT * FROM calculations WHERE company_ticker = ? AND run_id = ?").all(normalized, targetRunId) as any[];
    const calculations: Calculation[] = calcRows.map((r) =>
      CalculationSchema.parse({
        calcId: r.calc_id,
        runId: r.run_id,
        company: r.company_ticker,
        metric: r.metric,
        period: { label: r.period_label, endDate: r.period_end_date, kind: r.period_kind },
        formula: r.formula,
        inputFactIds: JSON.parse(r.input_fact_ids),
        value: r.value,
        unit: r.unit,
        type: r.type,
      })
    );

    // Load Claim Checks filtered by run_id
    const claimRows = this.db.prepare("SELECT * FROM claim_checks WHERE company_ticker = ? AND run_id = ?").all(normalized, targetRunId) as any[];
    const claimChecks: ClaimCheck[] = claimRows.map((r) =>
      ClaimCheckSchema.parse({
        claimId: r.claim_id,
        runId: r.run_id,
        company: r.company_ticker,
        quote: r.quote,
        source: r.source,
        sourceUrl: r.source_url,
        date: r.date,
        topic: r.topic,
        guidanceVsActual: JSON.parse(r.guidance_vs_actual),
        assessment: r.assessment,
        type: r.type,
      })
    );

    // Load Findings filtered by run_id
    const findingRows = this.db.prepare("SELECT * FROM findings WHERE company_ticker = ? AND run_id = ?").all(normalized, targetRunId) as any[];
    const findings: Finding[] = findingRows.map((r) =>
      FindingSchema.parse({
        findingId: r.finding_id,
        runId: r.run_id,
        company: r.company_ticker,
        claim: r.claim,
        evidence: JSON.parse(r.evidence),
        observationId: r.observation_id,
        calculationRefs: JSON.parse(r.calculation_refs),
        evidenceStrength: r.evidence_strength,
        severity: r.severity,
        status: r.status,
        category: r.category,
        contradictoryEvidence: r.contradictory_evidence,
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
      row = this.db.prepare(
        "SELECT * FROM debates WHERE company_ticker = ? AND run_id = ? ORDER BY investigated_at DESC LIMIT 1"
      ).get(ticker.toUpperCase(), runId);
    }
    if (!row) {
      row = this.db.prepare(
        "SELECT * FROM debates WHERE company_ticker = ? AND run_id IN (SELECT run_id FROM investigation_runs WHERE is_current=1) LIMIT 1"
      ).get(ticker.toUpperCase());
    }

    if (!row) return null;

    return DebateSchema.parse({
      bullCase: JSON.parse(row.bull_case),
      bearCase: JSON.parse(row.bear_case),
      judgeVerdict: JSON.parse(row.judge_verdict),
      mode: row.mode || undefined,
      runId: row.run_id || undefined,
    });
  }

  async getDebateHistory(ticker: string): Promise<Debate[]> {
    const rows = this.db.prepare(
      "SELECT * FROM debates WHERE company_ticker = ? ORDER BY investigated_at DESC"
    ).all(ticker.toUpperCase()) as any[];

    return rows.map((row) =>
      DebateSchema.parse({
        bullCase: JSON.parse(row.bull_case),
        bearCase: JSON.parse(row.bear_case),
        judgeVerdict: JSON.parse(row.judge_verdict),
        mode: row.mode || undefined,
        runId: row.run_id || undefined,
      })
    );
  }

  async getInvestigationRuns(ticker: string): Promise<InvestigationRun[]> {
    const rows = this.db.prepare(
      "SELECT * FROM investigation_runs WHERE company_ticker = ? ORDER BY run_timestamp DESC, rowid DESC"
    ).all(ticker.toUpperCase()) as any[];

    return rows.map((r) =>
      InvestigationRunSchema.parse({
        runId: r.run_id,
        companyTicker: r.company_ticker,
        runTimestamp: r.run_timestamp,
        isLiveMode: Boolean(r.is_live_mode),
        isCurrent: Boolean(r.is_current),
        runType: r.run_type,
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
    this.db.close();
  }
}
