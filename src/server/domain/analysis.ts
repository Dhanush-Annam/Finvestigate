import {financialSector} from "../../shared/financial.js";
import {checkAssertion} from "./assertions.js";
import {pointFor} from "../../shared/point.js";
import {displayValue,labelFor} from "../../shared/utils/format.js";
import {compatible,reported} from "./annual-inputs.js";
import type {Investigation} from "../types/index.js";

export type EvidenceLine = {title:string; summary:string; text:string; references:string[]; flag?:string; followUp?:string};
export function analysisEvidence(report:Investigation) {
  const {company,runId,version,facts}=report;
  const lines:EvidenceLine[]=[];
  if (!version || !runId || version.runId!==runId) return lines;
  const sector=financialSector(facts);
  const current=facts.find(f=>f.period.endDate===version.periodEnd && f.metric===(sector?"netIncome":"revenue"))?.period;
  if (!current) return lines;
  const pair=(metric:string)=>{
    const prev=facts.find(f=>f.metric===metric && f.period.label==="FY"+(Number(current.label.slice(2))-1))?.period;
    const a=prev && reported(company,facts,metric,prev);
    const b=reported(company,facts,metric,current);
    if (!a || !b || a.unit!==version.currency || b.unit!==version.currency) return;
    const direction=b.value>a.value?"increased":b.value<a.value?"decreased":"unchanged";
    const result=checkAssertion(report,{company,runId,current:pointFor(b),comparison:{prior:pointFor(a),direction}});
    if (!result.pass) return;
    return {a:a.value,b:b.value,delta:b.value-a.value,refs:result.references,first:a,last:b};
  };
  const sales=pair("revenue"), profit=pair("netIncome"), cash=pair("operatingCashFlow");
  const sumPair=(left:string,right:string)=>{
    const x=pair(left), y=pair(right);
    if(!x || !y || !compatible(x.first,y.first) || !compatible(x.last,y.last) ||
       x.first.period.endDate!==y.first.period.endDate || x.last.period.endDate!==y.last.period.endDate) return;
    return {...x,a:x.a+y.a,b:x.b+y.b,delta:x.delta+y.delta,refs:[...x.refs,...y.refs]};
  };
  const spend=pair("capex"),assets=pair("assets");
  const due=company==="TCS"?sumPair("billedReceivables","unbilledReceivables"):pair("receivables");
  const debt=pair("liabilities")??sumPair("currentLiabilities","noncurrentLiabilities");
  const money=(x:number)=>(x<0?"−":"")+displayValue(Math.abs(x),version.currency);
  const pct=(x:number)=>(x*100).toFixed(2)+"%";
  const trend=(x:number)=>x===0?"was unchanged":x>0?"increased":"decreased";
  const move=(x:number)=>x===0?"was unchanged":(x>0?"rose by ":"fell by ")+money(Math.abs(x));
  const change=(x:NonNullable<typeof sales>)=>move(x.delta)+(x.a>0?" ("+pct(Math.abs(x.delta)/x.a)+")":"");
  const together=(x:NonNullable<typeof sales>,y:NonNullable<typeof sales>)=>
    compatible(x.first,y.first)&&compatible(x.last,y.last);
  if(sector){
    for(const metric of new Set(facts.map(f=>f.metric))){
      const x=pair(metric);
      if(!x || x.first.provenance?.tag!==x.last.provenance?.tag) continue;
      const title=labelFor(metric);
      lines.push({title,summary:title+" "+trend(x.delta),references:x.refs,
        text:title+" "+change(x)+", from "+money(x.a)+" to "+money(x.b)+"."});
    }
    return lines;
  }
  if(sales && profit && together(sales,profit) && sales.a>0 && sales.b>0) {
    const old=profit.a/sales.a, now=profit.b/sales.b;
    const volume=sales.delta*old;
    lines.push({title:"Sales and profitability",references:[...sales.refs,...profit.refs],
      summary:"Revenue "+trend(sales.delta)+", net income "+trend(profit.delta)+", net margin "+trend(now-old)+". Earnings per unit of sales "+trend(now-old)+". Current earnings are "+(profit.b>0?"positive":profit.b<0?"negative":"zero")+".",
      text:"Revenue "+change(sales)+". Net income "+change(profit)+". Net margin moved from "+pct(old)+" to "+pct(now)+
        ". At the prior margin, the revenue change alone would have shifted profit by "+money(volume)+
        ". The margin change contributed "+money(profit.delta-volume)+"."});
  }
  if(profit && cash && together(profit,cash)){
    const ratio=profit.a>0 && profit.b>0 ? " Operating cash per unit of earnings went from "+(cash.a/profit.a).toFixed(3)+"× to "+(cash.b/profit.b).toFixed(3)+"×." : "";
    lines.push({title:"Cash backing for earnings",references:[...profit.refs,...cash.refs],
      summary:"Operating cash flow "+trend(cash.delta)+" and net income "+trend(profit.delta)+". Current operating cash flow is "+(cash.b>profit.b?"ABOVE":cash.b<profit.b?"BELOW":"equal to")+" current net income. "+(profit.a>0&&profit.b>0?"Cash conversion "+trend(cash.b/profit.b-cash.a/profit.a)+".":""),
      text:"Net income "+change(profit)+" while operating cash flow "+change(cash)+". Operating cash "+(cash.b>profit.b?"exceeded":cash.b<profit.b?"fell short of":"matched")+" net income this year. Cash flow less profit moved from "+money(cash.a-profit.a)+" to "+money(cash.b-profit.b)+"."+ratio});
  }
  if(cash && spend && together(cash,spend) && spend.a>=0 && spend.b>=0){
    const basis=company==="INFY"?"asset spending including intangibles net of sale proceeds":"reported asset spending";
    lines.push({title:"Cash after investment",references:[...cash.refs,...spend.refs],
      summary:"Operating cash "+trend(cash.delta)+", spending "+trend(spend.delta)+". Cash remaining after asset spending "+trend(cash.delta-spend.delta)+".",
      text:"Operating cash flow "+move(cash.delta)+" and "+basis+" "+move(spend.delta)+". Subtracting that spending from operating cash flow leaves "+money(cash.b-spend.b)+" versus "+money(cash.a-spend.a)+" previously."});
  }
  if(due && sales && together(due,sales) && sales.a>0 && sales.b>0)
    lines.push({title:"Collection pressure",references:[...sales.refs,...due.refs],
      summary:(company==="TCS"?"Billed and unbilled current trade receivables":"Receivables")+" "+trend(due.delta)+". Receivables as a share of annual revenue "+trend(due.b/sales.b-due.a/sales.a)+".",
      text:(company==="TCS"?"Current billed plus unbilled trade receivables":company==="AMZN"?"Net customer receivables (rounded in the filing)":"Receivables")+" "+change(due)+" against revenue that "+change(sales)+". Year-end receivables went from "+pct(due.a/sales.a)+" to "+pct(due.b/sales.b)+" of annual revenue."});
  if(assets && debt && together(assets,debt) && assets.a>0 && assets.b>0)
    lines.push({title:"Balance sheet",references:[...assets.refs,...debt.refs],
      summary:"Liabilities as a share of assets "+trend(debt.b/assets.b-debt.a/assets.a)+".",
      text:"Assets "+change(assets)+". Total liabilities "+(debt.refs.length===4?"(current plus non-current) ":"")+change(debt)+". Liabilities as a share of assets went from "+pct(debt.a/assets.a)+" to "+pct(debt.b/assets.b)+"."});
  for(const finding of report.findings){
    const refs=new Set<string>(), inputs:string[]=[];
    for(const id of finding.calculationRefs){
      const c=report.calculations.find(c=>c.calcId===id);
      if (!c || c.runId!==runId || c.company!==company || c.period.endDate!==current.endDate || !c.inputFactIds.length) return [];
      for(const ref of c.inputFactIds){
        const f=facts.find(row=>row.factId===ref);
        if(!f || f.value===null || !checkAssertion(report,{company,runId,current:pointFor(f)}).pass) return [];
        refs.add(ref);
      }
      if(c.value!==null) inputs.push(labelFor(c.metric)+" "+(c.unit==="RATIO"?c.value.toFixed(3)+"×":displayValue(c.value,c.unit)));
    }
    if(finding.calculationRefs.length===2 && ["Earnings–Cash Divergence","Receivables–Revenue Divergence"].includes(finding.signalName??"")){
      const [left,right]=finding.calculationRefs.map(id=>report.calculations.find(c=>c.calcId===id)?.value);
      if(left!=null && right!=null) inputs.push("Difference "+((left-right)*100).toFixed(2)+" percentage points");
    }
    if(refs.size) lines.push({title:finding.signalName||finding.category,flag:finding.severity,
      summary:finding.claim,
      references:[...refs],text:[finding.claim,...inputs].join(" · "),followUp:finding.whatToInvestigateNext});
  }
  return lines;
}
