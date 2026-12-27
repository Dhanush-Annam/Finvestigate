import {financialSector} from "../../../shared/financial.js";
import type {Investigation} from "../../types/index.js";
import type {EvidenceLine} from "../../domain/analysis.js";
import { z } from "zod";
import { analysisEvidence } from "../../domain/analysis.js";
import { routedJSON, recordVerification, freeOnly } from "./provider.js";
const topic = z.object({
    text: z.string().trim().min(18).max(550),
    sources: z.array(z.number().int().positive()).min(1).max(8)
}).strict();
const schema = z.object({ assessment: topic, concern: topic, counterpoint: topic, question: topic }).strict();
export function validSection(lines:EvidenceLine[], value:unknown) {
    const parsed = topic.safeParse(value);
    if (!parsed.success)
        return false;
    const { text, sources } = parsed.data;
    const basis = sources.map(i => lines[i - 1]?.summary ?? "").join(" ");
    const subjects = [
        /assets?/i, /liabilit(?:y|ies)/i, /margin/i, /cash/i, /revenue|sales/i
    ];
    if (subjects.some(pattern => pattern.test(text) && !pattern.test(basis)))
        return false;
    if (/receivables?|collections?/i.test(text) && !/receivables/i.test(basis))
        return false;
    // Reject direct trend reversals even if the reviewer approved them.
    const trends=/\b(revenue|sales|net income|earnings|net margin|operating cash flow|cash conversion|receivables(?: as a share of (?:annual )?revenue)?) (?:has )?(rose|grew|increased|improved|fell|declined|decreased|contracted|was unchanged)\b/gi;
    for(const [,subject,verb] of text.matchAll(trends)){
        const metric=subject.toLowerCase().replace(/^sales$/,"revenue").replace(/^earnings$/,"net income")
            .replace("share of revenue","share of annual revenue");
        const direction=/^(rose|grew|increased|improved)$/i.test(verb)?"increased":
            /unchanged/i.test(verb)?"was unchanged":"decreased";
        const cited=basis.toLowerCase().replace(/as a share of annual revenue/g,"as a share of annual sales");
        if(!cited.includes(metric.replace("share of annual revenue","share of annual sales")+" "+direction)) return false;
    }
    // Growth rates alone do not establish the change in the absolute gap.
    if (/\b(gaps?|spread|divergence|diverging|shortfall|disconnect)\b/i.test(text))
        return false;
    if (/\b(debt|debtors?|borrowings?|leverage|solvency|equity|interest coverage|defaults?|insolven\w*)\b/i.test(text))
        return false;
    if (/\b(strain|deplet\w*|distress|cash burn|cash balance[s]?|running out|cash shortage|cash position|cash erosion)\b/i.test(text))
        return false;
    if (/\b(above|below|more than|less than|relative to|compared with)\s*(?:[,.;:!?]|$|\b(?:while|and|so|but)\b)/i.test(text))
        return false;
    if (/write[- ]?offs?|bad debt|impairment|default risk|accelerat|forecast|deterioration in credit/i.test(text))
        return false;
    if (/margin|per (?:unit|sales|dollar|rupee)/i.test(text) &&
        ((/net margin decreased/.test(basis) && /improv|expand|higher|better|stronger|more (?:earnings|profit)/i.test(text)) ||
            (/net margin increased/.test(basis) && /worsen|contract|lower|weaker|less (?:earnings|profit)/i.test(text))))
        return false;
    // Cash conversion is a ratio. Only cash amounts can exceed earnings.
    if (/cash conversion(?:(?!cash flow)[^.!?;])*(?:above|below|exceed\w*|higher than|lower than) (?:current )?(?:net income|earnings)/i.test(text))
        return false;
    if (/Cash conversion decreased/i.test(basis) && /cash conversion (?:rose|improved|increased)/i.test(text))
        return false;
    if (/Cash conversion increased/i.test(basis) && /cash conversion (?:fell|weakened|decreased)/i.test(text))
        return false;
    if (/flow is ABOVE/.test(basis) && /below (?:current )?(?:earnings|net income)|fell short of (?:earnings|net income)/i.test(text))
        return false;
    if (/flow is BELOW/.test(basis) && /above (?:current )?(?:earnings|net income)|exceed\w* (?:earnings|net income)/i.test(text))
        return false;
    return new Set(sources).size === sources.length && sources.every(i => !!lines[i - 1]) &&
        !/https?:|[$₹%]|\d|\b(buy|sell|fraud|manipulation|guaranteed|proves|demand|cash reserves?|fund(?:s|ed|ing)?|financed|driven by|due to|caused by|attributable to|because of|resulted from|widen\w*|narrow\w*|liquidity)\b/i.test(text);
}
// Attach citations on the server. The model sees a specific evidence set for each task.
const prose = z.object({ concern: z.string().trim().min(18).max(550), question: z.string().trim().min(18).max(550) });
const instruction = [
    'Analyse the consolidated annual evidence. Return JSON only {"concern":"...","question":"..."} with one sentence per field.',
    "Use the exact subject and direction from each evidence statement. Do not quote signal titles.",
    "Prioritize one triggered signal if present. Otherwise identify a change worth monitoring. Weigh it against a second observation and explain what needs investigation.",
    "Use this form for concern: [observed trend] while [related trend or current level], so [specific item] warrants scrutiny.",
    "Use the same metric names as the evidence. Separate growth rates from levels. Compare cash conversion only with its prior ratio.",
    "Ask one concrete question about a disclosure, timing or reconciliation that could clarify the same issue. End it with a question mark.",
    "Do not infer causes, forecasts, debt, cash balances, strain, liquidity, misconduct or changes in absolute gaps. Use no figures, dates, percentages or advice."
].join(" ");
const neutralInstruction = [
    'Return JSON only {"observation":"...","question":"..."}. No screening threshold was triggered.',
    "Select two related but distinct trends from the supplied list. Copy both verbatim into observation, joined only by the word while.",
    "Prefer contrasting trends. Do not add commentary, causes or predictions.",
    "Ask a relevant question about a breakdown of one of those metrics. Each field must be a single sentence. No figures or dates."
].join(" ");
const neutral = z.object({ observation: z.string().trim().min(18).max(550), question: z.string().trim().min(18).max(550) })
    .transform(({ observation, question }) => ({ concern: observation, question }));
export async function freeHighlights(report:Investigation) {
    if (!freeOnly())
        throw Error("Local company analysis requires free-only routing");
    const result = await analyse(report);
    recordVerification(result.pass);
    return result;
}
async function analyse(report:Investigation) {
    const lines = analysisEvidence(report);
    const ids = lines.map((_, i) => i + 1);
    const changes = ids.filter(i => !lines[i - 1].flag);
    const flags = ids.filter(i => lines[i - 1].flag);
    if (changes.length < 2)
        return { pass: false as const, code: "unavailable" };
    const byTitle = (name:string) => changes.find(i => lines[i - 1].title === name);
    const margin = byTitle("Sales and profitability"), cash = byTitle("Cash backing for earnings");
    const sources = [...flags, ...changes];
    const context = sources.map(i => ({ topic: lines[i - 1].title, signal: lines[i - 1].flag, evidence: lines[i - 1].summary, comparison: lines[i - 1].text }));
    // Keep numeric comparisons for the reviewer. Write from directional evidence.
    const observations=context.map(({topic,signal,evidence})=>({topic,signal,
        evidence:evidence.replace(/ by more than [\d.]+ percentage points/g,"")
            .replace(/ in FY\d+/g,"").replace(/ \([\d.]+%\)/g,"")
            .replace(/consumed [\d.]+% of operating cash flow/g,"exceeded the capital spending threshold relative to operating cash flow")}));
    // For neutral reports the model selects a comparison and asks a
    // follow-up. Both clauses must be present in verified annual evidence.
    const sector=financialSector(report.facts);
    const choices=sector ? lines.map(l=>l.summary.toLowerCase()) : [...new Set(changes.flatMap(i=>Array.from(lines[i-1].summary.matchAll(
        /\b(revenue|net income|net margin|operating cash flow|cash conversion|receivables(?: as a share of annual revenue)?|liabilities as a share of assets|cash remaining after asset spending) (increased|decreased|was unchanged)\b/gi
    ),m=>m[0].toLowerCase())))];
    const shape = flags.length ? prose : neutral.refine(({concern})=>{
        const parts=concern.toLowerCase().replace(/\.$/,"").split(/,?\s+while\s+/);
        return parts.length===2 && parts[0]!==parts[1] && parts.every(part=>choices.includes(part));
    });
    const result = await routedJSON("analysis", flags.length ? instruction : neutralInstruction, JSON.stringify({ company: report.company, triggeredSignals: flags.length, context:flags.length ? observations : choices }), 35000, undefined, undefined, value => shape.safeParse(value).success);
    const draft = shape.safeParse(result.data);
    const base = { runId: report.runId, lines, stats: result.stats };
    if (!draft.success)
        return { ...base, pass: false as const, code: result.error ?? "unverified" };
    draft.data.concern = draft.data.concern[0].toUpperCase()+draft.data.concern.slice(1);
    draft.data.concern = draft.data.concern.replace(/\breceivables warrants scrutiny/gi, "receivables warrant scrutiny");
    const collection = byTitle("Collection pressure");
    if (collection && /Receivables as a share of annual revenue increased/.test(lines[collection - 1].summary)) {
        draft.data.concern = draft.data.concern.replace(/receivables share of revenue is above(?=\s*[,.;]|$)/gi, "year-end receivables represented a larger share of revenue");
    }
    // A comparison of current levels cannot establish a crossover.
    if (cash && /flow is ABOVE/.test(lines[cash - 1].summary)) {
        draft.data.concern = draft.data.concern.replace(/\b(cash flow) (?:rose|moved|climbed) above (earnings|net income)\b/gi, "$1 is above $2");
    }
    if (context.some(row => /cash flow growth trailed net income growth/i.test(row.evidence))) {
        draft.data.concern = draft.data.concern.replace(/earnings[-‑– ]cash divergence/gi, "different growth rates of earnings and operating cash flow");
        draft.data.concern = draft.data.concern.replace(/\b((?:operating )?cash flow) (lagged|trailed) (earnings|net income)\b(?! growth)/gi, "$1 growth $2 $3 growth");
        draft.data.concern = draft.data.concern.replace(/\b(cash flow growth (?:lagged|trailed) (?:earnings|net income))\b(?! growth)/gi, "$1 growth");
    }
    // Discard trailing predictions and qualifications before independent review.
    draft.data.concern = draft.data.concern.replace(/\bwarrants scrutiny[,;]?\s+(as|because|since|given|despite)\b.*$/i, "warrants scrutiny.");
    const verdictSchema = flags.length ? z.object({ concern: z.boolean(), question: z.boolean() }).strict() :
        z.object({ observation: z.boolean(), question: z.boolean() }).strict()
            .transform(({ observation, question }) => ({ concern: observation, question }));
    const statements = flags.length ? draft.data : { observation: draft.data.concern, question: draft.data.question };
    const review = await routedJSON("review", flags.length ? 'For each statement decide whether its evidence supports it. Reject reversed trends, speculation, invented causes and any unsupported clause. Compare each clause with the supplied evidence. A relevant follow-up question is valid. Reply with JSON booleans only: {"concern":true,"question":true}.' :
        'Check each observation against the supplied evidence, including growth directions. Reject speculation and unsupported claims. Is the follow-up question relevant? Return JSON booleans only {"observation":true,"question":true}.', JSON.stringify({ context, statements }), 25000, undefined, result.stats, value => verdictSchema.safeParse(value).success);
    const verdict = verdictSchema.safeParse(review.data);
    if (!verdict.success)
        return { ...base, pass: false as const, code: review.error ?? "unverified", reviewStats: review.stats };
    const analysis:Partial<z.infer<typeof schema>> = {};
    // Keep the direction of margin and cash comparisons under arithmetic control.
    if (margin)
        analysis.assessment = { text: lines[margin - 1].summary, sources: [margin] };
    if (cash)
        analysis.counterpoint = { text: lines[cash - 1].summary, sources: [cash] };
    if(sector){
        // Exact evidence lines determine citations, even for related terms
        // such as net interest income and noninterest income.
        const {concern,question}=draft.data;
        const selected=concern.toLowerCase().replace(/\.$/,"").split(/,?\s+while\s+/).map(part=>choices.indexOf(part)+1);
        if(verdict.data.concern && validSection(lines,{text:concern,sources:selected})){
            analysis.concern={text:concern.replace(/\.?$/,"."),sources:selected};
            if(verdict.data.question && question.endsWith("?") && validSection(lines,{text:question,sources:selected}))
                analysis.question={text:question,sources:selected};
        }
        return analysis.concern ? {...base,pass:true as const,analysis,reviewStats:review.stats}
          : {...base,pass:false as const,code:"unverified",reviewStats:review.stats};
    }
    const themes = [
        /receivables?|collections?|payment terms|billing/i, /cash|conversion/i, /earnings|net income|profit/i,
        /liabilities|assets/i, /revenue|sales/i, /spending|capital expenditures?|capex|asset purchases/i, /margin/i
    ];
    for (const key of ["concern", "question"] as const) {
        const text = draft.data[key];
        if (key === "concern" && /\b(could|future|will|likely|predicts?|may|might)\b/i.test(text))
            continue;
        if (!verdict.data[key] || (key === "question") !== text.endsWith("?"))
            continue;
        const topics = themes.filter(pattern => pattern.test(text));
        if (key === "question" && (!topics.some(t => t.test(draft.data.concern)) ||
            /what is (?:the )?(?:disclosed |current )?(?:cash conversion|ratio of)/i.test(text)))
            continue;
        // Cite the most specific matching lines first, avoiding unrelated
        // calculations that merely share a broad term like revenue or cash.
        const matches = sources.map(i => ({ i, topics: topics.filter(t => t.test(lines[i - 1].summary)) }))
            .sort((a, b) => Number(!!lines[b.i - 1].flag) - Number(!!lines[a.i - 1].flag) || b.topics.length - a.topics.length);
        const covered = new Set();
        const relevant:number[] = [];
        for (const match of matches) {
            if (!match.topics.some(t => !covered.has(t)))
                continue;
            relevant.push(match.i);
            match.topics.forEach(t => covered.add(t));
        }
        // Include the actual levels as well as a signal about growth rates.
        if (key === "concern") {
            for (const id of [margin, cash, byTitle("Collection pressure"), byTitle("Cash after investment")]) {
                if (id && relevant.length < 8 && !relevant.includes(id) &&
                    ((matches.find(m => m.i === id)?.topics.length ?? 0) >= 2 ||
                     (id===margin && /margin|net income|earnings|revenue/i.test(text)) ||
                     (id===cash && /operating cash flow|cash conversion/i.test(text)) ||
                     (id===collection && /receivables/i.test(text)) ||
                     (id===byTitle("Cash after investment") && /spending/i.test(text))))
                    relevant.push(id);
            }
        }
        if (key === "concern" && flags.length && !relevant.some(id => flags.includes(id)))
            continue;
        if (relevant.length && validSection(lines, { text, sources: relevant }))
            analysis[key] = { text: key === "concern" && !/[.!]$/.test(text) ? text + "." : text, sources: relevant };
    }
    if (!analysis.concern)
        return { ...base, pass: false as const, code: "unverified", reviewStats: review.stats,
            reason: verdict.data.concern ? "citation_or_language" : "review_rejected" };
    return { ...base, pass: true as const, analysis, reviewStats: review.stats };
}
