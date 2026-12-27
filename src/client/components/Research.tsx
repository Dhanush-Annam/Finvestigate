import React, { useEffect, useState } from "react";
import {
  AlertTriangleIcon,
  CheckIcon,
  FileTextIcon,
  ScaleIcon,
  SearchIcon,
  XIcon,
} from "./Icons.js";
import { amount, comparison } from "../report.js";
import { annualSeries } from "../series.js";
import type { InvestigationData } from "../types/index.js";

type Company = Pick<InvestigationData, "company" | "displayName"> & {
  market?: string;
  cik?: string;
  exchange?: string;
  pinned?: boolean;
  sourceType?: "curated" | "sec" | "nse" | "bse";
};
type Select = { open: (symbol: string) => void };

const examples: (Company & { pinned: boolean; period: string; source: string })[] = [
  { company: "MSFT", displayName: "Microsoft Corp", market: "US", cik: "0000789019", exchange: "Nasdaq", pinned: false, sourceType: "sec", period: "Live", source: "Live SEC 10-K" },
  { company: "COST", displayName: "Costco Wholesale Corp", market: "US", cik: "0000909832", exchange: "Nasdaq", pinned: false, sourceType: "sec", period: "Live", source: "Live SEC 10-K" },
  { company: "JPM", displayName: "JPMorgan Chase & Co", market: "US", cik: "0000019617", exchange: "NYSE", pinned: false, sourceType: "sec", period: "Live", source: "Live SEC bank" },
  { company: "AAPL", displayName: "Apple Inc.", market: "US", cik: "0000320193", exchange: "Nasdaq", pinned: true, sourceType: "curated", period: "FY2025", source: "Curated sample" },
  { company: "NVDA", displayName: "NVIDIA Corp", market: "US", cik: "0001045810", exchange: "Nasdaq", pinned: true, sourceType: "curated", period: "FY2026", source: "Curated sample" },
  { company: "INTC", displayName: "Intel Corp", market: "US", cik: "0000050863", exchange: "Nasdaq", pinned: true, sourceType: "curated", period: "FY2025", source: "Curated sample" },
  { company: "RELIANCE", displayName: "Reliance Industries", market: "IN", cik: "BSE-500325", exchange: "NSE", pinned: false, sourceType: "nse", period: "Live", source: "Live NSE" },
  { company: "HCLTECH.NS", displayName: "HCL Technologies", market: "IN", cik: "NSE-INE860A01027", exchange: "NSE", pinned: false, sourceType: "nse", period: "Live", source: "Live NSE" },
  { company: "INFY", displayName: "Infosys Limited", market: "IN", cik: "BSE-500209", exchange: "NSE/BSE", pinned: true, sourceType: "curated", period: "FY2026", source: "Curated sample" },
  { company: "TCS", displayName: "Tata Consultancy Services", market: "IN", cik: "BSE-532540", exchange: "NSE/BSE", pinned: true, sourceType: "curated", period: "FY2026", source: "Curated sample" },
  { company: "WIPRO", displayName: "Wipro Limited", market: "IN", cik: "BSE-507685", exchange: "NSE/BSE", pinned: true, sourceType: "curated", period: "FY2026", source: "Curated sample" },
];

const QUICK_CHIPS = [
  { ticker: "MSFT", tag: "Live" },
  { ticker: "COST", tag: "Live" },
  { ticker: "JPM", tag: "Bank" },
  { ticker: "RELIANCE", tag: "NSE" },
  { ticker: "AAPL", tag: "Sample" },
  { ticker: "INFY", tag: "Sample" },
];

function recent(): Company[] {
  try {
    const rows = JSON.parse(localStorage.getItem("finvestigate.recent") || "[]");
    return Array.isArray(rows)
      ? rows
          .filter((r) => typeof r?.company === "string" && typeof r.displayName === "string")
          .slice(0, 6)
      : [];
  } catch {
    return [];
  }
}

export function remember({ company, displayName }: Company) {
  try {
    localStorage.setItem(
      "finvestigate.recent",
      JSON.stringify(
        [{ company, displayName }, ...recent().filter((r) => r.company !== company)].slice(0, 6),
      ),
    );
  } catch {
    /* Storage is optional. */
  }
}

function formatIdentitySub(r: Company): string {
  if (!r.cik) return r.market === "IN" ? "India" : r.market === "US" ? "SEC EDGAR" : "";
  if (r.cik.startsWith("BSE-")) return `BSE ${r.cik.slice(4)}`;
  if (r.cik.startsWith("NSE-")) return `ISIN ${r.cik.slice(4)}`;
  if (/^\d{10}$/.test(r.cik)) return `CIK ${r.cik}`;
  return r.cik;
}

export function Search({
  open,
  variant = "header",
}: Select & { variant?: "hero" | "header" }) {
  const [query, type] = useState("");
  const [shown, show] = useState(false);
  const [matches, set] = useState<Company[]>([]);
  const [index, highlight] = useState(-1);
  const [failed, fail] = useState(false);
  const [pending, wait] = useState(false);
  const [submitted, submit] = useState(false);
  const [ambiguousNotice, setAmbiguousNotice] = useState<string | null>(null);
  const [retryToken, setRetryToken] = useState(0);
  const term = query.trim();

  useEffect(() => {
    if (!term) {
      wait(false);
      fail(false);
      setAmbiguousNotice(null);
      return;
    }
    wait(true);
    fail(false);
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const r = await fetch("/api/search?q=" + encodeURIComponent(term), {
          signal: controller.signal,
        });
        if (!r.ok) throw Error();
        const data = await r.json();
        if (!controller.signal.aborted) {
          const rows = Array.isArray(data.results) ? data.results.slice(0, 8) : [];
          set(
            rows.map(
              (item: {
                ticker: string;
                displayName: string;
                market: string;
                cik?: string;
                exchange?: string;
                pinned?: boolean;
                sourceType?: "curated" | "sec" | "nse" | "bse";
              }) => ({
                company: item.ticker,
                market: item.market,
                displayName: item.displayName,
                cik: item.cik,
                exchange: item.exchange,
                pinned: item.pinned,
                sourceType: item.sourceType,
              }),
            ),
          );
        }
      } catch {
        if (!controller.signal.aborted) {
          set([]);
          fail(true);
        }
      } finally {
        if (!controller.signal.aborted) wait(false);
      }
    }, 180);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [query, retryToken]);

  useEffect(() => {
    if (shown && index >= 0) {
      document.getElementById("hit" + index)?.scrollIntoView({ block: "nearest" });
    }
  }, [shown, index]);

  const rows: Company[] = term ? matches : examples.slice(0, 7);

  useEffect(() => {
    if (!submitted || pending) return;
    submit(false);
    if (failed) {
      show(true);
      return;
    }
    const exact = rows.find((r) => r.company.toUpperCase() === term.toUpperCase());
    if (exact && term.toUpperCase() !== "INFOSYS") {
      select(exact.company);
    } else if (rows.some((r) => r.company === term.toUpperCase() + ".NS")) {
      select(term.toUpperCase() + ".NS");
    } else if (rows.length === 1 && term.length > 4) {
      select(rows[0].company);
    } else if (rows.length > 1) {
      setAmbiguousNotice(
        `Multiple listings match "${term}". Pick the exact ticker or exchange below.`,
      );
      show(true);
    } else if (!rows.length && /^[a-z0-9&.-]{1,24}$/i.test(term)) {
      select(term);
    }
  }, [submitted, pending, failed]);

  function select(ticker: string) {
    submit(false);
    setAmbiguousNotice(null);
    show(false);
    fail(false);
    type("");
    set([]);
    highlight(-1);
    open(ticker);
  }

  return (
    <form
      className={variant === "hero" ? "finder finder-hero" : "finder"}
      role="search"
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) show(false);
      }}
      onSubmit={(e) => {
        e.preventDefault();
        if (!term) {
          show(true);
          return;
        }
        const exact = [...rows, ...examples].find(
          (c) => c.company.toLowerCase() === term.toLowerCase(),
        );
        if (index < 0 && !exact && pending) {
          submit(true);
          show(true);
          return;
        }
        if (index < 0 && !exact && rows.some((r) => r.company === term.toUpperCase() + ".NS")) {
          select(term.toUpperCase() + ".NS");
          return;
        }
        if (index < 0 && !exact && (rows.length > 1 || term.toUpperCase() === "INFOSYS")) {
          setAmbiguousNotice(
            `Multiple listings match "${term}". Choose the exact ticker or exchange below.`,
          );
          show(true);
          return;
        }
        const byName = rows.length === 1 ? rows[0] : undefined;
        const value =
          rows[index]?.company ??
          exact?.company ??
          (term.length > 4 ? byName?.company : undefined) ??
          (/^[a-z0-9&.-]+$/i.test(term) ? term : undefined);
        if (value) select(value);
        else show(true);
      }}
    >
      <SearchIcon size={variant === "hero" ? 20 : 17} />
      <input
        aria-label="Company name, ticker, BSE code or CIK"
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={shown}
        aria-controls="results"
        aria-activedescendant={shown && index >= 0 ? "hit" + index : undefined}
        maxLength={100}
        value={query}
        placeholder={
          variant === "hero"
            ? "Company name or ticker"
            : "Search company or ticker"
        }
        autoComplete="off"
        onFocus={() => show(true)}
        onChange={(e) => {
          submit(false);
          setAmbiguousNotice(null);
          type(e.target.value);
          show(true);
          highlight(-1);
          set([]);
          fail(false);
        }}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            submit(false);
            setAmbiguousNotice(null);
            show(false);
            highlight(-1);
          }
          if (rows.length && ["ArrowUp", "ArrowDown"].includes(e.key)) {
            e.preventDefault();
            show(true);
            highlight(
              e.key === "ArrowDown"
                ? (index + 1) % rows.length
                : index <= 0
                  ? rows.length - 1
                  : index - 1,
            );
          }
        }}
      />
      {pending && <span className="search-spinner" aria-hidden="true" />}
      {query && !pending && (
        <button
          type="button"
          className="finder-clear"
          aria-label="Clear search"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => {
            type("");
            set([]);
            fail(false);
            setAmbiguousNotice(null);
            highlight(-1);
          }}
        >
          <XIcon size={16} />
        </button>
      )}
      <button type="submit" aria-label="Search filings">
        Search
      </button>

      {shown && (
        <div className="hits" id="results" role="listbox" aria-label="Companies">
          {!term && (
            <div className="hits-header">
              <span>Quick examples (live SEC/NSE & curated)</span>
              <span>↑↓ navigate · Enter open</span>
            </div>
          )}
          {term && pending && (
            <div className="hits-header" role="status" aria-live="polite">
              <span>Searching US SEC & Indian listings…</span>
            </div>
          )}
          {ambiguousNotice && (
            <div className="hits-ambiguity" role="status" aria-live="polite">
              {ambiguousNotice}
            </div>
          )}
          {failed && (
            <div className="hits-error" role="alert">
              <span>Search service unavailable. Check your connection or try a ticker directly.</span>
              <button
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => setRetryToken((n) => n + 1)}
              >
                Retry search
              </button>
            </div>
          )}
          {rows.map((r, i) => (
            <button
              type="button"
              className="hit-option"
              key={r.company}
              id={"hit" + i}
              role="option"
              aria-selected={index === i}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => select(r.company)}
            >
              <span className="hit-ticker-col">
                <b>{r.company}</b>
                {formatIdentitySub(r) && <span className="hit-id">{formatIdentitySub(r)}</span>}
              </span>
              <span className="hit-name-col">
                <span className="hit-name">{r.displayName}</span>
              </span>
              <span className="hit-meta-col">
                {(r.exchange || r.market) && (
                  <span className="hit-exchange">{r.exchange || r.market}</span>
                )}
                {r.pinned && <span className="hit-pinned-tag">Saved sample</span>}
              </span>
            </button>
          ))}
          {term && !pending && !failed && !rows.length && (
            <div className="hits-empty" role="status" aria-live="polite">
              <strong>No matching issuer found for “{term}”.</strong>
              <span>
                Check the spelling, or try a US ticker (MSFT, COST), a 10-digit CIK, or an Indian
                symbol (HCLTECH.NS, 500325.BO).
              </span>
            </div>
          )}
        </div>
      )}
    </form>
  );
}

export function Brand({ home }: { home: () => void }) {
  return (
    <button className="finBrand" onClick={home}>
      <svg width="24" height="24" viewBox="0 0 32 32" aria-hidden="true">
        <path fill="currentColor" d="M2 2h29l-5 6H9v22H2zm10 10h13l-5 6h-8zm0 10h6l-6 8z" />
      </svg>
      Finvestigate
    </button>
  );
}

function SampleDossier({ open }: Select) {
  const [sample, setSample] = useState<InvestigationData | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    fetch("/api/investigations/AAPL", { signal: controller.signal })
      .then((res) => (res.ok ? res.json() : Promise.reject(Error("unavailable"))))
      .then((data: InvestigationData) => {
        if (!controller.signal.aborted && data?.company && Array.isArray(data.facts)) {
          setSample(data);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      });
    return () => controller.abort();
  }, []);

  if (sample) {
    const rev = annualSeries(sample.facts, "revenue")[0];
    const cash = annualSeries(sample.facts, "operatingCashFlow")[0];
    const ni = annualSeries(sample.facts, "netIncome")[0];
    const { answer } = comparison(sample);
    const maxVal = Math.max(rev?.value ?? 1, cash?.value ?? 0, ni?.value ?? 0, 1);
    const topFindings = sample.findings.slice(0, 2);
    const periodLabel = rev?.period.label ?? "FY2025";

    return (
      <aside className="sample-dossier" aria-label="Example report preview">
        <div className="dossier-kicker-row">
          <span>Saved sample preview</span>
          <span>Deterministic filing check · No AI</span>
        </div>

        <div className="dossier-head">
          <div>
            <strong>{sample.displayName}</strong>
            <span className="dossier-meta">
              {sample.company} · Nasdaq · {periodLabel} · Ended{" "}
              {sample.version?.periodEnd ?? "—"}
            </span>
          </div>
          <span className="source-badge" data-mode="pinned">
            Curated sample
          </span>
        </div>

        <div className="dossier-finding">
          <span className="dossier-finding-label">
            <AlertTriangleIcon size={14} />
            {sample.findings.length
              ? `${sample.findings.length} filing ${sample.findings.length === 1 ? "signal" : "signals"} to review`
              : "No signals triggered"}
          </span>
          <p>{answer}</p>
        </div>

        <div className="dossier-bars">
          {[
            { label: "Revenue", fact: rev, series: "primary" },
            { label: "Operating cash", fact: cash, series: "primary" },
            { label: "Net income", fact: ni, series: "secondary" },
          ]
            .filter((item) => item.fact)
            .map(({ label, fact, series }) => (
              <div className="dossier-bar-row" key={label}>
                <span>{label}</span>
                <div className="dossier-bar-track" aria-hidden="true">
                  <div
                    className="dossier-bar-fill"
                    data-series={series}
                    style={{
                      width: `${Math.max(4, Math.min(100, ((fact!.value ?? 0) / maxVal) * 100))}%`,
                    }}
                  />
                </div>
                <b>{amount(fact!)}</b>
              </div>
            ))}
          <span className="dossier-bar-note">
            Bars start at zero · {rev?.unit ?? "USD"} · Apple {periodLabel} annual report ({sample.version?.sourceAsOf ?? "—"})
          </span>
        </div>

        {!!topFindings.length && (
          <div className="dossier-signals">
            {topFindings.map((f) => (
              <div className="dossier-signal-item" key={f.findingId}>
                <span>{f.signalName || f.category}</span>
                <span className="dossier-signal-level" data-level={f.severity}>
                  {f.severity === "HIGH" ? "High" : f.severity === "MEDIUM" ? "Medium" : "Low"}
                </span>
              </div>
            ))}
          </div>
        )}

        <div className="dossier-story" aria-label="How evidence is weighed">
          <div className="dossier-story-track" aria-hidden="true">
            <span className="story-node" data-role="bull">Bull</span>
            <span className="story-rail" />
            <span className="story-node" data-role="bear">Bear</span>
            <span className="story-rail" />
            <span className="story-node" data-role="judge">
              <ScaleIcon size={12} /> Judge
            </span>
          </div>
          <p>
            Every report weighs favorable numbers against risk signals before pointing to the
            single question worth checking in the original filing.
          </p>
        </div>

        <div className="dossier-foot">
          <span>{sample.facts.length} verified figures</span>
          <button
            type="button"
            className="dossier-foot-action"
            onClick={() => open(sample.company)}
          >
            Inspect sample report →
          </button>
        </div>
      </aside>
    );
  }

  return (
    <aside className="sample-dossier" aria-label="Example report preview">
      <div className="dossier-kicker-row">
        <span>Real report preview</span>
        <span>Same pipeline runs on any supported ticker</span>
      </div>
      <div className="dossier-head">
        <div>
          <strong>Apple Inc.</strong>
          <span className="dossier-meta">
            {failed ? "Preview unavailable offline" : "Loading curated snapshot…"}
          </span>
        </div>
        <span className="source-badge" data-mode="pinned">
          Curated sample
        </span>
      </div>
      <div className="dossier-finding">
        <p>
          Every report compares annual statements, checks cash conversion against earnings, weighs
          Bull vs. Bear arguments, and lets you verify any numeric claim against saved filing rows.
        </p>
      </div>
      <div className="dossier-foot">
        <span>SEC 10-K annual filings</span>
        <button type="button" className="dossier-foot-action" onClick={() => open("AAPL")}>
          Inspect sample report →
        </button>
      </div>
    </aside>
  );
}

export function Home({ open }: Select) {
  const [history, change] = useState(recent);
  const [view, choose] = useState("US");
  const rows =
    view === "Recent"
      ? history.map((h) => {
          const known = examples.find((e) => e.company === h.company);
          return {
            ...h,
            pinned: known?.pinned ?? false,
            period: known?.period ?? "Saved",
            source: known?.source ?? "History",
          };
        })
      : view === "India"
        ? examples.filter((e) => e.market === "IN")
        : examples.filter((e) => e.market === "US");

  return (
    <div className="research home">
      <header className="toolrow">
        <Brand home={() => window.scrollTo(0, 0)} />
        <div className="toolrow-links">
          <button
            className="quiet"
            onClick={() =>
              document.querySelector(".coverage-band")?.scrollIntoView({ behavior: "smooth" })
            }
          >
            Coverage
          </button>
          <button
            className="quiet"
            onClick={() => {
              choose("Recent");
              document.querySelector(".library")?.scrollIntoView({ behavior: "smooth" });
            }}
          >
            Recent
          </button>
        </div>
      </header>

      <main>
        <section className="lead">
          <div className="lead-copy">
            <h1>Check a company against its filings.</h1>
            <p>
              Search supported US and Indian companies to see whether profits turned into real
              cash, spot accounting shifts worth reviewing, and read both sides linked directly to
              official annual reports.
            </p>
            <div className="lead-search">
              <Search open={open} variant="hero" />
              <p className="lead-search-hint">
                Search by company name, US ticker, or Indian exchange symbol.
              </p>
            </div>
            <div className="quick-examples" aria-label="Quick example companies">
              <span className="quick-examples-label">Try:</span>
              {QUICK_CHIPS.map((c) => (
                <button
                  key={c.ticker}
                  type="button"
                  className="example-chip"
                  onClick={() => open(c.ticker)}
                >
                  <b>{c.ticker}</b>
                  <span className="example-chip-src">{c.tag}</span>
                </button>
              ))}
            </div>
          </div>
          <SampleDossier open={open} />
        </section>

        <section className="how-strip" aria-label="How Finvestigate works">
          <div>
            <h2>See if profits became real cash</h2>
            <p>
              Compares two consecutive annual reports side by side — sales, profit, operating cash,
              and unpaid customer bills (receivables). When a line is missing, we say so instead of
              guessing.
            </p>
          </div>
          <div>
            <h2>Weigh both sides with proof</h2>
            <p>
              Reads favorable trends alongside warning signs in a structured Bull → Bear → Judge
              view. Works immediately without AI, and adds optional AI synthesis only when enabled.
            </p>
          </div>
          <div>
            <h2>Click any number to verify it</h2>
            <p>
              Every chart bar, table value, and debate point opens the exact unrounded amount,
              filing date, and source document. You can also test whether a claimed figure matches.
            </p>
          </div>
        </section>

        <section className="coverage-band-compact" aria-label="Supported markets and limitations">
          <details className="coverage-disclosure">
            <summary>
              <span className="coverage-summary-title">Market coverage &amp; limitations</span>
              <span className="coverage-summary-meta">
                10,314 searchable US listings · 7,334 searchable Indian exchange listings (not all
                have complete annual reports)
              </span>
            </summary>
            <div className="coverage-band">
              <article className="coverage-card">
                <div className="coverage-card-head">
                  <h3>United States (SEC EDGAR)</h3>
                  <span className="source-badge" data-mode="live">
                    10,314 searchable listings
                  </span>
                </div>
                <p>
                  Matches legal names, tickers, exchanges, and 10-digit SEC CIK numbers. Live 10-K
                  and 20-F annual filings run through the same extended statement parser and saved
                  version history as sample reports. Banks and insurers use sector-specific lines.
                </p>
                <p className="coverage-caveat">
                  Limitations: Directory counts reflect searchable listings, not guaranteed complete
                  reports. Diversified insurance conglomerates (e.g., Berkshire Hathaway), REITs,
                  currency switches, or issuers missing two consecutive annual filings are declined
                  explicitly. Non-financial screening uses conservative primary-SIC eligibility
                  (never imputing missing lines; Altman Z-score stays restricted to reviewed
                  manufacturers).
                </p>
              </article>

              <article className="coverage-card">
                <div className="coverage-card-head">
                  <h3>India (NSE &amp; BSE directories)</h3>
                  <span className="source-badge" data-mode="live">
                    Live NSE verified · March FY
                  </span>
                </div>
                <p>
                  Search covers 2,459 NSE equity symbols and 4,875 BSE listings. Live NSE reports
                  fetch audited March-year-end Ind AS, banking, and insurance annual filings in INR
                  (verified end-to-end on unpinned issuers such as Reliance Industries, HCL
                  Technologies, Sun Pharma, and L&amp;T). Infosys, TCS, and Wipro also include
                  offline FY2026 sample snapshots.
                </p>
                <p className="coverage-caveat">
                  Limitations: Direct BSE API access may return HTTP 403 depending on host network
                  rules, so BSE live ingestion is unverified from this host. Non-March fiscal
                  years, missing cash-flow lines, and standalone-vs-consolidated mismatches are
                  withheld rather than approximated. Screening scores stay disabled on unreviewed
                  Ind AS filings.
                </p>
              </article>
            </div>
          </details>
        </section>

        <section className="library">
          <div className="shelf">
            <h2>{view === "Recent" ? "Recent investigations" : "Quick examples"}</h2>
            <div className="shelf-tabs" role="group" aria-label="Market filter">
              {["US", "India", "Recent"].map((v) => (
                <button key={v} aria-pressed={v === view} onClick={() => choose(v)}>
                  {v}
                </button>
              ))}
            </div>
          </div>
          {view !== "Recent" && (
            <p className="coverage-note">
              {view === "India"
                ? "Curated snapshots open immediately offline. Live NSE symbols fetch audited March-year-end filings in INR when reachable."
                : "Live tickers fetch directly from SEC EDGAR with full extended XBRL coverage. Curated samples load offline for repeatable demonstrations."}
            </p>
          )}
          <div className="entry-list">
            {rows.map((c) => (
              <button className="entry" key={c.company} onClick={() => open(c.company)}>
                <span className="entry-icon">
                  <FileTextIcon size={17} />
                </span>
                <b>
                  {c.displayName}
                  {view !== "Recent" && (
                    <span className="entry-period-mobile">
                      {c.pinned ? `${c.period} · Curated sample` : c.source}
                    </span>
                  )}
                </b>
                <span className="entry-meta">
                  {view !== "Recent" && (
                    <>
                      <span className="entry-period">{c.pinned ? c.period : ""}</span>
                      <span className="source-badge" data-mode={c.pinned ? "pinned" : "live"}>
                        {c.pinned ? "Curated sample" : c.source}
                      </span>
                    </>
                  )}
                </span>
                <span className="entry-ticker">{c.company}</span>
                <span className="entry-arrow" aria-hidden="true">
                  ↗
                </span>
              </button>
            ))}
          </div>
          {view === "Recent" &&
            (history.length ? (
              <button
                className="quiet"
                onClick={() => {
                  change([]);
                  try {
                    localStorage.removeItem("finvestigate.recent");
                  } catch {
                    /* Storage is optional. */
                  }
                }}
              >
                Clear history on this device
              </button>
            ) : (
              <p className="entry-empty">Companies you open on this device will appear here.</p>
            ))}
        </section>

        <footer className="home-footer">
          <p>
            Checks compare numeric claims against saved filing snapshots — not an independent
            audit, proof of fraud, or buy/sell investment advice. Missing inputs and out-of-scope
            models are disclosed explicitly rather than estimated.
          </p>
          <p>
            <CheckIcon size={13} style={{ verticalAlign: "-2px", marginRight: 5 }} />
            Filing reports work with no AI required. Optional AI runs stay off unless enabled.
          </p>
        </footer>
      </main>
    </div>
  );
}
