export function displayCalculationValue(calculation: { metric?: string; value: number | null; unit: string; formula: string }) {
  if (calculation.value !== null && calculation.metric?.endsWith("_score"))
    return calculation.metric === "piotroski_f_score" ? calculation.value+" / 9" : calculation.value.toFixed(3);
  const transition = calculation.formula.match(/^(?:sign_flip|absolute_change) \(([^)]+)\)/);
  return transition?.[1] ?? displayValue(calculation.value, calculation.unit);
}

export function displayValue(value: number | null, unit: string) {
  if (value === null || !Number.isFinite(value)) return "Unavailable";
  if (unit === "PERCENT") return (value * 100).toLocaleString("en-US", { maximumFractionDigits: 3 }) + "%";
  if (unit === "RATIO") return value.toFixed(2) + "x";
  if (unit === "SHARES") return value.toLocaleString("en-US") + " shares";
  if (unit === "USD_PER_SHARE") return "$" + value.toLocaleString("en-US", { maximumFractionDigits: 4 }) + "/share";
  if (unit === "USD" && Math.abs(value) >= 1e9) return "$" + (value / 1e9).toFixed(3) + "B";
  if (unit === "USD" && Math.abs(value) >= 1e6) return "$" + (value / 1e6).toLocaleString("en-US",{maximumFractionDigits:3}) + "M";
  if (unit === "INR" && Math.abs(value) >= 1e7)
    return "₹" + (value / 1e7).toLocaleString("en-IN", { maximumFractionDigits: 3 }) + " Cr";
  if (unit === "USD" || unit === "INR")
    return new Intl.NumberFormat(unit === "INR" ? "en-IN" : "en-US", {style:"currency", currency:unit}).format(value);
  return value.toLocaleString("en-US");
}

export const labelFor = (metric: string):string =>
  metric.endsWith("_growth_yoy") ? labelFor(metric.slice(0,-11))+" growth" :
  ({
    advancesToDeposits:"Advances / deposits", interestCostShare:"Interest expense / interest earned",
    underwritingShare:"Underwriting result / earned premiums", benefitsShare:"Benefits paid / net premium income",
    claimsShare:"Net benefits and claims / earned premiums", interestShare:"Net interest share of combined income",
    netInterestIncome:"Net interest income", interestEarned:"Interest earned", bankIncome:"Total income",
    deposits:"Deposits", advances:"Advances", noninterestIncome:"Noninterest income",
    netPremium:"Net premium income", earnedPremium:"Earned premiums", grossPremium:"Gross premium income",
    writtenPremium:"Gross premiums written", policyBenefits:"Net policyholder benefits and claims",
    benefitsPaid:"Net benefits paid", underwritingProfit:"Underwriting profit or loss",
    revenue: "Revenue",
    netIncome: "Net income",
    operatingCashFlow: "Operating cash flow",
    receivables: "Accounts receivable",
    receivablesAndOther: "Receivables and other assets",
    billedReceivables: "Billed trade receivables",
    unbilledReceivables: "Unbilled trade receivables",
    noncurrentLiabilities: "Non-current liabilities",
    capex: "Capital expenditures (CapEx)",
    assets: "Total assets",
    liabilities: "Total liabilities",
    stockholdersEquity: "Stockholders' equity",
    currentAssets: "Current assets",
    currentLiabilities: "Current liabilities",
    ebit: "EBIT",
    sharesOutstanding: "Shares outstanding", closingPrice: "Closing share price",
    commonSharesIssued: "Shares issued after tax withholding", consolidatedEquity: "Equity including noncontrolling interests",
    pretaxIncome: "Pretax income", interestExpense: "Interest expense", retainedEarnings: "Retained earnings",
    sga: "Selling, general and administrative expenses", ppe: "Net PP&E", depreciation: "Depreciation",
    longTermDebt: "Noncurrent long-term debt", totalLongTermDebt: "Long-term debt including current maturities",
    noncurrentSecurities: "Noncurrent marketable securities",
    beneish_m_score: "Beneish M-score", piotroski_f_score: "Piotroski F-score", altman_z_score: "Altman Z-score",
    grossProfit: "Gross profit",
    revenue_growth_yoy: "Revenue growth",
    netIncome_growth_yoy: "Net income growth",
    operatingCashFlow_growth_yoy: "Operating cash-flow growth",
    receivables_growth_yoy: "Receivables growth",
    sloan_accrual_ratio: "Cash-flow accrual ratio",
    free_cash_flow: "Free cash flow (operating cash less reported asset spending)",
    cash_conversion_ratio: "Cash conversion ratio",
    capex_to_ocf_ratio: "CapEx / OCF ratio",
  }[metric] ?? metric);
