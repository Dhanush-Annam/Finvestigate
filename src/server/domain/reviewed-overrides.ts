/**
 * Central registry of manually reviewed, filing-scoped overrides.
 *
 * Every entry is strictly bounded to an exact issuer, identifier, filing accession
 * (or fiscal year), and documented provenance URL. Nothing here should be generalized
 * to other issuers or periods without reviewing the primary statutory filing.
 */

export interface ReviewedDisclosureOverride {
  company: string;
  cik: string;
  accessionNumber: string;
  periodEnd: string;
  metric: "commonSharesIssued" | "closingPrice";
  originalValue: number;
  scale: number;
  unit: "SHARES" | "USD_PER_SHARE";
  taxonomy: "us-gaap" | "market";
  tag: string;
  statement: string;
  source: string;
  sourceUrl: string;
  asOf?: string;
  policy: string;
  rationale: string;
}

export interface ReviewedCustomerReceivableOverride {
  company: string;
  cik: string;
  reclassifyTag: string;
  reclassifiedMetric: string;
  reclassifiedLineItem: string;
  accessionNumber: string;
  tag: string;
  scale: number;
  sourceUrl: string;
  policy: string;
  rationale: string;
  periods: Record<string, { originalValue: number; expectedMixedValue: number }>;
}

export interface ReviewedIsinAlias {
  code: string;
  currentIsin: string;
  year: number;
  historicalIsin: string;
  sourceUrl: string;
  rationale: string;
}

export interface ReviewedSectorEntry {
  identifier: string;
  issuerHint: string;
  sector: "listed-manufacturer" | "nonfinancial";
  rationale: string;
}

export const PINNED_US_CIKS = new Map<string, string>([
  ["NVDA", "0001045810"],
  ["AAPL", "0000320193"],
  ["INTC", "0000050863"],
]);

export const EXCLUDED_SEC_GROUPS: ReadonlyMap<string, { issuerHint: string; errorMessage: string; rationale: string }> =
  new Map([
    [
      "0001067983",
      {
        issuerHint: "Berkshire Hathaway",
        errorMessage: "Unable to retrieve comparable sector measures for a diversified insurance group.",
        rationale: "Combines insurance, industrial, and energy operations; premiums alone do not represent the consolidated group.",
      },
    ],
  ]);

/**
 * SEC ticker directory does not establish sector classification.
 * Only reviewed issuers receive non-financial or manufacturer screening eligibility.
 */
export const REVIEWED_SECTOR_CLASSIFICATIONS: readonly ReviewedSectorEntry[] = [
  { identifier: "0000050863", issuerHint: "INTC", sector: "listed-manufacturer", rationale: "Reviewed listed manufacturer eligible for Altman Z-score." },
  { identifier: "0001045810", issuerHint: "NVDA", sector: "nonfinancial", rationale: "Reviewed nonfinancial US filer." },
  { identifier: "0000320193", issuerHint: "AAPL", sector: "nonfinancial", rationale: "Reviewed nonfinancial US filer." },
  { identifier: "BSE-500209", issuerHint: "INFY", sector: "nonfinancial", rationale: "Reviewed nonfinancial Indian filer." },
  { identifier: "BSE-532540", issuerHint: "TCS", sector: "nonfinancial", rationale: "Reviewed nonfinancial Indian filer." },
  { identifier: "BSE-507685", issuerHint: "WIPRO", sector: "nonfinancial", rationale: "Reviewed nonfinancial Indian filer." },
  { identifier: "0001318605", issuerHint: "TSLA", sector: "nonfinancial", rationale: "Reviewed nonfinancial US filer." },
  { identifier: "0000789019", issuerHint: "MSFT", sector: "nonfinancial", rationale: "Reviewed nonfinancial US filer." },
  { identifier: "0001018724", issuerHint: "AMZN", sector: "nonfinancial", rationale: "Reviewed nonfinancial US filer." },
  { identifier: "0001652044", issuerHint: "GOOGL", sector: "nonfinancial", rationale: "Reviewed nonfinancial US filer." },
  { identifier: "0001326801", issuerHint: "META", sector: "nonfinancial", rationale: "Reviewed nonfinancial US filer." },
];

export const REVIEWED_SECTOR_MAP = new Map(
  REVIEWED_SECTOR_CLASSIFICATIONS.map((entry) => [entry.identifier, entry.sector]),
);

export const REVIEWED_TAG_OVERRIDES: readonly {
  company: string;
  cik: string;
  metric: string;
  tags: string[];
  rationale: string;
}[] = [
  {
    company: "INTC",
    cik: "0000050863",
    metric: "netIncome",
    tags: ["ProfitLoss"],
    rationale: "Keep consolidated net income (ProfitLoss) aligned with group operating cash flow and equity basis.",
  },
];

export const REVIEWED_DISCLOSURES: readonly ReviewedDisclosureOverride[] = [
  {
    company: "AAPL",
    cik: "0000320193",
    accessionNumber: "0000320193-25-000079",
    periodEnd: "2025-09-27",
    metric: "commonSharesIssued",
    originalValue: 58146,
    scale: 1000,
    unit: "SHARES",
    taxonomy: "us-gaap",
    tag: "Note 10, stock issued net of employee tax withholding",
    statement: "Shareholders’ equity",
    source: "Apple FY2025 10-K, Note 10 (thousands)",
    sourceUrl: "https://www.sec.gov/Archives/edgar/data/320193/000032019325000079/aapl-20250927.htm",
    policy: "Positive net issuance establishes issuance despite repurchases",
    rationale: "Neither a period-end share balance nor its net change establishes gross share issuance under Piotroski.",
  },
  {
    company: "INTC",
    cik: "0000050863",
    accessionNumber: "0000050863-26-000011",
    periodEnd: "2025-12-27",
    metric: "closingPrice",
    originalValue: 36.20,
    scale: 1,
    unit: "USD_PER_SHARE",
    taxonomy: "market",
    tag: "Nasdaq close on 2025-12-26",
    statement: "Last trading day of the fiscal year",
    source: "Yahoo Finance · INTC · 2025-12-26",
    sourceUrl: "https://finance.yahoo.com/quote/INTC/history/?period1=1766707200&period2=1766793600",
    asOf: "2025-12-26",
    policy: "Unadjusted close before Saturday fiscal year-end",
    rationale: "FY2025 ended on Saturday 2025-12-27; market equity for Altman Z-score uses the last prior trading close.",
  },
];

export const REVIEWED_CUSTOMER_RECEIVABLES: readonly ReviewedCustomerReceivableOverride[] = [
  {
    company: "AMZN",
    cik: "0001018724",
    reclassifyTag: "AccountsReceivableNetCurrent",
    reclassifiedMetric: "receivablesAndOther",
    reclassifiedLineItem: "Accounts receivable, net and other",
    accessionNumber: "0001018724-26-000004",
    tag: "Note 1 · Customer receivables, net (USD billions)",
    scale: 1e8,
    sourceUrl: "https://www.sec.gov/Archives/edgar/data/1018724/000101872426000004/amzn-20251231.htm",
    policy: "Rounded customer balances stored in tenths of a billion. Excludes vendor receivables, prepayments and other current assets.",
    rationale: "Amazon tags a mixed current-asset line as AccountsReceivableNetCurrent; Note 1 separates customer balances rounded to $0.1B.",
    periods: {
      "2025-12-31": { originalValue: 404, expectedMixedValue: 67729e6 },
      "2024-12-31": { originalValue: 343, expectedMixedValue: 55451e6 },
    },
  },
];

export const REVIEWED_MODEL_ADAPTATIONS = {
  appleNetIncomeFallback: {
    company: "AAPL",
    accessionNumber: "0000320193-25-000079",
    periodEnds: ["2025-09-27", "2024-09-28"] as readonly string[],
    metrics: ["incomeContinuing", "incomeBeforeExtraordinary"] as readonly string[],
    fallbackMetric: "netIncome",
    sourceUrl: "https://www.sec.gov/Archives/edgar/data/320193/000032019325000079/aapl-20250927.htm",
    rationale: "Reviewed FY2025 and FY2024 statements show no discontinued or extraordinary items; cite actual net income rows rather than inventing facts.",
  },
  intelAltmanComponents: {
    company: "INTC",
    periodEnd: "2025-12-27",
    closingPriceAsOf: "2025-12-26",
    sourceUrl: "https://www.sec.gov/Archives/edgar/data/50863/000005086326000011/intc-20251227.htm",
    rationale: "EBIT uses pretax income + interest expense; market equity uses shares outstanding * Dec 26 close; liabilities use assets - consolidated equity.",
  },
  tcsSplitReceivables: {
    company: "TCS",
    components: ["billedReceivables", "unbilledReceivables"] as const,
    sourceUrl: "https://www.tcs.com/content/dam/tcs/investor-relations/financial-statements/2025-26/q4/IND%20AS/Consolidated%20and%20Standalone.pdf",
    rationale: "TCS discloses billed and unbilled current trade balances separately; compute growth on their sum without collapsing the source rows.",
  },
  infosysCapexFormula: {
    company: "INFY",
    formula: "Operating cash flow less asset spending including intangibles, net of sale proceeds",
    sourceUrl: "https://www.infosys.com/investors/reports-filings/annual-report/annual/documents/2025-26/consolidated.pdf",
    rationale: "Infosys reports property, plant, equipment and intangibles net of sale proceeds on a single cash-flow line.",
  },
} as const;

export const REVIEWED_ISIN_ALIASES: readonly ReviewedIsinAlias[] = [
  {
    code: "524717",
    currentIsin: "INE150C01029",
    year: 2025,
    historicalIsin: "INE150C01011",
    sourceUrl: "https://www.bseindia.com/xml-data/corpfiling/AttachHis/22dd82e2-6acb-427f-a7f5-62137ee43131.pdf",
    rationale: "NSDL/CDSL activation notice linking BSE 524717 FY2025 pre-split ISIN to the post-February 2026 equity split ISIN.",
  },
];

export function resolveReviewedIsin(code: string, currentIsin: string, year: number): string {
  const alias = REVIEWED_ISIN_ALIASES.find(
    (entry) => entry.code === code && entry.currentIsin === currentIsin && entry.year === year,
  );
  return alias ? alias.historicalIsin : currentIsin;
}
