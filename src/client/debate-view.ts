import type {
  DebateBalance,
  DebateResponse,
  DebateStageName,
  DebateStageState,
  VerifiedDebateArgument,
  VerifiedEvidenceChip,
} from "../shared/debate.js";

export type WeighedEvidenceItem = {
  ref: string;
  label: string;
  value: string;
  period: string;
  argId: string;
  statement: string;
};

export type WeighedEvidenceSummary = {
  items: WeighedEvidenceItem[];
  /** Number of references listed in the response. */
  recordCount: number;
  /** Number of unique listed references. */
  uniqueRefCount: number;
  unmatched: number;
  duplicates: number;
};

export type UnresolvedEvidenceView = {
  ref: string;
  label: string;
  period: string;
  value: string;
};

export type VerdictTone = "bull" | "bear" | "neutral" | "muted";

export type DebateStageProgress = {
  stage: DebateStageName;
  label: string;
  state: DebateStageState;
  summary: string;
};

export type VerdictPresentation = {
  aiJudge: boolean;
  kicker: string;
  tag: string;
  conclusionTitle: string;
  tone: VerdictTone;
  why: string;
  bull: WeighedEvidenceSummary;
  bear: WeighedEvidenceSummary;
  fallbackIssue: boolean;
  stages: DebateStageProgress[];
  showStages: boolean;
};

const CONCLUSION: Record<DebateBalance, { title: string; tone: VerdictTone }> = {
  bull_stronger: { title: "Bull evidence looks stronger", tone: "bull" },
  bear_stronger: { title: "Bear evidence looks stronger", tone: "bear" },
  equivalent: { title: "Balanced evidence on both sides", tone: "neutral" },
  insufficient_evidence: { title: "Neither side has enough evidence", tone: "muted" },
};

const STAGE_NAMES: Record<DebateStageName, string> = {
  bull: "Bull",
  bear: "Bear",
  judge: "Judge",
};

const STAGE_STATES: Record<DebateStageState, string> = {
  verified: "Verified",
  rejected: "Rejected",
  failed: "Failed",
  skipped: "Skipped",
  deterministic: "Rule-based",
};

function plural(count: number, one: string, many: string): string {
  return count === 1 ? one : many;
}

function findWeighedChip(
  args: VerifiedDebateArgument[],
  ref: string,
): { arg: VerifiedDebateArgument; chip: VerifiedEvidenceChip } | null {
  let found: { arg: VerifiedDebateArgument; chip: VerifiedEvidenceChip } | null = null;
  let matches = 0;
  for (const arg of args) {
    if (!Array.isArray(arg.evidence)) continue;
    // The assertion's own primary evidence is the first non-input chip. A
    // comparison period chip can have role "primary" too, but a Judge weighing
    // reference always targets the argument's current/primary figure.
    const primary = arg.evidence.find((chip) => chip && chip.role !== "input");
    if (primary?.reference === ref) {
      matches += 1;
      if (!found) found = { arg, chip: primary };
    }
  }
  return matches === 1 ? found : null;
}

/**
 * Keep only weighed references that point to a primary evidence chip on a
 * verified argument for the same side. Missing, ambiguous, input-only and
 * duplicate references are never presented as weighed claims.
 */
export function collectWeighedEvidence(
  args: VerifiedDebateArgument[],
  refs: readonly string[] | null | undefined,
): WeighedEvidenceSummary {
  const list = Array.isArray(refs) ? refs : [];
  const seen = new Set<string>();
  const items: WeighedEvidenceItem[] = [];
  let unmatched = 0;
  let duplicates = 0;

  for (const ref of list) {
    if (typeof ref !== "string" || !ref.trim()) {
      unmatched += 1;
      continue;
    }
    if (seen.has(ref)) {
      duplicates += 1;
      continue;
    }
    seen.add(ref);
    const found = findWeighedChip(args, ref);
    if (!found) {
      unmatched += 1;
      continue;
    }
    const { arg, chip } = found;
    if (!chip.label && !chip.value) {
      unmatched += 1;
      continue;
    }
    items.push({
      ref,
      label: chip.label || chip.period || "Verified figure",
      value: chip.value || "",
      period: chip.period || "",
      argId: arg.id,
      statement: typeof arg.statement === "string" ? arg.statement : "",
    });
  }

  return {
    items,
    recordCount: list.length,
    uniqueRefCount: seen.size,
    unmatched,
    duplicates,
  };
}

/**
 * Resolve clickable evidence for the unresolved question. Server-provided
 * items take precedence, but every ref must exist in this saved report and
 * duplicates or empty items are dropped. If no server item is usable, fall
 * back to resolving the verified ref list against the report.
 */
export function resolveUnresolvedEvidence(
  debate: DebateResponse,
  dataHasRef: (ref: string) => boolean,
  resolveHumanRef: (ref: string) => { label: string; period: string | null },
): UnresolvedEvidenceView[] {
  const seen = new Set<string>();
  const items: UnresolvedEvidenceView[] = [];
  const server = Array.isArray(debate.judgeVerdict?.unresolvedQuestionEvidence)
    ? debate.judgeVerdict.unresolvedQuestionEvidence
    : [];
  for (const item of server) {
    if (!item || typeof item.ref !== "string" || !item.ref.trim()) continue;
    if (seen.has(item.ref) || !dataHasRef(item.ref)) continue;
    if (!item.label && !item.value) continue;
    seen.add(item.ref);
    items.push({
      ref: item.ref,
      label: item.label || "Verified source",
      period: item.period || "",
      value: item.value || "",
    });
  }
  if (items.length > 0) return items;

  const refs = Array.isArray(debate.judgeVerdict?.unresolvedQuestionEvidenceRefs)
    ? debate.judgeVerdict.unresolvedQuestionEvidenceRefs
    : [];
  for (const ref of refs) {
    if (typeof ref !== "string" || !ref.trim() || seen.has(ref) || !dataHasRef(ref)) continue;
    const human = resolveHumanRef(ref);
    seen.add(ref);
    items.push({
      ref,
      label: human.label,
      period: human.period ?? "",
      value: "",
    });
  }
  return items;
}

export function buildVerdictPresentation(debate: DebateResponse): VerdictPresentation {
  const jv = debate.judgeVerdict;
  const bullArgs = Array.isArray(debate.bullCase?.arguments) ? debate.bullCase.arguments : [];
  const bearArgs = Array.isArray(debate.bearCase?.arguments) ? debate.bearCase.arguments : [];
  const bull = collectWeighedEvidence(bullArgs, jv.weighedBullRefs);
  const bear = collectWeighedEvidence(bearArgs, jv.weighedBearRefs);
  const conclusion = CONCLUSION[jv.balance] ?? CONCLUSION.insufficient_evidence;

  const aiJudge =
    debate.status === "complete" &&
    debate.mode !== "deterministic_fallback" &&
    (jv.evidenceQualityBasis === "ai_interpretation" || jv.origin !== "deterministic");

  const stages: DebateStageProgress[] = (["bull", "bear", "judge"] as const).map((stage) => {
    const status = debate.stages[stage];
    const state = status?.state ?? "skipped";
    const count = status?.claimCount ?? 0;
    const countLabel =
      state === "verified" && count > 0
        ? ` (${count} verified ${stage === "judge" ? "citation" : "claim"}${plural(count, "", "s")})`
        : "";
    return {
      stage,
      label: STAGE_NAMES[stage],
      state,
      summary: `${STAGE_NAMES[stage]}: ${STAGE_STATES[state] ?? state}${countLabel}`,
    };
  });
  const hasFailedStage = stages.some((stage) => stage.state === "failed" || stage.state === "rejected");
  const fallbackIssue = !aiJudge && (debate.status === "partial" || debate.status === "unavailable" || hasFailedStage);
  const showStages = fallbackIssue || hasFailedStage;

  const bullCount = bullArgs.length;
  const bearCount = bearArgs.length;
  const bullClaims = `${bullCount} verified Bull ${plural(bullCount, "claim", "claims")}`;
  const bearClaims = `${bearCount} verified Bear ${plural(bearCount, "claim", "claims")}`;

  const names = (summary: WeighedEvidenceSummary) =>
    summary.items.length > 0 ? ` (${summary.items.map((item) => item.label).join(", ")})` : "";

  let lead: string;
  if (aiJudge) {
    const hasRecordedRefs = (jv.weighedBullRefs?.length ?? 0) > 0 || (jv.weighedBearRefs?.length ?? 0) > 0;
    if (!hasRecordedRefs) {
      lead =
        bullCount + bearCount === 0
          ? "No verified Bull or Bear claims were selected from this saved filing version."
          : `This saved version has ${bullClaims} and ${bearClaims}, but the Judge did not record any specific claims as weighed.`;
    } else {
      lead = `The Judge weighed ${bull.items.length} of ${bullCount} Bull ${plural(bullCount, "claim", "claims")}${names(bull)} and ${bear.items.length} of ${bearCount} Bear ${plural(bearCount, "claim", "claims")}${names(bear)} as verified evidence.`;
    }
  } else {
    lead =
      bullCount + bearCount === 0
        ? "No favorable or risk evidence rows were selected from this saved filing version."
        : `Rule-based scoring selected ${bullCount} favorable ${plural(bullCount, "row", "rows")} and ${bearCount} risk or divergence ${plural(bearCount, "row", "rows")} from this saved filing, with no AI.`;
  }

  const missingSideConflict =
    (jv.balance === "bull_stronger" && bullCount === 0) ||
    (jv.balance === "bear_stronger" && bearCount === 0) ||
    (jv.balance === "equivalent" && (bullCount === 0 || bearCount === 0));
  let outcome: string;
  if (missingSideConflict) {
    outcome = "The recorded balance names a comparison, but the matching verified claims are not available in this view.";
  } else if (jv.balance === "insufficient_evidence") {
    outcome = aiJudge
      ? "It found neither side had enough directional evidence to favor a side."
      : "The available figures did not give either side a clear edge.";
  } else if (jv.balance === "equivalent") {
    outcome = aiJudge
      ? "It found comparable support on both sides, so neither is called stronger."
      : "Both sides have comparable support, so neither is called stronger.";
  } else if (jv.balance === "bull_stronger") {
    outcome = aiJudge
      ? "It gave more weight to the favorable Bull evidence than to the Bear risks."
      : "Favorable evidence weighed more heavily than the risk and divergence evidence.";
  } else {
    outcome = aiJudge
      ? "It gave more weight to the Bear risk and divergence evidence than to the Bull positives."
      : "Risk and divergence evidence weighed more heavily than the favorable evidence.";
  }

  const kicker = aiJudge ? "Judge’s verdict" : "Rule-based comparison";
  const tag = aiJudge
    ? "Evidence assessment"
    : fallbackIssue
      ? "Fallback · no AI verdict"
      : "No AI used · deterministic";

  return {
    aiJudge,
    kicker,
    tag,
    conclusionTitle: conclusion.title,
    tone: conclusion.tone,
    why: `${lead} ${outcome}`,
    bull,
    bear,
    fallbackIssue,
    stages,
    showStages,
  };
}
