import React, { useEffect, useRef, useState } from "react";
import type {
  DebateResponse,
  DebateStageName,
  DebateStageStatus,
  VerifiedDebateArgument,
  VerifiedEvidenceChip,
} from "../../shared/debate.js";
import {
  buildVerdictPresentation,
  resolveUnresolvedEvidence,
  type WeighedEvidenceSummary,
} from "../debate-view.js";
import { labelFor } from "../types/index.js";
import type { InvestigationData } from "../types/index.js";
import {
  ActivityIcon,
  AlertTriangleIcon,
  CheckIcon,
  InfoIcon,
  ScaleIcon,
  TrendingDownIcon,
  TrendingUpIcon,
  XIcon,
} from "./Icons.js";

interface DebatePanelProps {
  data: InvestigationData;
  coverageHelp: React.ReactNode;
  onInspectRef: (refId: string) => void;
  onOpenEvidence: () => void;
}

const STAGE_LABEL: Record<DebateStageName, string> = {
  bull: "1. Bull case",
  bear: "2. Bear rebuttal",
  judge: "3. Judge weighing",
};

const FALLBACK_STAGE_LABEL: Record<DebateStageName, string> = {
  bull: "1. Bull case",
  bear: "2. Bear rebuttal",
  judge: "3. Unresolved question",
};

const STAGE_STATE_TEXT: Record<DebateStageStatus["state"], string> = {
  verified: "Verified",
  rejected: "Rejected",
  failed: "Failed",
  skipped: "Skipped",
  deterministic: "Deterministic",
};

function modeBadgeMeta(debate: DebateResponse): { tone: "verified" | "info" | "warning" | "neutral"; label: string } {
  if (debate.mode === "ai_verified" && debate.status === "complete") {
    return { tone: "verified", label: debate.label };
  }
  if (debate.mode === "ai_mock_verified" && debate.status === "complete") {
    return { tone: "info", label: debate.label };
  }
  if (debate.status === "partial" || debate.status === "unavailable") {
    return { tone: "warning", label: debate.label };
  }
  return { tone: "neutral", label: debate.label };
}

function modelLabel(stage: DebateStageStatus): string | null {
  if (!stage.stats?.provider && !stage.stats?.actualModel && !stage.stats?.requestedModel) return null;
  const provider = stage.stats.provider ? `${stage.stats.provider} / ` : "";
  return `${provider}${stage.stats.actualModel || stage.stats.requestedModel}`;
}

const FALLBACK_REASON_LABEL: Record<string, string> = {
  output_length: "reached its output limit",
  quota_429: "reached its request limit",
  rate_limited: "reached its usage limit",
  upstream_5xx: "was temporarily unavailable",
  network: "could not be reached",
  timeout: "timed out",
};

function fallbackLabel(stage: DebateStageStatus): string | null {
  if (!stage.stats?.fallbackUsed) return null;
  const reason = stage.stats.fallbackReason && FALLBACK_REASON_LABEL[stage.stats.fallbackReason];
  const primary = stage.stats.primaryRequestedModel || "The first model";
  return `${primary} ${reason || "was unavailable"}.`;
}

function splitEvidenceChips(chips: VerifiedEvidenceChip[]): {
  primary: VerifiedEvidenceChip[];
  inputs: VerifiedEvidenceChip[];
} {
  const hasExplicitRoles = chips.some((c) => c.role === "primary" || c.role === "input");
  if (hasExplicitRoles) {
    const primary = chips.filter((c) => c.role !== "input");
    const inputs = chips.filter((c) => c.role === "input");
    return primary.length > 0 ? { primary, inputs } : { primary: chips.slice(0, 1), inputs: chips.slice(1) };
  }
  if (chips[0]?.refType === "CALCULATION" && chips.length > 3) {
    return { primary: [chips[0]], inputs: chips.slice(1) };
  }
  return { primary: chips, inputs: [] };
}

function resolveHumanRef(data: InvestigationData, refId: string): { label: string; period: string | null } {
  const fact = data.facts.find((f) => f.factId === refId);
  if (fact) return { label: labelFor(fact.metric), period: fact.period.label };
  const calc = data.calculations.find((c) => c.calcId === refId);
  if (calc) return { label: labelFor(calc.metric), period: calc.period.label };
  return { label: "Source filing item", period: null };
}

function cleanDisplayStatement(statement: string): string {
  return statement.replace(/^Contrasting\s+\[[^\]]+\](?:,\s*\[[^\]]+\])*:\s*/i, "");
}

type JudgeEvidenceView = { ref: string; label: string; period: string; value: string };

interface DebateVerdictCardProps {
  debate: DebateResponse;
  verdict: ReturnType<typeof buildVerdictPresentation>;
  judgeEvidenceItems: JudgeEvidenceView[];
  onInspectRef: (refId: string) => void;
  coverageHelp: React.ReactNode;
}

/** Pure verdict presentation, extracted so the same markup is unit-testable offline. */
export function DebateVerdictCard({
  debate,
  verdict,
  judgeEvidenceItems,
  onInspectRef,
  coverageHelp,
}: DebateVerdictCardProps) {
  const isInterpretation = verdict.aiJudge;
  const bullScore = debate.judgeVerdict.bullScore;
  const bearScore = debate.judgeVerdict.bearScore;
  const matchedEvidenceCount = verdict.bull.items.length + verdict.bear.items.length;
  const recordedEvidenceCount =
    (debate.judgeVerdict.weighedBullRefs?.length ?? 0) +
    (debate.judgeVerdict.weighedBearRefs?.length ?? 0);
  const evidenceHeading = verdict.aiJudge
    ? matchedEvidenceCount > 0
      ? "Verified evidence the Judge weighed"
      : recordedEvidenceCount > 0
        ? "Recorded weighed evidence could not be matched"
        : "Verified evidence in this saved version"
    : "Verified evidence in this comparison";

  function renderWeighedSide(
    side: "bull" | "bear",
    label: string,
    summary: WeighedEvidenceSummary,
    aiJudge: boolean,
    caseSummary: string,
  ) {
    const Icon = side === "bull" ? TrendingUpIcon : TrendingDownIcon;
    const safeSummary = typeof caseSummary === "string" ? caseSummary.trim() : "";
    const emptyCopy = aiJudge
      ? summary.recordCount > 0
        ? `No ${label} claims could be matched to the recorded weighed evidence.`
        : `No ${label} claims were recorded as weighed.`
      : `No ${label.toLowerCase()} evidence rows were selected for this comparison.`;
    return (
      <section
        className="debate-weighed-side"
        data-side={side}
        aria-label={`${label} case summary and verified evidence`}
      >
        <div className="debate-weighed-side-head">
          <h4>
            <Icon size={14} />
            {label} case
          </h4>
          <span>
            {summary.items.length > 0
              ? `${summary.items.length} ${aiJudge ? "weighed" : "selected"}`
              : "None"}
          </span>
        </div>
        {safeSummary && <p className="debate-weighed-case-summary">{safeSummary}</p>}
        {summary.items.length > 0 ? (
          <div className="debate-weighed-list">
            {summary.items.map((item) => (
              <div className="debate-weighed-item" key={`${side}-${item.ref}`}>
                <button
                  type="button"
                  className="debate-evidence-btn debate-weighed-chip"
                  onClick={() => onInspectRef(item.ref)}
                  aria-label={`Inspect source for ${item.label}${item.value ? ` ${item.value}` : ""}${item.period ? ` for ${item.period}` : ""}`}
                >
                  <span className="debate-ev-label">{item.label}</span>
                  {item.value && <strong>{item.value}</strong>}
                  {item.period && <span className="debate-ev-period">{item.period} ›</span>}
                </button>
                {item.statement.trim() && (
                  <p className="debate-weighed-claim">{cleanDisplayStatement(item.statement)}</p>
                )}
              </div>
            ))}
          </div>
        ) : (
          <p className="debate-empty debate-weighed-empty">{emptyCopy}</p>
        )}
      </section>
    );
  }

  return (
    <>
      {verdict.showStages && (
        <div className="debate-run-status" role="status" aria-label="AI debate completion status">
          <AlertTriangleIcon size={17} />
          <div>
            <strong>
              {debate.status === "partial"
                ? "AI debate partially completed — showing the rule-based comparison."
                : "AI debate did not complete — showing the rule-based comparison."}
            </strong>
            <ul>
              {verdict.stages.map((stage) => (
                <li key={stage.stage} data-state={stage.state}>
                  {stage.summary}
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}

      {/* Verdict leads on desktop & mobile */}
      <div className="debate-judge-card" data-tone={verdict.tone}>
        <div className="debate-judge-top">
          <div className="debate-verdict-labels">
            <div className="debate-judge-heading">
              <ScaleIcon size={18} />
              <strong>{verdict.kicker}</strong>
            </div>
            <span className="debate-verdict-tag" data-ai={verdict.aiJudge ? "true" : "false"}>
              {verdict.tag}
            </span>
          </div>
          <div className="debate-judge-pills">
            <span
              className="debate-quality-pill"
              title={
                isInterpretation
                  ? "Judge interpretive assessment of available disclosures — not proof or an audit."
                  : "Deterministic coverage indicator based on available core annual calculations — not proof."
              }
            >
              {isInterpretation
                ? `Judge interpretation: ${debate.judgeVerdict.evidenceQuality}`
                : `Deterministic coverage: ${debate.judgeVerdict.evidenceQuality}`}
            </span>
          </div>
        </div>

        <div className="debate-verdict-headline">
          <h3 className="debate-verdict-title" data-tone={verdict.tone}>
            {verdict.conclusionTitle}
          </h3>
          <p className="debate-verdict-why">{verdict.why}</p>
        </div>

        <p className="debate-judge-finding debate-verdict-record">
          <span>Recorded note: </span>
          {debate.judgeVerdict.explanation}
        </p>

        <div className="debate-weighed">
          <div className="debate-weighed-head">
            <strong>{evidenceHeading}</strong>
            <span>
              {verdict.aiJudge
                ? "Filing figures and claims come from the verified saved version; the Judge selected which claims to weigh. Click any figure to inspect its source."
                : "Filing figures and claims come from the verified saved version and were selected by fixed rules. Click any figure to inspect its source."}
            </span>
          </div>
          <div className="debate-weighed-grid">
            {renderWeighedSide(
              "bull",
              "Bull",
              verdict.bull,
              verdict.aiJudge,
              debate.bullCase?.summary ?? "",
            )}
            {renderWeighedSide(
              "bear",
              "Bear",
              verdict.bear,
              verdict.aiJudge,
              debate.bearCase?.summary ?? "",
            )}
          </div>
          {verdict.bull.unmatched + verdict.bear.unmatched > 0 && (
            <p className="debate-weighed-note">
              Some recorded evidence references could not be matched to verified claims and are
              omitted from this assessment.
            </p>
          )}
          {verdict.bull.duplicates + verdict.bear.duplicates > 0 && (
            <p className="debate-weighed-note">Duplicate evidence references are shown once.</p>
          )}
        </div>

        <div className="debate-judge-question-box">
          <span className="debate-judge-kicker">Unresolved question to check in the filing</span>
          <h3 className="debate-judge-question">
            {debate.judgeVerdict.mostImportantUnresolvedQuestion}
          </h3>
          {judgeEvidenceItems.length > 0 && (
            <div className="debate-judge-refs">
              <span>Related evidence:</span>
              {judgeEvidenceItems.map((item) => {
                const text = item.period ? `${item.label} · ${item.period}` : item.label;
                return (
                  <button
                    key={item.ref}
                    type="button"
                    className="debate-ref-chip"
                    onClick={() => onInspectRef(item.ref)}
                    aria-label={`Inspect ${item.label}${item.period ? ` for ${item.period}` : ""}${item.value ? ` (${item.value})` : ""}`}
                  >
                    {text}
                  </button>
                );
              })}
            </div>
          )}
        </div>

        <div className="debate-coverage" aria-label="Rule-based evidence coverage">
          <div className="debate-coverage-head">
            <strong>Rule-based evidence coverage</strong>
            <span>
              {verdict.aiJudge
                ? "Baseline scores, separate from the Judge’s verdict"
                : "Baseline scores, separate from the comparison above"}
            </span>
          </div>
          <div className="debate-coverage-grid">
            <div className="debate-coverage-score" data-side="bull">
              <span>Bull coverage score</span>
              <strong>
                {bullScore.toFixed(1)}
                <small>/10</small>
              </strong>
            </div>
            <div className="debate-coverage-score" data-side="bear">
              <span>Bear coverage score</span>
              <strong>
                {bearScore.toFixed(1)}
                <small>/10</small>
              </strong>
            </div>
          </div>
          <div className="debate-coverage-caption">
            <span>
              Fixed rule-based score (range 1.0–9.5) from available annual figures. Not a
              forecast, price target, rating, or buy/sell signal.
            </span>
            {coverageHelp}
          </div>
        </div>
      </div>
    </>
  );
}

export function DebatePanel({ coverageHelp, data, onInspectRef, onOpenEvidence }: DebatePanelProps) {
  const [debate, setDebate] = useState<DebateResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [runError, setRunError] = useState<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);
  const [expandedInputs, setExpandedInputs] = useState<Record<string, boolean>>({});
  const runAbortRef = useRef<AbortController | null>(null);

  const endpoint =
    data.runId
      ? `/api/investigations/${encodeURIComponent(data.company)}/versions/${encodeURIComponent(data.runId)}/debate`
      : null;

  useEffect(() => {
    setRunning(false);
    setDebate(null);
    setError(null);
    setRunError(null);
    setExpandedInputs({});
    if (!endpoint) {
      setLoading(false);
      setError("Open a saved report version to inspect its evidence debate.");
      return;
    }
    const controller = new AbortController();
    setLoading(true);
    fetch(endpoint, { signal: controller.signal })
      .then(async (res) => {
        const body = await res.json().catch(() => null);
        if (!res.ok || !body || !body.bullCase || !body.bearCase || !body.judgeVerdict) {
          throw new Error(body?.error || "Debate data is unavailable for this version.");
        }
        if (!controller.signal.aborted) {
          setDebate(body);
        }
      })
      .catch((err) => {
        if (!controller.signal.aborted) {
          setError(err instanceof Error ? err.message : "Could not load debate.");
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });

    return () => {
      controller.abort();
      runAbortRef.current?.abort();
    };
  }, [endpoint, reloadToken]);

  const paidLocal = debate?.aiStatus?.mode === "local_preview" && debate.aiStatus.freeOnly === false;
  async function runAIDebate() {
    if (!endpoint || running) return;
    const controller = new AbortController();
    runAbortRef.current = controller;
    setRunning(true);
    setRunError(null);
    try {
      const res = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(paidLocal ? { "X-Confirm-Paid-Debate": "true" } : {}),
        },
        body: "{}",
        signal: controller.signal,
      });
      const body = await res.json().catch(() => null);
      if (controller.signal.aborted) return;

      if (body && body.bullCase && body.bearCase && body.judgeVerdict && body.stages) {
        setDebate(body);
        setExpandedInputs({});
        if (!res.ok || body.status !== "complete") {
          setRunError(body.notice || "AI debate did not complete all three verified stages. Showing deterministic fallback.");
        }
        return;
      }

      if (body?.aiStatus) {
        setDebate((prev) => (prev ? { ...prev, aiStatus: body.aiStatus } : prev));
      }

      if (res.status === 429) {
        setRunError(body?.error || "Model rate limit or concurrent run limit reached. Please retry shortly.");
      } else if (res.status === 401 || res.status === 403 || res.status === 503) {
        setRunError(body?.error || "AI debate execution is disabled on this server.");
      } else {
        setRunError(body?.error || "Could not complete the AI debate run.");
      }
    } catch {
      if (!controller.signal.aborted) {
        setRunError("Network error while running the AI debate. Deterministic comparison remains shown.");
      }
    } finally {
      if (!controller.signal.aborted) setRunning(false);
    }
  }

  function toggleInputs(argId: string) {
    setExpandedInputs((prev) => ({ ...prev, [argId]: !prev[argId] }));
  }

  function renderChipButton(argId: string, chip: VerifiedEvidenceChip, variant: "primary" | "input") {
    if (variant === "input") {
      return (
        <button
          key={`${argId}-${chip.reference}`}
          type="button"
          className="debate-evidence-btn debate-evidence-input"
          onClick={() => onInspectRef(chip.reference)}
          aria-label={`Inspect ${chip.label} ${chip.value} for ${chip.period}`}
        >
          <span className="debate-input-meta">
            <span className="debate-ev-label">{chip.label}</span>
            <span className="debate-ev-period">{chip.period}</span>
          </span>
          <strong className="debate-input-val">
            {chip.value} <span aria-hidden="true">›</span>
          </strong>
        </button>
      );
    }
    return (
      <button
        key={`${argId}-${chip.reference}`}
        type="button"
        className="debate-evidence-btn"
        onClick={() => onInspectRef(chip.reference)}
        aria-label={`Inspect ${chip.label} ${chip.value} for ${chip.period}`}
      >
        <span className="debate-ev-label">{chip.label}</span>
        <strong>{chip.value}</strong>
        <span className="debate-ev-period">{chip.period} ›</span>
      </button>
    );
  }

  function renderChallengeChips(arg: VerifiedDebateArgument, bullArgs: VerifiedDebateArgument[]) {
    if (arg.challengeLabels && arg.challengeLabels.length > 0) {
      const seenLabels = new Set<string>();
      return arg.challengeLabels
        .filter((item) => {
          const key = `${item.argId}:${item.ref}`;
          if (!item.ref || !item.label || seenLabels.has(key)) return false;
          seenLabels.add(key);
          return true;
        })
        .map((item) => (
          <button
            key={`${arg.id}-ch-${item.argId}-${item.ref}`}
            type="button"
            className="debate-challenge-link"
            onClick={() => onInspectRef(item.ref)}
            aria-label={`Inspect challenged Bull claim ${item.argId}: ${item.label}`}
          >
            {item.label}
          </button>
        ));
    }
    if (!arg.challengesRefs || arg.challengesRefs.length === 0) return null;
    const seenRefs = new Set<string>();
    return arg.challengesRefs
      .filter((ref) => {
        if (!ref || seenRefs.has(ref)) return false;
        seenRefs.add(ref);
        return true;
      })
      .map((ref) => {
        const matchedBull = bullArgs.find((b) => b.evidence[0]?.reference === ref);
        const human = resolveHumanRef(data, ref);
        const aria = matchedBull ? `${matchedBull.id} · ${human.label}` : human.period ? `${human.label} · ${human.period}` : human.label;
        return (
          <button
            key={`${arg.id}-ch-${ref}`}
            type="button"
            className="debate-challenge-link"
            onClick={() => onInspectRef(ref)}
            aria-label={`Inspect challenged Bull claim: ${aria}`}
          >
            {human.label}
          </button>
        );
      });
  }

  function renderArgument(
    arg: VerifiedDebateArgument,
    side: "bull" | "bear",
    index: number,
    bullArgs: VerifiedDebateArgument[],
  ) {
    const { primary, inputs } = splitEvidenceChips(arg.evidence);
    const isExpanded = Boolean(expandedInputs[arg.id]);
    const inputPanelId = `debate-inputs-${side}-${arg.id.toLowerCase()}`;
    const challengeContent = side === "bear" ? renderChallengeChips(arg, bullArgs) : null;

    return (
      <article key={arg.id} className="debate-argument" data-side={side} data-arg-id={arg.id}>
        <div className="debate-argument-head">
          <span className="debate-arg-id">
            {side === "bull" ? `Point ${index + 1}` : `Counterpoint ${index + 1}`}
          </span>
          {arg.origin === "ai_mock_verified" && (
            <span className="debate-origin-tag" data-origin={arg.origin}>
              Mock verified
            </span>
          )}
        </div>

        <p className="debate-argument-text">{cleanDisplayStatement(arg.statement)}</p>

        {challengeContent && (
          <div className="debate-challenge-row">
            <span className="debate-challenge-label">Challenges:</span>
            <div className="debate-challenge-links">{challengeContent}</div>
          </div>
        )}

        <div className="debate-evidence-chips">
          {primary.map((chip) => renderChipButton(arg.id, chip, "primary"))}
        </div>

        {inputs.length > 0 && (
          <div className="debate-inputs-block">
            <button
              type="button"
              className="debate-inputs-toggle"
              aria-expanded={isExpanded}
              aria-controls={inputPanelId}
              onClick={() => toggleInputs(arg.id)}
            >
              <span>
                {isExpanded
                  ? `Hide ${inputs.length} source input${inputs.length === 1 ? "" : "s"}`
                  : `Show ${inputs.length} source input${inputs.length === 1 ? "" : "s"}`}
              </span>
              <span className="debate-inputs-caret" aria-hidden="true">
                {isExpanded ? "▴" : "▾"}
              </span>
            </button>
            {isExpanded && (
              <div
                id={inputPanelId}
                className="debate-inputs-grid"
                role="region"
                aria-label={`Source inputs for ${arg.id}`}
              >
                {inputs.map((chip) => renderChipButton(arg.id, chip, "input"))}
              </div>
            )}
          </div>
        )}

        <p className="debate-caveat">
          <span>Note · </span>
          {arg.caveat}
        </p>
      </article>
    );
  }

  if (loading) {
    return (
      <section className="debate-panel" aria-busy="true" role="status">
        <div className="debate-header">
          <div>
            <h2>Bull vs. Bear debate</h2>
            <p className="debate-subtitle">
              Loading evidence comparison for {data.displayName}…
            </p>
          </div>
        </div>
        <div className="skeleton-block debate-skeleton-lead" aria-hidden="true" />
        <div className="skeleton-grid" aria-hidden="true">
          <div className="skeleton-block" />
          <div className="skeleton-block" />
        </div>
      </section>
    );
  }

  if (error || !debate) {
    return (
      <section className="debate-panel" role="alert">
        <h2>Bull vs. Bear debate</h2>
        <div className="error-banner">
          <div className="error-banner-head">
            <AlertTriangleIcon size={18} />
            <h3>Debate unavailable</h3>
          </div>
          <p>{error || "Could not load the evidence debate for this version."}</p>
          <div className="error-actions">
            {endpoint && (
              <button
                type="button"
                className="error-primary"
                onClick={() => setReloadToken((n) => n + 1)}
              >
                Retry debate
              </button>
            )}
            <button type="button" onClick={onOpenEvidence}>
              Inspect raw evidence
            </button>
          </div>
        </div>
      </section>
    );
  }

  const badge = modeBadgeMeta(debate);
  const verdict = buildVerdictPresentation(debate);
  const isInterpretation = verdict.aiJudge;
  const aiStatus = debate.aiStatus;
  const isPublicFree = aiStatus?.mode === "public_free";
  const publicState = aiStatus?.publicState;
  const canRunFromBrowser = Boolean(
    aiStatus?.canRunFromBrowser ??
      (aiStatus?.mode === "local_preview" && aiStatus?.enabled && aiStatus?.ready && aiStatus?.freeOnly),
  );
  const showRunButton =
    canRunFromBrowser &&
    publicState !== "running" &&
    publicState !== "budget_reached" &&
    !((isPublicFree || paidLocal) && debate.status === "complete" && debate.mode === "ai_verified");
  const isAuthenticatedMode = aiStatus?.mode === "authenticated";
  const isMockPreview = debate.mode === "ai_mock_verified";
  const hasStageIssue = verdict.showStages;

  const dataHasRef = (ref: string) =>
    data.facts.some((f) => f.factId === ref) || data.calculations.some((c) => c.calcId === ref);

  const judgeEvidenceItems = resolveUnresolvedEvidence(
    debate,
    dataHasRef,
    (ref) => resolveHumanRef(data, ref),
  );

  return (
    <section
      className="debate-panel"
      aria-label={verdict.aiJudge ? "Bull, Bear, and Judge evidence debate" : "Bull and Bear evidence comparison"}
    >
      <div className="debate-header">
        <div>
          <h2>Bull vs. Bear debate</h2>
          <p className="debate-subtitle">
            What supports the company and what could go wrong, built only from verified figures in
            this saved filing. Rule-based comparison is always included; AI debate is optional and
            labeled separately from the evidence coverage scores.
          </p>
        </div>
        <div className="debate-badge-stack">
          <span className="debate-mode-badge" data-tone={badge.tone}>
            {badge.tone === "verified" ? (
              <CheckIcon size={14} />
            ) : badge.tone === "warning" ? (
              <AlertTriangleIcon size={14} />
            ) : (
              <ActivityIcon size={14} />
            )}
            <span>{badge.label}</span>
          </span>
          {debate.cached && <span className="debate-cache-note">Cached for this version</span>}
        </div>
      </div>

      <DebateVerdictCard
        debate={debate}
        verdict={verdict}
        judgeEvidenceItems={judgeEvidenceItems}
        onInspectRef={onInspectRef}
        coverageHelp={coverageHelp}
      />

      {/* Balanced side-by-side Bull vs Bear reading columns */}
      <div className="debate-columns">
        <section className="debate-column" data-side="bull" aria-label="Bull case">
          <div className="debate-column-head">
            <div className="debate-column-title">
              <TrendingUpIcon size={17} />
              <h3>Bull case</h3>
            </div>
            <span className="debate-column-count">
              {debate.bullCase.arguments.length}{" "}
              {debate.bullCase.arguments.length === 1 ? "point" : "points"}
            </span>
          </div>
          <p className="debate-column-summary">{debate.bullCase.summary}</p>
          {debate.bullCase.arguments.length > 0 ? (
            <div className="debate-argument-list">
              {debate.bullCase.arguments.map((arg, idx) =>
                renderArgument(arg, "bull", idx, debate.bullCase.arguments),
              )}
            </div>
          ) : (
            <p className="debate-empty">
              No favorable evidence met criteria in this saved version.
            </p>
          )}
        </section>

        <section className="debate-column" data-side="bear" aria-label="Bear case">
          <div className="debate-column-head">
            <div className="debate-column-title">
              <TrendingDownIcon size={17} />
              <h3>Bear case</h3>
            </div>
            <span className="debate-column-count">
              {debate.bearCase.arguments.length}{" "}
              {debate.bearCase.arguments.length === 1 ? "point" : "points"}
            </span>
          </div>
          <p className="debate-column-summary">{debate.bearCase.summary}</p>
          {debate.bearCase.arguments.length > 0 ? (
            <div className="debate-argument-list">
              {debate.bearCase.arguments.map((arg, idx) =>
                renderArgument(arg, "bear", idx, debate.bullCase.arguments),
              )}
            </div>
          ) : (
            <p className="debate-empty">
              No risk or divergence assertions triggered on available annual filings. Absence of
              flags does not rule out undisclosed risks.
            </p>
          )}
        </section>
      </div>

      {/* Compact AI execution / fallback strip */}
      <div className="debate-control-bar" role="status" aria-live="polite">
        <div className="debate-notice">
          <InfoIcon size={16} />
          <div>
            <p>{runError || debate.notice}</p>
            {!running && (["bull", "bear", "judge"] as const).map(stage => {
              const result = debate.stages[stage];
              if (!result.stats?.fallbackUsed) return null;
              return <span key={stage} className="debate-stage-state" data-state={result.state}>
                {stage[0].toUpperCase() + stage.slice(1)} · {result.state === "verified" ? "Backup verified" : "Backup unsuccessful"}
              </span>;
            })}
            {isMockPreview && (
              <p className="debate-notice-sub">
                Mock preview only — generated with injected test doubles, not live AI.
              </p>
            )}
            {running && (
              <p role="status" className="debate-notice-sub">An AI debate can take up to 90 seconds. You can keep reading the filing-backed comparison.</p>
            )}
            {paidLocal && showRunButton && (
              <p className="debate-notice-sub">This run may charge your configured provider accounts.</p>
            )}
            {aiStatus?.budgetNote && (
              <p className="debate-notice-sub">{aiStatus.budgetNote}</p>
            )}
            {!canRunFromBrowser && !(publicState === "budget_reached" && aiStatus?.budgetNote) && (
              <p className="debate-notice-sub">
                {publicState === "budget_reached"
                  ? "The AI debate limit has been reached. The filing-backed comparison remains ready to read."
                  : publicState === "running"
                    ? `AI debate is already running${aiStatus?.retryAfterSeconds ? ` — try again in about ${aiStatus.retryAfterSeconds}s.` : "."}`
                    : isAuthenticatedMode && aiStatus?.enabled
                      ? "Only authenticated servers can start a debate."
                      : "You can explore the evidence without AI."}
              </p>
            )}
          </div>
        </div>
        {showRunButton && (
          <div className="debate-actions">
            <button
              type="button"
              className="btn-primary"
              disabled={running}
              onClick={runAIDebate}
            >
              {running
                ? "Running AI debate…"
                : paidLocal ? "Run AI debate (paid)"
                : debate.status === "complete"
                  ? "Re-run AI debate"
                  : debate.status === "fallback"
                    ? "Run AI debate"
                    : "Retry AI debate"}
            </button>
            {running && (
              <button
                type="button"
                className="btn-secondary"
                onClick={() => {
                  runAbortRef.current?.abort();
                  setRunning(false);
                  setRunError("Stopped waiting. The server may still finish this run.");
                }}
              >
                Stop waiting
              </button>
            )}
          </div>
        )}
      </div>

      {/* Missing evidence stays visibly disclosed */}
      {debate.missingEvidence.length > 0 && (
        <details className="debate-missing" open>
          <summary>Missing or excluded evidence ({debate.missingEvidence.length})</summary>
          <ul>
            {debate.missingEvidence.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </details>
      )}

      {/* Technical stage & model telemetry tucked cleanly behind progressive disclosure */}
      <details className="debate-details-disclosure" open={hasStageIssue || undefined}>
        <summary>Debate stages, models and report details</summary>
        <ol className="debate-stages" aria-label="Debate stage status">
          {(["bull", "bear", "judge"] as DebateStageName[]).map((stageName) => {
            const st = debate.stages[stageName];
            const displayState = running ? "pending" : st.state;
            const model = modelLabel(st);
            const fallbackNote = fallbackLabel(st);
            const stageLabel =
              stageName === "judge" && !isInterpretation && !verdict.fallbackIssue
                ? FALLBACK_STAGE_LABEL[stageName]
                : STAGE_LABEL[stageName];
            return (
              <li key={stageName} className="debate-stage-card" data-state={displayState}>
                <div className="debate-stage-top">
                  <strong>{stageLabel}</strong>
                  <span className="debate-stage-state" data-state={displayState}>
                    {running ? (
                      "Awaiting result"
                    ) : st.state === "verified" ? (
                      <>
                        <CheckIcon size={12} /> {STAGE_STATE_TEXT[st.state]}
                      </>
                    ) : st.state === "rejected" || st.state === "failed" ? (
                      <>
                        <XIcon size={12} /> {STAGE_STATE_TEXT[st.state]}
                      </>
                    ) : (
                      STAGE_STATE_TEXT[st.state]
                    )}
                  </span>
                </div>
                <p className="debate-stage-meta">
                  {running
                    ? "Stage details will appear when the run finishes."
                    : st.reason
                      ? st.reason
                      : `${st.claimCount} verified ${stageName === "judge" ? "citation" : "claim"}${st.claimCount === 1 ? "" : "s"}`}
                </p>
                {model && !running && <span className="debate-stage-model">{model}</span>}
                {fallbackNote && !running && <span className="debate-stage-fallback">{fallbackNote}</span>}
              </li>
            );
          })}
        </ol>
        <p className="debate-scope-footer" data-run-id={debate.runId}>
          {debate.scopeNote} Snapshot · <span className="mono">{debate.runId}</span>
        </p>
      </details>
    </section>
  );
}
