import {parseDocument} from "htmlparser2";
import {SaxesParser} from "saxes";
import type {Fact} from "../../../shared/types/index.js";
import {listings} from "./nse-directory.js";

export const nseDirectory=new Map(listings.map(([symbol,displayName,isin])=>[symbol,{symbol,displayName,isin}]));
type Listing=NonNullable<ReturnType<typeof nseDirectory.get>>;
type Filing={scope?:string;html?:string;xbrl:string;end:string;filed:string};
const unavailable="Unable to retrieve comparable audited annual filings from NSE in a supported format.";
export const metrics=[
  ["revenue","RevenueFromOperations","Income statement"],
  ["netIncome","ProfitLossForPeriod","Income statement"],
  ["operatingCashFlow","CashFlowsFromUsedInOperatingActivities","Cash flows"],
  ["capex","PurchaseOfPropertyPlantAndEquipmentClassifiedAsInvestingActivities","Cash flows"],
  ["assets","Assets","Balance sheet"],
  ["liabilities","Liabilities","Balance sheet"],
  ["receivables","TradeReceivablesCurrent","Balance sheet"]
] as const;

export const financialTags:Record<string,string[][]>={
  BANKING:[["interestEarned","InterestEarned"],["interestExpense","InterestExpended"],["bankIncome","Income"],
    ["netIncome","ProfitLossForThePeriod"],["deposits","Deposits","Balance sheet"],["advances","Advances","Balance sheet"],["assets","Assets","Balance sheet"]],
  GI:[["earnedPremium","PremiumEarned"],["writtenPremium","GrossPremiumsWritten"],["underwritingProfit","UnderwritingProfitOrLoss"],["netIncome","ProfitLossAfterTax"]],
  LI:[["netPremium","NetPremiumIncome"],["grossPremium","GrossPremiumIncome"],["benefitsPaid","BenefitsPaidNet"],["netIncome","ProfitLossAfterTaxAndExtraordinaryItems"]]
};
export function parseNseAnnual(xml:string,listing:Listing,company:string,filing:Filing,cik?:string):Fact[]{
  const reject=():never=>{throw Error(unavailable);};
  const year=Number(filing.end.slice(0,4)),start=(year-1)+"-04-01";
  if(filing.end!==year+"-03-31" || xml.length>3000000) reject();
  const format=archive.exec(filing.xbrl)?.[2]??"INDAS";
  const scope=filing.scope??"Consolidated";
  if(scope!=="Consolidated" && !(scope==="Standalone" && ["GI","LI","BANKING"].includes(format))) reject();
  const taxonomy=format==="INDAS"?"Ind AS":"NSE "+format;
  const fields=new Map<string,{value:string;unit?:string}>();
  const parser=new SaxesParser({xmlns:true});
  let contextId="",depth=0;
  const stack:{name:string;uri:string;ref:string;unit:string;text:string;nil:boolean}[]=[];
  parser.on("doctype",reject);
  parser.on("opentag",node=>{
    if(++depth>50) reject();
    const attr=(key:string)=>node.attributes[key]?.value;
    if(depth===2) contextId=attr("id")??"";
    if(["OneI","FourD","OneD"].includes(contextId) && ["segment","scenario"].includes(node.local)) reject();
    stack.push({name:node.local,uri:node.uri,ref:attr("contextRef"),unit:attr("unitRef"),
      text:"",nil:attr("xsi:nil")==="true" || attr("xsi:nil")==="1"});
  });
  parser.on("text",text=>{if(depth) stack[depth-1].text+=text;});
  parser.on("closetag",()=>{
    const n=stack.pop()!;
    let key="";
    if(depth===2 && n.ref && /^https?:\/\/www\.sebi\.gov\.in\/xbrl\/[\d-]+\/in-capmkt$/.test(n.uri))
      key=n.ref+"/"+n.name;
    if(n.uri==="http://www.xbrl.org/2003/instance" && ["FourD","OneD","OneI","INR"].includes(contextId) &&
      ["identifier","startDate","endDate","instant","measure"].includes(n.name)) key=contextId+"/"+n.name;
    if(key && !n.nil){
      if(fields.has(key)) reject();
      fields.set(key,{value:n.text.trim(),unit:n.unit});
    }
    if(depth--===2) contextId="";
  });
  try {parser.write(xml).close();} catch {return reject();}
  const get=(key:string)=>fields.get(key)?.value;
  if(cik?.startsWith("BSE-") && get("FourD/identifier")!==cik.slice(4)) reject();
  if(get("OneD/Symbol")!==listing.symbol || get("OneD/ISIN")!==listing.isin ||
     get("FourD/WhetherResultsAreAuditedOrUnaudited")!=="Audited" ||
     get("FourD/NatureOfReportStandaloneConsolidated")!==scope ||
     get("OneD/DateOfEndOfFinancialYear")!==filing.end || get("OneD/DateOfStartOfFinancialYear")!==start ||
     get("FourD/startDate")!==start || get("FourD/endDate")!==filing.end || get("OneI/instant")!==filing.end ||
     get("INR/measure")!=="iso4217:INR" || !get("FourD/identifier") ||
     get("FourD/identifier")!==get("OneI/identifier") || get("OneD/identifier")!==get("FourD/identifier")) reject();
  const selected=financialTags[format]??metrics;
  return collect(selected,company,listing,filing,taxonomy,scope,fields);
}

function collect(selected:readonly (readonly string[])[],company:string,listing:Listing,filing:Filing,taxonomy:string,scope:string,
  fields:Map<string,{value:string;unit?:string}>){
  const year=Number(filing.end.slice(0,4)),start=(year-1)+"-04-01";
  const facts:Fact[]=[];
  for(const [metric,tag,statement="Income statement"] of selected){
    const balance=statement==="Balance sheet";
    const cell=fields.get((balance?"OneI/":"FourD/")+tag);
    if(!cell) continue;
    const value=Number(cell.value);
    if(cell.unit!=="INR" || !/^-?\d+(\.\d+)?$/.test(cell.value) || !Number.isFinite(value) ||
      Math.abs(value)>Number.MAX_SAFE_INTEGER || (metric==="capex" && value<0)) continue;
    const lineItem=tag.replace(/([a-z])([A-Z])/g,"$1 $2");
    facts.push({company,metric,factId:company+"-"+metric.toUpperCase()+"-FY"+year,
      period:{label:"FY"+year,endDate:filing.end,kind:"annual"},unit:"INR",value,normalizedValue:value,
      type:"FACT",availability:"reported",statement,lineItem,accountingDefinition:taxonomy+" · "+lineItem,
      source:"NSE "+scope+" annual filing · "+listing.symbol+" · "+listing.isin,
      sourceUrl:filing.xbrl,filingDate:filing.filed,
      provenance:{taxonomy,tag,scale:1,originalValue:value,asOf:filing.filed,
        ...(balance?{}:{startDate:start}),policy:"NSE audited "+scope+" filing in INR. Each fiscal year uses its own filing."}});
  }
  if(!facts.some(f=>f.metric===selected[0][0] && (f.value??0)>0) || !facts.some(f=>f.metric==="netIncome")) throw Error(unavailable);
  return facts;
}

const archive=/^https:\/\/nsearchives\.nseindia\.(in|com)\/corporate\/xbrl\/INTEGRATED_FILING_(INDAS|BANKING|LI|GI)_[A-Za-z0-9_]+\.xml$/;
export async function download(url:string,signal:AbortSignal){
  const request=()=>fetch(url,{signal:AbortSignal.any([signal,AbortSignal.timeout(10000)]),redirect:"error",...(url.startsWith("https://api.bseindia.com/")?{headers:{Referer:"https://www.bseindia.com/"}}:{})});
  let response=await request().catch(()=>undefined);
  if(!response || response.status>=500){
    await response?.body?.cancel();
    if(signal.aborted) throw Error("Filing source unavailable.");
    await new Promise(resolve=>setTimeout(resolve,400));
    response=await request();
  }
  if(!response.ok || !response.body){
    await response.body?.cancel();
    throw Error(response.status===404?"Filing source unavailable. The exchange lists a filing but the archive document is missing.":"Filing source unavailable. The exchange did not return the requested filing.");
  }
  const reader=response.body.getReader();
  const chunks:Uint8Array[]=[];
  let bytes=0;
  while(true){
    const {done,value}=await reader.read();
    if(done) break;
    bytes+=value.length;
    if(bytes>3000000){await reader.cancel();throw Error(unavailable);}
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

let active=0;
export async function fetchNseFacts(company:string,cik:string){
  const symbol=company.replace(/\.NS$/,"");
  const listing=nseDirectory.get(symbol);
  if(!listing || (cik.startsWith("NSE-") && cik!=="NSE-"+listing.isin)) throw Error(unavailable);
  if(active>=4) throw Error("Filing source is busy. Try again shortly.");
  active++;
  try {
    const signal=AbortSignal.timeout(30000);
    const filings=new Map<string,Filing & {timestamp:number}>();
    const standalone=new Map<string,Filing & {timestamp:number}>();
    for(let page=1;page<=3;page++){
      const url="https://www.nseindia.in/api/integrated-filing-results?index=equities&symbol="+encodeURIComponent(symbol)+(page===1?"":"&page="+page);
      const index=JSON.parse(await download(url,signal));
      if(!Array.isArray(index.data)) throw Error(unavailable);
      for(const row of index.data){
        // The index describes the quarter. Only FourD inside the XML
        // identifies the audit status of the full fiscal year.
        if(row.symbol!==symbol || !["Consolidated","Standalone"].includes(row.consolidated) ||
          !/^31-MAR-\d{4}$/.test(row.qe_Date)) continue;
        const target=row.consolidated==="Consolidated"?filings:standalone;
        if(target===standalone && !/INTEGRATED_FILING_(GI|LI|BANKING)_/.test(row.xbrl)) continue;
        const end=row.qe_Date.slice(-4)+"-03-31";
        // Revised filings may have no broadcast date. Preserve their priority.
        const timestamp=row.revised_Date || row.broadcast_Date;
        const date=Date.parse(String(timestamp)+" UTC");
        if(!Number.isFinite(date)) throw Error(unavailable);
        const filed=new Date(date).toISOString().slice(0,10);
        if(filed<end) throw Error(unavailable);
        if(!target.has(end) || target.get(end)!.timestamp<date)
          target.set(end,{end,filed,xbrl:row.xbrl,html:row.ixbrl,scope:row.consolidated,timestamp:date});
      }
      if(filings.size>=2 || page*index.size>=index.totalCount) break;
    }
    const newest=(set:Map<string,Filing>)=>[...set.keys()].sort().at(-1)??"";
    const pair=[...(newest(filings)>=newest(standalone)?filings:standalone).values()].sort((a,b)=>b.end.localeCompare(a.end)).slice(0,2);
    if(pair.length!==2 || pair.some(f=>!archive.test(f.xbrl) || archive.exec(f.xbrl)?.[2]!==archive.exec(pair[0].xbrl)?.[2]) ||
       Number(pair[0].end.slice(0,4))-Number(pair[1].end.slice(0,4))!==1) throw Error(unavailable);
    const rows=await Promise.all(pair.map(async f=>{
      let xml:string;
      try {xml=await download(f.xbrl,signal);}
      catch(error){
        if(!f.html || !/^https:\/\/nsearchives\.nseindia\.(in|com)\/corporate\/ixbrl\/INTEGRATED_FILING_INDAS_[\d_]+_iXBRL_WEB\.html$/.test(f.html)
          || archive.exec(f.xbrl)?.[2]!=="INDAS") throw error;
        return parseAnnualHtml(await download(f.html,signal),listing,company,{...f,xbrl:f.html},cik);
      }
      return parseNseAnnual(xml,listing,company,f,cik);
    }));
    return rows.flat();
  } catch(e){
    if(e instanceof Error && (e.message===unavailable || e.message.startsWith("Filing source unavailable."))) throw e;
    throw Error("Filing source unavailable. NSE did not return readable annual filings. Try again later.");
  } finally {active--;}
}

export type DomNode = { type: string; data?: string; name?: string; attribs?: Record<string, string>; children?: DomNode[] };

export function collectElementsByTag(roots: DomNode[], tagName: string, caseSensitive = false): DomNode[] {
  const target = caseSensitive ? tagName : tagName.toLowerCase();
  const matches: DomNode[] = [];
  const stack: DomNode[] = [...roots].reverse();
  while (stack.length) {
    const node = stack.pop()!;
    if (node.type !== "tag") continue;
    const name = caseSensitive ? node.name : node.name?.toLowerCase();
    if (name === target) matches.push(node);
    const children = node.children ?? [];
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
  }
  return matches;
}

export function elementText(node: DomNode): string {
  const parts: string[] = [];
  const stack: DomNode[] = [node];
  while (stack.length) {
    const item = stack.pop()!;
    if (item.type === "text") {
      if (item.data) parts.push(item.data);
    } else if (item.type === "tag" || item.type === "cdata" || item.type === "root") {
      const children = item.children ?? [];
      for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
    }
  }
  return parts.join("");
}

function tableRowText(tr: DomNode): string {
  const parts: string[] = [];
  const stack: (DomNode | string)[] = [...(tr.children ?? [])].reverse();
  while (stack.length) {
    const item = stack.pop()!;
    if (typeof item === "string") {
      parts.push(item);
      continue;
    }
    if (item.type === "text") {
      if (item.data) parts.push(item.data);
    } else if (item.type === "tag") {
      const tag = item.name?.toLowerCase() ?? "";
      // Exclude nested tables, scripts, and styles so inner markup cannot corrupt outer row text.
      if (tag === "table" || tag === "script" || tag === "style") continue;
      stack.push(" ");
      const children = item.children ?? [];
      for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
      stack.push(" ");
    }
  }
  return parts.join("").replace(/\s+/g, " ").trim();
}

// Exchange-rendered version of the same index entry. Never substitute a superseded filing.
export function parseAnnualHtml(html:string,listing:Listing,company:string,filing:Filing,cik:string){
  const year=Number(filing.end.slice(0,4));
  if(html.length>3000000) throw Error(unavailable);
  const doc=parseDocument(html);
  const rows=collectElementsByTag(doc.children as DomNode[],"tr").map(tableRowText);
  const required=["NSE Symbol "+listing.symbol,"ISIN "+listing.isin,"Description of presentation currency INR (in Actuals)",
    "Date of start of financial year 01-Apr-"+(year-1),"Date of end of financial year 31-Mar-"+year,
    "A Date of start of reporting period 01-Jan-"+year+" 01-Apr-"+(year-1),
    "B Date of end of reporting period 31-Mar-"+year+" 31-Mar-"+year,
    "Nature of report standalone or consolidated Consolidated"];
  if(cik.startsWith("BSE-")) required.push("Scrip Code "+cik.slice(4));
  if(filing.end!==year+"-03-31" || !required.every(v=>rows.includes(v)) ||
    !rows.some(v=>/^C Whether results are audited or unaudited (Un)?Audited Audited$/i.test(v)) ||
    rows.some(v=>v.startsWith("C Whether results are audited or unaudited ") && !v.endsWith(" Audited")) ||
    !rows.includes("D Nature of report standalone or consolidated Consolidated Consolidated")) throw Error(unavailable);
  const fields=new Map<string,{value:string;unit:string}>();
  const labels=["Revenue from operations","16 Total profit (loss) for period","Net cash flows from (used in) operating activities",
    "Purchase of property, plant and equipment","Total assets","Total liabilities","Trade receivables, current"];
  metrics.forEach(([,tag,statement],i)=>{
    const values=rows.filter(r=>r.startsWith(labels[i]+" ")).map(r=>r.slice(labels[i].length+1).split(" "));
    if(!values.length || values.some(v=>v.length!==(i<2?2:1) || v.at(-1)!==values[0].at(-1))) return;
    fields.set((statement==="Balance sheet"?"OneI/":"FourD/")+tag,{value:values[0].at(-1)!,unit:"INR"});
  });
  return collect(metrics,company,listing,filing,"Ind AS","Consolidated",fields);
}
