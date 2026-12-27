import { VersionPicker } from "./components/VersionPicker.js";
import { Workspace, tabs, type TabId } from "./components/Workspace.js";
import { AlertTriangleIcon } from "./components/Icons.js";
import React, { useEffect, useState } from "react";
import ReactDOM from "react-dom/client";
import "@fontsource-variable/plus-jakarta-sans/index.css";
import "./base.css";
import "./research.css";

import type { InvestigationData } from "./types/index.js";
import { Brand, Home, Search, remember } from "./components/Research.js";
import "./workspace.css";

function parseUrlRoute(): { ticker: string; tab: TabId } {
  const path = window.location.pathname;
  const hash = window.location.hash.replace(/^#/, "");

  const match =
    path.match(/^\/company\/([^/]+)(?:\/([^/]+))?/) ||
    hash.match(/^\/company\/([^/]+)(?:\/([^/]+))?/);
  if (match) {
    const symbol = match[1].replace(/%26/gi, "&");
    const rawTicker = /^[a-z0-9&.-]+$/i.test(symbol) ? symbol.toUpperCase() : "";
    const rawTab = (match[2]?.toLowerCase() as TabId) || "overview";
    const validTabs = Object.keys(tabs);
    const tab = validTabs.includes(rawTab) ? rawTab : "overview";
    return { ticker: rawTicker, tab };
  }
  return { ticker: "", tab: "overview" };
}

function App() {
  const initial = parseUrlRoute();
  const [version, setVersion] = useState(new URLSearchParams(location.search).get("version"));
  const [ticker, setTicker] = useState(initial.ticker);
  const [activeTab, setActiveTab] = useState<TabId>(initial.tab);
  const [openClaimCheck, setOpenClaimCheck] = useState(false);

  const [investigation, setInvestigation] = useState<InvestigationData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [savedRun, setSavedRun] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  function navigate(
    symbol: string,
    tab: TabId = "overview",
    runId: string | null = null,
    claimCheck = false,
  ) {
    if (symbol === ticker && error) setAttempt((n) => n + 1);
    const url = symbol ? "/company/" + encodeURIComponent(symbol) + "/" + tab : "/";
    const destination = url + (runId ? "?version=" + encodeURIComponent(runId) : "");
    if (location.pathname + location.search + location.hash !== destination) {
      history.pushState(null, "", destination);
    }
    setOpenClaimCheck(claimCheck);
    setVersion(runId);
    setTicker(symbol);
    setActiveTab(tab);
    window.scrollTo(0, 0);
  }

  const handleSelectTicker = (value: string) => navigate(value.trim().toUpperCase());
  const handleTabChange = (tab: TabId, claimCheck = false) =>
    navigate(ticker, tab, version, claimCheck);

  useEffect(() => {
    const back = () => {
      const route = parseUrlRoute();
      setVersion(new URLSearchParams(location.search).get("version"));
      setTicker(route.ticker);
      setActiveTab(route.tab);
      setOpenClaimCheck(false);
    };
    window.addEventListener("popstate", back);
    return () => window.removeEventListener("popstate", back);
  }, []);

  useEffect(() => {
    document.title = ticker
      ? ticker + " · " + tabs[activeTab] + " | Finvestigate"
      : "Finvestigate — Financial statement verification";
  }, [ticker, activeTab]);

  useEffect(() => {
    setInvestigation(null);
    setSavedRun(null);
    setError(null);
    if (!ticker) return;
    const request = new AbortController();
    async function load() {
      try {
        const suffix = version ? "/versions/" + encodeURIComponent(version) : "";
        const response = await fetch("/api/investigations/" + encodeURIComponent(ticker) + suffix, {
          signal: request.signal,
        }).catch(() => {
          throw Error("Could not reach the filing service. Check your connection and try again.");
        });
        const data = await response.json().catch(() => null);
        if (response.status === 429) {
          throw Error("Too many requests. Please wait a minute and try again.");
        }
        if (response.status === 422 || response.status === 502 || response.status === 504) {
          throw Error(data?.error);
        }
        if (response.status === 404 && version) {
          throw Error("This saved version is unavailable for this company.");
        }
        if (response.status === 404 && data?.error) {
          throw Error("No filing found for this ticker. Check the symbol or choose another company.");
        }
        if (!response.ok || !data) {
          throw Error("The filing service is unavailable. Please try again shortly.");
        }
        if (
          !data.company ||
          ![data.calculations, data.facts, data.findings, data.claimChecks].every(Array.isArray)
        ) {
          throw Error("The filing service returned an incomplete report. Please try again.");
        }
        if (request.signal.aborted) return;
        setInvestigation(data);
        remember(data);
      } catch (err) {
        if (request.signal.aborted) return;
        setError(err instanceof Error ? err.message : "Unable to load filings.");
        if (!version) {
          try {
            const response = await fetch(
              "/api/investigations/" + encodeURIComponent(ticker) + "/versions",
              { signal: request.signal },
            );
            const history = await response.json();
            if (!request.signal.aborted) setSavedRun(history.versions?.[0]?.runId ?? null);
          } catch {
            /* Keep the original error visible. */
          }
        }
      }
    }
    void load();
    return () => request.abort();
  }, [ticker, version, attempt]);

  if (!ticker) return <Home open={handleSelectTicker} />;

  const end = investigation?.facts.map((f) => f.period.endDate).sort().at(-1);
  const asOf = investigation?.facts.map((f) => f.provenance?.asOf).sort().at(-1);
  const sourceCode = investigation?.version?.source ?? "";
  const isLive = Boolean(investigation?.isLiveMode);
  const sourceLabel =
    sourceCode === "nse"
      ? "Live NSE filing"
      : sourceCode === "bse"
        ? "Live BSE filing"
        : isLive
          ? "Live SEC filing"
          : "Saved sample";
  const sourceText = ["nse", "bse"].includes(sourceCode)
    ? investigation?.facts[0]?.source ?? sourceLabel
    : isLive
      ? "SEC EDGAR"
      : "Curated annual filing";

  return (
    <div className="research desk">
      <header className="research toolrow">
        <Brand home={() => navigate("")} />
        <Search open={handleSelectTicker} />
      </header>

      {!investigation && !error && (
        <section className="loadingNote" role="status" aria-busy="true">
          <div className="loadingNote-head">
            <strong>Opening {ticker}…</strong>
            <span>Retrieving annual filings and verifying reported figures.</span>
          </div>
          <div className="skeleton-grid" aria-hidden="true">
            <div className="skeleton-block" />
            <div className="skeleton-block" />
          </div>
          <button className="btn-secondary" onClick={() => navigate("")}>
            Cancel
          </button>
        </section>
      )}

      {investigation && (
        <section className="identity">
          <div>
            <h1>
              {investigation.displayName} <small>{investigation.company}</small>
            </h1>
            <div className="identity-meta">
              <span className="source-badge" data-mode={isLive ? "live" : "pinned"}>
                {sourceLabel}
              </span>
              <span>{sourceText}</span>
              <span>Year ended {investigation.version?.periodEnd ?? end ?? "unknown"}</span>
              <span>Source as of {investigation.version?.sourceAsOf ?? asOf ?? "unknown"}</span>
            </div>
          </div>
        </section>
      )}

      {investigation?.version && (
        <VersionPicker
          key={investigation.runId}
          report={investigation}
          select={(id) => navigate(investigation.company, activeTab, id, openClaimCheck)}
        />
      )}

      {error && (
        <section className="error-banner" role="alert">
          <div className="error-banner-head">
            <AlertTriangleIcon size={20} />
            <h1>Couldn’t load {ticker}</h1>
          </div>
          <p>{error}</p>
          <div className="error-actions">
            {savedRun && (
              <button onClick={() => navigate(ticker, activeTab, savedRun)}>
                Open last saved report
              </button>
            )}
            {version && (
              <button onClick={() => navigate(ticker, activeTab)}>Open current report</button>
            )}
            <button type="button" onClick={() => setAttempt((n) => n + 1)}>
              Try again
            </button>
            <button
              type="button"
              className="error-primary"
              onClick={() => handleSelectTicker("AAPL")}
            >
              Open Apple sample
            </button>
            <button type="button" onClick={() => handleSelectTicker("MSFT")}>
              Microsoft (MSFT)
            </button>
            <button type="button" onClick={() => handleSelectTicker("NVDA")}>
              NVIDIA (NVDA)
            </button>
            <button type="button" onClick={() => handleSelectTicker("INFY")}>
              Infosys (INFY)
            </button>
            <button type="button" onClick={() => navigate("")}>
              Back to home
            </button>
          </div>
        </section>
      )}

      {investigation && (
        <Workspace
          key={"report-" + investigation.runId}
          data={investigation}
          tab={activeTab}
          openClaimCheck={openClaimCheck}
          navigate={handleTabChange}
        />
      )}
    </div>
  );
}

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
