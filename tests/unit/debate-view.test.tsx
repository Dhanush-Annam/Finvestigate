import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DebateVerdictCard } from "../../src/client/components/DebatePanel.js";
import {
  buildVerdictPresentation,
  collectWeighedEvidence,
  resolveUnresolvedEvidence,
} from "../../src/client/debate-view.js";
import type {
  DebateBalance,
  DebateResponse,
  VerifiedDebateArgument,
  VerifiedEvidenceChip,
} from "../../src/shared/debate.js";

function chip(
  reference: string,
  label: string,
  value: string,
  period: string,
  role: "primary" | "input" = "primary",
): VerifiedEvidenceChip {
  return { metric: label.toLowerCase(), label, value, period, reference, refType: "FACT", role };
}

function bullArg(origin: "ai_verified" | "deterministic" = "ai_verified"): VerifiedDebateArgument {
  return {
    id: "BULL-1",
    statement: "Revenue increased from $281.7B in FY2025 to $331.8B in FY2026.",
    evidence: [
      chip("BULL-REV", "Revenue", "$331.8B", "FY2026"),
      chip("BULL-REV-PRIOR", "Revenue", "$281.7B", "FY2025"),
    ],
    caveat: "Revenue growth alone does not guarantee future cash flow.",
    origin,
  };
}

function bearArg(origin: "ai_verified" | "deterministic" = "ai_verified"): VerifiedDebateArgument {
  return {
    id: "BEAR-1",
    statement: "CapEx rose from $64.6B in FY2025 to $115.9B in FY2026.",
    evidence: [
      chip("BEAR-CAPEX", "Capital expenditures (CapEx)", "$115.9B", "FY2026"),
      chip("BEAR-OCF", "Operating cash flow", "$182.9B", "FY2026", "input"),
    ],
    caveat: "Elevated capital spending may reflect deliberate capacity investment.",
    origin,
  };
}

function makeDebate(
  kind: "ai" | "deterministic",
  overrides: {
    balance?: DebateBalance;
    weighedBullRefs?: string[];
    weighedBearRefs?: string[];
    status?: DebateResponse["status"];
    stages?: Partial<DebateResponse["stages"]>;
  } = {},
): DebateResponse {
  const ai = kind === "ai";
  const stage = ai
    ? { state: "verified" as const, code: "ok", claimCount: 1 }
    : { state: "deterministic" as const, code: "ok", claimCount: 1 };
  const balance = overrides.balance ?? "insufficient_evidence";
  return {
    company: "MSFT",
    displayName: "Microsoft Corp",
    runId: "run-1",
    periodEnd: "2026-06-30",
    currency: "USD",
    mode: ai ? "ai_verified" : "deterministic_fallback",
    status: overrides.status ?? (ai ? "complete" : "fallback"),
    label: ai ? "Verified AI Debate (Bull → Bear → Judge)" : "Deterministic Evidence Comparison (No AI Used)",
    notice: ai
      ? "All three stages verified against this saved filing version."
      : "No AI model was invoked. These competing evidence rows are selected deterministically.",
    generatedAt: "2026-01-01T00:00:00.000Z",
    cached: ai ? true : undefined,
    stages: {
      bull: { ...stage, ...overrides.stages?.bull },
      bear: { ...stage, ...overrides.stages?.bear },
      judge: { ...stage, ...overrides.stages?.judge },
    },
    bullCase: {
      summary: ai
        ? "1 favorable claim verified against saved filings."
        : "1 favorable evidence row selected deterministically from saved filings.",
      stance: "supported",
      arguments: [bullArg(ai ? "ai_verified" : "deterministic")],
      overallStrength: 9.5,
      factors: [],
    },
    bearCase: {
      summary: ai
        ? "1 risk or contrast claim verified against saved filings."
        : "1 risk or divergence row selected deterministically from saved filings.",
      stance: "supported",
      arguments: [bearArg(ai ? "ai_verified" : "deterministic")],
      overallStrength: 3.5,
      factors: [],
    },
    judgeVerdict: {
      balance,
      evidenceQuality: ai ? "MEDIUM" : "HIGH",
      mostImportantUnresolvedQuestion: "How much capital spending is maintenance versus expansion?",
      unresolvedQuestionTopic: "capex_intensity",
      explanation: ai
        ? "Insufficient directional evidence across verified claims. Interpretive balance, not advice."
        : "Rule-based balance across verified claims.",
      unresolvedQuestionEvidenceRefs: ["BEAR-CAPEX"],
      unresolvedQuestionEvidence: [
        {
          ref: "BEAR-CAPEX",
          label: "Capital expenditures (CapEx)",
          period: "FY2026",
          value: "$115.9B",
        },
      ],
      weighedBullRefs: overrides.weighedBullRefs ?? ["BULL-REV"],
      weighedBearRefs: overrides.weighedBearRefs ?? ["BEAR-CAPEX"],
      bullScore: 9.5,
      bearScore: 3.5,
      bullFactors: [],
      bearFactors: [],
      evidenceQualityBasis: ai ? "ai_interpretation" : "deterministic_coverage",
      origin: ai ? "ai_verified" : "deterministic",
    },
    missingEvidence: [],
    scopeNote: "Grounded in saved filing snapshot data. Not investment advice.",
    aiStatus: {
      enabled: false,
      ready: false,
      freeOnly: true,
      mode: "disabled",
      reason: "AI debate is turned off on this server. Showing the filing-backed comparison with no AI required.",
    },
  };
}

function renderCard(debate: DebateResponse): string {
  const verdict = buildVerdictPresentation(debate);
  return renderToStaticMarkup(
    <DebateVerdictCard
      debate={debate}
      verdict={verdict}
      judgeEvidenceItems={[
        {
          ref: "BEAR-CAPEX",
          label: "Capital expenditures (CapEx)",
          period: "FY2026",
          value: "$115.9B",
        },
      ]}
      onInspectRef={() => {}}
      coverageHelp={<button type="button">Explain Evidence coverage</button>}
    />,
  );
}

describe("debate audience presentation", () => {
  it("presents the completed cached AI verdict with qualitative conclusion and both sides of verified evidence", () => {
    const debate = makeDebate("ai");
    const verdict = buildVerdictPresentation(debate);
    expect(verdict.aiJudge).toBe(true);
    expect(verdict.kicker).toBe("Judge’s verdict");
    expect(verdict.tag).toBe("Evidence assessment");
    expect(verdict.conclusionTitle).toBe("Neither side has enough evidence");
    expect(verdict.why).toContain("The Judge weighed 1 of 1 Bull claim (Revenue)");
    expect(verdict.why).toContain("1 of 1 Bear claim (Capital expenditures (CapEx))");
    expect(verdict.why).toContain("neither side had enough directional evidence");
    expect(verdict.showStages).toBe(false);

    const html = renderCard(debate);
    expect(html).toContain("Judge’s verdict");
    expect(html).toContain("Evidence assessment");
    expect(html).toContain("Judge interpretation: MEDIUM");
    expect(html).toContain("Neither side has enough evidence");
    expect(html).toContain("Verified evidence the Judge weighed");
    expect(html).toContain("Bull case");
    expect(html).toContain("Bear case");
    expect(html).toContain("Inspect source for Revenue $331.8B for FY2026");
    expect(html).toContain("Inspect source for Capital expenditures (CapEx) $115.9B for FY2026");
    expect(html).toContain("Unresolved question to check in the filing");
    expect(html).toContain("Rule-based evidence coverage");
    expect(html).toContain("Baseline scores, separate from the Judge’s verdict");
    expect(html).toContain("Not a forecast, price target, rating, or buy/sell signal");
    expect(html).not.toContain("%");
    expect(html).not.toMatch(/probability|\bodds\b/i);
  });

  it("presents the deterministic default without AI Judge or weighed wording", () => {
    const debate = makeDebate("deterministic", { balance: "equivalent" });
    const verdict = buildVerdictPresentation(debate);
    expect(verdict.aiJudge).toBe(false);
    expect(verdict.kicker).toBe("Rule-based comparison");
    expect(verdict.tag).toBe("No AI used · deterministic");
    expect(verdict.conclusionTitle).toBe("Balanced evidence on both sides");
    expect(verdict.why).toContain("Rule-based scoring selected");
    expect(verdict.why).toContain("with no AI");
    expect(verdict.why).not.toMatch(/judge/i);
    expect(verdict.showStages).toBe(false);
    expect(verdict.fallbackIssue).toBe(false);

    const html = renderCard(debate);
    expect(html).toContain("Rule-based comparison");
    expect(html).toContain("No AI used · deterministic");
    expect(html).toContain("Deterministic coverage: HIGH");
    expect(html).toContain("Balanced evidence on both sides");
    expect(html).toContain("Verified evidence in this comparison");
    expect(html).toContain("Baseline scores, separate from the comparison above");
    const visibleText = html.replace(/<[^>]+>/g, " ");
    expect(visibleText).not.toMatch(/Judge|Judge’s verdict|Judge interpretation/i);
    expect(html).not.toContain("%");
  });

  it("only associates weighed refs with the same side's primary verified claim chip", () => {
    const args = [bullArg()];
    const summary = collectWeighedEvidence(args, [
      "BULL-REV",
      "BULL-REV-PRIOR",
      "BULL-OCF-INPUT",
      "BULL-REV",
      "BEAR-CAPEX",
      "MISSING",
      "",
    ]);
    expect(summary.items.map((item) => item.ref)).toEqual(["BULL-REV"]);
    expect(summary.items[0].argId).toBe("BULL-1");
    expect(summary.items[0].statement).toContain("Revenue increased");
    expect(summary.duplicates).toBe(1);
    expect(summary.unmatched).toBe(5);
    expect(summary.recordCount).toBe(7);

    const debate = makeDebate("ai", {
      weighedBullRefs: ["BULL-REV", "BULL-REV-PRIOR", "BULL-REV", "MISSING"],
      weighedBearRefs: ["BEAR-CAPEX", "BULL-REV"],
    });
    const verdict = buildVerdictPresentation(debate);
    expect(verdict.bull.items.map((item) => item.ref)).toEqual(["BULL-REV"]);
    expect(verdict.bear.items.map((item) => item.ref)).toEqual(["BEAR-CAPEX"]);
    expect(verdict.why).toContain("1 of 1 Bull claim");
    expect(verdict.why).toContain("1 of 1 Bear claim");
    const html = renderCard(debate);
    expect(html).toContain("Some recorded evidence references could not be matched");
    expect(html).toContain("Duplicate evidence references are shown once.");
    expect(html).not.toContain("BULL-REV-PRIOR");
    expect(html).not.toContain("MISSING");
  });

  it("handles missing weighed claims without claiming the Judge weighed them", () => {
    const debate = makeDebate("ai", { weighedBullRefs: [], weighedBearRefs: [] });
    const verdict = buildVerdictPresentation(debate);
    expect(verdict.bull.items).toEqual([]);
    expect(verdict.bear.items).toEqual([]);
    expect(verdict.why).toContain("did not record any specific claims as weighed");
    const html = renderCard(debate);
    expect(html).toContain("Verified evidence in this saved version");
    expect(html).toContain("No Bull claims were recorded as weighed.");
    expect(html).toContain("No Bear claims were recorded as weighed.");
    expect(html).not.toContain("Verified evidence the Judge weighed");
    expect(html).not.toContain("Inspect source for Revenue");
  });

  it("never presents unsupported refs as weighed arguments", () => {
    const debate = makeDebate("ai", {
      weighedBullRefs: ["UNSUPPORTED-REF"],
      weighedBearRefs: ["ALSO-UNSUPPORTED"],
    });
    const verdict = buildVerdictPresentation(debate);
    expect(verdict.bull.items).toEqual([]);
    expect(verdict.bear.items).toEqual([]);
    expect(verdict.bull.recordCount).toBe(1);
    expect(verdict.bull.unmatched).toBe(1);
    expect(verdict.why).toContain("The Judge weighed 0 of 1 Bull claim");
    expect(verdict.why).toContain("0 of 1 Bear claim");
    const html = renderCard(debate);
    expect(html).toContain("Recorded weighed evidence could not be matched");
    expect(html).toContain("No Bull claims could be matched to the recorded weighed evidence.");
    expect(html).toContain("No Bear claims could be matched to the recorded weighed evidence.");
    expect(html).toContain("omitted from this assessment");
    expect(html).not.toContain("Inspect source for Revenue");
    expect(html).not.toContain("Verified evidence the Judge weighed");
  });

  it("renders opposing, balanced and insufficient qualitative conclusions distinctly", () => {
    const expected: Array<[DebateBalance, string, string]> = [
      ["bull_stronger", "Bull evidence looks stronger", "more weight to the favorable Bull evidence"],
      ["bear_stronger", "Bear evidence looks stronger", "more weight to the Bear risk and divergence evidence"],
      ["equivalent", "Balanced evidence on both sides", "comparable support on both sides"],
      ["insufficient_evidence", "Neither side has enough evidence", "neither side had enough directional evidence"],
    ];
    for (const [balance, title, why] of expected) {
      const verdict = buildVerdictPresentation(makeDebate("ai", { balance }));
      expect(verdict.conclusionTitle).toBe(title);
      expect(verdict.why).toContain(why);
      const html = renderCard(makeDebate("ai", { balance }));
      expect(html).toContain(title);
    }
    expect(buildVerdictPresentation(makeDebate("ai", { balance: "bull_stronger" })).tone).toBe("bull");
    expect(buildVerdictPresentation(makeDebate("ai", { balance: "bear_stronger" })).tone).toBe("bear");
    expect(buildVerdictPresentation(makeDebate("ai", { balance: "equivalent" })).tone).toBe("neutral");
    expect(buildVerdictPresentation(makeDebate("ai", { balance: "insufficient_evidence" })).tone).toBe("muted");
  });

  it("resolves unresolved-question evidence defensively against the saved report", () => {
    const debate = makeDebate("ai");
    const known = new Set(["BEAR-CAPEX", "BULL-REV"]);
    const items = resolveUnresolvedEvidence(
      debate,
      (ref) => known.has(ref),
      (ref) => ({ label: `Resolved ${ref}`, period: "FY2026" }),
    );
    expect(items).toEqual([
      {
        ref: "BEAR-CAPEX",
        label: "Capital expenditures (CapEx)",
        period: "FY2026",
        value: "$115.9B",
      },
    ]);

    // Unsupported server items and duplicates are omitted; if none remain,
    // only refs present in the saved report are resolved.
    const tampered = makeDebate("ai");
    tampered.judgeVerdict.unresolvedQuestionEvidence = [
      { ref: "NOT-IN-REPORT", label: "Invented", period: "FY2026", value: "$1" },
      { ref: "BEAR-CAPEX", label: "CapEx", period: "FY2026", value: "$115.9B" },
      { ref: "BEAR-CAPEX", label: "CapEx again", period: "FY2026", value: "$115.9B" },
    ];
    tampered.judgeVerdict.unresolvedQuestionEvidenceRefs = ["BULL-REV", "MISSING", "BULL-REV"];
    const mixed = resolveUnresolvedEvidence(
      tampered,
      (ref) => known.has(ref),
      (ref) => ({ label: `Resolved ${ref}`, period: "FY2026" }),
    );
    expect(mixed.map((item) => item.ref)).toEqual(["BEAR-CAPEX"]);

    tampered.judgeVerdict.unresolvedQuestionEvidence = [
      { ref: "NOT-IN-REPORT", label: "Invented", period: "FY2026", value: "$1" },
    ];
    const fallback = resolveUnresolvedEvidence(
      tampered,
      (ref) => known.has(ref),
      (ref) => ({ label: `Resolved ${ref}`, period: "FY2026" }),
    );
    expect(fallback).toEqual([
      { ref: "BULL-REV", label: "Resolved BULL-REV", period: "FY2026", value: "" },
    ]);
  });

  it("distinguishes partial and failed AI stages from the rule-based fallback", () => {
    const partial = makeDebate("deterministic", {
      status: "partial",
      stages: {
        bull: { state: "verified", code: "ok", claimCount: 1 },
        bear: { state: "failed", code: "timeout", reason: "Timed out", claimCount: 0 },
        judge: { state: "skipped", code: "skipped", reason: "Skipped", claimCount: 0 },
      },
    });
    const verdict = buildVerdictPresentation(partial);
    expect(verdict.aiJudge).toBe(false);
    expect(verdict.fallbackIssue).toBe(true);
    expect(verdict.showStages).toBe(true);
    expect(verdict.tag).toBe("Fallback · no AI verdict");
    expect(verdict.stages.map((stage) => stage.summary)).toEqual([
      "Bull: Verified (1 verified claim)",
      "Bear: Failed",
      "Judge: Skipped",
    ]);
    const html = renderCard(partial);
    expect(html).toContain("AI debate partially completed — showing the rule-based comparison.");
    expect(html).toContain("Bull: Verified (1 verified claim)");
    expect(html).toContain("Bear: Failed");
    expect(html).toContain("Judge: Skipped");
    expect(html).toContain("Fallback · no AI verdict");
    expect(html).not.toContain("Judge interpretation:");
    expect(html).not.toContain("Judge’s verdict");

    const unavailable = makeDebate("deterministic", {
      status: "unavailable",
      stages: {
        bull: { state: "failed", code: "disabled", reason: "disabled", claimCount: 0 },
        bear: { state: "skipped", code: "skipped", reason: "skipped", claimCount: 0 },
        judge: { state: "skipped", code: "skipped", reason: "skipped", claimCount: 0 },
      },
    });
    const unavailableHtml = renderCard(unavailable);
    expect(unavailableHtml).toContain("AI debate did not complete — showing the rule-based comparison.");
    expect(buildVerdictPresentation(unavailable).showStages).toBe(true);
  });
});
