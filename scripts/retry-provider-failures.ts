import { readFile } from "node:fs/promises";
import { fixtures, runProvider } from "./provider-evaluation.js";
import { providers, requestJSON } from "../src/server/infrastructure/llm/provider.js";

// A separate diagnostic run. Never replace the original measured outcomes.
const original = JSON.parse(await readFile("evaluation/provider-v2.json","utf8"));
const cases = await fixtures();
const live = process.argv.includes("--live");
const timeoutMs = 60000;
const results = [];
for (const provider of providers) {
  const result = original.results.find((r:{provider:string}) => r.provider === provider);
  if(!result) continue;
  const failed = cases.filter(f => result.rows.some((row:{
    fingerprint:string; error?:string; stats:{status?:number};
  }) => row.fingerprint === f.fingerprint && (row.error === "timeout" ||
    (row.error === "http" && (row.stats.status ?? 0) >= 500))));
  if (!failed.length) continue;
  if (!live) {
    results.push({provider,companies:failed.map(f => f.report.company)});
    continue;
  }
  results.push(await runProvider(provider,failed,(p,system,input) => requestJSON(p,system,input,timeoutMs)));
}
console.log(JSON.stringify({revision:"v2",mode:live ? "retry" : "dry_run",timeoutMs,
  evaluatedAt:new Date().toISOString(),results},null,2));
