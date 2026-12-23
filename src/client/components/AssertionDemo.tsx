import React, { useEffect, useRef, useState } from "react";
import { pointFor, type CheckResult } from "../../shared/assertions.js";
import { displayValue, labelFor, type InvestigationData } from "../types/index.js";
import { annualSeries } from "../series.js";

export function AssertionDemo({data}: {data:InvestigationData}) {
  const [result, show] = useState<CheckResult | null>(null);
  const [example, select] = useState(0);
  const [pending, wait] = useState(false);
  const [error, fail] = useState(false);
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(),[]);
  const fact = annualSeries(data.facts,"revenue")[0];
  if (!fact || !data.runId) return null;
  const current = pointFor(fact);
  if (example === 1) current.metric = "netIncome";
  if (example === 2) current.unit = current.unit === "INR" ? "USD" : "INR";
  const {company,runId} = data;
  async function check() {
    const controller = new AbortController();
    active.current = controller;
    wait(true);
    fail(false);
    show(null);
    try {
      const path = "/api/investigations/" + encodeURIComponent(company) + "/versions/" + encodeURIComponent(runId!) + "/check";
      const response = await fetch(path,{method:"POST",headers:{"Content-Type":"application/json"},
        body:JSON.stringify({company,runId,current}),signal:controller.signal});
      const output = await response.json();
      if ((!response.ok && response.status !== 422) || typeof output.pass !== "boolean") throw Error();
      if (!controller.signal.aborted) show(output);
    } catch {
      if (!controller.signal.aborted) fail(true);
    } finally {
      if (!controller.signal.aborted) wait(false);
    }
  }
  return <details className="assertion-demo">
    <summary>Try a claim check</summary>
    <p>Test only. Compare a sample claim with this saved report. No AI call or change to report statistics.</p>
    <div className="switches">{["Matching figure","Wrong metric","Wrong currency"].map((label,i) =>
      <button key={label} aria-pressed={example===i} disabled={pending}
        onClick={() => {select(i); show(null); fail(false);}}>{label}</button>)}</div>
    <strong>Test claim · {company} {current.period.label} {labelFor(current.metric)} was {displayValue(current.value,current.unit)}.</strong>
    <small>Reference · {fact.factId} · {labelFor(fact.metric)} · {fact.unit}</small>
    <button className="quiet" disabled={pending} onClick={check}>{pending ? "Checking…" : "Check against saved evidence"}</button>
    <p role="status">{error ? "Could not check this version. Try again." : result &&
      (result.pass ? "Matched · " + result.statement : "Rejected · " + result.reason)}</p>
  </details>;
}
