import type { Fact, Calculation } from "./types/index.js";
import type { Assertion } from "./assertions.js";

export function pointFor(row: Fact | Calculation): Assertion["current"] {
  if (row.value === null) throw Error("A numeric assertion requires a value.");
  const refId = row.type === "FACT" ? row.factId : row.calcId;
  return { refId, type: row.type, metric: row.metric, period: row.period, unit: row.unit, value: row.value };
}
