import type { Fact } from "../shared/types/index.js";

export function annualSeries(facts: Fact[], metric: string) {
  const rows = facts
    .filter(
      (f): f is Fact & { value: number } =>
        f.metric === metric &&
        f.period.kind === "annual" &&
        f.availability === "reported" &&
        f.value !== null &&
        Number.isFinite(f.value) &&
        (f.unit === "INR" || f.unit === "USD"),
    )
    .sort((a, b) => b.period.endDate.localeCompare(a.period.endDate));
  return rows
    .filter(
      (f, i) =>
        f.unit === rows[0].unit &&
        rows.findIndex((r) => r.period.endDate === f.period.endDate && r.unit === f.unit) === i,
    )
    .slice(0, 5);
}
