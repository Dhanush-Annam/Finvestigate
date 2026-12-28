import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { Workspace } from "../../src/client/components/Workspace.js";
import { atAGlance, groupInsights } from "../../src/client/glance.js";
import type { InvestigationData } from "../../src/client/types/index.js";
import { buildCoreCalculations } from "../../src/server/domain/calculations.js";
import type { Fact, Period } from "../../src/shared/types/index.js";

function report(facts: Fact[], source: "example" | "sec" | "nse" = "example"): InvestigationData {
  const [current, prior] = facts.map(f => f.period)
    .sort((a,b) => b.endDate.localeCompare(a.endDate))
    .filter((p,i,rows) => rows.findIndex(r => r.endDate === p.endDate) === i);
  const {company, unit} = facts[0];
  return {
    company, displayName: company, cik: "test", facts, findings: [], claimChecks: [],
    version: {source, currency: unit, periodEnd: current.endDate, sourceAsOf: null,
      runId: "saved", savedAt: "", sourceVersion: "", formulaVersion: "", standard: ""},
    calculations: buildCoreCalculations(company, facts, current, prior),
  };
}
const curated = (ticker: string) => report(JSON.parse(readFileSync("data/curated/" + ticker + ".json", "utf8")).facts);
const current: Period = {label:"FY2026", kind:"annual", endDate:"2026-03-31"};
const prior: Period = {label:"FY2025", kind:"annual", endDate:"2025-03-31"};
function fact(metric: string, value: number, period = current): Fact {
  return {company:"DEMO", metric, value, period, source:"Test", sourceUrl:"https://example.org",
    availability:"reported", type:"FACT", factId:metric + period.label, unit:"USD"};
}
const sample = (cash = 137, profit = 100) => report([
  fact("operatingCashFlow",cash), fact("netIncome",profit), fact("netIncome",90,prior),
], "sec");
const overview = (data: InvestigationData) =>
  renderToStaticMarkup(<Workspace data={data} tab="overview" navigate={() => {}} />);

it("uses the actual Apple snapshot, retains rounding direction and links both trends", () => {
  const data = curated("aapl");
  const {heading, items} = atAGlance(data);
  expect(heading).toBe("FY2025 · Curated snapshot");
  expect(items[0].text).toContain("just under $1");
  expect(items[1].text).toContain("Profit rose");
  expect(items[1].links.map(c => c.metric)).toEqual(["netIncome_growth_yoy","operatingCashFlow_growth_yoy"]);
  const html = overview(data);
  expect(html.indexOf("At a glance")).toBeLessThan(html.indexOf("kpi-strip"));
  expect(html).toContain("Explain CapEx");
  expect(html).toContain("Explain Accounts receivable");
  expect(atAGlance(curated("msft")).heading).toContain("Includes estimates");
});

it("formats the same synthetic 1.37 ratio in the filing currency", () => {
  expect(atAGlance(sample()).items[0].text).toContain("$1.37 in cash for every $1");
  const nse = report(sample().facts.map(f => ({...f, company:"DEMO.NS", unit:"INR"})), "nse");
  expect(atAGlance(nse).items[0].text).toContain("₹1.37 in cash for every ₹1");
  expect(overview(nse)).toContain("FY2026");
});

it("withholds mismatched, stale, unavailable or untraceable comparisons", () => {
  for (const mutate of [
    (d: InvestigationData) => { d.facts[0].availability = "unavailable"; },
    (d: InvestigationData) => { d.facts[0].company = "OTHER"; },
    (d: InvestigationData) => { d.facts[0].runId = "old"; },
    (d: InvestigationData) => { d.version!.periodEnd = "2027-03-31"; },
    (d: InvestigationData) => { d.facts[0].unit = "INR"; },
    (d: InvestigationData) => { d.calculations = []; },
    (d: InvestigationData) => { d.facts[0].value = 500; },
    (d: InvestigationData) => { d.facts = []; },
  ]) {
    const d = sample();
    mutate(d);
    expect(atAGlance(d).items[0].label).toBe("Limit");
    expect(overview(d)).not.toContain("$1.37");
  }
});

it("groups overview insights into explicit strength and closer-look sections with honest limits", () => {
  const data = curated("aapl");
  const groups = groupInsights(atAGlance(data).items);
  expect(groups.map((group) => group.heading)).toContain("What looks strong");
  expect(groups.map((group) => group.heading)).toContain("What needs a closer look");
  expect(groups.every((group) => group.items.length > 0)).toBe(true);
  expect(groupInsights([{ label: "Limit", text: "No comparison.", links: [] }]).map((g) => g.heading))
    .toEqual(["Evidence limit"]);

  const html = overview(data);
  expect(html).toContain("What looks strong");
  expect(html).toContain("What needs a closer look");
  expect(html).toContain("Rule-based comparison is ready by default; AI debate is optional.");
  expect(html).toContain("Open Bull vs. Bear comparison");

  const empty = sample();
  empty.facts = [];
  empty.calculations = [];
  const emptyHtml = overview(empty);
  expect(emptyHtml).toContain("Evidence limit");
  expect(emptyHtml).not.toContain("What looks strong");
  expect(emptyHtml).not.toContain("What needs a closer look");
  expect(emptyHtml).toContain("does not make a strength or concern call");
});

it("describes losses, break-even, outflows and bank limits without advice", () => {
  const bank = report([fact("netInterestIncome",90),fact("netInterestIncome",80,prior)]);
  expect(atAGlance(bank).items[0].text).toContain("Net interest income rose");
  expect(overview(bank)).not.toContain("Cash conversion ratio");
  for (const [d, expected] of [[bank,"absorb losses"], [sample(0),"no net cash"],
    [sample(-5),"used cash"],[sample(10,0),"broke even"],[sample(10,-3),"loss"]] as const) {
    const copy = atAGlance(d).items.map(i => i.text).join(" ");
    expect(copy).toContain(expected);
    expect(copy).not.toMatch(/\b(buy|sell|hold|guaranteed|safe|NaN|Infinity)\b|for every/i);
  }
});
