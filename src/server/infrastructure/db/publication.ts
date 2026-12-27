import { validUnit } from "../../domain/annual-inputs.js";
import { randomUUID } from "node:crypto";
import type { Investigation } from "../../types/index.js";
import { FactSchema, CalculationSchema, FindingSchema } from "../../../shared/types/index.js";
import type { ReportVersion, VersionListItem } from "../../../shared/types/index.js";
import type { SaveOptions } from "./repository-interface.js";

export const FORMULA_VERSION = "annual-2026.12.3";
export const SOURCE_VERSION = "filings-2026.12.10";
export const CURRENT_SQL = "SELECT run_id FROM investigation_runs WHERE company_ticker=? AND is_current=1";
export const PUBLISHED_SQL = `SELECT s.report_json FROM report_snapshots s
  JOIN investigation_runs r ON r.run_id=s.run_id
  WHERE r.company_ticker=? AND s.cik=? AND s.run_id=? AND s.published=1`;
export const VERSIONS_SQL = `SELECT s.version_json, r.is_current FROM report_snapshots s
  JOIN investigation_runs r ON r.run_id=s.run_id
  WHERE r.company_ticker=? AND s.cik=? AND s.published=1
  ORDER BY r.rowid DESC`;

export const migrations = [
  `CREATE TABLE IF NOT EXISTS report_snapshots (
    run_id TEXT PRIMARY KEY REFERENCES investigation_runs(run_id) ON DELETE CASCADE,
    cik TEXT NOT NULL, published INTEGER NOT NULL, version_json TEXT NOT NULL, report_json TEXT NOT NULL
  )`,
  `CREATE TRIGGER IF NOT EXISTS immutable_report BEFORE UPDATE ON report_snapshots
   BEGIN SELECT RAISE(ABORT, 'Immutable report'); END`,
  // Preserve the original pointers for legacy issuers with multiple current rows.
  `CREATE TABLE IF NOT EXISTS v4_current_backup AS SELECT * FROM investigation_runs
    WHERE is_current=1 AND company_ticker IN
      (SELECT company_ticker FROM investigation_runs WHERE is_current=1 GROUP BY company_ticker HAVING count(*)>1)`,
  `UPDATE investigation_runs SET is_current=0 WHERE is_current=1 AND rowid IN
    (SELECT id FROM (SELECT rowid AS id, row_number() OVER
      (PARTITION BY company_ticker ORDER BY run_timestamp DESC, rowid DESC) AS rank
      FROM investigation_runs WHERE is_current=1) WHERE rank>1)`,
  "CREATE UNIQUE INDEX IF NOT EXISTS one_current_report ON investigation_runs(company_ticker) WHERE is_current=1",
];

export function versionList(rows: Record<string, unknown>[]): VersionListItem[] {
  return rows.map(row => ({...JSON.parse(String(row.version_json)), current: Boolean(row.is_current)}));
}

export function freshEnough(lastFetchedAt: string | null, ttlDays: number) {
  if (!lastFetchedAt) return false;
  const age = Date.now() - Date.parse(lastFetchedAt);
  return age >= 0 && age < ttlDays * 86400000;
}

export function reusable(report: Investigation | null, ticker: string, cik: string): report is Investigation {
  const v = report?.version;
  return !!report && !!v && report.company === ticker && report.cik === cik &&
    v.runId === report.runId && v.formulaVersion === FORMULA_VERSION && v.sourceVersion === SOURCE_VERSION &&
    v.source === (report.isLiveMode ? ticker.endsWith(".BO")?"bse":/^(NSE|BSE)-/.test(cik)?"nse":"sec" : "example") && !!report.facts.length &&
    report.facts.every(f => f.company === ticker && f.runId === report.runId &&
      validUnit(f.metric,f.unit,v.currency) && f.provenance?.taxonomy === (f.metric === "closingPrice" ? "market" : v.standard));
}

type Statement = {sql: string; args: (string | number | null)[]};

export function preparePublication(draft: Investigation, options: SaveOptions = {}) {
  const investigation = structuredClone(draft);
  const ticker = investigation.company.toUpperCase();
  const nowIso = new Date().toISOString();
  const isSeed = options.isSeed ?? false;
  const runType = isSeed || !investigation.isLiveMode ? "seed" : "live";
  const runId = options.runId ?? randomUUID();
  if (!runId.trim()) throw Error("A report requires a version ID.");
  investigation.runId = runId;
  const lastFetchedAt = investigation.isLiveMode ? nowIso : null;
  const facts = investigation.facts;
  const version: ReportVersion = {
    runId, savedAt: nowIso, formulaVersion: FORMULA_VERSION, sourceVersion: SOURCE_VERSION,
    source: investigation.isLiveMode ? ticker.endsWith(".BO")?"bse":/^(NSE|BSE)-/.test(investigation.cik)?"nse":"sec" : "example",
    sourceAsOf: facts.map(f => f.provenance?.asOf ?? f.filingDate ?? "").sort().at(-1) || null,
    periodEnd: facts.map(f => f.period.endDate).sort().at(-1) ?? null,
    currency: facts[0]?.unit ?? "unknown", standard: facts[0]?.provenance?.taxonomy ?? "unknown",
  };
  investigation.version = version;
  const batchStatements: Statement[] = [];
  // The company row describes the current publication only.
  batchStatements.push({
    sql: `
      INSERT INTO companies (ticker, cik, display_name, is_live_mode, last_fetched_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(ticker) DO UPDATE SET
        cik = excluded.cik,
        display_name = excluded.display_name,
        is_live_mode = excluded.is_live_mode,
        last_fetched_at = excluded.last_fetched_at,
        updated_at = excluded.updated_at
    `,
    args: [ticker, investigation.cik, investigation.displayName, investigation.isLiveMode ? 1 : 0, lastFetchedAt, nowIso],
  });

  // Clear only the version the caller saw. The unique index rejects a
  // concurrent winner, rolling back the entire batch including company edits.
  batchStatements.push(options.expectedCurrent === undefined ? {
    sql: "UPDATE investigation_runs SET is_current=0 WHERE company_ticker=? AND is_current=1",
    args: [ticker],
  } : {
    sql: "UPDATE investigation_runs SET is_current=0 WHERE company_ticker=? AND is_current=1 AND run_id=?",
    args: [ticker, options.expectedCurrent],
  });
  batchStatements.push({
    sql: `INSERT INTO investigation_runs
      (run_id, company_ticker, run_timestamp, is_live_mode, is_current, run_type, screening_json)
      VALUES (?, ?, ?, ?, 1, ?, ?)`,
    args: [runId, ticker, nowIso, investigation.isLiveMode ? 1 : 0, runType,
      JSON.stringify(investigation.screening ?? null)],
  });

  // Retain indexed rows for evidence queries. The snapshot owns the full report.
  for (const fact of investigation.facts) {
    fact.runId = runId;
    batchStatements.push({
      sql: `
        INSERT INTO facts (fact_id, run_id, company_ticker, metric, period_label, period_end_date, period_kind, value, unit, source, source_url, statement, line_item, accounting_def, accession_number, filing_date, source_page, provenance_json, reported_value, normalized_value, currency, type, availability)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
      args: [
        fact.factId,
        runId,
        ticker,
        fact.metric,
        fact.period.label,
        fact.period.endDate || null,
        fact.period.kind,
        fact.value,
        fact.unit || null,
        fact.source,
        fact.sourceUrl || null,
        fact.statement || null,
        fact.lineItem || null,
        fact.accountingDefinition || null,
        fact.accessionNumber || null,
        fact.filingDate || null,
        fact.sourcePage || null,
        fact.provenance ? JSON.stringify(fact.provenance) : null,
        fact.provenance?.originalValue ?? fact.value,
        fact.normalizedValue ?? fact.value,
        fact.unit === "INR" ? "INR" : "USD",
        fact.type,
        fact.availability,
      ],
    });
  }

  for (const calc of investigation.calculations) {
    calc.runId = runId;
    let signFlipLabel: string | null = null;
    if (calc.formula.startsWith("sign_flip")) {
      const match = calc.formula.match(/^sign_flip \(([^)]+)\)/);
      signFlipLabel = match ? match[1] : "sign_flip";
    }
    batchStatements.push({
      sql: `
        INSERT INTO calculations (calc_id, run_id, company_ticker, metric, period_label, period_end_date, period_kind, formula, input_fact_ids, value, sign_flip_label, unit, type)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
      args: [
        calc.calcId,
        runId,
        ticker,
        calc.metric,
        calc.period.label,
        calc.period.endDate,
        calc.period.kind,
        calc.formula,
        JSON.stringify(calc.inputFactIds),
        calc.value,
        signFlipLabel,
        calc.unit,
        calc.type,
      ],
    });
  }

  for (const claim of investigation.claimChecks || []) {
    claim.runId = runId;
    batchStatements.push({
      sql: `
        INSERT INTO claim_checks (claim_id, run_id, company_ticker, quote, source, source_url, date, topic, guidance_vs_actual, assessment, type)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
      args: [
        claim.claimId,
        runId,
        ticker,
        claim.quote,
        claim.source,
        claim.sourceUrl || null,
        claim.date || null,
        claim.topic || null,
        JSON.stringify(claim.guidanceVsActual),
        claim.assessment,
        claim.type,
      ],
    });
  }

  for (const finding of investigation.findings || []) {
    finding.runId = runId;
    batchStatements.push({
      sql: `
        INSERT INTO findings (finding_id, run_id, company_ticker, claim, evidence, observation_id, calculation_refs, evidence_strength, severity, status, category, contradictory_evidence, type)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
      args: [
        finding.findingId,
        runId,
        ticker,
        finding.claim,
        JSON.stringify(finding.evidence),
        finding.observationId || null,
        JSON.stringify(finding.calculationRefs),
        finding.evidenceStrength,
        finding.severity,
        finding.status,
        finding.category,
        finding.contradictoryEvidence || null,
        finding.type,
      ],
    });
  }

  if (investigation.debate) {
    investigation.debate.runId = runId;
    const debateId = isSeed ? `debate-${ticker.toLowerCase()}-seed` : `debate-${runId}`;
    batchStatements.push({
      sql: `
        INSERT INTO debates (debate_id, run_id, company_ticker, investigated_at, bull_case, bear_case, judge_verdict, mode)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `,
      args: [
        debateId,
        runId,
        ticker,
        nowIso,
        JSON.stringify(investigation.debate.bullCase),
        JSON.stringify(investigation.debate.bearCase),
        JSON.stringify(investigation.debate.judgeVerdict),
        investigation.debate.mode || "deterministic_fallback",
      ],
    });
  }

  const factIds = new Set(facts.map(f => f.factId));
  const calcIds = new Set(investigation.calculations.map(c => c.calcId));
  if ([...facts, ...investigation.calculations, ...investigation.findings, ...investigation.claimChecks]
        .some(row => row.company !== ticker) ||
      investigation.calculations.some(c => c.inputFactIds.some(id => !factIds.has(id))) ||
      investigation.findings.some(f => f.calculationRefs.some(id => !calcIds.has(id)) ||
        f.evidence.some(e => e.calculationRef && !calcIds.has(e.calculationRef))) ||
      investigation.screening?.some(s => s.calcId && !calcIds.has(s.calcId))) {
    throw Error("Report references evidence outside this version.");
  }
  if (options.publish) {
    if (investigation.debate?.mode === "ai_grounded")
      throw Error("Free-form AI debates cannot be published as verified statements.");
    if (!reusable(investigation, ticker, investigation.cik) ||
        !version.periodEnd || !version.sourceAsOf ||
        !investigation.screening?.every(s => (s.status === "available") === Boolean(s.calcId)) ||
        !facts.every(f => FactSchema.safeParse(f).success && f.provenance &&
          f.provenance.scale > 0 && f.value === f.provenance.originalValue * f.provenance.scale) ||
        !investigation.findings.every(f=>FindingSchema.safeParse(f).success && f.calculationRefs.length &&
          f.evidence.every(e=>!e.calculationRef || f.calculationRefs.includes(e.calculationRef))) ||
        !investigation.calculations.every(c => CalculationSchema.safeParse(c).success && c.inputFactIds.length))
      throw Error("Report contains incomplete or incompatible evidence.");
  }
  const json = JSON.stringify(investigation, (_key, value) => {
    if (typeof value === "number" && !Number.isFinite(value)) throw Error("Non-finite report value");
    return value;
  });
  batchStatements.push({
    sql: "INSERT INTO report_snapshots (run_id,cik,published,version_json,report_json) VALUES (?,?,?,?,?)",
    args: [runId, investigation.cik, options.publish ? 1 : 0, JSON.stringify(version), json],
  });
  return {batchStatements, report: JSON.parse(json) as Investigation};
}
