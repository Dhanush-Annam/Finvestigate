import { z } from "zod";
import { FactSchema, PeriodSchema, type Fact, type Calculation } from "./types/index.js";

const id = z.string().trim().min(1).max(256);
const point = z.object({
  refId: id, type: z.enum(["FACT","CALCULATION"]), metric: id,
  period: PeriodSchema.strict(), unit: FactSchema.shape.unit, value: z.number().finite(),
}).strict();

export const AssertionSchema = z.object({
  company: id, runId: id, current: point,
  comparison: z.object({
    prior: point, direction: z.enum(["increased","decreased","unchanged"]),
  }).strict().optional(),
}).strict();

export type Assertion = z.infer<typeof AssertionSchema>;
export type CheckResult =
  | { pass: true; statement: string; references: string[] }
  | { pass: false; code: string; reason: string };

export function pointFor(row: Fact | Calculation): Assertion["current"] {
  if (row.value === null) throw Error("A numeric assertion requires a value.");
  const refId = row.type === "FACT" ? row.factId : row.calcId;
  return { refId, type: row.type, metric: row.metric, period: row.period, unit: row.unit, value: row.value };
}
