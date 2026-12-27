import { describe, it, expect } from "vitest";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fetchDomesticIndianFacts, isDomesticIndianCompany } from "../../src/server/infrastructure/sources/live-india.js";
import { GAAP_TAG_MAPPINGS, IFRS_TAG_MAPPINGS } from "../../src/server/infrastructure/sources/live-edgar.js";
import { FactSchema } from "../../src/shared/types/index.js";

describe("Source-Data Reconciliation & Provenance Audit", () => {
  it("ties annual purchases and cash flow to issuer filings", async () => {
    const {runFullPipeline} = await import("../../src/server/application/investigation-service.js");
    for (const [company,purchases,fcf,accession] of [
      ["NVDA",6042,96676,"0001045810-26-000021"],
      ["AAPL",12715,98767,"0000320193-25-000079"]
    ] as const) {
      const report = await runFullPipeline(company);
      const rows = report.facts.filter(f=>f.metric==="capex");
      expect(rows[0].value).toBe(purchases*1e6);
      expect(rows[0].accessionNumber).toBe(accession);
      expect(rows[0].sourceUrl).toContain(accession);
      if (company==="AAPL") expect(rows[1].value).toBe(9447e6);
      expect(report.calculations.find(c=>c.metric==="free_cash_flow")?.value).toBe(fcf*1e6);
      expect(report.debate).toBeUndefined();
      expect(report.screening?.filter(s=>s.status==="available").map(s=>s.name)).toEqual(company==="AAPL" ? ["Beneish M-score","Cash-flow accrual ratio","Piotroski F-score"] : ["Cash-flow accrual ratio"]);
    }
  });

  it("scales only reconciled consolidated figures from INR crore", () => {
    for (const [company,expected] of [["INFY",[178650,162990,29474,26750,33986,35694,2727,2237,155967,148903,35234,31158,52322,42850,10348,9850]],["TCS",[267021,255324,49454,48797,52094,48908,3670,2917,182372,159629,57630,50142,10084,8904,60914,53001,12980,10857]]] as const) {
      const facts=fetchDomesticIndianFacts(company)!;
      expect(facts.map(f=>f.value)).toEqual(expected.map(v=>v*1e7));
      for (const fact of facts) {
        expect(FactSchema.parse(fact).provenance?.scale).toBe(1e7);
        expect(fact.sourceUrl).toContain("#page=");
      }
    }
    expect(fetchDomesticIndianFacts("RELIANCE")).toBeNull();
  });

  it("Audits SEC revenue tag fallbacks and separation of GAAP vs IFRS taxonomies", () => {
    // 1. GAAP revenue: standard contract customer revenue must NOT include InterestAndDividendIncomeOperating
    const gaapRevTags = GAAP_TAG_MAPPINGS.revenue;
    expect(gaapRevTags).toBeDefined();
    const contractRevIdx = gaapRevTags.indexOf("RevenueFromContractsWithCustomers");
    const interestRevIdx = gaapRevTags.indexOf("InterestAndDividendIncomeOperating");
    expect(contractRevIdx).toBeGreaterThanOrEqual(0);
    // Invalid interest/dividend operating fallback must be completely absent from generic revenue mapping
    expect(interestRevIdx).toBe(-1);

    // 2. IFRS mappings must be distinct from GAAP mappings
    expect(IFRS_TAG_MAPPINGS).toBeDefined();
    expect(IFRS_TAG_MAPPINGS.revenue).toContain("Revenue");
    expect(IFRS_TAG_MAPPINGS.capex).toContain("PurchaseOfPropertyPlantAndEquipmentClassifiedAsInvestingActivities");
    expect(IFRS_TAG_MAPPINGS.netIncome).toContain("ProfitLoss");

    // 3. GAAP CapEx must prioritize specific PP&E payments
    expect(GAAP_TAG_MAPPINGS.capex[0]).toBe("PaymentsToAcquirePropertyPlantAndEquipment");
  });

  it("Regression: When normal revenue concepts are unavailable and only interest/dividend income exists, system returns missing revenue", () => {
    // Mock taxonomy with ONLY InterestAndDividendIncomeOperating and NetIncomeLoss
    const mockTaxonomy: Record<string, any> = {
      InterestAndDividendIncomeOperating: {
        label: "Interest and Dividend Income, Operating",
        units: {
          USD: [
            {
              start: "2024-01-01",
              end: "2024-12-31",
              val: 5_000_000_000,
              fy: 2024,
              fp: "FY",
              form: "10-K",
              filed: "2025-02-15",
            },
          ],
        },
      },
      NetIncomeLoss: {
        label: "Net Income (Loss)",
        units: {
          USD: [
            {
              start: "2024-01-01",
              end: "2024-12-31",
              val: 1_200_000_000,
              fy: 2024,
              fp: "FY",
              form: "10-K",
              filed: "2025-02-15",
            },
          ],
        },
      },
    };

    // Attempt to match revenue tag against generic GAAP_TAG_MAPPINGS.revenue
    let matchedRevenueTag: string | null = null;
    for (const tag of GAAP_TAG_MAPPINGS.revenue) {
      if (mockTaxonomy[tag]) {
        matchedRevenueTag = tag;
        break;
      }
    }

    // Revenue must NOT be matched or substituted with interest income
    expect(matchedRevenueTag).toBeNull();
  });
});
