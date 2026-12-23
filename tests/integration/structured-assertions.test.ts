import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { once } from "node:events";
import { app } from "../../src/server/api/server.js";
import { getRepository } from "../../src/server/infrastructure/db/repository.js";
import { loadInvestigation } from "../../src/server/application/evidence-store.js";
import { checkAssertion, checkModelOutput } from "../../src/server/domain/assertions.js";
import { generateVerifiedBrief } from "../../src/server/infrastructure/llm/orchestrator.js";
import { pointFor, type Assertion } from "../../src/shared/assertions.js";
import { verifyClaim, verifyAndFilterClaimChecks } from "../../src/server/domain/verification.js";
import type { Investigation } from "../../src/server/types/index.js";

let report: Investigation, claim: Assertion;
beforeAll(async () => {
  const db = await getRepository();
  await db.seedCuratedData();
  report = await loadInvestigation("NVDA");
  claim = {company:report.company,runId:report.runId!,
    current:pointFor(report.facts.find(f => f.factId === "NVDA-REV-FY2026")!)};
});
afterAll(async () => { await (await getRepository()).close(); });

describe("Structured financial assertions", () => {
  it.each([
    ["metric",{metric:"netIncome"}],["unit",{unit:"PERCENT"}],["unit",{unit:"INR"}],
    ["value",{value:215938000001}],["type",{type:"CALCULATION"}],
    ["reference",{refId:"AAPL-REV-FY2025"}],["reference",{refId:"missing"}],
    ["schema",{value:"$215.938B"}],["schema",{value:Infinity}],["schema",{refId:""}],
  ])("rejects %s conflicts before formatting %j",(code,patch) => {
    expect(checkAssertion(report,{...claim,current:{...claim.current,...patch}})).toMatchObject({pass:false,code});
  });

  it("rejects conflicting prose, dates, companies and stale runs",() => {
    for (const patch of [{text:"Net income was $215.938B"}, {company:"AAPL"},{runId:"other"}])
      expect(checkAssertion(report,{...claim,...patch}).pass).toBe(false);
    for (const patch of [{label:"FY2025"},{kind:"quarterly"},{endDate:"2026-01-24"}]) {
      const current = {...claim.current,period:{...claim.current.period,...patch}};
      expect(checkAssertion(report,{...claim,current})).toMatchObject({pass:false,code:"period"});
    }
  });

  it("checks both years and derives the direction independently",() => {
    const prior = pointFor(report.facts.find(f => f.factId === "NVDA-REV-FY2025")!);
    const comparison = {prior,direction:"increased"};
    expect(checkAssertion(report,{...claim,comparison})).toMatchObject({pass:true,
      references:[prior.refId,claim.current.refId], statement:expect.stringMatching(/increased.*FY2025.*FY2026/)});
    for (const patch of [{direction:"decreased"},{prior:claim.current},{prior:{...prior,value:1}},
      {prior:pointFor(report.facts.find(f => f.factId === "NVDA-REV-FY2024")!)}])
      expect(checkAssertion(report,{...claim,comparison:{...comparison,...patch}}).pass).toBe(false);
  });

  it("requires all calculation inputs, including the prior year, in the same snapshot",() => {
    const calc = report.calculations.find(c => c.metric === "revenue_growth_yoy")!;
    const candidate = {...claim,current:pointFor(calc)};
    expect(checkAssertion(report,candidate)).toMatchObject({pass:true,references:[calc.calcId,...calc.inputFactIds]});
    for (const patch of [{runId:"other"},{value:null},{availability:"unavailable"}]) {
      const copy = structuredClone(report);
      Object.assign(copy.facts.find(f => f.factId === calc.inputFactIds[1])!,patch);
      expect(checkAssertion(copy,candidate)).toMatchObject({pass:false,code:"inputs"});
    }
  });

  it("preserves INR and accepts exact zero without treating missing data as zero",async () => {
    const india = await loadInvestigation("INFY");
    const row = india.facts[0];
    const candidate = {company:india.company,runId:india.runId,current:pointFor(row)};
    expect(checkAssertion(india,candidate)).toMatchObject({pass:true,statement:expect.stringContaining("₹")});
    row.value = row.provenance!.originalValue = candidate.current.value = 0;
    expect(checkAssertion(india,candidate).pass).toBe(true);
    row.value = null;
    expect(checkAssertion(india,candidate).pass).toBe(false);
  });

  it("rejects an entire invalid, empty, repeated or contradictory model answer",async () => {
    for (const claims of [[],[claim,claim],[claim,{...claim,company:"AAPL"}],[{...claim,reason:"unverified"}]]) {
      const result = await generateVerifiedBrief(report, async () => ({claims}));
      expect(result.pass).toBe(false);
      expect(result).not.toHaveProperty("claims");
    }
    expect(checkModelOutput(report,{claims:[claim],conclusion:"unsupported"}).pass).toBe(false);
    expect(await generateVerifiedBrief(report,async () => {throw Error("private error");}))
      .toEqual({pass:false,code:"provider",reason:"The model returned no usable response."});
  });

  it("pins the version across provider latency and only emits server-rendered statements", async () => {
    const changing = structuredClone(report);
    const result = await generateVerifiedBrief(changing,async (_,input) => {
      const {company,runId,points} = JSON.parse(input);
      changing.runId = "refreshed";
      return {claims:[{company,runId,current:points.find((p:Assertion["current"]) => p.refId === claim.current.refId)}]};
    });
    expect(result).toMatchObject({pass:true,runId:claim.runId,claims:[
      {statement:"NVDA Revenue was $215.938B in FY2026.",references:[claim.current.refId]}]});
  });

  it("does not validate unsupported legacy sentences or guidance URLs",async () => {
    const db = await getRepository();
    for (const text of ["Revenue and net income were $215.938B","FY2026 revenue was $100B","Revenue was $215.938B in FY2024 and FY2026"])
      expect((await verifyClaim({text,ref_type:"fact",ref_id:claim.current.refId,claimed_value:"$215.938B"},"NVDA",db,"adversarial")).pass).toBe(false);
    const guidance = await verifyAndFilterClaimChecks([{company:"NVDA",claimId:"no-fact",quote:"Forecast",date:"2026",
      source:"Example",sourceUrl:"https://example.org",topic:"Revenue",assessment:"Met",type:"CLAIM_CHECK",
      guidanceVsActual:[{period:"FY2026",actual:"Met",guidance:"Growth",actualSourceUrl:"https://example.org"}]}],"NVDA",db,"adversarial");
    expect(guidance.verifiedClaims).toBe(0);
    expect(guidance.claimChecks).toHaveLength(0);
  });

  it("blocks publication of a legacy AI label and preserves the saved version", async () => {
    const db = await getRepository();
    const draft = structuredClone(report);
    draft.debate = {
      mode:"ai_grounded",
      bullCase:{arguments:[],overallStrength:9},bearCase:{arguments:[],overallStrength:1},
      judgeVerdict:{evidenceQuality:"HIGH",explanation:"Unsupported",mostImportantUnresolvedQuestion:"None"},
    };
    await expect(db.saveInvestigation(draft,{runId:"invalid-ai",publish:true,expectedCurrent:report.runId!}))
      .rejects.toThrow("Free-form AI debates");
    expect(await db.currentRunId(report.company)).toBe(report.runId);
  });
  it("checks the requested saved version over HTTP without changing production history", async () => {
    const db = await getRepository();
    const before = await db.getVerificationLogs("NVDA","production");
    const server = app.listen(0,"127.0.0.1");
    try {
      await once(server,"listening");
      const address = server.address();
      if (!address || typeof address === "string") throw Error("No port");
      const post = (run:string,body:unknown) => fetch("http://127.0.0.1:"+address.port+
        "/api/investigations/NVDA/versions/"+run+"/check",{
        method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
      expect((await post(claim.runId,claim)).status).toBe(200);
      expect((await post(claim.runId,{...claim,runId:"other"})).status).toBe(422);
      expect((await post("missing",claim)).status).toBe(404);
      expect(await db.getVerificationLogs("NVDA","production")).toEqual(before);
    } finally { server.close(); }
  });
});
