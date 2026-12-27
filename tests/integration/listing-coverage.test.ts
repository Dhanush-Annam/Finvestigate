import {afterEach,expect,it,vi} from "vitest";
import {nseDirectory,parseNseAnnual} from "../../src/server/infrastructure/sources/nse.js";
import {resolveCik,searchCompanies} from "../../src/server/infrastructure/sources/live-cik.js";
import {fetchLiveCompanyFacts,normalizeEdgar} from "../../src/server/infrastructure/sources/live-edgar.js";
import {runFullPipeline} from "../../src/server/application/investigation-service.js";
import {preparePublication} from "../../src/server/infrastructure/db/publication.js";
import {analysisEvidence} from "../../src/server/domain/analysis.js";

afterEach(()=>vi.unstubAllGlobals());
const listing=nseDirectory.get("HCLTECH")!;
const filing=(year:number)=>({end:year+"-03-31",filed:year+"-04-21",
  xbrl:"https://nsearchives.nseindia.in/corporate/xbrl/INTEGRATED_FILING_INDAS_"+year+"_WEB.xml"});
function xml(year:number){
  const end=year+"-03-31",start=(year-1)+"-04-01";
  const fact=(ref:string,tag:string,value:string|number)=>
    '<n:'+tag+' contextRef="'+ref+'" unitRef="INR">'+value+'</n:'+tag+'>';
  const context=(ref:string,period:string)=>'<context id="'+ref+'"><entity><identifier>532281</identifier></entity><period>'+period+'</period></context>';
  return '<xbrl xmlns="http://www.xbrl.org/2003/instance" xmlns:n="http://www.sebi.gov.in/xbrl/2026-01-31/in-capmkt">'+
    context("OneD","<startDate>"+year+"-01-01</startDate><endDate>"+end+"</endDate>")+
    context("FourD","<startDate>"+start+"</startDate><endDate>"+end+"</endDate>")+
    context("OneI","<instant>"+end+"</instant>")+
    '<unit id="INR"><measure>iso4217:INR</measure></unit>'+
    fact("OneD","Symbol",listing.symbol)+fact("OneD","ISIN",listing.isin)+
    fact("OneD","DateOfStartOfFinancialYear",start)+fact("OneD","DateOfEndOfFinancialYear",end)+
    fact("FourD","WhetherResultsAreAuditedOrUnaudited","Audited")+
    fact("FourD","NatureOfReportStandaloneConsolidated","Consolidated")+
    fact("OneD","RevenueFromOperations",999)+fact("FourD","RevenueFromOperations",year===2026?130144e7:117055e7)+
    fact("FourD","ProfitLossForPeriod",year===2026?16652e7:17399e7)+
    fact("FourD","CashFlowsFromUsedInOperatingActivities",year===2026?19975e7:22261e7)+
    fact("OneI","Assets",100000e7)+"</xbrl>";
}
it("finds explicit NSE symbols independently of the SEC directory",async()=>{
  expect(nseDirectory.size).toBeGreaterThan(2000);
  expect(await resolveCik("HCLTECH.NS")).toMatchObject({ticker:"HCLTECH.NS",cik:"NSE-INE860A01027"});
  expect(await resolveCik("INFY.NS")).toMatchObject({ticker:"INFY",cik:"BSE-500209"});
  expect(await resolveCik("M&M.NS")).toMatchObject({ticker:"M&M.NS"});
  vi.stubGlobal("fetch",vi.fn(async()=>Response.json([
    ...Array.from({length:12},(_,i)=>({ticker:"TEST"+i,title:"Partial Example Industries "+i,cik_str:12+i})),
    {ticker:"EXACT",title:"Example Industries",cik_str:999}
  ])));
  expect((await searchCompanies("Example Industries"))[0].ticker).toBe("EXACT");
  expect((await searchCompanies("HCL Technologies"))[0].ticker).toBe("HCLTECH.NS");
});
it("checks the listing, unit, dimensions, period and consolidation before normalizing INR",()=>{
  const parse=(value:string)=>parseNseAnnual(value,listing,"HCLTECH.NS",filing(2026));
  expect(parse(xml(2026))[0].value).toBe(130144e7);
  for(const [from,to] of [["Audited","Un-Audited"],["Consolidated","Standalone"],["iso4217:INR","iso4217:USD"],
    ["2025-04-01","2025-06-01"],[listing.isin,"OTHER"],["<entity>","<entity><segment/>"],["HCLTECH","WRONG"]])
    expect(()=>parse(xml(2026).replace(from,to))).toThrow();
  expect(()=>parse("<!DOCTYPE xbrl>"+xml(2026))).toThrow();
});
it("pages through filings, skips quarters and publishes a traceable NSE report",async()=>{
  const send=vi.fn(async(url:string)=>{
    const year=url.includes("page=2")?2025:2026;
    if(url.endsWith(".xml")) return new Response(xml(url.includes("_2025_")?2025:2026));
    return Response.json({size:1,totalCount:2,data:[{symbol:"HCLTECH",audited:"Un-Audited",consolidated:"Consolidated",
      qe_Date:"31-MAR-"+year,broadcast_Date:"21-Apr-"+year+" 12:01:00",xbrl:filing(year).xbrl}]});
  });
  vi.stubGlobal("fetch",send);
  const {report}=preparePublication(await runFullPipeline("HCLTECH.NS"),{publish:true});
  expect(report.version).toMatchObject({source:"nse",standard:"Ind AS",currency:"INR"});
  expect(analysisEvidence(report)[1].references).toHaveLength(4);
  expect(send).toHaveBeenCalledTimes(4);
});
it("does not follow untrusted archive hosts",async()=>{
  const send=vi.fn(async()=>Response.json({size:20,totalCount:2,data:[2026,2025].map(year=>({
    symbol:"HCLTECH",audited:"Audited",consolidated:"Consolidated",qe_Date:"31-MAR-"+year,
    broadcast_Date:"21-Apr-"+year+" 12:01:00",xbrl:"https://example.org/filing.xml"}))}));
  vi.stubGlobal("fetch",send);
  await expect(runFullPipeline("HCLTECH.NS")).rejects.toThrow("comparable");
  expect(send).toHaveBeenCalledTimes(1);
});
it("prefers consolidated total revenue over a narrower customer-contract amount",()=>{
  const tag=(val:number)=>({units:{USD:[{val,form:"10-K",fp:"FY",fy:2026,start:"2025-02-01",end:"2026-01-31",filed:"2026-03-13",accn:"0000104169-26-000055"}]}});
  const facts=normalizeEdgar({cik:104169,facts:{"us-gaap":{Revenues:tag(713163e6),
    RevenueFromContractWithCustomerExcludingAssessedTax:tag(706413e6)}}},"104169","WMT");
  expect(facts[0].value).toBe(713163e6);
});
it("declines incomplete US bank filings and stale annual facts",async()=>{
  const issuer={cik:"0000012345",sic:"6021",filings:{recent:{form:["10-K"],reportDate:["2026-01-31"]}}};
  vi.stubGlobal("fetch",vi.fn().mockResolvedValueOnce(Response.json(issuer))
    .mockResolvedValueOnce(Response.json({...issuer,sic:"5010"})).mockResolvedValueOnce(Response.json({cik:12345,facts:{}})));
  await expect(fetchLiveCompanyFacts(issuer.cik,"TEST","Test")).rejects.toThrow("Sector-specific");
  await expect(fetchLiveCompanyFacts(issuer.cik,"TEST","Test")).rejects.toThrow("latest two");
});

it("requests a neutral observation and still requires review when no signal fired",async()=>{
  const {freeHighlights}=await import("../../src/server/infrastructure/llm/highlights.js");
  const {report}=preparePublication(await runFullPipeline("WIPRO"),{publish:true});
  report.findings=[];
  vi.stubEnv("OPENROUTER_API_KEY","fake");
  const reply=(data:unknown)=>Response.json({choices:[{message:{content:JSON.stringify(data)}}]});
  const draft={observation:"Revenue increased while net margin decreased.",question:"Which revenue categories increased?"};
  const send=vi.fn().mockResolvedValueOnce(reply(draft)).mockResolvedValueOnce(reply({observation:false,question:true}))
    .mockResolvedValueOnce(reply(draft)).mockResolvedValueOnce(reply({observation:true,question:true}));
  vi.stubGlobal("fetch",send);
  expect((await freeHighlights(report)).pass).toBe(false);
  const result=await freeHighlights(report);
  expect(result.pass).toBe(true);
  expect(JSON.parse(send.mock.calls[0][1].body).messages[0].content).toContain("observation");
  if(result.pass) expect(result.analysis.concern?.text).toBe(draft.observation);
});

it("uses the revision date when NSE leaves the broadcast date blank",async()=>{
  const original=filing(2026).xbrl.replace("2026","original");
  const rows=[2026,2025].map(year=>({symbol:"HCLTECH",consolidated:"Consolidated",
    qe_Date:"31-MAR-"+year,broadcast_Date:"21-Apr-"+year+" 12:01:00",xbrl:year===2026?original:filing(year).xbrl}));
  const send=vi.fn(async(url:string)=>{
    if(url.endsWith(".xml")) return new Response(xml(url.includes("_2025_")?2025:2026));
    return Response.json({size:20,totalCount:3,data:[...rows,{...rows[0],broadcast_Date:null,
      revised_Date:"15-JUL-2026 20:33:14",xbrl:filing(2026).xbrl}]});
  });
  vi.stubGlobal("fetch",send);
  const result=await runFullPipeline("HCLTECH.NS");
  expect(result.facts.find(f=>f.metric==="revenue" && f.period.label==="FY2026"))
    .toMatchObject({filingDate:"2026-07-15",sourceUrl:filing(2026).xbrl});
  expect(send.mock.calls.flat()).not.toContain(original);
});

it("withholds SEC comparisons that switch earnings definitions",async()=>{
  const row=(year:number)=>({val:100,form:"10-K",fp:"FY",fy:year,start:year+"-01-01",
    end:year+"-12-31",filed:(year+1)+"-02-01",accn:"0000012345-26-00000"+(year-2020)});
  const tag=(...years:number[])=>({units:{USD:years.map(row)}});
  const issuer={cik:"0000012345",sic:"5010",filings:{recent:{form:["10-K","10-K"],reportDate:["2025-12-31","2024-12-31"]}}};
  vi.stubGlobal("fetch",vi.fn().mockResolvedValueOnce(Response.json(issuer))
    .mockResolvedValueOnce(Response.json({cik:12345,facts:{"us-gaap":{
      Revenues:tag(2025,2024),ProfitLoss:tag(2025),NetIncomeLoss:tag(2024)}}})));
  await expect(fetchLiveCompanyFacts(issuer.cik,"TEST","Test")).rejects.toThrow("definitions");
});

it("blocks reversed directions on cited metrics",async()=>{
  const {validSection}=await import("../../src/server/infrastructure/llm/highlights.js");
  const lines=[{title:"Sales",summary:"Revenue increased, net income decreased.",text:"",references:[]}];
  expect(validSection(lines,{sources:[1],text:"Revenue decreased while net income rose."})).toBe(false);
  expect(validSection(lines,{sources:[1],text:"Revenue rose while net income fell."})).toBe(true);
});

it("opens BSE codes and symbols without relying on US ticker resolution",async()=>{
  expect(await resolveCik("ASMTEC.BO")).toMatchObject({cik:"BSE-526433",ticker:"526433.BO"});
  expect((await searchCompanies("BSE:526433"))[0]).toMatchObject({ticker:"526433.BO",market:"IN"});
});

it.each([["BANKING","InterestEarned","ProfitLossForThePeriod","interestEarned"],
  ["LI","NetPremiumIncome","ProfitLossAfterTaxAndExtraordinaryItems","netPremium"],
  ["GI","PremiumEarned","ProfitLossAfterTax","earnedPremium"]])("compares %s filings without industrial tests",async(format,tag,profit,metric)=>{
  vi.stubGlobal("fetch",vi.fn(async(url:string)=>{
    if(url.endsWith(".xml")) return new Response(xml(url.includes("_2025_")?2025:2026)
      .replaceAll("RevenueFromOperations",tag).replaceAll("ProfitLossForPeriod",profit));
    return Response.json({size:20,totalCount:2,data:[2026,2025].map(year=>({symbol:"HCLTECH",
      consolidated:"Consolidated",qe_Date:"31-MAR-"+year,broadcast_Date:"21-Apr-"+year+" 12:01:00",
      xbrl:filing(year).xbrl.replace("INDAS",format)}))});
  }));
  const {report}=preparePublication(await runFullPipeline("HCLTECH.NS"),{publish:true});
  expect(report.facts[0].metric).toBe(metric);
  expect(report.calculations.some(c=>c.metric===metric+"_growth_yoy")).toBe(true);
  expect(report.anomalies).toEqual([]);
  expect(report.screening?.some(s=>s.status==="available")).toBe(false);
  expect(analysisEvidence(report).map(l=>l.references.length)).toEqual(Array(analysisEvidence(report).length).fill(2));
  expect(analysisEvidence(report).length).toBeGreaterThanOrEqual(2);
});

it("reads only annual values from the exchange rendering and rejects wrong scopes",async()=>{
  const {parseAnnualHtml}=await import("../../src/server/infrastructure/sources/nse.js");
  const html=["NSE Symbol HCLTECH","ISIN "+listing.isin,"Description of presentation currency INR (in Actuals)",
    "Date of start of financial year 01-Apr-2025","Date of end of financial year 31-Mar-2026",
    "A Date of start of reporting period 01-Jan-2026 01-Apr-2025",
    "B Date of end of reporting period 31-Mar-2026 31-Mar-2026",
    "Nature of report standalone or consolidated Consolidated",
    "C Whether results are audited or unaudited Unaudited Audited",
    "D Nature of report standalone or consolidated Consolidated Consolidated",
    "Revenue from operations 100 500","16 Total profit (loss) for period 10 40"
  ].map(v=>"<tr><td>"+v+"</td></tr>").join("");
  const read=(x:string)=>parseAnnualHtml(x,listing,"HCLTECH.NS",filing(2026),"NSE-"+listing.isin);
  expect(read(html).map(f=>f.value)).toEqual([500,40]);
  const archive="https://nsearchives.nseindia.in/corporate/ixbrl/INTEGRATED_FILING_INDAS_1234_01042026120000_iXBRL_WEB.html";
  const send=vi.fn(async(url:string)=>{
    if(url===archive) return new Response(html);
    if(url===filing(2026).xbrl) return new Response(null,{status:404});
    if(url===filing(2025).xbrl) return new Response(xml(2025));
    return Response.json({size:20,totalCount:2,data:[2026,2025].map(year=>({
      symbol:"HCLTECH",consolidated:"Consolidated",qe_Date:"31-MAR-"+year,
      broadcast_Date:"21-Apr-"+year+" 12:01:00",xbrl:filing(year).xbrl,ixbrl:archive}))});
  });
  vi.stubGlobal("fetch",send);
  const report=await runFullPipeline("HCLTECH.NS");
  expect(report.facts[0]).toMatchObject({sourceUrl:archive,value:500});
  expect(send).toHaveBeenCalledTimes(4);
  for(const value of ["Consolidated","Audited",listing.isin,"INR","01-Apr-2025"])
    expect(()=>read(html.replaceAll(value,"wrong"))).toThrow();
});

it("parses nested, malformed, entity-encoded, and script-bearing NSE HTML safely and enforces size and redirect limits",async()=>{
  const {parseAnnualHtml,download}=await import("../../src/server/infrastructure/sources/nse.js");
  const baseRows=["NSE Symbol HCLTECH","ISIN "+listing.isin,"Description of presentation currency INR (in Actuals)",
    "Date of start of financial year 01-Apr-2025","Date of end of financial year 31-Mar-2026",
    "A Date of start of reporting period 01-Jan-2026 01-Apr-2025",
    "B Date of end of reporting period 31-Mar-2026 31-Mar-2026",
    "Nature of report standalone or consolidated Consolidated",
    "C Whether results are audited or unaudited Unaudited Audited",
    "D Nature of report standalone or consolidated Consolidated Consolidated"];
  // Nested inner table, script/comment noise, HTML entity spaces, and unclosed trailing row.
  const nestedHtml="<table>"+baseRows.map(v=>"<tr><td>"+v.replace(" ","&nbsp;")+"</td></tr>").join("")+
    "<tr><td>Revenue&nbsp;from&nbsp;operations<script>999999</script><!--noise--><td>100</td><td>500</td>"+
    "<table><tr><td>Revenue from operations</td><td>999</td><td>999</td></tr></table></tr>"+
    "<tr><td>16 Total profit (loss) for period</td><td>10</td><td>40</td></tr>"+
    "<tr><td>unclosed trailing row";
  // Duplicate conflicting inner row with identical label must be rejected rather than silently merged.
  expect(()=>parseAnnualHtml(nestedHtml,listing,"HCLTECH.NS",filing(2026),"NSE-"+listing.isin)).toThrow();
  const cleanNestedHtml="<table>"+baseRows.map(v=>"<tr><td>"+v.replace(" ","&nbsp;")+"</td></tr>").join("")+
    "<tr><td>Revenue&nbsp;from&nbsp;operations<script>999999</script><!--noise--></td><td>100</td><td>500</td>"+
    "<td><table><tr><td>Note</td><td>ignored</td></tr></table></td></tr>"+
    "<tr><td>16 Total profit (loss) for period</td><td>10</td><td>40</td>"+
    "<tr><td>unclosed trailing row";
  expect(parseAnnualHtml(cleanNestedHtml,listing,"HCLTECH.NS",filing(2026),"NSE-"+listing.isin).map(f=>f.value)).toEqual([500,40]);
  // Oversize HTML must be rejected before parsing.
  expect(()=>parseAnnualHtml("<tr><td>x</td></tr>".repeat(200000),listing,"HCLTECH.NS",filing(2026),"NSE-"+listing.isin)).toThrow();
  // Unclosed <tr> flood must finish quickly without regex backtracking.
  const unclosedFlood="<tr><td>x</td>".repeat(5000);
  expect(()=>parseAnnualHtml(unclosedFlood,listing,"HCLTECH.NS",filing(2026),"NSE-"+listing.isin)).toThrow();
  // download() must refuse redirects (redirect: "error") and enforce the 3 MB streaming cap.
  const redirectSpy=vi.fn(async(_url:string,init?:RequestInit)=>{
    expect(init?.redirect).toBe("error");
    throw new TypeError("redirect mode is set to error");
  });
  vi.stubGlobal("fetch",redirectSpy);
  await expect(download(filing(2026).xbrl,AbortSignal.timeout(5000))).rejects.toThrow();
  const hugeStream=new ReadableStream({
    start(controller){
      controller.enqueue(new Uint8Array(1_600_000));
      controller.enqueue(new Uint8Array(1_600_000));
      controller.close();
    }
  });
  vi.stubGlobal("fetch",vi.fn(async()=>new Response(hugeStream,{status:200})));
  await expect(download(filing(2026).xbrl,AbortSignal.timeout(5000))).rejects.toThrow("comparable");
});

it("checks BSE identifiers, directions and numeric scales",async()=>{
  const {parseBseAnnual,bseDirectory}=await import("../../src/server/infrastructure/sources/bse.js");
  const b=bseDirectory.find(x=>x.code==="526433")!;
  const ctx=(id:string,period:string)=>"<xbrli:context id='"+id+"'><xbrli:identifier>526433</xbrli:identifier>"+period+"</xbrli:context>";
  const field=(id:string,name:string,val:string)=>"<ix:nonNumeric contextRef='"+id+"' name='in-capmkt:"+name+"'>"+val+"</ix:nonNumeric>";
  const html="<html xmlns:in-capmkt='http://www.sebi.gov.in/xbrl/2026-01-31/in-capmkt'>"+
    ctx("OneD","")+ctx("OneI","<xbrli:instant>2026-03-31</xbrli:instant>")+
    ctx("FourD","<xbrli:startDate>2025-04-01</xbrli:startDate><xbrli:endDate>2026-03-31</xbrli:endDate>")+
    "<xbrli:unit id='INR'><xbrli:measure>iso4217:INR</xbrli:measure></xbrli:unit>"+
    field("OneD","ISIN",b.isin)+field("OneD","ScripCode",b.code)+
    field("FourD","WhetherResultsAreAuditedOrUnaudited","Audited")+
    field("FourD","NatureOfReportStandaloneConsolidated","Standalone")+
    "<ix:nonFraction name='in-capmkt:RevenueFromOperations' contextRef='FourD' unitRef='INR' scale='5'>5,085.11</ix:nonFraction>"+
    "<ix:nonFraction name='in-capmkt:ProfitLossForPeriod' contextRef='FourD' unitRef='INR' sign='-' scale='5'>23.45</ix:nonFraction></html>";
  const parse=(x:string)=>parseBseAnnual(x,b,{year:2026,scope:"Standalone",url:"https://www.bseindia.com/",filed:"2026-05-01"});
  expect(parse(html).map(f=>f.value)).toEqual([508511000,-2345000]);
  // Deeply nested wrapper elements must not overflow the call stack during iterative traversal.
  const deepOpen="<div>".repeat(4000),deepClose="</div>".repeat(4000);
  expect(parse(deepOpen+html+deepClose).map(f=>f.value)).toEqual([508511000,-2345000]);
  // Oversize BSE HTML must be rejected before parsing.
  expect(()=>parse(html+" ".repeat(3_000_001))).toThrow();
  for(const key of [b.isin,b.code,"Standalone","iso4217:INR","2025-04-01","Audited"])
    expect(()=>parse(html.replaceAll(key,"bad"))).toThrow();
});

it("uses the SEC annual archive for a bank with a truncated recent index",async()=>{
  const cik="0000012345";
  const recent={form:["10-K"],reportDate:["2025-12-31"],filingDate:["2026-02-10"]};
  const files=[{name:"CIK"+cik+"-submissions-001.json",filingFrom:"2025-01-01",filingTo:"2025-04-30"}];
  const tag={units:{USD:[2025,2024].map(y=>({form:"10-K",fp:"FY",fy:y,accn:"0000012345-25-00000"+(y-2020),
    start:y+"-01-01",end:y+"-12-31",filed:(y+1)+"-02-10",val:y}))}};
  const send=vi.fn().mockResolvedValueOnce(Response.json({cik,sic:"6021",filings:{recent,files}}))
    .mockResolvedValueOnce(Response.json({form:["10-K"],reportDate:["2024-12-31"]}))
    .mockResolvedValueOnce(Response.json({cik:12345,facts:{"us-gaap":{InterestIncomeExpenseNet:tag,NetIncomeLoss:tag}}}));
  vi.stubGlobal("fetch",send);
  const facts=await fetchLiveCompanyFacts(cik,"TEST","Test");
  expect(facts?.map(f=>f.metric)).toEqual(["netInterestIncome","netIncome","netInterestIncome","netIncome"]);
  expect(send.mock.calls[1][0]).toContain(files[0].name);
});

it("traces signed underwriting results and omits ratios with zero premiums",async()=>{
  const {buildCoreCalculations}=await import("../../src/server/domain/calculations.js");
  const facts=[2026,2025].flatMap(year=>parseNseAnnual(xml(year)
    .replaceAll("RevenueFromOperations","PremiumEarned").replaceAll("ProfitLossForPeriod","ProfitLossAfterTax")
    .replaceAll("CashFlowsFromUsedInOperatingActivities","UnderwritingProfitOrLoss")
    .replace(String(19975e7),String(-19975e7)),listing,"HCLTECH.NS",
    {...filing(year),xbrl:filing(year).xbrl.replace("INDAS","GI")}));
  const current=facts[0].period,prior=facts.at(-1)!.period;
  const ratios=()=>buildCoreCalculations("HCLTECH.NS",facts,current,prior).filter(c=>c.metric==="underwritingShare");
  expect(ratios()[0].value).toBeCloseTo(-19975/130144);
  expect(ratios()[0].inputFactIds).toHaveLength(2);
  facts[0].value=0;
  facts[0].provenance!.originalValue=0;
  expect(ratios().map(c=>c.period.label)).toEqual(["FY2025"]);
});
