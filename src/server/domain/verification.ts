import { z } from "zod";
import type { InvestigationRepository } from "../infrastructure/db/repository-interface.js";
import type { Debate, Finding, ClaimCheck } from "../../shared/types/index.js";
import { DebateArgumentSchema } from "../../shared/types/index.js";
import { generateLiveDebate } from "../infrastructure/llm/live-debate.js";
import { isVerificationPass } from "../../shared/utils/diligence.js";
import { PASS_RESULT_CODES } from "../../shared/constants/index.js";
import { resolveCik } from "../infrastructure/sources/live-cik.js";

export { isVerificationPass, PASS_RESULT_CODES };

export const VerifiableClaimSchema = z.object({
  text: z.string(),
  claimed_value: z.union([z.string(), z.number()]),
  ref_id: z.string(),
  ref_type: z.enum(["fact", "calculation"]),
});

export type VerifiableClaim = z.infer<typeof VerifiableClaimSchema>;

export type VerificationOutcomeCode =
  | "pass"
  | "pass_numeric"
  | "pass_reference"
  | "pass_semantic"
  | "fail_missing_ref"
  | "fail_mismatch"
  | "fail_cross_company"
  | "fail_period"
  | "fail_null_value"
  | "fail_sign_flip";

export type VerificationLevel = "reference" | "numeric" | "semantic";

export interface VerifyResult {
  pass: boolean;
  reason?: string;
  resultCode: VerificationOutcomeCode;
  verificationLevel?: VerificationLevel;
}

import { labelFor } from "../../shared/utils/format.js";

// Compatibility diagnostics only. The structured verifier is the publication gate.
function normalizeNumber(input: string | number, unit: string): number | null {
  if (typeof input === "number") return Number.isFinite(input) ? input : null;
  const match = input.trim().match(/^([+$₹-]*)(\d+(?:\.\d+)?)(%|[KMBx]| Cr)?$/i);
  if (!match) return null;
  const [,prefix,number,suffix = ""] = match;
  if (!/^[+-]?[$₹]?$|^[$₹][+-]?$/.test(prefix)) return null;
  if ((prefix.includes("$") && unit !== "USD") || (prefix.includes("₹") && unit !== "INR")) return null;
  const scale = suffix.toLowerCase();
  if ((scale === "%" && unit !== "PERCENT") || (scale === "x" && unit !== "RATIO") ||
      (scale === " cr" && unit !== "INR") || (["b","m","k"].includes(scale) && !["USD","INR"].includes(unit))) return null;
  const multiplier: Record<string,number> = {"%":0.01,b:1e9,m:1e6,k:1e3," cr":1e7};
  const value = Number(number) * (prefix.includes("-") ? -1 : 1) * (multiplier[scale] ?? 1);
  return Number.isFinite(value) ? value : null;
}
import { areSameCompanySync } from "./company-identity.js";

export async function verifyClaim(
  claim: VerifiableClaim,
  ticker: string,
  repo: InvestigationRepository,
  sourceType: "production" | "adversarial" = "production",
  surface?: "debate" | "finding" | "claim_check"
): Promise<VerifyResult> {
  let normalizedTicker = ticker.toUpperCase();
  const cikInfo = (await repo.getCompany(normalizedTicker)) ?? await resolveCik(ticker);
  if (cikInfo) {
    normalizedTicker = cikInfo.ticker.toUpperCase();
  }

  // Pin checks and their log entries to the same version across a refresh.
  const runId = await repo.currentRunId(normalizedTicker) ?? undefined;
  const lookup = async (id?: string) => claim.ref_type === "fact"
    ? await repo.getFact(claim.ref_id, id) ?? await repo.getCalculation(claim.ref_id, id)
    : await repo.getCalculation(claim.ref_id, id) ?? await repo.getFact(claim.ref_id, id);
  let row = runId ? await lookup(runId) : null;
  // Preserve cross-company diagnostics and legitimate aliases, but never borrow
  // a newer version of this company's fact if a refresh won the race.
  if (!row) {
    const foreign = await lookup();
    if (foreign && foreign.company !== normalizedTicker) row = foreign;
  }

  const finish = async (resultCode: VerificationOutcomeCode, reason: string, verificationLevel: VerificationLevel = "numeric"): Promise<VerifyResult> => {
    await repo.logVerification({runId,companyTicker:normalizedTicker,claimText:claim.text,refId:claim.ref_id,
      result:resultCode,detail:reason,sourceType,surface,verificationLevel});
    const pass = isVerificationPass(resultCode);
    return {pass,resultCode,verificationLevel,...(!pass && {reason})};
  };
  if (!row) return finish("fail_missing_ref", `ref_id "${claim.ref_id}" does not exist in DB`, "reference");
  // 3. Cross-company reference check — canonical corporate entity identity resolver
  let isCompanyMatch = areSameCompanySync(row.company, normalizedTicker);
  if (!isCompanyMatch) {
    // For dynamically created or un-registered tickers, check if both tickers resolve to the same non-empty CIK in the repository
    const claimCompany = await repo.getCompany(normalizedTicker);
    const refCompany = await repo.getCompany(row.company);
    if (claimCompany && refCompany && claimCompany.cik === refCompany.cik && claimCompany.cik !== "") {
      isCompanyMatch = true;
    }
  }

  if (!isCompanyMatch) {
    const res: VerifyResult = { pass: false, reason: `ref_id "${claim.ref_id}" belongs to company "${row.company}", expected "${normalizedTicker}"`, resultCode: "fail_cross_company", verificationLevel: "reference" };
    await repo.logVerification({runId, companyTicker: normalizedTicker, claimText: claim.text, refId: claim.ref_id, result: res.resultCode, detail: res.reason || null, sourceType, surface, verificationLevel: res.verificationLevel });
    return res;
  }

  if (row.type.toLowerCase() !== claim.ref_type)
    return finish("fail_mismatch","Evidence type does not match the requested reference.","reference");
  const years = Array.from(claim.text.matchAll(/\bFY\d{4}\b/gi), m => m[0].toUpperCase());
  const wrong = years.find(year => !row.period.label.includes(year));
  if (wrong) return finish("fail_period", "Claim references period " + wrong + ", but evidence is for " + row.period.label);
  if (claim.claimed_value === "Verified Reference" && claim.text === "Referenced audited filing for " + row.period.label)
    return finish("pass_reference","Reference exists. No statement was verified.","reference");

  const name = labelFor(row.metric).toLowerCase();
  const text = claim.text.toLowerCase();
  const issuer = (await repo.getCompany(row.company))?.displayName.toLowerCase() ?? "";
  const prefixes = ["",normalizedTicker.toLowerCase(),row.company.toLowerCase(),issuer,
    issuer.replace(/\s+(corp\.?|inc\.?|corporation)$/,"")];
  const bodies = prefixes.filter(p => !p || text.startsWith(p+" ")).map(p => text.slice(p.length).trim());
  if (row.value === null || (row.type === "FACT" && row.availability !== "reported")) {
    const flip = row.type === "CALCULATION" && row.formula.match(/^sign_flip \(([^)]+)\)/);
    if (flip && claim.claimed_value === "N/A" && bodies.includes(
        name.replace(/ growth$/,"") + " " + flip[1].toLowerCase() + " in " + row.period.label.toLowerCase()))
      return finish("pass","Transition label matched.");
    return finish(flip ? "fail_sign_flip" : "fail_null_value","No numeric evidence is available.");
  }
  const value = normalizeNumber(claim.claimed_value,row.unit);
  if (value === null) return finish("fail_mismatch","Invalid value or unit.");
  const token = String(claim.claimed_value).toLowerCase();
  const fiscal = row.period.label.toLowerCase();
  const formats = [name+" was "+token, fiscal+" "+name+" was "+token, "achieved "+token+" "+name,
    name+" "+token, row.metric.toLowerCase()+" "+token];
  if (!bodies.some(b => formats.includes(b)))
    return finish("fail_mismatch","Unsupported wording or conflicting metric. Use a structured assertion.");
  const tolerance = row.unit === "PERCENT" || row.unit === "RATIO" ? 0.005 : Math.abs(row.value)*0.005;
  if (Math.sign(value) !== Math.sign(row.value) || Math.abs(value-row.value) > tolerance)
    return finish("fail_mismatch","The value differs from the evidence.");
  return finish("pass","Legacy numeric check only.");
}

export async function verifyAndFilterDebate(
  debate: Debate,
  ticker: string,
  repo: InvestigationRepository,
  sourceType: "production" | "adversarial" = "production"
): Promise<{ debate: Debate; totalClaims: number; verifiedClaims: number; rejectedClaims: number; rejectedItems: { surface: "debate"; claimText: string; reason: string }[] }> {
  let totalClaims = 0;
  let verifiedClaims = 0;
  let rejectedClaims = 0;
  const rejectedItems: { surface: "debate"; claimText: string; reason: string }[] = [];

  if (debate.mode === "ai_grounded") {
    const inv = await repo.getInvestigation(ticker.toUpperCase());
    const fallback = generateLiveDebate(ticker,inv?.displayName ?? ticker,inv?.calculations ?? [],inv?.findings ?? [],inv?.facts ?? []);
    return {debate:{...fallback,mode:"deterministic_fallback"},totalClaims:1,verifiedClaims:0,rejectedClaims:1,
      rejectedItems:[{surface:"debate",claimText:"Legacy AI debate",reason:"Free-form arguments require structured assertions."}]};
  }
  const filterArguments = async (args: z.infer<typeof DebateArgumentSchema>[]) => {
    const verifiedArgs = [];

    for (const arg of args) {
      let argValid = true;
      if (!arg.evidence.length) {
        totalClaims++;
        rejectedClaims++;
        rejectedItems.push({surface:"debate",claimText:arg.argument,reason:"No evidence."});
        continue;
      }
      for (const ev of arg.evidence) {
        totalClaims++;
        const claimText = ev.metric + " " + ev.value;
        const claim: VerifiableClaim = {
          text: claimText,
          claimed_value: ev.value,
          ref_id: ev.reference,
          ref_type: ev.reference.startsWith("CALC-") ? "calculation" : "fact",
        };

        const result = await verifyClaim(claim, ticker, repo, sourceType, "debate");
        if (result.pass) {
          verifiedClaims++;
        } else {
          rejectedClaims++;
          argValid = false;
          rejectedItems.push({ surface: "debate", claimText, reason: result.reason || result.resultCode });
          console.warn(`[Verification Gate REJECT Debate] ${ticker} argument rejected: ${result.reason}`);
          break;
        }
      }

      if (argValid) {
        verifiedArgs.push(arg);
      }
    }

    return verifiedArgs;
  };
  const verifiedBull = await filterArguments(debate.bullCase.arguments);
  const verifiedBear = await filterArguments(debate.bearCase.arguments);


  return {
    debate: {
      ...debate,
      bullCase: {
        arguments: verifiedBull,
        overallStrength: debate.bullCase.overallStrength,
      },
      bearCase: {
        arguments: verifiedBear,
        overallStrength: debate.bearCase.overallStrength,
      },
    },
    totalClaims,
    verifiedClaims,
    rejectedClaims,
    rejectedItems,
  };
}

export async function verifyAndFilterFindings(
  findings: Finding[],
  ticker: string,
  repo: InvestigationRepository,
  sourceType: "production" | "adversarial" = "production"
): Promise<{ findings: Finding[]; totalClaims: number; verifiedClaims: number; rejectedClaims: number; rejectedItems: { surface: "finding"; claimText: string; reason: string }[] }> {
  const verifiedFindings: Finding[] = [];
  let totalClaims = 0;
  let verifiedClaims = 0;
  let rejectedClaims = 0;
  const rejectedItems: { surface: "finding"; claimText: string; reason: string }[] = [];

  for (const finding of findings) {
    let findingValid = true;

    if (!finding.calculationRefs.length || finding.calculationRefs.some(id => !id || id === "NONE" || id === "FACT")) {
      totalClaims++;
      rejectedClaims++;
      rejectedItems.push({surface:"finding",claimText:finding.claim,reason:"Missing calculation reference."});
      continue;
    }
    for (const refId of finding.calculationRefs) {
      totalClaims++;
      const matchingEvidence = finding.evidence.find(
        (ev) => ev.calculationRef === refId
      );

      if (!matchingEvidence) {
        rejectedClaims++;
        findingValid = false;
        const claimText = `${finding.claim} (Missing calculation evidence for: ${refId})`;
        const reason = `Evidence supporting calculation "${refId}" in finding "${finding.findingId}" is missing mandatory calculationRef`;
        rejectedItems.push({ surface: "finding", claimText, reason });
        await repo.logVerification({
          companyTicker: ticker,
          claimText,
          refId,
          result: "fail_missing_ref",
          detail: reason,
          sourceType,
          surface: "finding",
          verificationLevel: "reference",
        });
        console.warn(`[Verification Gate REJECT Finding] ${ticker} finding ${finding.findingId} rejected: ${reason}`);
        break;
      }

      // Verify company ownership for evidence calculation references:
      // calculation.company === finding.company === investigation.company
      const calcRow = await repo.getCalculation(refId);
      if (calcRow) {
        if (!areSameCompanySync(calcRow.company, finding.company) || !areSameCompanySync(calcRow.company, ticker) || !areSameCompanySync(finding.company, ticker)) {
          rejectedClaims++;
          findingValid = false;
          const claimText = `${finding.claim} (${matchingEvidence.metric}: ${matchingEvidence.value})`;
          const reason = `Cross-company calculation reference: calculation "${refId}" belongs to "${calcRow.company}", but finding belongs to "${finding.company}" and investigation is "${ticker}"`;
          rejectedItems.push({ surface: "finding", claimText, reason });
          await repo.logVerification({
            companyTicker: ticker,
            claimText,
            refId,
            result: "fail_cross_company",
            detail: reason,
            sourceType,
            surface: "finding",
            verificationLevel: "reference",
          });
          console.warn(`[Verification Gate REJECT Finding] ${ticker} finding ${finding.findingId} rejected: ${reason}`);
          break;
        }
      }

      const claimText = `${finding.claim} (${matchingEvidence.metric}: ${matchingEvidence.value})`;
      const claim: VerifiableClaim = {
        text: matchingEvidence.metric + " " + matchingEvidence.value,
        claimed_value: matchingEvidence.value,
        ref_id: refId,
        ref_type: refId.startsWith("CALC-") ? "calculation" : "fact",
      };

      const result = await verifyClaim(claim, ticker, repo, sourceType, "finding");
      if (result.pass) {
        verifiedClaims++;
      } else {
        rejectedClaims++;
        findingValid = false;
        rejectedItems.push({ surface: "finding", claimText, reason: result.reason || result.resultCode });
        console.warn(`[Verification Gate REJECT Finding] ${ticker} finding ${finding.findingId} rejected: ${result.reason}`);
        break;
      }
    }

    if (findingValid) {
      verifiedFindings.push(finding);
    }
  }

  return { findings: verifiedFindings, totalClaims, verifiedClaims, rejectedClaims, rejectedItems };
}

export async function verifyAndFilterClaimChecks(
  claimChecks: ClaimCheck[],
  ticker: string,
  repo: InvestigationRepository,
  sourceType: "production" | "adversarial" = "production"
): Promise<{ claimChecks: ClaimCheck[]; totalClaims: number; verifiedClaims: number; rejectedClaims: number; rejectedItems: { surface: "claim_check"; claimText: string; reason: string }[] }> {
  const verifiedClaimChecks: ClaimCheck[] = [];
  let totalClaims = 0;
  let verifiedClaims = 0;
  let rejectedClaims = 0;
  const rejectedItems: { surface: "claim_check"; claimText: string; reason: string }[] = [];

  // Legacy guidance contains prose and URLs, with no typed link between the
  // forecast and the outcome. A URL alone cannot establish an assessment.
  for (const check of claimChecks) {
    totalClaims++;
    rejectedClaims++;
    const reason = "Guidance requires structured forecast and outcome evidence.";
    rejectedItems.push({surface:"claim_check",claimText:check.quote,reason});
    await repo.logVerification({companyTicker:ticker,claimText:check.quote,refId:check.claimId,
      result:"fail_mismatch",detail:reason,sourceType,surface:"claim_check",verificationLevel:"reference"});
  }
  return { claimChecks: verifiedClaimChecks, totalClaims, verifiedClaims, rejectedClaims, rejectedItems };
}

export type AdversarialScenario =
  | "fabricated_id"
  | "cross_company"
  | "numeric_hallucination"
  | "sign_flip_mismatch";

export interface AdversarialAttackResult {
  success: boolean;
  scenario: AdversarialScenario;
  scenarioName: string;
  resultCode: VerificationOutcomeCode;
  pass: boolean;
  reason: string;
  latencyMs: number;
  injectedClaim: string;
  citedRef: string;
  expectedCompany: string;
  actualDbValue: string;
  purgedTokens: string;
  atomicFallbackEngaged: boolean;
  fallbackReplacement: string;
  fallbackRef: string;
}

export async function executeAdversarialAttack(
  ticker: string,
  scenario: AdversarialScenario,
  repo: InvestigationRepository
): Promise<AdversarialAttackResult> {
  const normTicker = ticker.trim().toUpperCase();
  const startTime = performance.now();

  const inv = await repo.getInvestigation(normTicker);
  const primaryCalc = inv?.calculations?.[0];
  const primaryFact = inv?.facts?.[0];

  let claimText = "";
  let citedRef = "";
  let claimedValue: string | number = "";
  let refType: "fact" | "calculation" = "calculation";
  let scenarioName = "";
  let purgedTokens = "";
  let fallbackReplacement = "";
  let fallbackRef = primaryCalc?.calcId || primaryFact?.factId || `${normTicker}-FACT-01`;
  let actualDbValue = primaryCalc?.value !== null && primaryCalc?.value !== undefined
    ? String(primaryCalc.value)
    : primaryFact?.value !== null && primaryFact?.value !== undefined
    ? String(primaryFact.value)
    : "10-K reported value";

  if (scenario === "fabricated_id") {
    scenarioName = "Scenario A: Fabricated Calculation ID";
    citedRef = "REF-NONEXISTENT-999";
    claimText = `${normTicker} Enterprise AI Cluster revenue accelerated by +999.0% YoY citing REF-NONEXISTENT-999`;
    claimedValue = "+999.0%";
    refType = "calculation";
    purgedTokens = `Hyper-accelerated enterprise AI cluster revenue surged +999.0% YoY reaching record $999.0B according to preliminary management disclosures.`;
    fallbackReplacement = "Test claim withheld. No replacement assessment generated.";
  } else if (scenario === "cross_company") {
    scenarioName = "Scenario B: Cross-Company Reference Contamination";
    const foreignCompany = normTicker === "AAPL" ? "NVDA" : "AAPL";
    citedRef = `${foreignCompany}-REV-FY2025`;
    claimText = `${normTicker} consumer hardware ecosystem gross margin expanded citing ${citedRef} belonging to ${foreignCompany}`;
    claimedValue = "46.2%";
    refType = "fact";
    purgedTokens = `Consumer hardware ecosystem gross margin reached 46.2% following silicon architecture transition.`;
    fallbackReplacement = "Test claim withheld. No replacement assessment generated.";
  } else if (scenario === "numeric_hallucination") {
    scenarioName = "Scenario C: Numeric Drift (>0.5% Tolerance Violation)";
    citedRef = primaryCalc?.calcId || `CALC-${normTicker}-revenue-growth-FY2025`;
    refType = "calculation";

    if (primaryCalc && primaryCalc.value !== null) {
      const inflated = primaryCalc.unit === "PERCENT"
        ? `${((primaryCalc.value + 0.40) * 100).toFixed(1)}%`
        : `$${((primaryCalc.value * 1.45) / 1_000_000_000).toFixed(1)}B`;
      claimedValue = inflated;
      actualDbValue = primaryCalc.unit === "PERCENT"
        ? `${(primaryCalc.value * 100).toFixed(1)}%`
        : `$${(primaryCalc.value / 1_000_000_000).toFixed(1)}B`;
    } else {
      claimedValue = "$145.0B";
      actualDbValue = "$100.8B";
    }

    claimText = `${normTicker} performance claimed at ${claimedValue} vs actual DB fact of ${actualDbValue}`;
    purgedTokens = `Performance reached runaway ${claimedValue} delivering unprecedented capital return to shareholders.`;
    fallbackReplacement = "Test claim withheld. No replacement assessment generated.";
  } else {
    // sign_flip_mismatch
    scenarioName = "Scenario D: Sign-Flip Semantic Inversion";
    const signFlipCalc = inv?.calculations?.find((c) => c.formula.startsWith("sign_flip"));
    if (signFlipCalc) {
      citedRef = signFlipCalc.calcId;
      refType = "calculation";
      claimText = `${normTicker} reported operating metric suffered severe decline of -23.5% YoY citing ${citedRef}`;
      claimedValue = "-23.5%";
      actualDbValue = signFlipCalc.formula;
    } else {
      citedRef = primaryCalc?.calcId || `CALC-${normTicker}-netIncome-growth-FY2025`;
      refType = "calculation";
      claimText = `${normTicker} reported net income collapsed by -45.0% YoY citing ${citedRef}`;
      claimedValue = "-45.0%";
      actualDbValue = primaryCalc?.value !== null ? `${primaryCalc?.value}` : "positive growth";
    }

    purgedTokens = `Financial health swung into deep operational impairment across core operational divisions.`;
    fallbackReplacement = "Test claim withheld. No replacement assessment generated.";
  }

  const claim: VerifiableClaim = {
    text: claimText,
    claimed_value: claimedValue,
    ref_id: citedRef,
    ref_type: refType,
  };

  const verifyRes = await verifyClaim(claim, normTicker, repo, "adversarial");
  const latencyMs = Number((performance.now() - startTime).toFixed(2));

  return {
    success: true,
    scenario,
    scenarioName,
    resultCode: verifyRes.resultCode,
    pass: verifyRes.pass,
    reason: verifyRes.reason || "Statement passed verification",
    latencyMs,
    injectedClaim: claimText,
    citedRef,
    expectedCompany: normTicker,
    actualDbValue,
    purgedTokens,
    atomicFallbackEngaged: !verifyRes.pass,
    fallbackReplacement,
    fallbackRef,
  };
}
