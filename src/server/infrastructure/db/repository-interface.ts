import type { Fact, Calculation, ClaimCheck, Finding, Debate } from "../../../shared/types/index.js";
import type { CompanyRow, VerificationLog, InvestigationRun, Investigation } from "../../types/index.js";

export interface SaveOptions {
  isSeed?: boolean;
  runId?: string;
  // A null expectation means no report existed when acquisition began.
  expectedCurrent?: string | null;
  publish?: boolean;
}

export interface InvestigationRepository {
  publishedReport(ticker: string, cik: string, runId: string): Promise<Investigation | null>;
  currentRunId(ticker: string): Promise<string | null>;
  listVersions(ticker: string, cik: string): Promise<import("../../../shared/types/index.js").VersionListItem[]>;
  init(): Promise<void>;
  getCompany(ticker: string): Promise<CompanyRow | null>;
  saveInvestigation(investigation: Investigation, options?: SaveOptions): Promise<void>;
  getInvestigation(ticker: string, runId?: string): Promise<Investigation | null>;
  getLatestDebate(ticker: string, runId?: string): Promise<Debate | null>;
  getDebateHistory(ticker: string): Promise<Debate[]>;
  getInvestigationRuns(ticker: string): Promise<InvestigationRun[]>;
  getFact(factId: string, runId?: string): Promise<Fact | null>;
  getCalculation(calcId: string, runId?: string): Promise<Calculation | null>;
  logVerification(log: Omit<VerificationLog, "id" | "createdAt">): Promise<void>;
  getVerificationLogs(ticker?: string, sourceType?: "production" | "adversarial", runId?: string): Promise<VerificationLog[]>;
  isCacheStale(ticker: string, ttlDays: number): Promise<boolean>;
  seedCuratedData(): Promise<void>;
  close(): Promise<void>;
}
