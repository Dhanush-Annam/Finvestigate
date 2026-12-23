export function displayCalculationValue(calculation: { value: number | null; unit: string; formula: string }) {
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
  if (unit === "INR" && Math.abs(value) >= 1e7)
    return "₹" + (value / 1e7).toLocaleString("en-IN", { maximumFractionDigits: 3 }) + " Cr";
  if (unit === "USD" || unit === "INR")
    return new Intl.NumberFormat(unit === "INR" ? "en-IN" : "en-US", {style:"currency", currency:unit}).format(value);
  return value.toLocaleString("en-US");
}

export const labelFor = (metric: string) =>
  ({
    revenue: "Revenue",
    netIncome: "Net income",
    operatingCashFlow: "Operating cash flow",
    receivables: "Accounts receivable",
    capex: "Capital expenditures (CapEx)",
    assets: "Total assets",
    liabilities: "Total liabilities",
    stockholdersEquity: "Stockholders' equity",
    currentAssets: "Current assets",
    currentLiabilities: "Current liabilities",
    ebit: "Operating income (EBIT)",
    grossProfit: "Gross profit",
    revenue_growth_yoy: "Revenue growth",
    netIncome_growth_yoy: "Net income growth",
    operatingCashFlow_growth_yoy: "Operating cash-flow growth",
    receivables_growth_yoy: "Receivables growth",
    sloan_accrual_ratio: "Cash-flow accrual ratio",
    free_cash_flow: "Free cash flow (purchases only)",
    cash_conversion_ratio: "Cash conversion ratio",
    capex_to_ocf_ratio: "CapEx / OCF ratio",
  }[metric] ?? metric);
