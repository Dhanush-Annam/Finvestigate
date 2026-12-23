import { useEffect, useState, useRef } from "react";
import type { VersionListItem } from "../../shared/types/index.js";
import type { InvestigationData } from "../types/index.js";

type Props = { report: InvestigationData; select: (runId: string | null) => void };
const timestamp = (date: string) => new Date(date).toLocaleString();

export function VersionPicker({report, select}: Props) {
  const [versions, setVersions] = useState<VersionListItem[]>([]);
  const [canRefresh, allow] = useState(false);
  const [pending, setPending] = useState(false);
  const [message, show] = useState("");
  const refreshRequest = useRef<AbortController | null>(null);
  const base = "/api/investigations/" + encodeURIComponent(report.company);
  useEffect(() => {
    const controller = new AbortController();
    fetch(base + "/versions", {signal:controller.signal})
      .then(async response => {
        if (!response.ok) throw Error();
        const data = await response.json();
        if (controller.signal.aborted) return;
        setVersions(data.versions);
        allow(data.canRefresh && !report.cik.startsWith("BSE-"));
      })
      .catch(() => { if (!controller.signal.aborted) show("Version history unavailable."); });
    return () => { controller.abort(); refreshRequest.current?.abort(); };
  }, [base,report.cik]);

  async function refresh() {
    const request = new AbortController();
    refreshRequest.current = request;
    setPending(true);
    show("");
    try {
      const response = await fetch(base + "/refresh", {method:"POST",signal:request.signal});
      const data = await response.json();
      if (!response.ok || !data.runId) throw Error();
      if (!request.signal.aborted) select(data.runId);
    } catch {
      if (!request.signal.aborted) show("Refresh failed. The saved report is still available.");
    } finally {
      setPending(false);
    }
  }

  const version = report.version!;
  const historical = versions.some(v => v.runId === version.runId && !v.current);
  return (
    <div className="research version-picker">
      <span>{historical ? "Historical version" : "Saved"} · {timestamp(version.savedAt)}</span>
      {versions.length > 1 && (
        <select aria-label="Saved report version" value={version.runId} disabled={pending}
          onChange={event => select(event.target.value)}>
          {versions.map(v => (
            <option key={v.runId} value={v.runId}>
              {v.current ? "Current · " : ""}{v.periodEnd} · {timestamp(v.savedAt)} · {v.runId.slice(-6)}
            </option>
          ))}
        </select>
      )}
      {historical && <button className="quiet" onClick={() => select(null)}>Open current report</button>}
      {canRefresh && !historical && (
        <button disabled={pending} className="quiet" onClick={refresh}>
          {pending ? "Checking SEC filings…" : "Refresh from SEC"}
        </button>
      )}
      <details><summary>Version details</summary>
        <p>{version.runId} · Formulas {version.formulaVersion} · {version.sourceVersion} · {version.standard} · {version.currency}</p>
      </details>
      {message && <span role="status">{message}</span>}
    </div>
  );
}
