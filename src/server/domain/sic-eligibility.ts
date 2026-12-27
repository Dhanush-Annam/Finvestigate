import type { Fact } from "../../shared/types/index.js";
import type { Sector } from "./forensic-models.js";
import { EXCLUDED_SEC_GROUPS, REVIEWED_SECTOR_MAP } from "./reviewed-overrides.js";

export interface SectorClassification {
  sector: Sector;
  basis: "reviewed_override" | "financial_taxonomy" | "sec_sic_conservative" | "withheld";
  sic?: string;
  sicDescription?: string;
  source: string;
  sourceUrl?: string;
  asOf?: string;
  rationale: string;
}

interface SicRange {
  min: number;
  max: number;
  label: string;
}

/**
 * Conservative, documented US GAAP nonfinancial SIC ranges eligible for
 * accrual / earnings-quality screening (Cash-flow accrual ratio, Beneish M-score,
 * Piotroski F-score ONLY when all required XBRL lines exist — zero imputation).
 *
 * Intentionally NOT eligible here:
 * - Altman Z-score: strictly restricted to manually reviewed "listed-manufacturer" issuers.
 * - 6000-6999: Financials, banks, insurers, REITs, investment/holding companies.
 * - 0100-1799: Agriculture, mining, oil & gas, construction (depletion / percentage-of-completion).
 * - 4000-4999: Utilities, rate-regulated energy/telecom, transportation.
 * - 7000-7369 & 7375-8999: Diverse services, media, healthcare, staffing (ambiguous operating model).
 * - 9000-9999: Public administration & nonclassifiable / blank-check establishments.
 * - Foreign IFRS (ifrs-full) filings and diversified excluded conglomerates.
 */
export const CONSERVATIVE_NONFINANCIAL_SIC_RANGES: readonly SicRange[] = [
  { min: 2000, max: 3999, label: "Manufacturing (US GAAP nonfinancial screening only; not Altman manufacturer)" },
  { min: 5000, max: 5999, label: "Wholesale & retail trade" },
  { min: 7370, max: 7374, label: "Computer programming, prepackaged software & data processing" },
];

export interface SicMetadata {
  sic: string;
  sicDescription?: string;
  sourceUrl: string;
  asOf?: string;
}

/**
 * Determines screening sector eligibility conservatively with full provenance.
 * Never blanket-whitelists unknown issuers, foreign IFRS filers, financials/REITs,
 * conglomerates, or missing/ambiguous SIC codes. Never grants Altman Z-score
 * manufacturer eligibility from SIC alone.
 */
export function resolveSectorClassification(params: {
  cik: string;
  facts: Fact[];
  financialDetected: boolean;
  sicMeta?: SicMetadata;
}): SectorClassification {
  const { cik, facts, financialDetected, sicMeta } = params;
  const padded = /^\d{1,10}$/.test(cik) ? cik.padStart(10, "0") : cik;

  // 1. Financial / banking / insurance taxonomy always takes precedence.
  if (financialDetected) {
    return {
      sector: "financial",
      basis: "financial_taxonomy",
      sic: sicMeta?.sic,
      sicDescription: sicMeta?.sicDescription,
      source: sicMeta ? "SEC submissions SIC & filing taxonomy" : "Filing taxonomy",
      sourceUrl: sicMeta?.sourceUrl,
      asOf: sicMeta?.asOf,
      rationale: "Bank or insurance issuer: industrial screening models are excluded.",
    };
  }

  // 2. Explicitly excluded diversified conglomerates (e.g., Berkshire Hathaway).
  const excluded = EXCLUDED_SEC_GROUPS.get(padded);
  if (excluded) {
    return {
      sector: "unknown",
      basis: "withheld",
      sic: sicMeta?.sic,
      sicDescription: sicMeta?.sicDescription,
      source: "Excluded issuer registry",
      sourceUrl: sicMeta?.sourceUrl,
      asOf: sicMeta?.asOf,
      rationale: excluded.rationale,
    };
  }

  // 3. Manually reviewed sector map (highest priority; sole path to Altman listed-manufacturer).
  const reviewed = REVIEWED_SECTOR_MAP.get(padded);
  if (reviewed) {
    return {
      sector: reviewed,
      basis: "reviewed_override",
      sic: sicMeta?.sic,
      sicDescription: sicMeta?.sicDescription,
      source: "Reviewed issuer classification",
      sourceUrl: sicMeta?.sourceUrl,
      asOf: sicMeta?.asOf,
      rationale:
        reviewed === "listed-manufacturer"
          ? "Manually reviewed listed manufacturer eligible for all applicable screens including Altman Z-score."
          : "Manually reviewed nonfinancial filer; Altman Z-score remains withheld.",
    };
  }

  // 4. Require US GAAP taxonomy for conservative SIC-based eligibility (exclude IFRS / foreign 20-F).
  const taxonomies = new Set(facts.map((f) => f.provenance?.taxonomy).filter(Boolean));
  const isUsGaapOnly = taxonomies.size > 0 && [...taxonomies].every((t) => t === "us-gaap" || t === "market");
  if (!isUsGaapOnly) {
    return {
      sector: "unknown",
      basis: "withheld",
      sic: sicMeta?.sic,
      sicDescription: sicMeta?.sicDescription,
      source: "Filing taxonomy check",
      sourceUrl: sicMeta?.sourceUrl,
      asOf: sicMeta?.asOf,
      rationale: "Non-US-GAAP (e.g., IFRS/Ind AS) unreviewed issuer: screening models require manual sector review.",
    };
  }

  // 5. Require valid 4-digit SEC SIC code from submissions metadata.
  const sic = sicMeta?.sic?.trim();
  if (!sic || !/^\d{4}$/.test(sic)) {
    return {
      sector: "unknown",
      basis: "withheld",
      source: "SEC submissions SIC",
      rationale: "Sector unconfirmed: no valid 4-digit SEC SIC classification recorded.",
    };
  }

  const num = Number(sic);
  if (num >= 6000 && num <= 6999) {
    return {
      sector: "financial",
      basis: "sec_sic_conservative",
      sic,
      sicDescription: sicMeta?.sicDescription,
      source: "SEC EDGAR submissions SIC",
      sourceUrl: sicMeta?.sourceUrl,
      asOf: sicMeta?.asOf,
      rationale: `SEC SIC ${sic} is financial, insurance, real estate, REIT, or holding company; industrial screens are excluded.`,
    };
  }

  const matched = CONSERVATIVE_NONFINANCIAL_SIC_RANGES.find((r) => num >= r.min && num <= r.max);
  if (matched) {
    return {
      sector: "nonfinancial",
      basis: "sec_sic_conservative",
      sic,
      sicDescription: sicMeta?.sicDescription,
      source: "SEC EDGAR submissions SIC",
      sourceUrl: sicMeta?.sourceUrl,
      asOf: sicMeta?.asOf,
      rationale: `Primary SEC SIC ${sic}${sicMeta?.sicDescription ? ` (${sicMeta.sicDescription})` : ""} falls in conservative US GAAP nonfinancial range (${matched.min}–${matched.max}: ${matched.label}). Primary SIC does not capture secondary segments; Altman Z-score remains withheld pending manual manufacturer review, and missing XBRL inputs are never imputed.`,
    };
  }

  return {
    sector: "unknown",
    basis: "withheld",
    sic,
    sicDescription: sicMeta?.sicDescription,
    source: "SEC EDGAR submissions SIC",
    sourceUrl: sicMeta?.sourceUrl,
    asOf: sicMeta?.asOf,
    rationale: `Primary SEC SIC ${sic}${sicMeta?.sicDescription ? ` (${sicMeta.sicDescription})` : ""} is outside the conservative nonfinancial screening whitelist (e.g., utilities, extractive, diverse services, or nonclassifiable); screening withheld pending review.`,
  };
}
