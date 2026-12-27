import { financialSector } from "../../shared/financial.js";
import { displayValue, labelFor } from "../types/index.js";
import { useEffect, useRef, useState } from "react";
import type { VersionListItem } from "../../shared/types/index.js";
import type { InvestigationData } from "../types/index.js";
import { CheckIcon, CopyIcon } from "./Icons.js";

type Props = { report: InvestigationData; select: (runId: string | null) => void };
const timestamp = (date: string) => new Date(date).toLocaleString();

export function VersionPicker({ report, select }: Props) {
  const [localAI, enableAI] = useState(false);
  const [versions, setVersions] = useState<VersionListItem[]>([]);
  const [canRefresh, allow] = useState(false);
  const [pending, setPending] = useState(false);
  const [message, show] = useState("");
  const [copied, setCopied] = useState(false);
  const refreshRequest = useRef<AbortController | null>(null);
  const base = "/api/investigations/" + encodeURIComponent(report.company);

  useEffect(() => {
    const controller = new AbortController();
    fetch(base + "/versions", { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw Error();
        const data = await response.json();
        if (controller.signal.aborted) return;
        setVersions(data.versions);
        enableAI(data.localHighlights === true);
        allow(
          data.canRefresh &&
            (report.version?.source === "bse" ||
              report.version?.source === "nse" ||
              !report.cik.startsWith("BSE-")),
        );
      })
      .catch(() => {
        if (!controller.signal.aborted) show("Version history unavailable.");
      });
    return () => {
      controller.abort();
      refreshRequest.current?.abort();
    };
  }, [base, report.cik]);

  async function refresh() {
    const request = new AbortController();
    refreshRequest.current = request;
    setPending(true);
    show("");
    try {
      const response = await fetch(base + "/refresh", {
        method: "POST",
        signal: request.signal,
      });
      const data = await response.json();
      if (!response.ok || !data.runId) throw Error();
      if (!request.signal.aborted) select(data.runId);
    } catch {
      if (!request.signal.aborted) show("Refresh failed. The saved report is still available.");
    } finally {
      setPending(false);
    }
  }

  async function copyLink() {
    const url = new URL(location.href);
    if (report.runId && !url.searchParams.get("version")) {
      url.searchParams.set("version", report.runId);
    }
    const target = url.toString();
    try {
      await navigator.clipboard.writeText(target);
      setCopied(true);
      show("Version link copied.");
    } catch {
      try {
        const input = document.createElement("textarea");
        input.value = target;
        input.setAttribute("readonly", "");
        input.style.position = "fixed";
        input.style.opacity = "0";
        document.body.appendChild(input);
        input.select();
        document.execCommand("copy");
        document.body.removeChild(input);
        setCopied(true);
        show("Version link copied.");
      } catch {
        show("Could not copy automatically. Copy the address bar URL.");
      }
    }
    setTimeout(() => {
      setCopied(false);
      show((prev) => (prev === "Version link copied." ? "" : prev));
    }, 2400);
  }

  const version = report.version!;
  const historical = versions.some((v) => v.runId === version.runId && !v.current);

  return (
    <div className="research version-picker">
      <span>
        {historical ? "Historical version" : "Saved"} · {timestamp(version.savedAt)}
      </span>
      {versions.length > 1 && (
        <select
          aria-label="Saved report version"
          value={version.runId}
          disabled={pending}
          onChange={(event) => select(event.target.value)}
        >
          {versions.map((v) => (
            <option key={v.runId} value={v.runId}>
              {v.current ? "Current · " : ""}
              {v.periodEnd} · {timestamp(v.savedAt)} · {v.runId.slice(-6)}
            </option>
          ))}
        </select>
      )}
      <button
        type="button"
        className="copy-link-btn"
        data-copied={copied ? "true" : "false"}
        onClick={copyLink}
      >
        {copied ? <CheckIcon size={14} /> : <CopyIcon size={14} />}
        {copied ? "Link copied" : "Copy link"}
      </button>
      {historical && (
        <button className="quiet" onClick={() => select(null)}>
          Open current report
        </button>
      )}
      {canRefresh && !historical && (
        <button disabled={pending} className="quiet" onClick={refresh}>
          {pending
            ? "Checking filings…"
            : report.version?.source === "bse"
              ? "Refresh from BSE"
              : report.version?.source === "nse"
                ? "Refresh from NSE"
                : "Refresh from SEC"}
        </button>
      )}
      <details>
        <summary>Version details</summary>
        <p>
          {version.runId} · Formulas {version.formulaVersion} · {version.sourceVersion} ·{" "}
          {version.standard} · {version.currency}
        </p>
        <p className="version-policy">
          {localAI
            ? "Optional local AI highlights are enabled for this session. Core figures, signals, and claim checks remain deterministic."
            : "Deterministic filing report. No AI model key is required or called for figures, signals, or claim checks."}
        </p>
      </details>
      {localAI && <Highlights key={report.runId} report={report} />}
      {message && (
        <span
          role="status"
          aria-live="polite"
          className={message === "Version link copied." ? "sr-only" : undefined}
        >
          {message}
        </span>
      )}
    </div>
  );
}

type Line = {
  title: string;
  summary: string;
  text: string;
  references: string[];
  flag?: string;
  followUp?: string;
};
const headings = {
  assessment: "What changed",
  concern: "Main concern",
  counterpoint: "What tempers the concern",
  question: "What to investigate next",
};
type Analysis = Record<keyof typeof headings, { text: string; sources: number[] }>;

function Highlights({ report }: { report: InvestigationData }) {
  const [busy, setBusy] = useState(false);
  const [error, fail] = useState("");
  const [models, setModels] = useState("");
  const [analysis, setAnalysis] = useState<Analysis>();
  const [lines, setLines] = useState<Line[]>([]);
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);

  async function generate() {
    const request = new AbortController();
    controller.current = request;
    setBusy(true);
    fail("");
    try {
      const url =
        "/api/investigations/" +
        encodeURIComponent(report.company) +
        "/versions/" +
        encodeURIComponent(report.runId!) +
        "/highlights";
      const response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
        signal: request.signal,
      });
      const data = await response.json();
      if (data.runId === report.runId && Array.isArray(data.lines)) setLines(data.lines);
      if (!response.ok || !data.pass || data.runId !== report.runId) {
        fail(
          data.code === "timeout"
            ? "The free model timed out."
            : data.code === "busy" || data.code === "quota"
              ? "The free model is busy. Try later."
              : data.code === "unavailable"
                ? "Too little comparable evidence for this version."
                : data.reason === "review_rejected"
                  ? "The reviewer could not confirm the draft against the filing."
                  : "The model response did not pass the evidence check.",
        );
        return;
      }
      const describe = (s: { provider: string; actualModel?: string; requestedModel: string }) =>
        s.provider + " / " + (s.actualModel || s.requestedModel);
      setModels("Analysis · " + describe(data.stats) + " · Review · " + describe(data.reviewStats));
      setAnalysis(data.analysis);
    } catch {
      if (!request.signal.aborted) fail("Could not reach the service.");
    } finally {
      if (!request.signal.aborted) setBusy(false);
    }
  }

  function reveal(i: number) {
    const row = document.getElementById("analysis-source-" + i) as HTMLDetailsElement | null;
    if (row) {
      row.open = true;
      row.querySelector("summary")?.focus();
      row.scrollIntoView({ block: "center" });
    }
  }

  const sector = financialSector(report.facts);
  const flags = lines.filter((l) => l.flag);
  return (
    <details className="ai-highlights">
      <summary>AI company analysis</summary>
      <small>
        <a href="/api/ai/status" target="_blank" rel="noreferrer">
          Provider status and recent calls ↗
        </a>
      </small>
      {!analysis && (
        <>
          <p>
            Compare two fiscal years, examine red flags and look for counterevidence. The configured
            models receive public filing trends for analysis and review.
          </p>
          <button className="run-analysis" disabled={busy} onClick={generate}>
            {busy
              ? "Analysing filings and checking citations…"
              : error
                ? "Retry analysis"
                : "Analyse company"}
          </button>
        </>
      )}
      <div role="status">
        {error}
        {error && !!lines.length && " Showing filing calculations only."}
      </div>
      {analysis && (
        <>
          <p style={{ overflowWrap: "anywhere" }}>
            <small>{models}</small>
          </p>
          <p>
            {report.company} · Year ended {report.version?.periodEnd}. Finvestigate calculates the
            trends. AI selects observations and suggests follow-up questions. Check the citations
            before relying on it.
          </p>
          {(Object.keys(headings) as (keyof Analysis)[]).map(
            (k) =>
              analysis[k] && (
                <section key={k}>
                  <h3>{k === "concern" && !flags.length ? "What to monitor" : headings[k]}</h3>
                  <p>
                    {analysis[k].text}{" "}
                    {analysis[k].sources.map((i) => (
                      <button
                        key={i}
                        className="cite"
                        aria-label={"Evidence " + i + " " + lines[i - 1].title}
                        onClick={() => reveal(i)}
                      >
                        [{i}]
                      </button>
                    ))}
                  </p>
                </section>
              ),
          )}
        </>
      )}
      {!!lines.length && (
        <>
          {!sector && (!analysis?.assessment || !analysis?.counterpoint) && (
            <section>
              <h3>Filing comparison</h3>
              {lines.map(
                (l, i) =>
                  ((!analysis?.assessment && l.title === "Sales and profitability") ||
                    (!analysis?.counterpoint && l.title === "Cash backing for earnings")) && (
                    <p key={l.title}>
                      {l.summary}{" "}
                      <button className="cite" onClick={() => reveal(i + 1)}>
                        [{i + 1}]
                      </button>
                    </p>
                  ),
              )}
            </section>
          )}
          {["Red flags", "Year-over-year calculations"].map((title, group) => (
            <section key={title}>
              <h3>{title}</h3>
              {!group && sector && (
                <p>Industrial screens are excluded. Review sector ratios in Signals.</p>
              )}
              {!group && !sector && (
                <p>
                  {flags.length
                    ? flags.length +
                      (flags.length === 1 ? " check triggered." : " checks triggered.") +
                      " Annual totals alone cannot establish the cause."
                    : "No available check triggered. Other risks may remain."}
                  {!!report.signalCoverage?.unavailable.length &&
                    " Unavailable checks include " +
                      report.signalCoverage.unavailable.join(", ") +
                      "."}
                </p>
              )}
              {lines.map(
                (l, index) =>
                  Boolean(l.flag) === (group === 0) && (
                    <details
                      key={index}
                      id={"analysis-source-" + (index + 1)}
                      className="analysis-source"
                      open={!!l.flag || index < 2}
                    >
                      <summary>
                        [{index + 1}] {l.title}
                        {l.flag && " · " + l.flag.toLowerCase() + " priority"}
                      </summary>
                      <p>{l.text}</p>
                      {l.followUp && <p>{l.followUp}</p>}
                      {l.references.map((id) => {
                        const f = report.facts.find((f) => f.factId === id);
                        return (
                          f && (
                            <a key={id} href={f.sourceUrl} target="_blank" rel="noreferrer">
                              <b>
                                {f.period.label} · {labelFor(f.metric)} ·{" "}
                                {displayValue(f.value, f.unit)} ↗
                              </b>
                              <span>
                                {f.source} · {f.lineItem} · {f.unit}{" "}
                                {f.value?.toLocaleString("en-US")}
                              </span>
                            </a>
                          )
                        );
                      })}
                    </details>
                  ),
              )}
            </section>
          ))}
        </>
      )}
    </details>
  );
}
