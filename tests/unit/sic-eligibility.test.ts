import { describe, expect, it } from "vitest";
import { resolveSectorClassification } from "../../src/server/domain/sic-eligibility.js";
import { runForensicSuite } from "../../src/server/domain/forensic-models.js";
import type { Fact, Period } from "../../src/shared/types/index.js";

function makeFact(
  metric: string,
  fy: number,
  value: number,
  taxonomy = "us-gaap",
): Fact {
  const period: Period = { label: `FY${fy}`, endDate: `${fy}-12-31`, kind: "annual" };
  return {
    factId: `TEST-${metric}-${fy}`,
    company: "TEST",
    metric,
    period,
    value,
    normalizedValue: value,
    unit: "USD",
    source: "TEST 10-K",
    sourceUrl: "https://www.sec.gov/Archives/edgar/data/999/test.htm",
    type: "FACT",
    availability: "reported",
    provenance: {
      taxonomy,
      tag: metric,
      originalValue: value,
      scale: 1,
      asOf: `${fy + 1}-02-20`,
      policy: "test",
    },
  };
}

describe("Conservative SEC SIC-based screening eligibility", () => {
  const usGaapFacts = [
    makeFact("revenue", 2025, 1000),
    makeFact("revenue", 2024, 900),
    makeFact("netIncome", 2025, 100),
    makeFact("netIncome", 2024, 90),
    makeFact("operatingCashFlow", 2025, 120),
    makeFact("operatingCashFlow", 2024, 110),
    makeFact("assets", 2025, 2000),
    makeFact("assets", 2024, 1800),
  ];
  const periods: Period[] = [
    { label: "FY2025", endDate: "2025-12-31", kind: "annual" },
    { label: "FY2024", endDate: "2024-12-31", kind: "annual" },
  ];

  it("grants conservative nonfinancial eligibility (never Altman manufacturer) for retail, software, and manufacturing SICs with provenance", () => {
    for (const [sic, desc] of [
      ["5331", "Retail-Variety Stores"],
      ["7372", "Services-Prepackaged Software"],
      ["3559", "Special Industry Machinery"],
    ] as const) {
      const res = resolveSectorClassification({
        cik: "0009990001",
        facts: usGaapFacts,
        financialDetected: false,
        sicMeta: {
          sic,
          sicDescription: desc,
          sourceUrl: "https://data.sec.gov/submissions/CIK0009990001.json",
          asOf: "2026-12-27",
        },
      });
      expect(res.sector).toBe("nonfinancial");
      expect(res.basis).toBe("sec_sic_conservative");
      expect(res.sic).toBe(sic);
      expect(res.sourceUrl).toContain("CIK0009990001.json");
      expect(res.asOf).toBe("2026-12-27");

      // Sloan is available when facts exist; missing Beneish/Piotroski inputs remain insufficient_data (never imputed); Altman stays unsupported!
      const suite = runForensicSuite("TEST", usGaapFacts, periods, res.sector);
      expect(suite.sloan.status).toBe("available");
      expect(suite.beneish.status).toBe("insufficient_data");
      expect(suite.piotroski.status).toBe("insufficient_data");
      expect(suite.altman.status).toBe("unsupported");
      expect(suite.altman.reasons).toContain("requires a listed manufacturer");
    }
  });

  it("excludes financial, insurance, REIT, and holding SICs (6000-6999)", () => {
    for (const sic of ["6021", "6311", "6798", "6770"]) {
      const res = resolveSectorClassification({
        cik: "0009990002",
        facts: usGaapFacts,
        financialDetected: false,
        sicMeta: { sic, sourceUrl: "https://data.sec.gov/submissions/CIK0009990002.json" },
      });
      expect(res.sector).toBe("financial");
    }
  });

  it("withholds foreign IFRS, excluded conglomerates, missing SIC, and ambiguous/non-whitelisted SICs", () => {
    // Foreign IFRS 20-F even with software SIC
    const ifrs = resolveSectorClassification({
      cik: "0009990003",
      facts: [makeFact("revenue", 2025, 1000, "ifrs-full")],
      financialDetected: false,
      sicMeta: { sic: "7372", sourceUrl: "https://data.sec.gov/submissions/CIK0009990003.json" },
    });
    expect(ifrs.sector).toBe("unknown");
    expect(ifrs.basis).toBe("withheld");

    // Excluded conglomerate (Berkshire Hathaway)
    const brk = resolveSectorClassification({
      cik: "0001067983",
      facts: usGaapFacts,
      financialDetected: false,
      sicMeta: { sic: "6331", sourceUrl: "https://data.sec.gov/submissions/CIK0001067983.json" },
    });
    expect(brk.sector).toBe("unknown");
    expect(brk.basis).toBe("withheld");

    // Missing / extractive / utility / diverse services / nonclassifiable SICs
    for (const sic of ["", "1311", "4911", "7389", "9995"]) {
      const res = resolveSectorClassification({
        cik: "0009990004",
        facts: usGaapFacts,
        financialDetected: false,
        sicMeta: sic ? { sic, sourceUrl: "https://data.sec.gov/submissions/CIK0009990004.json" } : undefined,
      });
      expect(res.sector, `SIC=${sic}`).toBe("unknown");
      expect(res.basis, `SIC=${sic}`).toBe("withheld");
    }
  });

  it("preserves reviewed override precedence for Altman listed-manufacturer (INTC)", () => {
    const res = resolveSectorClassification({
      cik: "0000050863",
      facts: usGaapFacts,
      financialDetected: false,
      sicMeta: { sic: "3674", sourceUrl: "https://data.sec.gov/submissions/CIK0000050863.json" },
    });
    expect(res.sector).toBe("listed-manufacturer");
    expect(res.basis).toBe("reviewed_override");
  });
});
