import React, { useEffect, useState } from "react";
import { SearchIcon, FileTextIcon } from "./Icons.js";
import type { InvestigationData } from "../types/index.js";


type Company = Pick<InvestigationData, "company" | "displayName">;
type Select = { open: (symbol: string) => void };
const examples = [
  ["NVDA", "NVIDIA"],
  ["AAPL", "Apple"],
  ["MSFT", "Microsoft"],
  ["TCS", "Tata Consultancy Services"],
  ["INFY", "Infosys"],
].map(([company, displayName]) => ({ company, displayName }));

function recent(): Company[] {
  try {
    const rows = JSON.parse(localStorage.getItem("finvestigate.recent") || "[]");
    return Array.isArray(rows)
      ? rows.filter((r) => typeof r?.company === "string" && typeof r.displayName === "string").slice(0, 6)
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

export function Search({ open }: Select) {
  const [query, type] = useState("");
  const [shown, show] = useState(false);
  const [matches, set] = useState<Company[]>([]);
  const [index, highlight] = useState(-1);
  const [failed, fail] = useState(false);
  const term = query.trim();
  useEffect(() => {
    if (!term) return;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const r = await fetch("/api/search?q=" + encodeURIComponent(term), { signal: controller.signal });
        if (!r.ok) throw Error();
        const data = await r.json();
        if (!controller.signal.aborted)
          set(
            data.results
              .slice(0, 7)
              .map((r: { ticker: string; displayName: string }) => ({
                company: r.ticker,
                displayName: r.displayName,
              })),
          );
      } catch {
        if (!controller.signal.aborted) fail(true);
      }
    }, 180);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [query]);
  const rows = term ? matches : examples;
  function select(ticker: string) {
    show(false);
    type("");
    set([]);
    highlight(-1);
    open(ticker);
  }
  return (
    <form
      className="finder"
      role="search"
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) show(false);
      }}
      onSubmit={(e) => {
        e.preventDefault();
        const exact = [...rows, ...examples].find(c=>c.company.toLowerCase()===term.toLowerCase());
        if (index < 0 && !exact && (rows.length > 1 || term.toUpperCase()==="INFOSYS")) {
          show(true);
          return;
        }
        const byName = rows.length===1 ? rows[0] : undefined;
        const value =
          rows[index]?.company ??
          exact?.company ??
          (term.length > 4 ? byName?.company : undefined) ??
          (/^[a-z0-9.-]+$/i.test(term) ? term : undefined);
        if (value) select(value);
        else show(true);
      }}
    >
      <SearchIcon size={20} />
      <input
        aria-label="Company name, ticker or CIK"
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={shown}
        aria-controls="results"
        aria-activedescendant={shown && index >= 0 ? "hit" + index : undefined}
        value={query}
        placeholder="Company name, ticker or CIK"
        autoComplete="off"
        onFocus={() => show(true)}
        onChange={(e) => {
          type(e.target.value);
          show(true);
          highlight(-1);
          set([]);
          fail(false);
        }}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            show(false);
            highlight(-1);
          }
          if (rows.length && ["ArrowUp", "ArrowDown"].includes(e.key)) {
            e.preventDefault();
            show(true);
            highlight(
              e.key === "ArrowDown" ? (index + 1) % rows.length : index <= 0 ? rows.length - 1 : index - 1,
            );
          }
        }}
      />
      <button type="submit" aria-label="Search filings">
        Search
      </button>
      {shown && (
        <div className="hits" id="results" role="listbox" aria-label="Companies">
          {rows.map((r, i) => (
            <button
              type="button"
              key={r.company}
              id={"hit" + i}
              role="option"
              aria-selected={index === i}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => select(r.company)}
            >
              <b>{r.company}</b>
              {r.displayName}
            </button>
          ))}
          {!rows.length && (
            <p>
              {failed ? "Search unavailable. Try a ticker directly." : "Select a match or enter a ticker."}
            </p>
          )}
        </div>
      )}
    </form>
  );
}

export function Brand({ home }: { home: () => void }) {
  return (
    <button className="finBrand" onClick={home}>
      <svg width="31" height="31" viewBox="0 0 32 32" aria-hidden="true">
        <path fill="currentColor" d="M2 2h29l-5 6H9v22H2zm10 10h13l-5 6h-8zm0 10h6l-6 8z" />
      </svg>
      Finvestigate
    </button>
  );
}

function Illustration() {
  return (
    <svg className="filingArt" viewBox="0 0 400 310" fill="none" aria-hidden="true">
      <defs>
        <pattern id="dots" width="13" height="13" patternUnits="userSpaceOnUse">
          <circle cx="1" cy="1" r="1" fill="#45484e" />
        </pattern>
        <linearGradient id="paper" x2="1" y2="1">
          <stop stopColor="#35373b" />
          <stop offset="1" stopColor="#191a1e" />
        </linearGradient>
      </defs>
      <rect width="400" height="310" fill="url(#dots)" />
      {[-15, -6, 4].map((a, i) => (
        <g key={a} transform={`translate(${90 + i * 24} 35) rotate(${a} 90 115)`}>
          <rect width="178" height="228" rx="9" fill="url(#paper)" stroke="#73747a" />
          <path d="M20 24H80M20 36H139M20 48H156M20 186H150M20 200H100" stroke="#90939b" strokeWidth="4" />
          {[28, 52, 42, 63, 75, 88].map((h, j) => (
            <rect
              key={j}
              x={20 + 23 * j}
              y={163 - h}
              width="14"
              height={h}
              fill={i === 2 ? "#eab260" : "#51525b"}
            />
          ))}
        </g>
      ))}
      <path d="M292 199L363 267" stroke="#ffb444" strokeWidth="17" strokeLinecap="round" />
      <circle cx="250" cy="158" r="60" fill="#201f1edb" stroke="#ffb444" strokeWidth="6" />
      <path d="M201 180L228 153L248 164L285 125" stroke="#ffb444" strokeWidth="4" />
      {[
        [228, 153],
        [248, 164],
        [285, 125],
      ].map(([cx, cy]) => (
        <circle key={cx} cx={cx} cy={cy} r="5" fill="#ffda9f" />
      ))}
    </svg>
  );
}

export function Home({ open }: Select) {
  const [history, change] = useState(recent);
  const [view, choose] = useState("US");
  const rows = view === "Recent" ? history : view === "India" ? examples.slice(3) : examples.slice(0, 3);
  return (
    <div className="research home">
      <header className="toolrow">
        <Brand home={() => window.scrollTo(0, 0)} />
        <button
          className="quiet"
          onClick={() => {
            choose("Recent");
            document.querySelector(".library")?.scrollIntoView();
          }}
        >
          Recently opened
        </button>
      </header>
      <main>
        <section className="lead">
          <div>
            <h1>What changed between filings?</h1>
            <p>
              Compare revenue, earnings and cash flow across annual reports. Trace each figure back to its
              source.
            </p>
            <Search open={open} />
          </div>
          <Illustration />
        </section>
        <section className="library">
          <div className="shelf">
            <h2>{view === "Recent" ? "Recent investigations" : "Explore companies"}</h2>
            <div>
              {["US", "India", "Recent"].map((v) => (
                <button key={v} aria-pressed={v === view} onClick={() => choose(v)}>
                  {v}
                </button>
              ))}
            </div>
          </div>
          {rows.map((c) => (
            <button className="entry" key={c.company} onClick={() => open(c.company)}>
              <FileTextIcon size={18} />
              <b>{c.displayName}</b>
              <span>{c.company}</span>
              <span aria-hidden="true">↗</span>
            </button>
          ))}
          {view === "Recent" &&
            (history.length ? (
              <button
                className="quiet"
                onClick={() => {
                  change([]);
                  try {
                    localStorage.removeItem("finvestigate.recent");
                  } catch {}
                }}
              >
                Clear history on this device
              </button>
            ) : (
              <p>Companies you open on this device will appear here.</p>
            ))}
        </section>
      </main>
    </div>
  );
}
