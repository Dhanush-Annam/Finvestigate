import { readFileSync, existsSync } from "fs";
import { resolve } from "path";

let envLoaded = false;

export function loadEnvFile(): void {
  if (envLoaded) return;
  envLoaded = true;
  try {
    const envPath = resolve(process.cwd(), ".env");
    if (existsSync(envPath)) {
      const content = readFileSync(envPath, "utf8");
      for (const line of content.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        const eqIdx = trimmed.indexOf("=");
        if (eqIdx > 0) {
          const key = trimmed.slice(0, eqIdx).trim();
          let val = trimmed.slice(eqIdx + 1).trim();
          if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
            val = val.slice(1, -1);
          }
          if (process.env[key] === undefined) {
            process.env[key] = val;
          }
        }
      }
    }
  } catch {
    // Ignore error loading .env
  }
}

export const providers = ["gemini","groq","openrouter"] as const;
export type Provider = typeof providers[number] | "openai";
const defaults = {
  gemini:["https://generativelanguage.googleapis.com/v1beta/openai","gemini-3.5-flash-lite"],
  groq:["https://api.groq.com/openai/v1","openai/gpt-oss-20b"],
  openrouter:["https://openrouter.ai/api/v1","openrouter/free"],
  openai:["https://api.openai.com/v1","gpt-4o-mini"],
} as const;

export function isProvider(value:string): value is Provider {
  return Object.hasOwn(defaults,value);
}

function keyFor(provider: Provider) {
  loadEnvFile();
  return process.env[provider.toUpperCase()+"_API_KEY"]?.trim() ||
    (provider === "gemini" ? process.env.GOOGLE_GENAI_API_KEY?.trim() : undefined) ||
    (provider === "openai" ? process.env.LLM_API_KEY?.trim() : undefined);
}

export function selectedProvider(): Provider | undefined {
  loadEnvFile();
  const specified = process.env.LLM_PROVIDER?.trim();
  if (specified) return isProvider(specified) ? specified : undefined;
  return (["openai",...providers] as Provider[]).find(p => keyFor(p));
}

export function providerInfo(provider: Provider) {
  const configured = Boolean(keyFor(provider));
  const model = process.env[provider.toUpperCase()+"_MODEL"]?.trim() ||
    (provider === "openai" && process.env.LLM_MODEL?.trim()) || defaults[provider][1];
  return {provider,model,configured};
}

export interface LLMCallStats {
  latencyMs: number;
  promptTokens?: number;
  candidatesTokens?: number;
  totalTokens?: number;
  provider?: Provider;
  requestedModel?: string;
  actualModel?: string;
  status?: number;
}

export interface LLMCallResult<T> {
  data: T | null;
  stats: LLMCallStats;
  error?: "disabled" | "timeout" | "auth" | "quota" | "http" | "network" | "invalid_json" | "truncated";
}

const count = (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : undefined;

// One request per evaluation. Never switch providers, forward credentials
// through a redirect, or include response bodies in diagnostics.
export async function requestJSON<T = unknown>(
  provider: Provider, system: string, input: string, timeoutMs = 20000, overrideModel?: string,
): Promise<LLMCallResult<T>> {
  const key = keyFor(provider);
  const model = overrideModel || providerInfo(provider).model;
  const stats: LLMCallStats = {provider,requestedModel:model,latencyMs:0};
  if (!key) return {data:null,stats,error:"disabled"};
  const base = provider === "openai" ? process.env.OPENAI_BASE_URL || process.env.LLM_BASE_URL || defaults.openai[0] : defaults[provider][0];
  const controller = new AbortController();
  const started = performance.now();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(base.replace(/\/+$/,"")+"/chat/completions",{
      method:"POST", redirect:"error", signal:controller.signal,
      headers:{"Content-Type":"application/json",Authorization:"Bearer "+key},
      body:JSON.stringify({
        model, messages:[{role:"system",content:system},{role:"user",content:input}],
        response_format:{type:"json_object"},max_tokens:3072,
        ...(provider === "groq" && model.startsWith("openai/gpt-oss") ? {reasoning_effort:"low"} : {}),
      }),
    });
    stats.status = response.status;
    if (!response.ok) {
      await response.body?.cancel();
      return {data:null,stats,error:response.status === 429 ? "quota" :
        [401,403].includes(response.status) ? "auth" : "http"};
    }
    const body = await response.json();
    const choice = body?.choices?.[0];
    if (typeof body?.model === "string") stats.actualModel = body.model.slice(0,150);
    stats.promptTokens = count(body?.usage?.prompt_tokens);
    stats.candidatesTokens = count(body?.usage?.completion_tokens);
    stats.totalTokens = count(body?.usage?.total_tokens);
    if (choice?.finish_reason === "length") return {data:null,stats,error:"truncated"};
    if (typeof choice?.message?.content !== "string") return {data:null,stats,error:"invalid_json"};
    const data = JSON.parse(choice.message.content);
    if (!data || typeof data !== "object" || Array.isArray(data)) return {data:null,stats,error:"invalid_json"};
    return {data,stats};
  } catch (error) {
    return {data:null,stats,error:controller.signal.aborted ? "timeout" : error instanceof SyntaxError ? "invalid_json" : "network"};
  } finally {
    clearTimeout(timer);
    stats.latencyMs = Math.round(performance.now()-started);
  }
}

// Kept for the legacy Gemini citation benchmark.
export function callGeminiStructuredJSONWithStats<T>(
  system: string, input: string, timeoutMs = 20000, overrideModel?: string,
) {
  return requestJSON<T>("gemini",system,input,timeoutMs,overrideModel);
}
