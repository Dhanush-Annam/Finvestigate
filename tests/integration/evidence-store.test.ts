import { describe, expect, it } from "vitest";
import { loadInvestigation } from "../../src/server/application/evidence-store.js";

describe("loadInvestigation", () => {
  it("loads NVIDIA facts and derives traceable calculations", async () => {
    const investigation = await loadInvestigation("NVDA");
    expect(investigation.facts).toHaveLength(94);
    expect(investigation.claimChecks).toHaveLength(0);
    expect(investigation.findings).toHaveLength(0);
    expect(investigation.debate).toBeUndefined();
    expect(investigation.calculations.find((calculation) => calculation.metric === "revenue_growth_yoy")?.value).toBeCloseTo(0.6547, 3);
    expect(investigation.calculations.every((calculation) => calculation.inputFactIds.length > 0)).toBe(true);
  });

  it("loads Apple and withholds unsupported verdicts", async () => {
    const investigation = await loadInvestigation("AAPL");
    expect(investigation.anomalies.map(a=>a.rule)).toEqual(["cash_flow_quality_divergence","receivables_outpacing_revenue"]);
    expect(investigation.findings.map(f=>f.severity)).toEqual(["HIGH","MEDIUM"]);
    expect(investigation.findings.map(f=>f.calculationRefs)).toEqual(investigation.anomalies.map(a=>a.calculationIds));
    expect(investigation.verificationStats).toBeUndefined();
  });
});
