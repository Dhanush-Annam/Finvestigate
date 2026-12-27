import { fixtures, runProvider } from "./provider-evaluation.js";
import { providerInfo, providers } from "../src/server/infrastructure/llm/provider.js";

const args = process.argv.slice(2).filter(a => a !== "--baseline");
const revision = process.argv.includes("--baseline") ? "v1" : "v2";
if (args.some(arg => arg !== "--live" && !providers.some(p => p === arg))) {
  throw Error("Use --live and optional provider names: gemini groq openrouter openai compatible ollama");
}
const live = args.includes("--live");
const selected = providers.filter(p => args.includes(p) || args.every(a => a === "--live"));
const cases = await fixtures(revision);
const results = [];
for (const provider of selected) {
  const info = providerInfo(provider);
  if (!live || !info.eligible) {
    results.push({...info,skipped:live ? "unavailable_or_blocked" : "dry_run"});
    if (live) process.exitCode = 2;
    continue;
  }
  const result = await runProvider(provider,cases);
  results.push(result);
  if (result.summary.errors) process.exitCode = 1;
}
console.log(JSON.stringify({
  revision,mode:live ? "live" : "dry_run", evaluatedAt:new Date().toISOString(),
  dataset:cases.map(f => ({company:f.report.company,fingerprint:f.fingerprint,questions:f.expected.length})),
  results,
},null,2));
