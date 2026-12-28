import { annualInputs, atAGlance, groupInsights, reportSector } from "../glance.js";
import { AssertionDemo } from "./AssertionDemo.js";
import { DebatePanel } from "./DebatePanel.js";
import { useEffect, useRef, useState } from "react";
import type { Fact, Calculation } from "../../shared/types/index.js";
import { type InvestigationData, labelFor, displayCalculationValue } from "../types/index.js";
import { annualSeries } from "../series.js";
import {
  amount,
  comparison,
  context,
  downloadReport,
  needsReview,
  reportSections,
  signalSummary,
} from "../report.js";
import { AlertTriangleIcon, CheckIcon, CopyIcon, InfoIcon, ScaleIcon } from "./Icons.js";

export const tabs = {
  overview: "Overview",
  debate: "Debate",
  signals: "Signals",
  lineage: "Evidence",
  methods: "Methods",
};
export type TabId = keyof typeof tabs;
const definitions: Record<string, string> = {
  cash_conversion_ratio: "Operating cash flow divided by net income. A value of 1 means cash from operations matched profit. Payment timing can change this ratio from year to year.",
  operatingCashFlow: "Cash collected from day-to-day business minus cash paid to run it. Buying equipment and borrowing money are counted separately.",
  netIncome: "Profit or loss after expenses and taxes. A sale can count toward profit before the customer pays.",
  capex: "Spending on long-lasting assets such as equipment or buildings. The cash goes out now, while the cost usually affects profit over several years.",
  receivables: "Money customers still owe for sales already recorded. A rise can reflect more sales or slower payments.",
  billedReceivables: "Amounts already invoiced to customers but still unpaid.",
  unbilledReceivables: "Amounts earned for work that has yet to be invoiced.",
  coverage: "Shows how many core annual calculations have usable figures. More coverage means more evidence to check. It cannot tell you whether the company is financially healthy.",
};
type Definition = { type: "DEFINITION"; title: string; text: string };
type Detail = Fact | Calculation | Definition | "export";
type Props = {
  data: InvestigationData;
  tab: TabId;
  openClaimCheck?: boolean;
  navigate: (id: TabId, claimCheck?: boolean) => void;
};
const metrics = {
  compare: "Cash vs earnings",
  revenue: "Revenue",
  netIncome: "Earnings",
  operatingCashFlow: "Cash flow",
};

const explanations: Record<string, string> = {
  "Beneish M-score":
    "Compares eight measures across two years, including receivables, margins and accruals. Unusual movements warrant a closer look at the underlying statements.",
  "Altman Z-score":
    "Combines liquidity, retained earnings, operating profit, market equity and sales. This version applies to listed manufacturers.",
  "Cash-flow accrual ratio":
    "Measures the gap between net income and operating cash flow as a share of average assets. A positive result means earnings exceeded operating cash flow.",
  "Piotroski F-score":
    "Counts how many of nine tests the company met across profitability, financing and operating efficiency. Open the calculation to see each result.",
};

const neutralRanges: Record<string, string> = {
  "Beneish M-score":
    "Published reference: scores above −1.78 are commonly reviewed more closely in academic literature. Does not establish misstatement or fraud.",
  "Altman Z-score":
    "Scope note: applies to listed manufacturers only. Software, financial, and asset-light issuers are intentionally excluded.",
  "Cash-flow accrual ratio":
    "Reference: near 0% means earnings tracked operating cash. Positive means earnings exceeded cash; negative means cash exceeded earnings.",
  "Piotroski F-score":
    "Scale: 0 to 9 binary year-over-year accounting tests. Counts tests met, not a valuation or investment recommendation.",
};

function CopyIdButton({ id }: { id: string }) {
  const [copied, setCopied] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(id);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      /* Clipboard optional */
    }
  }
  return (
    <button type="button" className="btn-secondary" onClick={copy}>
      {copied ? <CheckIcon size={14} /> : <CopyIcon size={14} />}
      {copied ? "Copied ID" : "Copy reference"}
    </button>
  );
}

function Source({ fact }: { fact: Fact }) {
  return (
    <div className="source-card">
      <div className="source-card-head">
        <strong>
          {labelFor(fact.metric)} · {fact.period.label} · {amount(fact)}
        </strong>
        {fact.availability === "reported" && (
          <span className="source-exact">
            {fact.unit} {fact.value?.toLocaleString("en-US")}
          </span>
        )}
      </div>

      <dl className="source-grid">
        <dt>Period end</dt>
        <dd className="mono">{fact.period.endDate}</dd>
        <dt>Statement</dt>
        <dd>
          {fact.statement} · {fact.lineItem}
        </dd>
        <dt>Definition</dt>
        <dd>{fact.accountingDefinition || context(fact)}</dd>
        <dt>Source</dt>
        <dd>{fact.source}</dd>
        {fact.provenance?.asOf && (
          <>
            <dt>As of</dt>
            <dd className="mono">{fact.provenance.asOf}</dd>
          </>
        )}
        {fact.provenance?.policy && (
          <>
            <dt>Policy</dt>
            <dd>{fact.provenance.policy}</dd>
          </>
        )}
        <dt>Reference</dt>
        <dd className="mono">{fact.factId}</dd>
      </dl>

      <div className="source-actions">
        <a
          className="btn-primary"
          href={fact.sourceUrl}
          target="_blank"
          rel="noreferrer"
        >
          {fact.metric === "closingPrice" ? "Open price history" : "Open filing"} ↗
        </a>
        <CopyIdButton id={fact.factId} />
      </div>
    </div>
  );
}

function Inspector({
  data,
  detail,
  close,
}: {
  data: InvestigationData;
  detail: Detail;
  close: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current!;
    const trigger = document.activeElement;
    dialog.showModal();
    return () => {
      dialog.close();
      if (trigger instanceof HTMLElement) trigger.focus({ preventScroll: true });
    };
  }, []);

  function print(summary: boolean) {
    close();
    requestAnimationFrame(() => {
      document.body.classList.toggle("summary-print", summary);
      try {
        window.print();
      } finally {
        document.body.classList.remove("summary-print");
      }
    });
  }

  return (
    <dialog
      ref={ref}
      aria-labelledby="detail-title"
      onCancel={close}
      onClick={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <div>
        <header>
          <h2 id="detail-title">
            {detail === "export"
              ? "Export report"
              : detail.type === "DEFINITION" ? detail.title
              : detail.type === "FACT"
                ? "Reported figure"
                : "Calculation"}
          </h2>
          <button type="button" onClick={close}>
            Close ×
          </button>
        </header>

        {detail === "export" ? (
          <>
            <p>
              {data.displayName} · Year ended {data.version?.periodEnd ?? "unknown"}
            </p>
            <button type="button" className="export-option" onClick={() => print(true)}>
              <strong>Print one-page summary</strong>
              <span>Clean executive snapshot with headline finding, ledger, and signals.</span>
            </button>
            <button type="button" className="export-option" onClick={() => downloadReport(data)}>
              <strong>Download Markdown ↓</strong>
              <span>Portable plain-text record with formulas, references, and source URLs.</span>
            </button>
            <button type="button" className="export-option" onClick={() => print(false)}>
              <strong>Print or save full PDF</strong>
              <span>Complete audit trail of all reported figures and calculations.</span>
            </button>
            {data.runId && (
              <p className="export-version-note">Version · {data.runId}</p>
            )}
          </>
        ) : detail.type === "DEFINITION" ? (
          <p className="definition-copy">{detail.text}</p>
        ) : detail.type === "FACT" ? (
          <Source fact={detail} />
        ) : (
          <>
            <div className="source-card-head">
              <strong>
                {labelFor(detail.metric)} · {detail.period.label}
              </strong>
              <div
                style={{
                  fontSize: 28,
                  fontWeight: 600,
                  color: "var(--accent)",
                  fontFamily: "var(--font-mono)",
                  margin: "6px 0 8px",
                }}
              >
                {displayCalculationValue(detail)}
              </div>
              <p style={{ color: "var(--text-secondary)", fontSize: 14, marginBottom: 8 }}>
                {detail.formula.replaceAll("_", " ")}
              </p>
              <div className="source-actions" style={{ marginBottom: 14 }}>
                <CopyIdButton id={detail.calcId} />
              </div>
            </div>
            <small className="assertion-ref">Reference · {detail.calcId}</small>
            <h3>Figures used</h3>
            {detail.inputFactIds.map((id) => {
              const fact = data.facts.find((f) => f.factId === id);
              return fact ? (
                <Source key={id} fact={fact} />
              ) : (
                <p key={id}>Missing input · {id}</p>
              );
            })}
          </>
        )}
      </div>
    </dialog>
  );
}

const EVIDENCE_PAGE_SIZE = 20;

export function Workspace({ data, tab, openClaimCheck = false, navigate }: Props) {
  const sector = reportSector(data);
  const brief = atAGlance(data);
  const briefGroups = groupInsights(brief.items);
  const hasDirectionalCall = briefGroups.some(
    (group) => group.label === "Strength" || group.label === "Closer look",
  );
  const { figure } = annualInputs(data);
  const available = sector
    ? Object.fromEntries(data.facts.map((f) => [f.metric, labelFor(f.metric)]))
    : metrics;
  const [choice, choose] = useState("");
  const metric = Object.hasOwn(available, choice) ? choice : Object.keys(available)[0];
  const [group, select] = useState(0);
  const [detail, inspect] = useState<Detail | null>(null);
  useEffect(() => inspect(null), [tab, data.runId]);
  const explain = (metric: string, title: string) => (
    <button type="button" className="explain-term" aria-haspopup="dialog"
      aria-label={"Explain " + title}
      onClick={() => inspect({type: "DEFINITION", title, text: definitions[metric]})}>
      {title} <InfoIcon size={13} />
    </button>
  );
  const factYears = [...new Set(data.facts.map((row) => row.period.label))].sort().reverse();
  const defaultFactYear = factYears.length > 1 ? factYears[0] : "";
  const [filter, setFilter] = useState("");
  const [year, setYear] = useState(defaultFactYear);
  const [visibleLimit, setVisibleLimit] = useState(EVIDENCE_PAGE_SIZE);
  const pendingFocusIndex = useRef<number | null>(null);
  const rowRefs = useRef<(HTMLButtonElement | null)[]>([]);
  useEffect(() => {
    select(0);
    setYear(defaultFactYear);
    setFilter("");
    setVisibleLimit(EVIDENCE_PAGE_SIZE);
  }, [data.company, data.runId, defaultFactYear]);
  useEffect(() => {
    if (pendingFocusIndex.current !== null) {
      const target = rowRefs.current[pendingFocusIndex.current];
      pendingFocusIndex.current = null;
      target?.focus();
    }
  }, [visibleLimit]);
  const groups = [
    "Reported figures",
    "Calculations",
    ...(data.claimChecks.length ? ["Management guidance"] : []),
  ];
  const records = group === 0 ? data.facts : data.calculations;
  const years = [...new Set(records.map((row) => row.period.label))].sort().reverse();
  const trimmedFilter = filter.trim().toLowerCase();
  const matchesFilter = (row: Fact | Calculation) =>
    !trimmedFilter ||
    [
      labelFor(row.metric),
      row.metric,
      row.period.label,
      row.type === "FACT" ? row.lineItem : row.formula,
    ]
      .join(" ")
      .toLowerCase()
      .includes(trimmedFilter);
  const allScopeMatches = trimmedFilter ? records.filter(matchesFilter) : records;
  const visible = allScopeMatches.filter((row) => !year || row.period.label === year);
  const displayed = visible.slice(0, visibleLimit);
  const remaining = Math.max(0, visible.length - displayed.length);
  const nextBatch = Math.min(EVIDENCE_PAGE_SIZE, remaining);
  const statusText = !records.length
    ? "0 of 0"
    : year
      ? visible.length > displayed.length
        ? `Showing ${displayed.length} of ${visible.length} in ${year} · ${records.length} total`
        : `${visible.length} of ${visible.length} in ${year} · ${records.length} total`
      : visible.length > displayed.length
        ? `Showing ${displayed.length} of ${visible.length}${trimmedFilter ? ` · ${records.length} total` : ""}`
        : `${visible.length} of ${records.length}`;
  const paired = metric === "compare";
  const { calc, answer } = comparison(data);
  const primary = annualSeries(data.facts, paired ? "operatingCashFlow" : metric);
  const secondary = paired ? annualSeries(data.facts, "netIncome") : [];
  const dates = [...new Set([...primary, ...secondary].map((f) => f.period.endDate))]
    .sort()
    .reverse()
    .slice(0, 5);
  const values = [...primary, ...secondary]
    .filter((f) => dates.includes(f.period.endDate) && (!primary.length || f.unit === primary[0].unit))
    .map((f) => f.value);
  const min = Math.min(0, ...values);
  const range = Math.max(0, ...values) - min || 1;
  const growth = data.calculations.find(
    (c) =>
      c.metric === metric + "_growth_yoy" &&
      c.inputFactIds.includes(primary[0]?.factId) &&
      c.inputFactIds.includes(primary[1]?.factId),
  );
  const selected = paired ? calc : growth;
  const checks = data.screening ?? [];
  const missing = checks.filter((s) => s.status !== "available").length;
  const calculation = (c: Calculation) => (
    <button key={c.calcId} className="line" onClick={() => inspect(c)}>
      <span>
        {labelFor(c.metric)} · {c.period.label}
      </span>
      <strong>{displayCalculationValue(c)} ›</strong>
    </button>
  );
  const trace = (id: string) => {
    const c = data.calculations.find((c) => c.calcId === id);
    return c ? calculation(c) : <p key={id}>Calculation unavailable · {id}</p>;
  };
  const sections = [
    data.findings.filter(needsReview),
    data.findings.filter((f) => !needsReview(f)),
  ];
  const hasHigh = sections[0].some((f) => f.severity === "HIGH");
  const alertState = sections[0].length ? (hasHigh ? "high" : "medium") : "clear";
  const annual = data.facts.filter((f) => f.period.kind === "annual");
  const ends = [...new Set(annual.map((f) => f.period.endDate))].sort().reverse().slice(0, 2);
  const highlights = sector
    ? Object.keys(available)
    : [
        "revenue",
        "netIncome",
        "operatingCashFlow",
        "capex",
        "receivables",
        "billedReceivables",
        "unbilledReceivables",
        "assets",
        "liabilities",
        "currentLiabilities",
        "noncurrentLiabilities",
      ];
  const title = (date: string) => annual.find((f) => f.period.endDate === date)?.period.label;

  const inspectByRef = (refId: string) => {
    const fact = data.facts.find((f) => f.factId === refId);
    if (fact) {
      inspect(fact);
      return;
    }
    const calcItem = data.calculations.find((c) => c.calcId === refId);
    if (calcItem) inspect(calcItem);
  };

  return (
    <>
      <main className="workspace">
        <nav aria-label="Company report">
          {(Object.keys(tabs) as TabId[]).map((id) => (
            <button
              key={id}
              aria-current={tab === id ? "page" : undefined}
              onClick={() => navigate(id)}
            >
              {tabs[id]}
            </button>
          ))}
          <button className="export" onClick={() => inspect("export")}>
            Export
          </button>
        </nav>

        {tab === "overview" && (
          <>
            <section className="report-opening" aria-label="What this report gives you">
              <p>
                <strong>What you get:</strong> verified annual figures, what looks strong or needs
                a closer look, and a Bull vs. Bear comparison linked to the filing.
                <span className="report-opening-mode">
                  Rule-based comparison is ready by default; AI debate is optional.
                </span>
              </p>
              <button
                type="button"
                className="report-opening-link"
                onClick={() => navigate("debate")}
              >
                Open Bull vs. Bear comparison <span aria-hidden="true">›</span>
              </button>
            </section>
            <section className="exec-brief" aria-label="Executive brief">
              <div className="exec-brief-summary">
                <div className="brief-heading">
                  <h2>At a glance</h2>
                  <span>{brief.heading}</span>
                </div>
                <div className="brief-insights">
                  {briefGroups.map((group, groupIndex) => (
                    <section
                      className="brief-group"
                      data-label={group.label}
                      key={group.label}
                      aria-labelledby={`brief-group-${groupIndex}`}
                    >
                      <h3 className="brief-group-title" id={`brief-group-${groupIndex}`}>
                        {group.heading}
                      </h3>
                      {group.items.map(({ text, links }, itemIndex) => (
                        <div className="brief-item" key={itemIndex}>
                          <p>{text}</p>
                          {links.length > 0 && (
                            <div className="brief-links">
                              {links.map((row, linkIndex) => (
                                <button
                                  className="brief-link"
                                  key={`${row.metric}-${linkIndex}`}
                                  onClick={() => inspect(row)}
                                >
                                  {labelFor(row.metric)}{" "}
                                  <span aria-hidden="true">›</span>
                                </button>
                              ))}
                            </div>
                          )}
                        </div>
                      ))}
                    </section>
                  ))}
                </div>
                {!hasDirectionalCall && (
                  <p className="brief-directional-note">
                    This version does not make a strength or concern call from its comparable
                    figures.
                  </p>
                )}
              </div>
              <div className="kpi-strip">
                {(sector
                  ? Object.keys(available).slice(0, 3)
                  : ["revenue", "netIncome", "operatingCashFlow"]
                ).map((kpiMetric) => {
                  const series = annualSeries(data.facts, kpiMetric);
                  const latest = figure(kpiMetric);
                  const prev = series[1];
                  const yoy = data.calculations.find(
                    (c) =>
                      c.metric === kpiMetric + "_growth_yoy" &&
                      latest &&
                      prev &&
                      c.inputFactIds.includes(latest.factId) &&
                      c.inputFactIds.includes(prev.factId),
                  );
                  const dir =
                    yoy && yoy.value !== null
                      ? yoy.value > 0
                        ? "up"
                        : yoy.value < 0
                          ? "down"
                          : "flat"
                      : "flat";
                  return latest ? (
                    <button
                      type="button"
                      className="kpi-card"
                      key={kpiMetric}
                      onClick={() => inspect(latest)}
                      aria-label={`Inspect ${labelFor(kpiMetric)} ${latest.period.label} ${amount(latest)}`}
                    >
                      <span className="kpi-label">
                        {labelFor(kpiMetric)} ({latest.period.label})
                      </span>
                      <span className="kpi-value">{amount(latest)}</span>
                      <span className="kpi-delta" data-dir={dir}>
                        {yoy
                          ? yoy.value !== null
                            ? `${yoy.value > 0 ? "+" : ""}${displayCalculationValue(yoy)} YoY`
                            : displayCalculationValue(yoy)
                          : "Annual change unavailable"}
                      </span>
                    </button>
                  ) : (
                    <div className="kpi-card" key={kpiMetric}>
                      <span className="kpi-label">{labelFor(kpiMetric)}</span>
                      <span className="kpi-value">Unavailable</span>
                      <span className="kpi-delta">No comparable figure for this year</span>
                    </div>
                  );
                })}
              </div>
            </section>

            <div className="overview-layout">
            <section className="trend">
              <div className="switches">
                {Object.entries(available).map(([id, name]) => (
                  <button key={id} aria-pressed={metric === id} onClick={() => choose(id)}>
                    {name}
                  </button>
                ))}
              </div>
              <h2>
                {paired
                  ? "Did cash flow keep up with earnings?"
                  : "How has " + labelFor(metric).toLowerCase() + " changed?"}
              </h2>
              <p className="trend-summary" aria-live="polite">
                {paired
                  ? answer
                  : growth
                    ? growth.period.label +
                      " year over year · " +
                      displayCalculationValue(growth)
                    : "No comparable annual change is available."}
              </p>

              <div className="plot">
                <header>
                  <span>{paired ? "Operating cash flow" : labelFor(metric)}</span>
                  {paired && <span>Net income</span>}
                </header>
                {!dates.length && <p>No reported annual figures.</p>}
                {dates.map((date) => {
                  const first = primary.find((f) => f.period.endDate === date);
                  const second = secondary.find((f) => f.period.endDate === date);
                  const other =
                    second?.unit === (primary[0]?.unit ?? second?.unit) ? second : undefined;
                  return (
                    <div className="period" key={date}>
                      <b>{(first ?? second)?.period.label}</b>
                      <div>
                        {(paired ? [first, other] : [first]).map((f, i) =>
                          f ? (
                            <button
                              key={f.factId}
                              data-series={i}
                              aria-label={[labelFor(f.metric), f.period.label, amount(f)].join(" ")}
                              onClick={() => inspect(f)}
                            >
                              <span>
                                <i style={{ left: (-min / range) * 100 + "%" }} />
                                <em
                                  style={{
                                    left: ((Math.min(0, f.value) - min) / range) * 100 + "%",
                                    width: (Math.abs(f.value) / range) * 100 + "%",
                                  }}
                                />
                              </span>
                              <strong>{amount(f)} ›</strong>
                            </button>
                          ) : (
                            <p key={i}>{i ? "Earnings" : "Cash flow"} unavailable</p>
                          ),
                        )}
                      </div>
                    </div>
                  );
                })}
                <p className="plot-caption">
                  Bars start at zero ({primary[0]?.unit ?? data.version?.currency ?? "reported unit"}).
                  Select any bar or figure to inspect its filing date, exact unrounded value, and source link.
                </p>
              </div>
              {selected && calculation(selected)}
              {paired && explain("cash_conversion_ratio", "Cash conversion")}
            </section>

            <aside className="snapshot">
              <button
                className="signal-link"
                data-alert={alertState}
                onClick={() => navigate("signals")}
              >
                <span className="signal-link-head">
                  <strong>
                    {sections[0].length ? (
                      <AlertTriangleIcon size={15} />
                    ) : (
                      <InfoIcon size={15} />
                    )}
                    {sections[0].length
                      ? sections[0].length +
                        (sections[0].length === 1 ? " item" : " items") +
                        " to review"
                      : sector
                        ? "View sector ratios"
                        : "View signal coverage"}
                  </strong>
                  <span aria-hidden="true">›</span>
                </span>
                <span className="signal-link-text">
                  {sections[0][0]?.claim ?? signalSummary(data)}
                </span>
              </button>

              <button
                type="button"
                className="snapshot-debate-cta"
                onClick={() => navigate("debate")}
              >
                <span className="snapshot-debate-head">
                  <strong>
                    <ScaleIcon size={15} />
                    Bull vs. Bear comparison
                  </strong>
                  <span>Open comparison ›</span>
                </span>
                <span className="snapshot-debate-text">
                  Compare what looks strong against what needs a closer look, with clickable filing
                  sources. Rule-based comparison is ready by default; AI debate is optional.
                </span>
              </button>

              <button
                type="button"
                className="snapshot-claim-cta"
                onClick={() => navigate("lineage", true)}
              >
                <span>Test a claim against this filing</span>
                <span>Check a claim ›</span>
              </button>

              <h3>Annual figures</h3>
              <div className="ledger">
                <div>
                  <span>{data.version?.currency}</span>
                  {ends.map((date) => (
                    <span key={date}>{title(date)}</span>
                  ))}
                </div>
                {highlights.map((metric) => {
                  const series = annualSeries(data.facts, metric);
                  if (!series.some((f) => ends.includes(f.period.endDate))) return null;
                  return (
                    <div key={metric}>
                      <span>
                        {definitions[metric]
                          ? explain(metric, metric === "capex" ? "CapEx" : labelFor(metric))
                          : labelFor(metric)}
                      </span>
                      {ends.map((date) => {
                        const f = series.find((f) => f.period.endDate === date);
                        return f ? (
                          <button
                            key={date}
                            aria-label={[labelFor(metric), title(date), amount(f), "source"].join(
                              " ",
                            )}
                            onClick={() => inspect(f)}
                          >
                            {amount(f)}
                          </button>
                        ) : (
                          <span key={date} aria-label="Unavailable">
                            —
                          </span>
                        );
                      })}
                    </div>
                  );
                })}
              </div>
              <button className="line" onClick={() => navigate("lineage")}>
                All evidence <strong>{data.facts.length} figures ›</strong>
              </button>
              {!!checks.length && (
                <button className="line" onClick={() => navigate("methods")}>
                  Screening methods{" "}
                  <strong>
                    {checks.length - missing} of {checks.length} available ›
                  </strong>
                </button>
              )}
            </aside>
            </div>
          </>
        )}

        {tab === "debate" && (
          <DebatePanel
            data={data}
            coverageHelp={explain("coverage", "Evidence coverage")}
            onInspectRef={inspectByRef}
            onOpenEvidence={() => navigate("lineage")}
          />
        )}

        {tab === "signals" && (
          <>
            <h2>What needs a closer look?</h2>
            <p>
              {signalSummary(data)} Rule-based flags warrant review of the cited filings; they do
              not prove fraud or provide investment advice.
            </p>
            {sector && (
              <section>
                <h3>Sector ratios</h3>
                <p>
                  These ratios describe reported amounts. They do not measure regulatory compliance
                  or establish risk thresholds.
                </p>
                {!data.calculations.some((c) => !c.metric.endsWith("_growth_yoy")) && (
                  <p>Required ratio inputs are missing. Annual changes appear under Evidence.</p>
                )}
                {data.calculations
                  .filter((c) => !c.metric.endsWith("_growth_yoy"))
                  .map(calculation)}
              </section>
            )}
            {!sector &&
              sections.map((items, i) => (
                <section key={i}>
                  <h3>
                    {i ? "Observations" : "Review items"} ({items.length})
                  </h3>
                  {!items.length && <p>None recorded in this version.</p>}
                  {items.map((f) => (
                    <article key={f.findingId}>
                      <div className="finding-title">
                        <strong>{f.signalName || f.category}</strong>
                        <span className="severity-badge" data-level={f.severity}>
                          <span aria-hidden="true">
                            {f.severity === "HIGH" ? "▲" : f.severity === "MEDIUM" ? "◆" : "●"}
                          </span>
                          {f.severity.toLowerCase()} severity
                        </span>
                      </div>
                      <p className="finding-meta-row">{f.claim}</p>
                      {f.threshold && <p>Trigger · {f.threshold}</p>}
                      {f.financialRationale && <p>{f.financialRationale}</p>}
                      {f.contradictoryEvidence && <p>{f.contradictoryEvidence}</p>}
                      {f.whatToInvestigateNext && (
                        <p>
                          <b>Next step</b> · {f.whatToInvestigateNext}
                        </p>
                      )}
                      {f.calculationRefs.map(trace)}
                    </article>
                  ))}
                </section>
              ))}
            <button className="line" onClick={() => navigate("methods")}>
              Screening coverage · {missing} unavailable ›
            </button>
          </>
        )}

        {tab === "methods" && (
          <>
            <h2>Screening methods</h2>
            <p>
              {checks.length
                ? checks.length -
                  missing +
                  " of " +
                  checks.length +
                  " screens have the required inputs and apply to this company. Reference ranges are factual context, not investment advice."
                : "Coverage unavailable."}
            </p>
            {data.sectorClassification && (
              <details className="sector-provenance-box">
                <summary>
                  Sector eligibility ·{" "}
                  <strong>{data.sectorClassification.sector.replaceAll("-", " ")}</strong>
                  {data.sectorClassification.sic ? ` (SIC ${data.sectorClassification.sic})` : ""}
                </summary>
                <p>{data.sectorClassification.rationale}</p>
                <p className="sector-provenance-meta">
                  Source: {data.sectorClassification.source}
                  {data.sectorClassification.asOf ? ` · As of ${data.sectorClassification.asOf}` : ""}
                  {data.sectorClassification.sourceUrl ? (
                    <>
                      {" "}
                      ·{" "}
                      <a href={data.sectorClassification.sourceUrl} target="_blank" rel="noreferrer">
                        Open SEC record ↗
                      </a>
                    </>
                  ) : null}
                </p>
              </details>
            )}
            {checks.map((s) => (
              <article className="method" key={s.name}>
                <div>
                  <strong>{s.name}</strong>
                  <p>{explanations[s.name]}</p>
                  {neutralRanges[s.name] && (
                    <p className="method-range">{neutralRanges[s.name]}</p>
                  )}
                </div>
                {s.status === "available" && s.calcId ? (
                  trace(s.calcId)
                ) : (
                  <details>
                    <summary>
                      {s.status === "unsupported" ? "Outside model scope" : "Insufficient data"}
                    </summary>
                    <ul>
                      {s.reasons.map((r) => (
                        <li key={r}>{r}</li>
                      ))}
                    </ul>
                  </details>
                )}
              </article>
            ))}
          </>
        )}

        {tab === "lineage" && (
          <>
            <h2>Evidence</h2>
            <AssertionDemo data={data} openInitially={openClaimCheck} />
            <div className="switches">
              {groups.map((name, i) => (
                <button
                  key={i}
                  aria-pressed={group === i}
                  onClick={() => {
                    select(i);
                    setYear(i === 0 ? defaultFactYear : "");
                    setFilter("");
                    setVisibleLimit(EVIDENCE_PAGE_SIZE);
                  }}
                >
                  {name}
                </button>
              ))}
            </div>
            {group < 2 && (
              <>
                <div className="filters">
                  <input
                    type="search"
                    aria-label="Filter evidence"
                    placeholder="Filter by metric or line item"
                    value={filter}
                    onChange={(e) => {
                      setFilter(e.target.value);
                      setVisibleLimit(EVIDENCE_PAGE_SIZE);
                    }}
                  />
                  <select
                    aria-label="Fiscal year"
                    value={year}
                    onChange={(e) => {
                      setYear(e.target.value);
                      setVisibleLimit(EVIDENCE_PAGE_SIZE);
                    }}
                  >
                    <option value="">All years</option>
                    {years.map((label) => (
                      <option key={label}>{label}</option>
                    ))}
                  </select>
                  <span role="status" aria-live="polite" className="filter-status">
                    {statusText}
                  </span>
                  {year && years.length > 1 && (
                    <button
                      type="button"
                      onClick={() => {
                        setYear("");
                        setVisibleLimit(EVIDENCE_PAGE_SIZE);
                      }}
                    >
                      Show all years
                    </button>
                  )}
                  {(filter || (year && year !== (group === 0 ? defaultFactYear : ""))) && (
                    <button
                      type="button"
                      onClick={() => {
                        setFilter("");
                        setYear(group === 0 ? defaultFactYear : "");
                        setVisibleLimit(EVIDENCE_PAGE_SIZE);
                      }}
                    >
                      Clear filters
                    </button>
                  )}
                </div>
                {!visible.length && !!records.length && (
                  <p className="evidence-empty">
                    {year
                      ? `No matching evidence in ${year}. `
                      : "No matching evidence. Try a different year or metric."}
                    {year && allScopeMatches.length > 0 && (
                      <button
                        type="button"
                        className="evidence-inline-action"
                        onClick={() => {
                          setYear("");
                          setVisibleLimit(EVIDENCE_PAGE_SIZE);
                        }}
                      >
                        Search all years ({allScopeMatches.length}{" "}
                        {allScopeMatches.length === 1 ? "match" : "matches"})
                      </button>
                    )}
                  </p>
                )}
                {displayed.map((f, index) =>
                  f.type === "FACT" ? (
                    <button
                      ref={(el) => {
                        rowRefs.current[index] = el;
                      }}
                      className="line"
                      key={f.factId}
                      onClick={() => inspect(f)}
                    >
                      <span>
                        {labelFor(f.metric)} · {f.period.label}
                      </span>
                      <strong>{amount(f)} ›</strong>
                    </button>
                  ) : (
                    <button
                      ref={(el) => {
                        rowRefs.current[index] = el;
                      }}
                      className="line"
                      key={f.calcId}
                      onClick={() => inspect(f)}
                    >
                      <span>
                        {labelFor(f.metric)} · {f.period.label}
                      </span>
                      <strong>{displayCalculationValue(f)} ›</strong>
                    </button>
                  ),
                )}
                {(remaining > 0 || (visible.length > EVIDENCE_PAGE_SIZE && visibleLimit > EVIDENCE_PAGE_SIZE)) && (
                  <div className="evidence-pager" aria-label="Evidence pagination">
                    <span className="evidence-pager-count">
                      Showing {displayed.length} of {visible.length}
                      {year ? ` in ${year}` : ""}
                    </span>
                    <div className="evidence-pager-actions">
                      {remaining > 0 && (
                        <button
                          type="button"
                          className="btn-secondary"
                          onClick={() => {
                            pendingFocusIndex.current = displayed.length;
                            setVisibleLimit((n) => n + EVIDENCE_PAGE_SIZE);
                          }}
                        >
                          Show {nextBatch} more
                        </button>
                      )}
                      {visible.length > EVIDENCE_PAGE_SIZE && visibleLimit > EVIDENCE_PAGE_SIZE && (
                        <button
                          type="button"
                          className="evidence-pager-link"
                          onClick={() => setVisibleLimit(EVIDENCE_PAGE_SIZE)}
                        >
                          Show first {EVIDENCE_PAGE_SIZE}
                        </button>
                      )}
                    </div>
                  </div>
                )}
              </>
            )}
            {group === 2 &&
              data.claimChecks.map((c) => (
                <article key={c.claimId}>
                  <strong>
                    {c.topic} · {c.evidenceStatus?.replaceAll("_", " ") ?? "Unassessed"}
                  </strong>
                  <p>{c.quote}</p>
                  <a href={c.sourceUrl}>
                    {c.source} · {c.date} ↗
                  </a>
                  {c.guidanceVsActual.map((g, i) => (
                    <p key={i}>
                      {g.period} · Guidance {g.guidance} ·{" "}
                      <a href={g.actualSourceUrl}>Actual {g.actual} ↗</a>
                    </p>
                  ))}
                  <p>{c.assessment}</p>
                </article>
              ))}
            {![data.facts, data.calculations, data.claimChecks][group].length && (
              <p>No {groups[group].toLowerCase()} in this version.</p>
            )}
          </>
        )}

        {detail && <Inspector data={data} detail={detail} close={() => inspect(null)} />}
      </main>

      <div className="summary-sheet">
        <header>
          <strong>Finvestigate</strong>
          <span>{data.company} · Annual review</span>
        </header>
        <div className="sheet-title">{data.displayName}</div>
        <p>
          Year ended {ends[0]} · Source as of {data.version?.sourceAsOf} ·{" "}
          {data.version?.currency}
        </p>
        <h2>Cash and earnings</h2>
        <p>{answer}</p>
        <table>
          <thead>
            <tr>
              <th>Reported figures</th>
              {ends.map((end) => (
                <th key={end}>{title(end)}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {highlights.map((metric) => {
              const series = annualSeries(data.facts, metric);
              return (
                <tr key={metric}>
                  <th>{labelFor(metric)}</th>
                  {ends.map((end) => {
                    const f = series.find((f) => f.period.endDate === end);
                    return <td key={end}>{f ? amount(f) : "Unavailable"}</td>;
                  })}
                </tr>
              );
            })}
          </tbody>
        </table>
        <h2>Signals</h2>
        <p>{signalSummary(data)}</p>
        {[...sections[0], ...sections[1]].slice(0, 3).map((f) => (
          <p key={f.findingId}>
            <b>{f.signalName || f.category}</b> · {f.claim}
          </p>
        ))}
        {data.findings.length > 3 && (
          <p>{data.findings.length - 3} more in the full report.</p>
        )}
        <h2>Screening methods</h2>
        <p>
          {checks
            .map((s) => {
              const c = data.calculations.find((row) => row.calcId === s.calcId);
              return s.name + " " + (c ? displayCalculationValue(c) : "unavailable");
            })
            .join(" · ") || "No coverage recorded."}
        </p>
        <footer>
          Figures are rounded. See the full report for source links, exact inputs and limitations.
          <br />
          Saved version · {data.runId}
        </footer>
      </div>

      <div className="paper">
        {reportSections(data).map((s) => (
          <section key={s.title}>
            <h2>{s.title}</h2>
            {s.rows.map((row, i) => (
              <p key={i}>{row}</p>
            ))}
          </section>
        ))}
      </div>
    </>
  );
}
