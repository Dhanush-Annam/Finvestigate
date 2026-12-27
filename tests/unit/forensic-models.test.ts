import { describe, expect, it } from "vitest";
import type { Fact, Period } from "../../src/shared/types/index.js";
import { runForensicSuite } from "../../src/server/domain/forensic-models.js";
import { runFullPipeline } from "../../src/server/application/investigation-service.js";

const years: Period[] = [2025,2024,2023].map(y => ({
  label:"FY"+y, endDate:y+"-12-31", kind:"annual",
}));

// Synthetic listed manufacturer. Values are in whole currency units except shares.
const ledger: Record<string,number[]> = {
  assets:[120,100,90], currentAssets:[60,40], currentLiabilities:[24,20],
  netIncome:[24,10], operatingCashFlow:[18], incomeContinuing:[24],
  incomeBeforeExtraordinary:[15,10], commonSharesIssued:[0], revenue:[150,100],
  receivables:[18,10], grossProfit:[75,40], sga:[12,10], depreciation:[4,3],
  ppe:[36,30], noncurrentSecurities:[12,10], longTermDebt:[12,20],
  totalLongTermDebt:[21,20], retainedEarnings:[24], liabilities:[60], ebit:[12],
  marketEquity:[120], stockholdersEquity:[60],
};
const rows = Object.entries(ledger).flatMap(([metric,values]) =>
  values.map((value,i):Fact => ({
    company:"TEST", metric, period:years[i], value, factId:metric+i, type:"FACT",
    unit:metric==="commonSharesIssued" ? "SHARES" : "USD", availability:"reported",
    source:"Worked example", sourceUrl:"https://example.org/statement",
  })));
const run = (facts = rows) => runForensicSuite("TEST",facts,years,"listed-manufacturer");
const change = (id:string, patch:Partial<Fact>) => rows.map(f=>f.factId===id ? {...f,...patch} : f);

describe("Accounting screens",()=>{
  it("reconciles the eight Beneish indices including the sign of leverage",()=>{
    const {beneish,findings} = run();
    const expected = {dsri:1.2,gmi:.8,aqi:.5,sgi:1.5,depi:10/11,sgai:.8,tata:.05,lvgi:.75};
    for (const [key,value] of Object.entries(expected))
      expect(beneish.variables[key as keyof typeof expected]).toBeCloseTo(value,10);
    expect(beneish.score).toBeCloseTo(-1.81795454545,9);
    expect(beneish.aboveThreshold).toBe(true);
    expect(run(change("operatingCashFlow0",{value:36})).beneish.aboveThreshold).toBe(false);
    expect(findings).toEqual([]);
  });

  it("uses dated market equity, working capital, retained earnings and EBIT for Altman",()=>{
    const {altman} = run();
    expect(altman.components).toEqual({x1:.3,x2:.2,x3:.1,x4:2,x5:1.25});
    expect(altman.score).toBeCloseTo(3.42,10);
    expect(run(change("marketEquity0",{period:years[1]})).altman.score).toBeNull();
    expect(run(change("ebit0",{value:-12})).altman.score).toBeCloseTo(2.76,10);
    expect(runForensicSuite("TEST",rows,years,"nonfinancial").altman.status).toBe("unsupported");
  });

  it("uses beginning assets for ROA and turnover and average assets for debt",()=>{
    // Absolute debt rises from 20 to 21, but 21/110 is less than 20/95.
    const {piotroski} = run();
    expect(piotroski.score).toBe(9);
    expect(Object.keys(piotroski.signals)).toHaveLength(9);
    expect(run(change("incomeBeforeExtraordinary0",{value:11})).piotroski.score).toBe(8);
    expect(run(change("commonSharesIssued0",{value:1})).piotroski.score).toBe(8);
    expect(run(change("commonSharesIssued0",{value:null})).piotroski.signals.noIssuance).toBeNull();
    expect(run(change("totalLongTermDebt0",{value:24})).piotroski.signals.lowerLeverage).toBe(false);
    expect(runForensicSuite("TEST",rows,years.slice(0,2),"nonfinancial").piotroski.score).toBeNull();
  });

  it("exposes accruals and average assets for both signs and zero",()=>{
    expect(run().sloan).toMatchObject({accruals:6,averageAssets:110,ratio:6/110});
    expect(run(change("netIncome0",{value:12})).sloan.ratio).toBe(-6/110);
    expect(run(change("netIncome0",{value:18})).sloan.ratio).toBe(0);
  });

  it("requires each cited input and rejects incidental evidence",()=>{
    const suite = run();
    expect(suite.calculations).toHaveLength(4);
    expect(run([...rows].reverse())).toEqual(suite);
    expect(suite.sloan.inputFactIds).toEqual(["assets0","assets1","netIncome0","operatingCashFlow0"]);
    for (const calc of suite.calculations) {
      expect(calc.inputFactIds).not.toContain("stockholdersEquity0");
      for (const id of calc.inputFactIds) {
        const missing = run(rows.filter(f=>f.factId!==id));
        expect(missing.calculations.map(c=>c.metric)).not.toContain(calc.metric);
      }
    }
  });

  it.each(["unknown","financial"] as const)("excludes %s sectors even with complete figures",sector=>{
    const suite=runForensicSuite("TEST",rows,years,sector);
    expect(suite.calculations).toEqual([]);
    expect(suite.screening.every(s=>s.status==="unsupported")).toBe(true);
  });

  it("rejects ambiguous, unavailable, wrong-company and inconsistent balances",()=>{
    for (const patch of [{unit:"INR"},{company:"OTHER"},{value:0},{availability:"unavailable"},
      {period:{...years[0],endDate:"2025-11-30"}},{value:Infinity}] as Partial<Fact>[])
      expect(run(change("assets0",patch)).calculations).toEqual([]);
    expect(run([...rows,rows[0]]).calculations).toEqual([]);
    expect(run(change("liabilities0",{value:0})).altman.score).toBeNull();
    expect(run(change("receivables1",{value:0})).beneish.score).toBeNull();
    expect(runForensicSuite("TEST",rows,[years[0],years[2]],"nonfinancial").sloan.ratio).toBeNull();
    expect(runForensicSuite("TEST",rows,[],"nonfinancial").calculations).toEqual([]);
  });

  it.each([["NVDA",.10897476162359769],["AAPL",.0014581184472695489]] as const)(
    "reconciles %s to filing amounts",async (ticker,expected)=>{
      const report=await runFullPipeline(ticker);
      const calc=report.calculations.find(c=>c.metric==="sloan_accrual_ratio")!;
      expect(calc.value).toBeCloseTo(expected,12);
      expect(calc.inputFactIds).toHaveLength(4);
      expect(report.screening?.filter(s=>s.status==="available").map(s=>s.calcId)).toEqual(ticker === "AAPL" ?
        ["CALC-AAPL-beneish_m_score-FY2025",calc.calcId,"CALC-AAPL-piotroski_f_score-FY2025"] : [calc.calcId]);
    });
  it.each(["INFY","TCS"])("uses consolidated balances and withholds unsupported scores for %s",async ticker=>{
    const report=await runFullPipeline(ticker);
    expect(report.screening).toHaveLength(4);
    expect(report.screening!.filter(s=>s.calcId).map(s=>s.name)).toEqual(["Cash-flow accrual ratio"]);
    expect(report.screening!.filter(s=>!s.calcId).every(s=>s.reasons.length)).toBe(true);
    expect(report.calculations.find(c=>c.metric==="free_cash_flow")?.value).toBe((ticker==="TCS"?48424:31259)*1e7);
  });
});

it.each([
  ["AAPL","beneish_m_score",-2.228831975938],
  ["AAPL","piotroski_f_score",7],
  ["INTC","altman_z_score",1.2*(63688-31575)/211429 + 1.4*48983/211429 +
    3.3*(1557+1091)/211429 + .6*4994*36.20/(211429-126360) + 52853/211429],
] as const)("traces every %s %s input and withholds a partial score",async(company,metric,expected)=>{
  const report = await runFullPipeline(company);
  const calculation = report.calculations.find(c=>c.metric===metric)!;
  expect(calculation.value).toBeCloseTo(expected,10);
  const periods = report.facts.filter(f=>f.metric==="revenue").map(f=>f.period);
  const score = (facts:Fact[])=>runForensicSuite(company,facts,periods,
    company==="INTC"?"listed-manufacturer":"nonfinancial").calculations.find(c=>c.metric===metric);
  for (const id of calculation.inputFactIds) {
    expect(report.facts.find(f=>f.factId===id)?.sourceUrl).toMatch(/^https:/);
    expect(score(report.facts.filter(f=>f.factId!==id))).toBeUndefined();
  }
  if (company==="INTC") {
    const price=report.facts.find(f=>f.metric==="closingPrice")!;
    price.provenance!.asOf="2024-12-27";
    expect(score(report.facts)).toBeUndefined();
  }
});
