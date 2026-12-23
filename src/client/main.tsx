import { VersionPicker } from "./components/VersionPicker.js";
import { Workspace, tabs, type TabId } from "./components/Workspace.js";
import React, { useEffect, useState } from "react";
import ReactDOM from "react-dom/client";
import "./styles.css";
import "./research.css";

import type { InvestigationData } from "./types/index.js";
import { Brand, Home, Search, remember } from "./components/Research.js";
import "./workspace.css";

function parseUrlRoute(): { ticker: string; tab: TabId } {
  const path = window.location.pathname;
  const hash = window.location.hash.replace(/^#/, "");

  // Match /company/:ticker/:tab or /company/:ticker
  const match =
    path.match(/^\/company\/([^/]+)(?:\/([^/]+))?/) || hash.match(/^\/company\/([^/]+)(?:\/([^/]+))?/);
  if (match) {
    const rawTicker = /^[a-z0-9.-]+$/i.test(match[1]) ? match[1].toUpperCase() : "";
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

  const [investigation, setInvestigation] = useState<InvestigationData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [savedRun, setSavedRun] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  function navigate(symbol: string, tab: TabId = "overview", runId: string | null = null) {
    if (symbol === ticker && error) setAttempt((n) => n + 1);
    const url = symbol ? "/company/" + encodeURIComponent(symbol) + "/" + tab : "/";
    const destination = url + (runId ? "?version=" + encodeURIComponent(runId) : "");
    if (location.pathname + location.search + location.hash !== destination) history.pushState(null, "", destination);
    setVersion(runId);
    setTicker(symbol);
    setActiveTab(tab);
    window.scrollTo(0, 0);
  }
  const handleSelectTicker = (value: string) => navigate(value.trim().toUpperCase());
  const handleTabChange = (tab: TabId) => navigate(ticker, tab, version);

  useEffect(() => {
    const back = () => {
      const route = parseUrlRoute();
      setVersion(new URLSearchParams(location.search).get("version"));
      setTicker(route.ticker);
      setActiveTab(route.tab);
    };
    window.addEventListener("popstate", back);
    return () => window.removeEventListener("popstate", back);
  }, []);
  useEffect(() => {
    document.title = ticker
      ? ticker + " · " + activeTab + " | Finvestigate"
      : "Finvestigate | Company research";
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
        if (response.status === 422 || response.status === 502 || response.status === 504) throw Error(data?.error);
        if (response.status === 404 && version) throw Error("This saved version is unavailable for this company.");
        if (response.status === 404 && data?.error)
          throw Error("No filing found for this ticker. Check the symbol or choose another company.");
        if (!response.ok || !data)
          throw Error("The filing service is unavailable. Please try again shortly.");
        if (!data.company || ![data.calculations, data.facts, data.findings, data.claimChecks].every(Array.isArray))
          throw Error("The filing service returned an incomplete report. Please try again.");
        if (request.signal.aborted) return;
        setInvestigation(data);

        remember(data);
      } catch (err) {
        if (request.signal.aborted) return;
        setError(err instanceof Error ? err.message : "Unable to load filings.");
        if (!version) {
          try {
            const response = await fetch("/api/investigations/" + encodeURIComponent(ticker) + "/versions", {
              signal: request.signal,
            });
            const history = await response.json();
            if (!request.signal.aborted) setSavedRun(history.versions?.[0]?.runId ?? null);
          } catch { /* Keep the original error visible. */ }
        }
      }
    }
    void load();
    return () => request.abort();
  }, [ticker, version, attempt]);

  if (!ticker) return <Home open={handleSelectTicker} />;
  const end = investigation?.facts.map(f=>f.period.endDate).sort().at(-1);
  const asOf = investigation?.facts.map(f=>f.provenance?.asOf).sort().at(-1);
  return (
    <div className="research desk">
      <header className="research toolrow">
        <Brand home={() => navigate("")} />
        <Search open={handleSelectTicker} />
      </header>
      {!investigation && !error && (
        <p className="loadingNote" role="status">
          Loading filings for {ticker}…
        </p>
      )}
      {investigation && (
        <section className="research identity">
          <h1>
            {investigation.displayName} <small>{investigation.company}</small>
          </h1>
          <p>{investigation.isLiveMode ? "SEC filings" : "Historical example"} · Year ended {investigation.version?.periodEnd ?? end ?? "unknown"} · Source as of {investigation.version?.sourceAsOf ?? asOf ?? "unknown"}</p>
        </section>
      )}
      {investigation?.version && (
        <VersionPicker key={investigation.runId} report={investigation}
          select={id => navigate(investigation.company, activeTab, id)} />
      )}
      {/* Error Fallback Banner */}
      {error && (
        <section className="error-banner" role="alert">
          <h3>Couldn’t load {ticker}</h3>
          <p>{error}</p>
          <div className="error-actions">
            {savedRun && <button onClick={() => navigate(ticker,activeTab,savedRun)}>Open last saved report</button>}
            {version && <button onClick={() => navigate(ticker,activeTab)}>Open current report</button>}
            <button type="button" onClick={() => setAttempt((n) => n + 1)}>
              Try again
            </button>
            <button type="button" onClick={() => handleSelectTicker("NVDA")}>
              NVIDIA (NVDA)
            </button>
            <button type="button" onClick={() => handleSelectTicker("AAPL")}>
              Apple (AAPL)
            </button>
            <button type="button" onClick={() => handleSelectTicker("INFY")}>
              Infosys (INFY)
            </button>
          </div>
        </section>
      )}

      {investigation && <Workspace key={"report-" + investigation.runId} data={investigation} tab={activeTab} navigate={handleTabChange} />}
    </div>
  );
}

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
