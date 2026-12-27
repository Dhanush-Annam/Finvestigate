import { isProvider, loadEnvFile } from "../src/server/infrastructure/llm/provider.js";
import { readFile } from "node:fs/promises";
import { readVersion } from "../src/server/application/evidence-store.js";
import { getRepository } from "../src/server/infrastructure/db/repository.js";
import { generateVerifiedBrief } from "../src/server/infrastructure/llm/orchestrator.js";
import { checkModelOutput } from "../src/server/domain/assertions.js";

loadEnvFile();
const [ticker, runId, source, provider] = process.argv.slice(2);
if (!ticker || !runId || !source || (provider !== undefined && !isProvider(provider))) {
  console.error("Usage: npm run check:brief -- TICKER RUN_ID <response.json|--model> [gemini|groq|openrouter|openai|compatible|ollama]");
  process.exitCode = 2;
} else {
  const db = await getRepository();
  try {
    const report = await readVersion(ticker,runId);
    const result = source === "--model"
      ? await generateVerifiedBrief(report,provider)
      : checkModelOutput(report, JSON.parse(await readFile(source,"utf8")));
    console.log(JSON.stringify(result,null,2));
    if (!result.pass) process.exitCode = 1;
  } catch {
    console.error("Could not load the specified saved report or JSON response.");
    process.exitCode = 2;
  } finally {
    await db.close();
  }
}
