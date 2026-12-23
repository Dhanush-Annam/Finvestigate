import { AssertionDemo } from "./AssertionDemo.js";
import React, { useEffect, useRef, useState } from "react";
import type { Fact, Calculation } from "../../shared/types/index.js";
import { type InvestigationData, labelFor, displayCalculationValue } from "../types/index.js";
import { annualSeries } from "../series.js";
import { amount, comparison, context, downloadReport, needsReview, reportSections } from "../report.js";

export const tabs = { overview:"Overview", signals:"Signals", lineage:"Evidence", methods:"Methods" };
export type TabId = keyof typeof tabs;
type Detail = Fact | Calculation | "export";
type Props = {data: InvestigationData; tab: TabId; navigate: (id: TabId) => void};
const metrics = {compare:"Cash vs earnings", revenue:"Revenue", netIncome:"Earnings", operatingCashFlow:"Cash flow"};
const groups = ["Reported figures","Calculations","Management guidance"];

function Source({fact}: {fact: Fact}) {
  return <article>
    <strong>{labelFor(fact.metric)} · {fact.period.label} · {amount(fact)}</strong>
    {fact.availability === "reported" && <p>{fact.unit} {fact.value?.toLocaleString("en-US")}</p>}
    <p>{context(fact)}</p>
    {fact.provenance && <p>{fact.provenance.policy}</p>}
    <small>{fact.factId}</small>
    <a href={fact.sourceUrl} target="_blank" rel="noreferrer">Open filing ↗</a>
  </article>;
}

function Inspector({data, detail, close}: {data: InvestigationData; detail: Detail; close: () => void}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current!;
    const trigger = document.activeElement;
    dialog.showModal();
    return () => {
      dialog.close();
      if (trigger instanceof HTMLElement) trigger.focus({preventScroll:true});
    };
  }, []);
  return <dialog ref={ref} aria-labelledby="detail-title" onCancel={close}
    onClick={e => { if (e.target === e.currentTarget) close(); }}>
    <div>
      <header><h2 id="detail-title">{detail === "export" ? "Export report" : detail.type === "FACT" ? "Reported figure" : "Calculation"}</h2>
        <button onClick={close}>Close ×</button></header>
      {detail === "export" ? <>
        <p>{data.displayName} · {data.runId}</p>
        <button className="line" onClick={() => downloadReport(data)}>Download Markdown ↓</button>
        <button className="line" onClick={() => {close(); requestAnimationFrame(() => window.print());}}>Print or save PDF</button>
      </> : detail.type === "FACT" ? <Source fact={detail}/> : <>
        <h3>{labelFor(detail.metric)} · {detail.period.label}</h3>
        <h2>{displayCalculationValue(detail)}</h2>
        <p>{detail.formula.replaceAll("_"," ")}</p>
        <small>{detail.calcId}</small>
        {detail.inputFactIds.map(id => {
          const fact = data.facts.find(f => f.factId === id);
          return fact ? <Source key={id} fact={fact}/> : <p key={id}>Missing input · {id}</p>;
        })}
      </>}
    </div>
  </dialog>;
}

export function Workspace({data, tab, navigate}: Props) {
  const [metric, choose] = useState("compare");
  const [group, select] = useState(0);
  const [detail, inspect] = useState<Detail | null>(null);
  useEffect(() => inspect(null), [tab]);
  const paired = metric === "compare";
  const {calc,answer} = comparison(data);
  const primary = annualSeries(data.facts, paired ? "operatingCashFlow" : metric);
  const secondary = paired ? annualSeries(data.facts,"netIncome") : [];
  const dates = [...new Set([...primary,...secondary].map(f => f.period.endDate))].sort().reverse().slice(0,5);
  const values = [...primary,...secondary].filter(f => dates.includes(f.period.endDate) && (!primary.length || f.unit === primary[0].unit)).map(f => f.value);
  const min = Math.min(0,...values), range = Math.max(0,...values) - min || 1;
  const growth = data.calculations.find(c => c.metric === metric + "_growth_yoy" &&
    c.inputFactIds.includes(primary[0]?.factId) && c.inputFactIds.includes(primary[1]?.factId));
  const selected = paired ? calc : growth;
  const checks = data.screening ?? [];
  const missing = checks.filter(s => s.status !== "available").length;
  const calculation = (c: Calculation) => <button key={c.calcId} className="line" onClick={() => inspect(c)}>
    <span>{labelFor(c.metric)} · {c.period.label}</span><strong>{displayCalculationValue(c)} ›</strong>
  </button>;
  const trace = (id: string) => {
    const c = data.calculations.find(c => c.calcId === id);
    return c ? calculation(c) : <p key={id}>Calculation unavailable · {id}</p>;
  };
  const sections = [data.findings.filter(needsReview),data.findings.filter(f => !needsReview(f))];
  return <>
    <main className="workspace">
      <nav aria-label="Company report">
        {(Object.keys(tabs) as TabId[]).map(id => <button key={id} aria-current={tab === id ? "page" : undefined}
          onClick={() => navigate(id)}>{tabs[id]}</button>)}
        <button className="export" onClick={() => inspect("export")}>Export</button>
      </nav>
      {tab === "overview" && <>
        <div className="switches">{Object.entries(metrics).map(([id,name]) =>
          <button key={id} aria-pressed={metric === id} onClick={() => choose(id)}>{name}</button>)}</div>
        <h2>{paired ? "Did cash flow keep up with earnings?" : "How has " + labelFor(metric).toLowerCase() + " changed?"}</h2>
        <p aria-live="polite">{paired ? answer : growth ? growth.period.label + " year over year · " + displayCalculationValue(growth) : "No comparable annual change is available."}</p>
        <div className="plot">
          <header><span>{paired ? "Operating cash flow" : labelFor(metric)}</span>{paired && <span>Net income</span>}</header>
          {!dates.length && <p>No reported annual figures.</p>}
          {dates.map(date => {
            const first = primary.find(f => f.period.endDate === date);
            const second = secondary.find(f => f.period.endDate === date);
            const other = second?.unit === (primary[0]?.unit ?? second?.unit) ? second : undefined;
            return <div className="period" key={date}>
              <b>{(first ?? second)?.period.label}</b>
              <div>{(paired ? [first,other] : [first]).map((f,i) => f ?
                <button key={f.factId} data-series={i} aria-label={[labelFor(f.metric),f.period.label,amount(f)].join(" ")} onClick={() => inspect(f)}>
                  <span><i style={{left: -min/range*100+"%"}}/><em style={{
                    left:(Math.min(0,f.value)-min)/range*100+"%",width:Math.abs(f.value)/range*100+"%"
                  }}/></span><strong>{amount(f)} ›</strong>
                </button> : <p key={i}>{i ? "Earnings" : "Cash flow"} unavailable</p>)}</div>
            </div>;
          })}
          <p>Select a value to see its filing and exact amount.</p>
        </div>
        {selected && calculation(selected)}
        <button className="line" onClick={() => navigate("signals")}>Review items ({sections[0].length}) · Observations ({sections[1].length}) ›</button>
        <button className="line" onClick={() => navigate("methods")}>Explore screening methods · {missing} unavailable ›</button>
      </>}
      {tab === "signals" && <>
        <h2>What needs a closer look?</h2>
        <p>These signals cover only the available inputs. An empty list does not rule out risk.</p>
        {sections.map((items,i) => <section key={i}><h3>{i ? "Observations" : "Review items"} ({items.length})</h3>
          {!items.length && <p>None recorded in this version.</p>}
          {items.map(f => <article key={f.findingId}>
            <strong>{f.signalName || f.category} · {f.severity.toLowerCase()} severity</strong>
            <p>{f.claim}</p>
            {[f.threshold,f.financialRationale,f.contradictoryEvidence,f.whatToInvestigateNext].map((s,j) => s && <p key={j}>{s}</p>)}
            {f.calculationRefs.map(trace)}
          </article>)}</section>)}
        <button className="line" onClick={() => navigate("methods")}>Screening coverage · {missing} unavailable ›</button>
      </>}
      {tab === "methods" && <>
        <h2>Screening methods</h2>
        <p>{checks.length ? (checks.length-missing) + " of " + checks.length + " screens have the required inputs and apply to this company." : "Coverage unavailable."}</p>
        {checks.map(s => <article key={s.name}>
          <strong>{s.name}</strong>
          {s.status === "available" && s.calcId ? trace(s.calcId) :
            <details><summary>{s.status === "unsupported" ? "Outside model scope" : "Insufficient data"}</summary>
              <ul>{s.reasons.map(r => <li key={r}>{r}</li>)}</ul></details>}
        </article>)}
      </>}
      {tab === "lineage" && <>
        <h2>Evidence</h2>
        <AssertionDemo data={data}/>
        <div className="switches">{groups.map((name,i) => <button key={i} aria-pressed={group===i} onClick={() => select(i)}>{name}</button>)}</div>
        {group===0 && data.facts.map(f => <button className="line" key={f.factId} onClick={() => inspect(f)}>
          <span>{labelFor(f.metric)} · {f.period.label}</span><strong>{amount(f)} ›</strong></button>)}
        {group===1 && data.calculations.map(calculation)}
        {group===2 && data.claimChecks.map(c => <article key={c.claimId}>
          <strong>{c.topic} · {c.evidenceStatus?.replaceAll("_"," ") ?? "Unassessed"}</strong>
          <p>{c.quote}</p><a href={c.sourceUrl}>{c.source} · {c.date} ↗</a>
          {c.guidanceVsActual.map((g,i) => <p key={i}>{g.period} · Guidance {g.guidance} · <a href={g.actualSourceUrl}>Actual {g.actual} ↗</a></p>)}
          <p>{c.assessment}</p>
        </article>)}
        {![data.facts,data.calculations,data.claimChecks][group].length && <p>No {groups[group].toLowerCase()} in this version.</p>}
      </>}
      {detail && <Inspector data={data} detail={detail} close={() => inspect(null)}/>}
    </main>
    <div className="paper">{reportSections(data).map(s => <section key={s.title}>
      <h2>{s.title}</h2>{s.rows.map((row,i) => <p key={i}>{row}</p>)}
    </section>)}</div>
  </>;
}
