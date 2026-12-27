import {it,expect,vi} from "vitest";
import {readFileSync} from "node:fs";
import {normalizeEdgar} from "../../src/server/infrastructure/sources/live-edgar.js";
import {runFullPipeline} from "../../src/server/application/investigation-service.js";
import {preparePublication} from "../../src/server/infrastructure/db/publication.js";
import {buildCoreCalculations} from "../../src/server/domain/calculations.js";
import {detectAnomalies} from "../../src/server/domain/findings.js";
import {analysisEvidence} from "../../src/server/domain/analysis.js";
import {validSection,freeHighlights} from "../../src/server/infrastructure/llm/highlights.js";
const load=(name:string)=>JSON.parse(readFileSync("tests/filings/"+name+".json","utf8"));
const statements=load("statement-values");
it.each(Object.keys(statements))("matches two annual periods against the inline 10-K for %s",ticker=>{
  const data=load(ticker);
  const facts=normalizeEdgar(data,String(data.cik),ticker);
  for (const [end,expected] of Object.entries(statements[ticker])) {
    const rows=facts.filter(f=>f.period.endDate===end);
    expect(Object.fromEntries(rows.map(f=>[f.metric,f.value]))).toEqual(expected);
  }
});
it("checks Wipro evidence and rejects invalid analysis citations",async()=>{
  const {report}=preparePublication(await runFullPipeline("WIPRO"),{publish:true});
  expect(report.facts.map(f=>f.value)).toEqual([926240,890884,132655,132180,149316,169426,15603,14737,1414077,1281852,135901,117745,531385,456073].map(n=>n*1e6));
  const lines=analysisEvidence(report);
  expect(lines.filter(l=>l.flag)).toHaveLength(2);
  expect(lines[1].text).toContain("1.282× to 1.126×");
  expect(lines[3].text).toContain("15.42%");
  const answer={
    assessment:{text:"Profit rose but cash flow contracted.",sources:[1,2]},
    concern:{text:"Receivables outpaced revenue.",sources:[7]},
    counterpoint:{text:"Cash still exceeded earnings.",sources:[2]},
    question:{text:"Have collection periods lengthened?",sources:[4]}
  };
  expect(validSection(lines,answer.assessment)).toBe(true);
  expect(validSection(lines,{text:"Growing gaps between earnings and cash collection warrant scrutiny.",sources:[6,7]})).toBe(false);
  expect(validSection(lines,{text:"Liabilities as a share of assets grew, so the rising debt load warrants scrutiny.",sources:[5]})).toBe(false);
  expect(validSection(lines,{text:"Cash after spending fell, so cash depletion warrants scrutiny.",sources:[3]})).toBe(false);
  expect(validSection(lines,{text:"Cash conversion remains above net income.",sources:[2]})).toBe(false);
  expect(validSection(lines,{text:"Receivables share of revenue is above, so receivables timing warrants scrutiny.",sources:[4]})).toBe(false);
  expect(lines[0].summary).toContain("Earnings per unit of sales decreased");
  expect(validSection(lines,{text:"Improved earnings per unit of sales despite margin compression.",sources:[1]})).toBe(false);
  expect(validSection(lines,{text:"Receivables growth signals future write-offs.",sources:[7]})).toBe(false);
  for(const concern of [{...answer.concern,sources:[88]},{...answer.concern,sources:[2]},{...answer.concern,text:"Cash reserves expanded rapidly."},
    {...answer.concern,text:"Profit rose by 500% this year."},{...answer.concern,sources:[6,6]}])
    expect(validSection(lines,concern)).toBe(false);
  report.facts[0].sourceUrl="";
  expect(analysisEvidence(report)).toEqual([]);
});

it("withholds cross-year analysis when the version is wrong",async()=>{
  const {report}=preparePublication(await runFullPipeline("AAPL"),{publish:true});
  report.runId="unrelated";
  expect(analysisEvidence(report)).toEqual([]);
});

it("enforces free-only calls and withholds prose if review fails",async()=>{
  const {report}=preparePublication(await runFullPipeline("WIPRO"),{publish:true});
  const draft={
    concern:"Receivables outpaced revenue while operating cash flow lagged earnings, so collection timing warrants scrutiny, as the share of revenue is above.",

    question:"Did payment terms change?"};
  const reply=(obj:unknown)=>Response.json({choices:[{finish_reason:"stop",message:{content:JSON.stringify(obj)}}]});
  const fetchMock=vi.fn().mockResolvedValueOnce(reply(draft)).mockResolvedValueOnce(reply({supported:false}))
    .mockResolvedValueOnce(reply(draft)).mockResolvedValueOnce(reply({concern:true,question:true}));
  vi.stubGlobal("fetch",fetchMock);
  vi.stubEnv("OPENROUTER_API_KEY","test-key");
  try {
    const rejected=await freeHighlights(report);
    expect(rejected.pass).toBe(false);
    expect(rejected).not.toHaveProperty("analysis");
    expect(rejected).toHaveProperty("lines");
    const accepted=await freeHighlights(report);
    expect(accepted.pass).toBe(true);
    if(accepted.pass) {
      expect(accepted.analysis.concern?.text).toContain("cash flow growth lagged earnings growth");
      expect(accepted.analysis.concern?.text).toMatch(/warrants scrutiny\.$/);
      expect(accepted.analysis.concern?.sources).toContain(7);
      expect(accepted.analysis.assessment?.text).toContain("Earnings per unit of sales decreased");
    }
    for(const [,init] of fetchMock.mock.calls){
      const body=JSON.parse(init.body);
      expect(body.model).toMatch(/:free$/);
      expect(body.provider.max_price).toEqual({prompt:0,completion:0,request:0});
      expect(init.body).not.toContain(report.runId);
    }
  } finally {vi.unstubAllGlobals();vi.unstubAllEnvs();}
});

it.each(["MSFT","META","AMZN","TSLA","GOOGL"])("rechecks the six screens on the filed periods for %s",ticker=>{
  const raw=load(ticker);
  const facts=normalizeEdgar(raw,String(raw.cik),ticker);
  const [current,prior]=facts.filter(f=>f.metric==="revenue").map(f=>f.period);
  const core=buildCoreCalculations(ticker,facts,current,prior);
  expect(detectAnomalies(ticker,core).map(a=>a.rule)).toEqual(ticker==="AMZN"?
    ["cash_flow_quality_divergence","capex_absorption_stress"]:[]);
  if(ticker==="AMZN"){
    expect(core.find(c=>c.metric==="receivables_growth_yoy")?.value).toBeCloseTo(40.4/34.3-1,10);
    expect(core.find(c=>c.metric==="capex_to_ocf_ratio")?.value).toBeCloseTo(131819/139514,10);
  }
});

it("keeps both TCS components and checks the unrounded spread before displaying a flag",async()=>{
  const {report}=preparePublication(await runFullPipeline("TCS"),{publish:true});
  const growth=report.calculations.find(c=>c.metric==="receivables_growth_yoy")!;
  expect(growth.inputFactIds).toHaveLength(4);
  expect(growth.value).toBeCloseTo(67714/59046-1,12);
  expect(report.anomalies?.map(a=>a.rule)).toEqual(["receivables_outpacing_revenue"]);
  const lines=analysisEvidence(report);
  expect(lines.find(l=>l.flag)?.text).toContain("10.10 percentage points");
  expect(lines.find(l=>l.flag)?.references).toHaveLength(6);
  expect(lines.find(l=>l.title==="Balance sheet")?.references).toHaveLength(6);
  const [current,prior]=report.facts.filter(f=>f.metric==="revenue").map(f=>f.period);
  const partial=report.facts.filter(f=>f.factId!==growth.inputFactIds[3]);
  expect(buildCoreCalculations("TCS",partial,current,prior).some(c=>c.metric===growth.metric)).toBe(false);
});

it("keeps the Infosys cash flag distinct from its cash level",async()=>{
  const {report}=preparePublication(await runFullPipeline("INFY"),{publish:true});
  expect(report.anomalies?.map(a=>a.rule)).toEqual(["cash_flow_quality_divergence"]);
  const lines=analysisEvidence(report);
  expect(lines[1].summary).toContain("ABOVE");
  expect(lines.find(l=>l.title==="Balance sheet")?.references).toHaveLength(6);
});
