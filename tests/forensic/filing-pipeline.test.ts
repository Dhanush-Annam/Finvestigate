import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { normalizeEdgar } from "../../src/server/infrastructure/sources/live-edgar.js";
import { buildCoreCalculations } from "../../src/server/domain/calculations.js";
import { SqliteAdapter } from "../../src/server/infrastructure/db/sqlite-adapter.js";
import { TursoAdapter } from "../../src/server/infrastructure/db/turso-adapter.js";
import { setRepositoryForTest } from "../../src/server/infrastructure/db/repository.js";
import { loadInvestigation } from "../../src/server/application/evidence-store.js";

const prior = {fy:2023,fp:"FY",form:"10-K",accn:"0000000001-24-000001",
  start:"2023-01-29",end:"2024-02-03",filed:"2024-03-01",val:100};
const latest = {...prior,fy:2024,start:"2024-02-04",end:"2025-02-01",
  filed:"2025-03-01",accn:"0000000001-25-000001",val:150};
const amended = {...prior,fy:2024,form:"10-K/A",filed:"2025-04-01",accn:"0000000001-25-000002",val:120};
const concept = (...USD: typeof prior[]) => ({units:{USD}});
const concepts = {
  Revenues:concept(prior,amended),
  RevenueFromContractWithCustomerExcludingAssessedTax:concept(latest),
  LiabilitiesAndStockholdersEquity:concept({...latest,start:""}),
};

describe("Filing selection",()=>{
  it("requires a listing for Infosys and separates the ADR", async()=>{
    const {resolveCik}=await import("../../src/server/infrastructure/sources/live-cik.js");
    await expect(resolveCik("Infosys")).rejects.toThrow("Choose");
    expect((await resolveCik("INFY"))?.cik).toBe("BSE-500209");
    expect((await resolveCik("INFY.US"))?.cik).toBe("0001067491");
  });
  it("follows fiscal labels through 53 weeks, tag changes and amended comparatives",()=>{
    const facts=normalizeEdgar({cik:1,facts:{"us-gaap":concepts}},"1","TEST");
    expect(facts.map(f=>[f.period.label,f.value])).toEqual([["FY2024",150],["FY2023",120]]);
    expect(facts[1].accessionNumber).toBe(amended.accn);
    expect(buildCoreCalculations("TEST",facts,facts[0].period,facts[1].period)[0].value).toBe(0.25);
  });
  it("does not combine incompatible currencies or infer missing years",()=>{
    const mixed={...concepts,Revenues:{units:{USD:[prior],INR:[latest]}}};
    expect(normalizeEdgar({cik:1,facts:{"us-gaap":mixed}},"1","TEST")).toEqual([]);
    const gap={...latest,fy:2025,start:"2025-02-02",end:"2026-01-31",filed:"2026-02-15"};
    const facts=normalizeEdgar({cik:1,facts:{"us-gaap":{Revenues:concept(gap,prior)}}},"1","TEST");
    expect(buildCoreCalculations("TEST",facts,facts[0].period,facts[1].period)).toEqual([]);
  });
});

for (const driver of ["sqlite","libsql"]) {
  it(driver+" preserves history while excluding only known demo rows and reloading source metadata",async()=>{
    const db=driver==="sqlite"?new SqliteAdapter(":memory:"):new TursoAdapter({url:"file::memory:"});
    setRepositoryForTest(db);
    try {
      await db.init();
      await db.seedCuratedData();
      expect(await db.getVerificationLogs()).toEqual([]);
      const legacy=JSON.parse(readFileSync("data/curated/nvda_baseline_verification_logs.json","utf8"));
      const sql="INSERT INTO verification_log(verification_id,run_id,company_ticker,claim_text,result) VALUES (?, 'filing-v4-NVDA','NVDA','test','pass')";
      for (const id of [legacy[0].id,"genuine"]) {
        if (db instanceof TursoAdapter) await db.getClient().execute({sql,args:[id]});
        else (db as any).db.prepare(sql).run(id);
      }
      await db.init();
      await db.init();
      const count="SELECT count(*) AS n FROM verification_log";
      const row=db instanceof TursoAdapter ? (await db.getClient().execute(count)).rows[0] : (db as any).db.prepare(count).get();
      expect(Number(row.n)).toBe(2);
      expect((await db.getVerificationLogs("NVDA")).map(l=>l.id)).toEqual(["genuine"]);
      for (const ticker of ["NVDA","AAPL","INTC","INFY","TCS"]) {
        const fresh=await loadInvestigation(ticker);
        const cached=await loadInvestigation(ticker);
        expect(JSON.parse(JSON.stringify(cached))).toEqual(JSON.parse(JSON.stringify(fresh)));
        expect(cached.verificationStats).toBeUndefined();
        expect(cached.facts.every(f=>f.provenance && f.value===f.provenance.originalValue*f.provenance.scale)).toBe(true);
      }
    } finally {
      setRepositoryForTest(null);
      await db.close();
    }
  });
}
