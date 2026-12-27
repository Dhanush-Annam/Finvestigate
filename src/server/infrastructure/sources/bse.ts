import {parseDocument} from "htmlparser2";
import type {Fact} from "../../../shared/types/index.js";
import {listings} from "./bse-directory.js";
import {collectElementsByTag,download,elementText,metrics,financialTags,type DomNode} from "./nse.js";
import {resolveReviewedIsin} from "../../domain/reviewed-overrides.js";

export const bseDirectory=listings.map(([code,symbol,displayName,isin])=>({
  code,symbol,displayName,isin,ticker:code+".BO",cik:"BSE-"+code
}));
type Listing=typeof bseDirectory[number];
type Filing={year:number;scope:string;url:string;filed:string};
const unavailable="Unable to retrieve comparable audited BSE annual filings for this listing.";
function requireValue(condition:unknown):asserts condition {
  if(!condition) throw Error(unavailable);
}

export function parseBseAnnual(html:string,listing:Listing,filing:Filing):Fact[]{
  const {year,scope,url,filed}=filing;
  const start=year-1+"-04-01",end=year+"-03-31";
  requireValue(html.length<=3000000 && /xmlns:in-capmkt=['"]https?:\/\/www\.sebi\.gov\.in\/xbrl\/[\d-]+\/in-capmkt['"]/.test(html));
  const doc=parseDocument(html,{xmlMode:true});
  const roots=doc.children as DomNode[];
  const tags=(name:string)=>collectElementsByTag(roots,name,true);
  // Some historical BSE Other filings use a zero context identifier.
  // Require all three to agree, plus the filed scrip code, ISIN and archive path.
  const other=url.includes("/IFOtherthanDuplicateUploadDocument/");
  const identifiers=new Set<string>();
  const nodes=tags("xbrli:context");
  for(const id of ["OneD","FourD","OneI"]){
    const matches=nodes.filter(n=>n.attribs?.id===id);
    requireValue(matches.length===1);
    const content=matches[0].children??[];
    const field=(key:string)=>collectElementsByTag(content,"xbrli:"+key,true);
    const has=(key:string,value:string)=>field(key).length===1 && elementText(field(key)[0])===value;
    requireValue(!field("segment").length && !field("scenario").length && field("identifier").length===1);
    identifiers.add(elementText(field("identifier")[0]));
    if(id==="FourD") requireValue(has("startDate",start)&&has("endDate",end));
    if(id==="OneI") requireValue(has("instant",end));
  }
  const placeholder=other && identifiers.has("0") && url.includes("/IFOtherthan_"+listing.code+"_");
  requireValue(identifiers.size===1 && (identifiers.has(listing.code)||placeholder));
  const units=tags("xbrli:unit").filter(n=>n.attribs?.id==="INR");
  requireValue(units.length===1 && elementText(units[0]).trim()==="iso4217:INR");
  const descriptions=tags("ix:nonNumeric");
  function verify(key:string,ref:string,expected:string){
    const selected=descriptions.filter(n=>n.attribs?.name==="in-capmkt:"+key && n.attribs?.contextRef===ref);
    requireValue(selected.length && selected.every(n=>elementText(n).trim()===expected));
  }
  verify("ScripCode","OneD",listing.code);
  const isin=resolveReviewedIsin(listing.code,listing.isin,year);
  verify("ISIN","OneD",isin);
  verify("WhetherResultsAreAuditedOrUnaudited","FourD","Audited");
  verify("NatureOfReportStandaloneConsolidated","FourD",scope);
  const numbers=tags("ix:nonFraction");
  const facts:Fact[]=[];
  const sector=url.includes("/IFBankingDuplicate")?"BANKING":url.includes("/IFLIDuplicate")?"LI":url.includes("/IFGIDuplicate")?"GI":undefined;
  const selected=sector?financialTags[sector]:metrics;
  const taxonomy=sector?"BSE "+sector:other?"BSE Other than banks":"Ind AS";
  for(const [metric,key,statement="Income statement"] of selected){
    const tag=other && metric==="netIncome"?"ProfitLossForThePeriod":key;
    const balance=statement==="Balance sheet";
    const matches=numbers.filter(n=>n.attribs?.name==="in-capmkt:"+tag && n.attribs?.contextRef===(balance?"OneI":"FourD"));
    if(!matches.length) continue;
    const amounts=matches.map(n=>{
      const a=n.attribs??{};
      const text=elementText(n).trim();
      if(a["xsi:nil"] || a.unitRef!=="INR" || !/^[0-9]$/.test(a.scale??"0") ||
        (a.sign && a.sign!=="-") || (a.format&&!/^ixt\d*:numdotdecimal(in)?$/.test(a.format)) ||
        !/^(?:\d+|\d{1,3}(?:,\d{2,3})*,\d{3})(?:\.\d+)?$/.test(text)) return;
      // Shift decimal digits before converting to Number. Binary multiplication
      // of 5085.11 by 100000 can otherwise lose an exact whole-rupee amount.
      const [whole,fraction=""]=text.replaceAll(",","").split(".");
      const exponent=Number(a.scale??0);
      if(fraction.length>exponent && /[1-9]/.test(fraction.slice(exponent))) return;
      const value=Number(whole+fraction.slice(0,exponent).padEnd(exponent,"0"))*(a.sign==="-"?-1:1);
      if(!Number.isSafeInteger(value) || (metric==="capex"&&value<0)) return;
      const scale=10**Math.max(0,exponent-fraction.length);
      return {originalValue:value/scale,scale,value,display:(a.sign??"")+text+" × 10^"+exponent};
    });
    const first=amounts[0];
    if(!first || amounts.some(a=>a?.value!==first.value)) continue;
    const {value,scale,originalValue}=first;
    const company=listing.ticker,lineItem=tag.replace(/([a-z])([A-Z])/g,"$1 $2");
    facts.push({company,metric,factId:company+"-"+metric.toUpperCase()+"-FY"+year,
      period:{label:"FY"+year,endDate:end,kind:"annual"},unit:"INR",value,normalizedValue:value,
      type:"FACT",availability:"reported",statement,lineItem,accountingDefinition:taxonomy+" · "+lineItem,
      source:"BSE "+scope+" annual filing · "+listing.code+" · "+isin,sourceUrl:url,filingDate:filed,
      provenance:{taxonomy,tag,scale,originalValue,asOf:filed,...(balance?{}:{startDate:start}),
        policy:"BSE audited "+scope+" annual inline XBRL, INR calculated from "+first.display+"."+(placeholder?" Context ID was zero. Identity checked against scrip code, ISIN and exchange path.":"")}});
  }
  requireValue(facts.some(f=>f.metric===selected[0][0]&&(f.value??0)>0)&&facts.some(f=>f.metric==="netIncome"));
  return facts;
}

export async function fetchBseFacts(ticker:string,cik:string){
  const listing=bseDirectory.find(b=>b.ticker===ticker&&b.cik===cik);
  requireValue(listing);
  const signal=AbortSignal.timeout(30000);
  const url="https://api.bseindia.com/BseIndiaAPI/api/Integratedfinancedata/w?scripcode="+listing.code;
  const index=JSON.parse(await download(url,signal));
  requireValue(Array.isArray(index.Table));
  const rows:Filing[]=[];
  for(const row of index.Table){
    const match=/^(Standalone|Consolidated)-Mar-Yearly-(\d{4})$/.exec(String(row.Quarter_Name).replace(/\s/g,""));
    if(!match) continue;
    const filed=row.revised_date_time||row.filing_date_time;
    requireValue(typeof filed==="string" && Number.isFinite(Date.parse(filed)) && filed.slice(0,10)>=match[2]+"-03-31");
    rows.push({year:Number(match[2]),scope:match[1],filed,url:row.XbrlFile});
  }
  rows.sort((a,b)=>b.year-a.year||b.filed.localeCompare(a.filed));
  const scope=rows.some(r=>r.year===rows[0].year&&r.scope==="Consolidated")?"Consolidated":"Standalone";
  const pair=rows.filter((r,i)=>r.scope===scope&&rows.findIndex(a=>a.scope===scope&&a.year===r.year)===i).slice(0,2);
  requireValue(pair.length===2&&pair[0].year===pair[1].year+1);
  requireValue(pair.every(r=>typeof r.url==="string" && r.url.split("/")[2]===pair[0].url.split("/")[2]));
  return (await Promise.all(pair.map(async r=>{
    requireValue(/^\/XBRLFILES\/(?:IFIndasDuplicateUploadDocument\/Integrated_Finance_Ind_As_\d{6}_\d+_IFIndAs|IFOtherthanDuplicateUploadDocument\/IFOtherthan_\d{6}_\d+_IFOtherthan|IFBankingDuplicateUploadDocument\/IFBanking_\d{6}_\d+_IFBanking|IFLIDuplicateUploadDocument\/(?:Integrated_Finance_LI|IFLI)_\d{6}_\d+_IFLI|IFGIDuplicateUploadDocument\/(?:Integrated_Finance_GI|IFGI)_\d{6}_\d+_IFGI)\.html$/.test(r.url)&&r.url.includes("_"+listing.code+"_"));
    const url="https://www.bseindia.com"+r.url;
    return parseBseAnnual(await download(url,signal),listing,{...r,url,filed:r.filed.slice(0,10)});
  }))).flat();
}
