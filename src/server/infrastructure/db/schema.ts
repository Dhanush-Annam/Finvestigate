import type { Fact, Calculation, ClaimCheck, Finding, Debate } from "../../../shared/types/index.js";
import {
  FactSchema,
  CalculationSchema,
  ClaimCheckSchema,
  FindingSchema,
  DebateSchema,
} from "../../../shared/types/index.js";
import type { CompanyRow, VerificationLog, InvestigationRun } from "../../types/index.js";
import { VerificationLogSchema, InvestigationRunSchema } from "../../types/index.js";

/**
 * Canonical relational DDL shared by SqliteAdapter and TursoAdapter.
 * Note: idx_verification_log_company is declared once (duplicate removed from sqlite-adapter).
 */
export const SCHEMA_DDL = `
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
`;

/**
 * Durable public AI debate cache, lease/fencing table, and non-refundable budget ledger.
 * Strictly additive (CREATE TABLE IF NOT EXISTS) so both legacy SQLite DBs and
 * isolated v2 Turso/libSQL DBs migrate safely without altering historical reports.
 */
export const PUBLIC_AI_SCHEMA_DDL = `
  CREATE TABLE IF NOT EXISTS ai_debate_cache (
    cache_key          TEXT PRIMARY KEY,
    company_ticker     TEXT NOT NULL,
    run_id             TEXT NOT NULL,
    fingerprint_json   TEXT NOT NULL,
    response_json      TEXT NOT NULL,
    created_at         INTEGER NOT NULL,
    updated_at         INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_ai_debate_cache_run ON ai_debate_cache(company_ticker, run_id);

  CREATE TABLE IF NOT EXISTS ai_debate_leases (
    cache_key          TEXT PRIMARY KEY,
    lease_token        TEXT NOT NULL,
    generation         INTEGER NOT NULL,
    state              TEXT NOT NULL CHECK (state IN ('running', 'completed', 'failed')),
    expires_at         INTEGER NOT NULL,
    started_at         INTEGER NOT NULL,
    updated_at         INTEGER NOT NULL,
    failure_code       TEXT,
    retry_after_ms     INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_ai_debate_leases_state ON ai_debate_leases(state, expires_at);

  CREATE TABLE IF NOT EXISTS ai_budget_ledger (
    entry_id           TEXT PRIMARY KEY,
    scope_type         TEXT NOT NULL CHECK (scope_type IN ('global_run', 'model_req', 'client_run')),
    scope_key          TEXT NOT NULL,
    window_day         TEXT NOT NULL,
    created_at         INTEGER NOT NULL,
    tokens             INTEGER NOT NULL DEFAULT 0,
    cache_key          TEXT,
    generation         INTEGER,
    state              TEXT NOT NULL CHECK (state IN ('reserved', 'settled', 'failed_consumed'))
  );
  CREATE INDEX IF NOT EXISTS idx_ai_budget_scope_day ON ai_budget_ledger(scope_type, scope_key, window_day);
  CREATE INDEX IF NOT EXISTS idx_ai_budget_scope_time ON ai_budget_ledger(scope_type, scope_key, created_at);
  CREATE INDEX IF NOT EXISTS idx_ai_budget_lease ON ai_budget_ledger(cache_key, generation);
`;

export const FULL_SCHEMA_DDL = SCHEMA_DDL + "\n" + PUBLIC_AI_SCHEMA_DDL;

export const LEGACY_DEBATE_COLUMNS = [
  { name: "mode", sql: "ALTER TABLE debates ADD COLUMN mode TEXT" },
  { name: "run_id", sql: "ALTER TABLE debates ADD COLUMN run_id TEXT" },
] as const;

export const LEGACY_VERIFICATION_LOG_COLUMNS = [
  { name: "source_type", sql: "ALTER TABLE verification_log ADD COLUMN source_type TEXT NOT NULL DEFAULT 'production'" },
  { name: "surface", sql: "ALTER TABLE verification_log ADD COLUMN surface TEXT" },
  { name: "verification_level", sql: "ALTER TABLE verification_log ADD COLUMN verification_level TEXT" },
  { name: "run_id", sql: "ALTER TABLE verification_log ADD COLUMN run_id TEXT" },
] as const;

export const LEGACY_VERIFICATION_LOG_INDEXES = [
  "CREATE INDEX IF NOT EXISTS idx_verification_log_source ON verification_log(source_type)",
  "CREATE INDEX IF NOT EXISTS idx_verification_log_run ON verification_log(run_id)",
] as const;

export const ADDITIVE_COLUMN_UPGRADES = [
  { table: "facts", name: "provenance_json", sql: "ALTER TABLE facts ADD COLUMN provenance_json TEXT" },
  { table: "investigation_runs", name: "screening_json", sql: "ALTER TABLE investigation_runs ADD COLUMN screening_json TEXT" },
] as const;

export const VERIFICATION_LOG_QUARANTINE_PREDICATE =
  "NOT EXISTS (SELECT 1 FROM demo_verification_backup b WHERE b.verification_id=verification_log.verification_id AND b.run_id=verification_log.run_id AND b.company_ticker=verification_log.company_ticker)";

export function assertSupportedLegacySchema(factColumns: string[], debateColumns: string[]): void {
  if (factColumns.length > 0 && !factColumns.includes("run_id")) {
    throw new Error("Legacy database requires a backed-up migration before opening.");
  }
  if (debateColumns.length > 0 && !debateColumns.includes("debate_id")) {
    throw new Error("Legacy database requires a backed-up migration before opening.");
  }
}

export function buildVerificationLogQuery(
  ticker?: string,
  sourceType?: "production" | "adversarial",
  runId?: string,
): { sql: string; params: string[] } {
  const conditions: string[] = [VERIFICATION_LOG_QUARANTINE_PREDICATE];
  const params: string[] = [];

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

  return {
    sql: `SELECT * FROM verification_log WHERE ${conditions.join(" AND ")} ORDER BY created_at DESC`,
    params,
  };
}

type RawRow = Record<string, unknown>;

const toNullableNumber = (value: unknown): number | null =>
  value !== null && value !== undefined ? Number(value) : null;

const toOptionalString = (value: unknown): string | undefined =>
  value !== null && value !== undefined && value !== "" ? String(value) : undefined;

const toNullableString = (value: unknown): string | null =>
  value !== null && value !== undefined && value !== "" ? String(value) : null;

export function mapCompanyRow(row: RawRow): CompanyRow {
  return {
    ticker: String(row.ticker),
    cik: String(row.cik),
    displayName: String(row.display_name),
    isLiveMode: Boolean(row.is_live_mode),
    lastFetchedAt: toNullableString(row.last_fetched_at),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export function mapFactRow(r: RawRow): Fact {
  const value = toNullableNumber(r.value);
  const reportedValue = r.reported_value !== null && r.reported_value !== undefined
    ? Number(r.reported_value)
    : value;
  const normalizedValue = r.normalized_value !== null && r.normalized_value !== undefined
    ? Number(r.normalized_value)
    : value;

  return FactSchema.parse({
    factId: String(r.fact_id),
    runId: String(r.run_id),
    company: String(r.company_ticker),
    metric: String(r.metric),
    period: {
      label: String(r.period_label),
      endDate: toOptionalString(r.period_end_date),
      kind: String(r.period_kind),
    },
    value,
    unit: toNullableString(r.unit),
    source: String(r.source),
    sourceUrl: toOptionalString(r.source_url),
    type: r.type,
    availability: r.availability,
    statement: toOptionalString(r.statement),
    lineItem: toOptionalString(r.line_item),
    accountingDefinition: toOptionalString(r.accounting_def),
    accessionNumber: toOptionalString(r.accession_number),
    filingDate: toOptionalString(r.filing_date),
    provenance: r.provenance_json ? JSON.parse(String(r.provenance_json)) : undefined,
    sourcePage: toOptionalString(r.source_page),
    reportedValue,
    normalizedValue,
  });
}

export function mapCalculationRow(r: RawRow): Calculation {
  return CalculationSchema.parse({
    calcId: String(r.calc_id),
    runId: String(r.run_id),
    company: String(r.company_ticker),
    metric: String(r.metric),
    period: {
      label: String(r.period_label),
      endDate: toOptionalString(r.period_end_date),
      kind: String(r.period_kind),
    },
    formula: String(r.formula),
    inputFactIds: JSON.parse(String(r.input_fact_ids)),
    value: toNullableNumber(r.value),
    unit: toNullableString(r.unit),
    type: r.type,
  });
}

export function mapClaimCheckRow(r: RawRow): ClaimCheck {
  return ClaimCheckSchema.parse({
    claimId: String(r.claim_id),
    runId: String(r.run_id),
    company: String(r.company_ticker),
    quote: String(r.quote),
    source: String(r.source),
    sourceUrl: toOptionalString(r.source_url),
    date: toOptionalString(r.date),
    topic: toOptionalString(r.topic),
    guidanceVsActual: JSON.parse(String(r.guidance_vs_actual)),
    assessment: r.assessment !== null && r.assessment !== undefined ? String(r.assessment) : "",
    type: r.type,
  });
}

export function mapFindingRow(r: RawRow): Finding {
  return FindingSchema.parse({
    findingId: String(r.finding_id),
    runId: String(r.run_id),
    company: String(r.company_ticker),
    claim: String(r.claim),
    evidence: JSON.parse(String(r.evidence)),
    observationId: toOptionalString(r.observation_id),
    calculationRefs: JSON.parse(String(r.calculation_refs)),
    evidenceStrength: r.evidence_strength,
    severity: r.severity,
    status: r.status,
    category: r.category,
    contradictoryEvidence: toOptionalString(r.contradictory_evidence),
    type: r.type,
  });
}

export function mapDebateRow(row: RawRow): Debate {
  return DebateSchema.parse({
    bullCase: JSON.parse(String(row.bull_case)),
    bearCase: JSON.parse(String(row.bear_case)),
    judgeVerdict: JSON.parse(String(row.judge_verdict)),
    mode: toOptionalString(row.mode),
    runId: toOptionalString(row.run_id),
  });
}

export function mapInvestigationRunRow(r: RawRow): InvestigationRun {
  return InvestigationRunSchema.parse({
    runId: String(r.run_id),
    companyTicker: String(r.company_ticker),
    runTimestamp: String(r.run_timestamp),
    isLiveMode: Boolean(r.is_live_mode),
    isCurrent: Boolean(r.is_current),
    runType: String(r.run_type),
  });
}

export function mapVerificationLogRow(r: RawRow): VerificationLog {
  return VerificationLogSchema.parse({
    id: String(r.verification_id),
    companyTicker: String(r.company_ticker),
    claimText: String(r.claim_text),
    refId: toNullableString(r.ref_id),
    result: String(r.result),
    detail: toNullableString(r.detail),
    sourceType: (r.source_type as "production" | "adversarial") || "production",
    surface: toNullableString(r.surface),
    verificationLevel: toNullableString(r.verification_level),
    runId: toNullableString(r.run_id),
    createdAt: String(r.created_at),
  });
}
