import React, { useEffect, useRef, useState } from "react";
import { pointFor } from "../../shared/point.js";
import type { CheckResult } from "../../shared/assertions.js";
import { displayValue, labelFor, type InvestigationData } from "../types/index.js";
import { annualSeries } from "../series.js";
import { AlertTriangleIcon, CheckIcon, XIcon } from "./Icons.js";

export function AssertionDemo({
  data,
  openInitially = false,
}: {
  data: InvestigationData;
  openInitially?: boolean;
}) {
  const [result, show] = useState<CheckResult | null>(null);
  const [example, select] = useState(3);
  const [reference, choose] = useState("");
  const [raw, edit] = useState("");
  const options = data.facts.filter(
    (row) =>
      row.period.kind === "annual" &&
      row.availability === "reported" &&
      row.value !== null &&
      (row.unit === "USD" || row.unit === "INR"),
  );
  const custom = example === 3;
  const [pending, wait] = useState(false);
  const [error, fail] = useState(false);
  const active = useRef<AbortController | null>(null);
  const detailsRef = useRef<HTMLDetailsElement>(null);

  useEffect(() => () => active.current?.abort(), []);
  useEffect(() => {
    if (openInitially && detailsRef.current) {
      detailsRef.current.open = true;
      detailsRef.current.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  }, [openInitially]);

  const fact =
    (custom && options.find((row) => row.factId === reference)) ||
    annualSeries(data.facts, "revenue")[0] ||
    options[0];
  if (!fact || !data.runId) return null;

  const current = pointFor(fact);
  const valid = /^-?\d+(?:\.\d+)?$/.test(raw.trim()) && Math.abs(Number(raw)) <= Number.MAX_SAFE_INTEGER;
  if (custom && valid) current.value = Number(raw);
  if (example === 1) current.metric = "netIncome";
  if (example === 2) current.unit = current.unit === "INR" ? "USD" : "INR";
  const { company, runId } = data;

  async function check() {
    const controller = new AbortController();
    active.current = controller;
    wait(true);
    fail(false);
    show(null);
    try {
      const path =
        "/api/investigations/" +
        encodeURIComponent(company) +
        "/versions/" +
        encodeURIComponent(runId!) +
        "/check";
      const response = await fetch(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ company, runId, current }),
        signal: controller.signal,
      });
      const output = await response.json();
      if ((!response.ok && response.status !== 422) || typeof output.pass !== "boolean") {
        throw Error();
      }
      if (!controller.signal.aborted) show(output);
    } catch {
      if (!controller.signal.aborted) fail(true);
    } finally {
      if (!controller.signal.aborted) wait(false);
    }
  }

  const verdict = error ? "fail" : result ? (result.pass ? "pass" : "fail") : undefined;

  return (
    <details className="assertion-demo" ref={detailsRef} open={openInitially || undefined}>
      <summary>Try a claim check</summary>
      <p>
        Compare an exact amount against this saved filing version — matches confirm consistency
        with saved filing data, not an independent audit.
      </p>
      <div className="switches" role="group" aria-label="Claim check examples">
        {["Matching figure", "Wrong metric", "Wrong currency", "Your figure"].map((label, i) => (
          <button
            key={label}
            type="button"
            aria-pressed={example === i}
            disabled={pending}
            onClick={() => {
              select(i);
              show(null);
              fail(false);
            }}
          >
            {label}
          </button>
        ))}
      </div>

      {custom ? (
        <div className="filters">
          <label>
            Reported figure
            <select
              value={fact.factId}
              disabled={pending}
              onChange={(e) => {
                choose(e.target.value);
                edit("");
                show(null);
                fail(false);
              }}
            >
              {options.map((row) => (
                <option value={row.factId} key={row.factId}>
                  {row.period.label} · {labelFor(row.metric)}
                </option>
              ))}
            </select>
          </label>
          <label>
            Full amount in {fact.unit}
            <input
              type="text"
              inputMode="decimal"
              disabled={pending}
              value={raw}
              maxLength={30}
              placeholder="e.g. 416161000000"
              onChange={(e) => {
                edit(e.target.value);
                show(null);
                fail(false);
              }}
            />
          </label>
          {raw && !valid && (
            <span className="assertion-input-error">
              Enter a number in full units without commas or abbreviations, such as 1250000.
            </span>
          )}
        </div>
      ) : (
        <strong className="assertion-claim-preview">
          Sample claim · {company} {current.period.label} {labelFor(current.metric)} was{" "}
          {displayValue(current.value, current.unit)}.
        </strong>
      )}

      <small className="assertion-ref">
        Reference · {fact.factId} · {labelFor(fact.metric)} · {fact.unit}
      </small>

      <div className="assertion-actions">
        <button
          type="button"
          className="btn-primary"
          disabled={pending || (custom && !valid)}
          onClick={check}
        >
          {pending ? "Checking…" : "Check against saved evidence"}
        </button>
      </div>

      {custom && result && (
        <p className="assertion-saved-link">
          Saved filing amount · {fact.unit}{" "}
          {fact.value?.toLocaleString("en-US", { maximumFractionDigits: 12 })} ·{" "}
          <a href={fact.sourceUrl} target="_blank" rel="noreferrer">
            Open filing ↗
          </a>
        </p>
      )}

      <div className="assertion-verdict" role="status" aria-live="polite" data-verdict={verdict}>
        {error ? (
          <>
            <AlertTriangleIcon size={18} />
            <div className="assertion-verdict-body">
              <strong>Check unavailable</strong>
              <span>Could not check this version. Try again.</span>
            </div>
          </>
        ) : (
          result && (
            <>
              {result.pass ? <CheckIcon size={18} /> : <XIcon size={18} />}
              <div className="assertion-verdict-body">
                <strong>{result.pass ? "Matched" : "Rejected"}</strong>
                <span>{result.pass ? result.statement : result.reason}</span>
              </div>
            </>
          )
        )}
      </div>
    </details>
  );
}
