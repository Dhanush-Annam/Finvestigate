import { it, expect } from "vitest";
import { annualSeries } from "../../src/client/series.js";
import type { Fact } from "../../src/shared/types/index.js";

function fact(year: number, changes: Partial<Fact> = {}): Fact {
  return {
    factId: String(year),
    company: "EXAMPLE",
    type: "FACT",
    metric: "revenue",
    source: "example",
    sourceUrl: "https://example.org",
    period: { endDate: year + "-12-31", label: "FY" + year, kind: "annual" },
    unit: "USD",
    value: year,
    availability: "reported",
    ...changes,
  };
}

it("compares the most recent reported years in one currency without mutating the response", () => {
  const rows = [
    fact(2021),
    fact(2024, { value: 0 }),
    fact(2022, { unit: "INR" }),
    fact(2023, { value: -20 }),
    fact(2021),
  ];
  expect(annualSeries(rows, "revenue").map((r) => r.value)).toEqual([0, -20, 2021]);
  expect(rows[0].value).toBe(2021);
});
it("never invents values for missing, quarterly or unavailable annual data", () => {
  const rows = [
    fact(2023, { value: null }),
    fact(2024, { availability: "unavailable" }),
    fact(2025, { period: { ...fact(2025).period, kind: "quarterly" } }),
    fact(2026, { metric: "netIncome" }),
  ];
  expect(annualSeries(rows, "revenue")).toEqual([]);
});

import { comparison, needsReview, reportSections } from "../../src/client/report.js";
import type { InvestigationData } from "../../src/client/types/index.js";

function sample(): InvestigationData {
  const cash = fact(2025, { metric: "operatingCashFlow", value: -10 });
  const income = fact(2025, { metric: "netIncome", factId: "income", value: 20 });
  return {
    company: "EXAMPLE", displayName: "Example", cik: "1", runId: "saved-1",
    facts: [cash, income], findings: [], claimChecks: [],
    calculations: [{
      type: "CALCULATION", company: "EXAMPLE", metric: "cash_conversion_ratio",
      period: cash.period, value: -0.5, unit: "RATIO", formula: "cash / income",
      calcId: "ratio", inputFactIds: [cash.factId, income.factId],
    }],
  };
}

it("ties the comparison and both exports to the same saved inputs", () => {
  const data = sample();
  expect(comparison(data).answer).toContain("$30.00 below");
  const text = reportSections(data).flatMap(section => section.rows).join("\n");
  for (const term of ["saved-1", comparison(data).answer, "-0.50x", "ratio · 2025 · income", "https://example.org"])
    expect(text).toContain(term);
});

it("withholds comparisons for mismatched units, nonpositive earnings or unresolved references", () => {
  for (const patch of [{ unit: "INR" }, { value: 0 }, { factId: "unrelated" }] as const) {
    const data = sample();
    Object.assign(data.facts[1], patch);
    expect(comparison(data).calc).toBeUndefined();
  }
});

it("counts medium review items even when signal names are absent", () => {
  const item = { severity: "MEDIUM", status: "requires_investigation" } as InvestigationData["findings"][number];
  expect(needsReview(item)).toBe(true);
  expect(needsReview({ ...item, severity: "LOW" })).toBe(false);
  expect(needsReview({ ...item, status: "positive_signal" })).toBe(false);
});
