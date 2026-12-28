import {validPrivateGrant, type PrivateGrant} from "./private-access.js";
import {confirmedFreeModel,FreeQuota,modelLimits,providerLimits,type Limits} from "./free-quota.js";
import { readFileSync, existsSync } from "fs";
import { resolve } from "path";

let envLoaded = false;

export function loadEnvFile(): void {
  if (envLoaded || process.env.VITEST) return;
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

export const providers = ["gemini","groq","openrouter","openai","compatible","ollama"] as const;
export type Provider = typeof providers[number];
export type Role = "analysis"|"review"|"brief"|"bull"|"bear"|"judge"|"evaluation";
const defaults = {
  gemini:["https://generativelanguage.googleapis.com/v1beta/openai","gemini-3.5-flash-lite"],
  groq:["https://api.groq.com/openai/v1","openai/gpt-oss-20b"],
  openrouter:["https://openrouter.ai/api/v1","nvidia/nemotron-3.5-lightning:free"],
  openai:["https://api.openai.com/v1","gpt-4o-mini"],
  compatible:["",""],
  ollama:["http://127.0.0.1:11434",""]
} as const;
const env=(key:string)=>process.env[key]?.trim() || "";
export function isProvider(value:string): value is Provider {
  return Object.hasOwn(defaults,value);
}
export function selectedProvider(): Provider | undefined {
  loadEnvFile();
  const name=env("LLM_PROVIDER") || "openrouter";
  return isProvider(name)?name:undefined;
}
function keyFor(p:Provider) {
  if(p==="ollama") return "";
  return env(p.toUpperCase()+"_API_KEY") ||
    (p==="gemini"?env("GOOGLE_GENAI_API_KEY"):p==="compatible"?env("LLM_API_KEY"):"");
}
function modelFor(p:Provider) {
  return (selectedProvider()===p && env("LLM_MODEL")) || env(p.toUpperCase()+"_MODEL") || defaults[p][1];
}
function endpoint(p:Provider) {
  const value=p==="compatible" ? env("COMPATIBLE_BASE_URL")||env("LLM_BASE_URL") :
    p==="ollama" ? env("OLLAMA_BASE_URL")||defaults.ollama[0] :
    p==="openai" ? env("OPENAI_BASE_URL")||defaults.openai[0] : defaults[p][0];
  try {
    const url=new URL(value);
    const local=["127.0.0.1","localhost","[::1]"].includes(url.hostname);
    if(url.username||url.password||url.search||url.hash||
      (url.protocol!=="https:" && !(local && url.protocol==="http:"))) return "";
    if(p==="ollama" && (!local || url.pathname!=="/")) return "";
    if(p==="openai" && url.origin!=="https://api.openai.com") return "";
    return url.href.replace(/\/+$/,"");
  } catch {return "";}
}
// Legacy installs with no policy flags stay free. A malformed or half-enabled
// paid configuration authorizes neither policy, including on non-debate calls.
function off(name: string, config = process.env) {
  return config[name] === undefined || config[name] === "false";
}
export function freeOnly(config = process.env) {
  loadEnvFile();
  return (config.LLM_FREE_ONLY ?? "true") === "true" &&
    off("LLM_ALLOW_PAID", config) && off("LOCAL_PAID_AI", config);
}

export type PrivateMode = "paid_local" | "paid_authenticated";
export function privateMode(): PrivateMode | undefined {
  loadEnvFile();
  const primary = selectedProvider();
  const timeout = env("LLM_ATTEMPT_TIMEOUT_MS");
  if (timeout && (!/^\d+$/.test(timeout) || !Number.isSafeInteger(Number(timeout)) || Number(timeout) < 1)) return;
  if (process.env.LLM_FREE_ONLY !== "false" || process.env.LLM_ALLOW_PAID !== "true" ||
      !off("PUBLIC_FREE_AI_DEBATE") || !off("LOCAL_FREE_AI") || !off("LLM_OFFLINE") ||
      env("VERCEL") || env("VERCEL_ENV") || env("VERCEL_URL") || env("VERCEL_TARGET_ENV") ||
      primary === "ollama" || !primary ||
      debateStages.some(stage => backupPin(stage).some(Boolean)) ||
      env("LLM_FALLBACK_PROVIDERS") || env("LLM_REVIEW_FALLBACK_PROVIDERS")) return;
  if (process.env.LOCAL_PAID_AI === "true" && process.env.HOST === "127.0.0.1" &&
      off("ENABLE_MODEL_DEBATES") && !env("API_SECRET_KEY") && !env("TRUSTED_PROXIES")) return "paid_local";
  if (off("LOCAL_PAID_AI") && process.env.ENABLE_MODEL_DEBATES === "true" &&
      env("API_SECRET_KEY")) return "paid_authenticated";
}
function eligible(p:Provider,model:string) {
  if(!model || !endpoint(p) || !/^[a-zA-Z0-9_.~:/-]{1,160}$/.test(model)) return false;
  if((env("LLM_OFFLINE")==="true" || selectedProvider()==="ollama") && p!=="ollama") return false;
  if(p==="ollama") return freeOnly() && !/cloud/i.test(model);
  if(!keyFor(p)) return false;
  if(!freeOnly()) return false;
  if(p==="groq" || p==="gemini") return confirmedFreeModel(p,model);
  return p==="openrouter" && (model==="openrouter/free" || /^[\w.~-]+\/[\w.-]+:free$/.test(model));
}
export function providerInfo(provider: Provider) {
  const model=modelFor(provider);
  return {provider,model,configured:provider==="ollama"?!!model:!!keyFor(provider),eligible:eligible(provider,model)};
}
export const PROMPT_FRAMING_OVERHEAD_BYTES = 128;
export type PublicProvider = "gemini" | "groq" | "openrouter";
export type Route={provider:Provider;model:string};
export type MeteredRoute = Route & {limits: Limits; providerLimits: Limits};
export type PinnedPublicRoute = MeteredRoute & {provider: PublicProvider};

// App ceilings, not statements about a subscriber's provider plan.
const privateLimits: Limits = {rpm: 10, rpd: 100, tpm: 100_000};
function privatePin(stage: "BULL" | "BEAR" | "JUDGE"): MeteredRoute | null {
  const provider = env("LLM_" + stage + "_PROVIDER");
  const model = env("LLM_" + stage + "_MODEL");
  if (!isProvider(provider) || !keyFor(provider) || !endpoint(provider) ||
      !/^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,149}$/.test(model)) return null;

  // A provider marked free never gains access to paid models. OpenRouter
  // remains zero-price only, including when mixed with private paid stages.
  if (!off(provider.toUpperCase() + "_FREE_TIER")) {
    if (!confirmedFreeModel(provider, model)) return null;
  } else {
    // Fixed first-party endpoints and concrete model IDs only. No routers,
    // custom gateways, provider defaults, or dynamic model selection.
    if (provider === "openai") {
      if (endpoint(provider) !== defaults.openai[0] || !/^gpt-[a-z0-9.]+(-[a-z0-9.]+)*$/.test(model)) return null;
    } else if (provider === "gemini") {
      if (!/^gemini-[0-9][a-z0-9.]*(-[a-z0-9.]+)*$/.test(model)) return null;
    } else if (provider !== "groq" || !modelLimits(provider, model)) return null;
    if (/(?:^|-)(?:auto|latest|router)(?:-|$)/i.test(model)) return null;
  }
  return {provider, model, limits: modelLimits(provider, model) ?? privateLimits,
    providerLimits: providerLimits(provider) ?? privateLimits};
}

export function privateDebatePlan(mode: PrivateMode) {
  if (!mode || privateMode() !== mode) return null;
  const bull = privatePin("BULL"), bear = privatePin("BEAR"), judge = privatePin("JUDGE");
  if (!bull || !bear || !judge || [bull, bear].some(r => modelIdentity(r.model) === modelIdentity(judge.model))) return null;
  return {bull, bear, judge};
}

export interface DispatchOptions {
  /** Only supplied by the private debate endpoint after durable admission. */
  privateGrant?: PrivateGrant;
  /** Exact single route to dispatch; disables all fallback chains. */
  pinnedRoute?: Route;
  backup?: boolean;
  /** Optional hard cap on output tokens for this call. */
  maxTokensCap?: number;
  /** Optional hard cap on full system+user+framing byte budget before dispatch. */
  maxPromptBytes?: number;
  /** Optional synchronous guard invoked immediately before fetch(). Returning false fails closed. */
  dispatchGuard?: (
    route: Route,
    role: Role,
    estimatedTokens: number,
    detail?: { promptBytes: number; maxOutputTokens: number },
  ) => boolean;
}
function explicitStageRoute(prefix:"BULL"|"BEAR"|"JUDGE"):Route[]|null {
  const rawProvider=env(`LLM_${prefix}_PROVIDER`);
  const rawModel=env(`LLM_${prefix}_MODEL`);
  if(!rawProvider && !rawModel) return null;
  const p=rawProvider || selectedProvider();
  if(!p || !isProvider(p)) return [];
  const model=rawModel || (rawProvider ? (env(p.toUpperCase()+"_MODEL") || defaults[p][1]) : modelFor(p));
  return [{provider:p,model}];
}
function routes(role:Role,override?:string):Route[] {
  if(!override){
    if(role==="bull"){
      const stage=explicitStageRoute("BULL");
      if(stage!==null) return stage;
    } else if(role==="bear"){
      const stage=explicitStageRoute("BEAR");
      if(stage!==null) return stage;
    } else if(role==="judge"){
      const stage=explicitStageRoute("JUDGE");
      if(stage!==null) return stage;
    }
  }
  const primary=selectedProvider();
  if(!primary) return [];
  const review=!override && (role==="judge"||role==="review");
  const explicit=review && !!(env("LLM_REVIEW_PROVIDER")||env("LLM_REVIEW_MODEL"));
  const p=explicit && env("LLM_REVIEW_PROVIDER") || primary;
  if(!isProvider(p)) return [];
  const first={provider:p,model:override || (explicit && env("LLM_REVIEW_MODEL")) || modelFor(p)};
  if(override) return [first];
  const list:Route[]=[first];
  const chain=env(review && (explicit || env("LLM_REVIEW_FALLBACK_PROVIDERS"))?"LLM_REVIEW_FALLBACK_PROVIDERS":"LLM_FALLBACK_PROVIDERS");
  for(const spec of chain.split(",")){
    const [name,model,...extra]=spec.trim().split("@");
    if(!isProvider(name)||extra.length) continue;
    const route={provider:name,model:model||modelFor(name)};
    if(!list.some(r=>r.provider===name && r.model===route.model)) list.push(route);
    if(list.length===5) break;
  }
  return list;
}
export function routePlan(role:Role) {
  return routes(role).map(r=>({...r,eligible:eligible(r.provider,r.model)}));
}
export function modelIdentity(model?:string) {
  return model?.trim().toLowerCase().replace(/:free$/,"");
}
const identity = modelIdentity;
function independentReview(){
  return env("LLM_REQUIRE_INDEPENDENT_REVIEW")==="true";
}
function isPublicProvider(p:Provider):p is PublicProvider {
  return p==="gemini" || p==="groq" || p==="openrouter";
}
export const debateStages = ["bull", "bear", "judge"] as const;
export type Stage = typeof debateStages[number];
export type BackupSlot = `${Stage}Fallback`;
export type DebateSlots<T> = Record<Stage, T> & Partial<Record<BackupSlot, T>>;

export function backupSlot(stage: Stage): BackupSlot {
  return `${stage}Fallback`;
}

function backupPin(stage: Stage) {
  const prefix = "LLM_" + stage.toUpperCase() + "_FALLBACK_";
  return [env(prefix + "PROVIDER"), env(prefix + "MODEL")];
}

export function publicSingleRoute(role: Stage): PinnedPublicRoute | null {
  return publicPin(routes(role)[0]);
}

function publicPin(first?: Route): PinnedPublicRoute | null {
  if(!freeOnly()) return null;
  if(!first) return null;
  if(!isPublicProvider(first.provider)) return null;
  if(first.provider==="openrouter" && (first.model==="openrouter/free" || !first.model.endsWith(":free"))) return null;
  if(!eligible(first.provider,first.model)) return null;
  if(!confirmedFreeModel(first.provider,first.model)) return null;
  const limits=modelLimits(first.provider,first.model);
  const provLimits=providerLimits(first.provider);
  if(!limits || limits.rpm<=0 || limits.rpd<=0 || limits.tpm<=0) return null;
  if(!provLimits || provLimits.rpm<=0 || provLimits.rpd<=0 || provLimits.tpm<=0) return null;
  return {provider:first.provider,model:first.model,limits,providerLimits:provLimits};
}
// Pure policy shared by live planning, dispatch and disabled-mode cache reads.
// Both Judge choices must be safe before any advocate is called.
export function validPublicPins(plan: DebateSlots<{ provider: string; model: string }>) {
  for (const stage of debateStages) {
    const primary = plan[stage], backup = plan[backupSlot(stage)];
    if (!modelLimits(primary.provider, primary.model)) return false;
    if (backup && (!modelLimits(backup.provider, backup.model) ||
        backup.provider === primary.provider || identity(backup.model) === identity(primary.model))) return false;
  }
  const advocates = [plan.bull, plan.bullFallback, plan.bear, plan.bearFallback];
  return [plan.judge, plan.judgeFallback].every(judge =>
    !judge || !advocates.some(author => author && identity(author.model) === identity(judge.model)));
}

export function matchesReportedModel(provider: string, model: string, actual?: string) {
  return actual === model ||
    (provider === "openrouter" && model.endsWith(":free") && actual === model.slice(0, -5)) ||
    (provider === "gemini" && actual === `models/${model}`);
}

export function publicDebatePlan():
  | ({ ok: true } & DebateSlots<PinnedPublicRoute>)
  | { ok: false; reason: string } {
  if (!freeOnly()) return {ok:false, reason:"Free-only routing is required."};
  const bull = publicSingleRoute("bull"), bear = publicSingleRoute("bear"), judge = publicSingleRoute("judge");
  if (!bull || !bear || !judge) {
    return {ok:false, reason:"Bull, Bear and Judge each need an approved free model."};
  }
  const plan: DebateSlots<PinnedPublicRoute> = { bull, bear, judge };
  for (const stage of debateStages) {
    const [provider, model] = backupPin(stage);
    if (!provider && !model) continue;
    const backup = isProvider(provider) && model && publicPin({ provider, model });
    if (!backup || env("LLM_FREE_ONLY") !== "true" || debateStages.some(role =>
        !env("LLM_" + role.toUpperCase() + "_PROVIDER") || !env("LLM_" + role.toUpperCase() + "_MODEL"))) {
      return {ok:false, reason:"Backups require explicit free models for all stages."};
    }
    plan[backupSlot(stage)] = backup;
  }
  if (!validPublicPins(plan)) {
    return {ok:false, reason:"Each backup needs a different provider. Both Judge models must be distinct from both advocates."};
  }
  return {ok:true, ...plan};
}
export function aiReady(){
  const primary=routePlan("analysis").find(r=>r.eligible);
  return !!primary && routePlan("review").some(r=>r.eligible && (!independentReview() ||
    (r.model!=="openrouter/free" && identity(r.model)!==identity(primary.model))));
}
export function debateReady(){
  if (env("PUBLIC_FREE_AI_DEBATE") === "true") return publicDebatePlan().ok;
  if(!freeOnly()) return false;
  const bull=routePlan("bull").filter(r=>r.eligible);
  const bear=routePlan("bear").filter(r=>r.eligible);
  const judge=routePlan("judge").filter(r=>r.eligible);
  if(!bull.length || !bear.length || !judge.length) return false;
  if(!independentReview()) return true;
  const primaryBull=bull[0];
  return judge.some(r=>r.model!=="openrouter/free" && identity(r.model)!==identity(primaryBull.model));
}

export type NetworkCause =
  | "timeout"
  | "abort"
  | "rate_limited"
  | "pre_dispatch_error"
  | "redirect_blocked"
  | "dns_error"
  | "connection_refused"
  | "connection_reset"
  | "socket_error"
  | "tls_error"
  | "headers_timeout"
  | "body_timeout"
  | "connect_timeout"
  | "response_read_error"
  | "unknown_network";

const NETWORK_CAUSE_CODE_MAP: Record<string, NetworkCause> = {
  ENOTFOUND: "dns_error",
  EAI_AGAIN: "dns_error",
  EAI_FAIL: "dns_error",
  ENODATA: "dns_error",
  ECONNREFUSED: "connection_refused",
  ECONNRESET: "connection_reset",
  ECONNABORTED: "connection_reset",
  EPIPE: "connection_reset",
  ETIMEDOUT: "connect_timeout",
  UND_ERR_CONNECT_TIMEOUT: "connect_timeout",
  UND_ERR_HEADERS_TIMEOUT: "headers_timeout",
  UND_ERR_BODY_TIMEOUT: "body_timeout",
  UND_ERR_SOCKET: "socket_error",
  ERR_SOCKET_CLOSED: "socket_error",
  UND_ERR_DESTROYED: "socket_error",
  ENETUNREACH: "socket_error",
  EHOSTUNREACH: "socket_error",
  UND_ERR_ABORTED: "abort",
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: "tls_error",
  CERT_HAS_EXPIRED: "tls_error",
  ERR_TLS_CERT_ALTNAME_INVALID: "tls_error",
  DEPTH_ZERO_SELF_SIGNED_CERT: "tls_error",
  UNABLE_TO_GET_ISSUER_CERT_LOCALLY: "tls_error",
  EPROTO: "tls_error",
  ERR_SSL_PROTOCOL_ERROR: "tls_error",
};

/** Maps thrown runtime errors to a fixed sanitized enum; never returns messages, URLs, or headers. */
function classifyNetworkCause(
  error: unknown,
  dispatched: boolean,
  aborted: boolean,
  responseReceived: boolean,
): NetworkCause {
  if (aborted) return "timeout";
  if (!dispatched) return "pre_dispatch_error";

  const errObj = error && typeof error === "object" ? (error as { name?: unknown; code?: unknown; message?: unknown; cause?: unknown }) : undefined;
  const causeObj = errObj?.cause && typeof errObj.cause === "object" ? (errObj.cause as { name?: unknown; code?: unknown; message?: unknown }) : undefined;

  const errName = typeof errObj?.name === "string" ? errObj.name : "";
  const causeName = typeof causeObj?.name === "string" ? causeObj.name : "";
  if (errName === "TimeoutError" || causeName === "TimeoutError") return "timeout";
  if (errName === "AbortError" || causeName === "AbortError") return "abort";

  const causeCode = typeof causeObj?.code === "string" ? causeObj.code : "";
  if (causeCode && Object.hasOwn(NETWORK_CAUSE_CODE_MAP, causeCode)) {
    return NETWORK_CAUSE_CODE_MAP[causeCode];
  }
  const errCode = typeof errObj?.code === "string" ? errObj.code : "";
  if (errCode && Object.hasOwn(NETWORK_CAUSE_CODE_MAP, errCode)) {
    return NETWORK_CAUSE_CODE_MAP[errCode];
  }

  const msg = typeof errObj?.message === "string" ? errObj.message : "";
  const causeMsg = typeof causeObj?.message === "string" ? causeObj.message : "";
  if (/redirect/i.test(msg) || /redirect/i.test(causeMsg)) {
    return "redirect_blocked";
  }

  if (responseReceived) return "response_read_error";
  return "unknown_network";
}

export interface LLMCallStats {
  latencyMs: number;
  role?:Role;
  attempts?:number;
  totalLatencyMs?:number;
  promptTokens?: number;
  candidatesTokens?: number;
  totalTokens?: number;
  provider?: Provider;
  requestedModel?: string;
  actualModel?: string;
  /** Set only from the provider envelope, never from generated content. */
  finishReason?: "length";
  status?: number;
  causeCode?: NetworkCause;
}

export interface LLMCallResult<T> {
  data: T | null;
  stats: LLMCallStats;
  error?: "disabled" | "timeout" | "auth" | "quota" | "http" | "network" | "invalid_json" | "truncated" | "refused" | "internal";
}

const count = (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : undefined;

const quota=new FreeQuota();
const history:(LLMCallStats & {outcome:string})[]=[];
const verification={accepted:0,rejected:0};
export function recordVerification(ok:boolean){
  verification[ok?"accepted":"rejected"]++;
}
export function providerStatus(){
  const failures=history.filter(r=>r.outcome!=="ok").length;
  const averageLatencyMs=history.length?Math.round(history.reduce((sum,r)=>sum+r.latencyMs,0)/history.length):0;
  return {freeOnly:freeOnly(),localUsage:quota.status(),ready:aiReady(),debateReady:debateReady(),independentReview:independentReview(),
    window:{attempts:history.length,failures,averageLatencyMs},analysis:routePlan("analysis"),review:routePlan("review"),
    bull:routePlan("bull"),bear:routePlan("bear"),judge:routePlan("judge"),
    verification:{...verification},recent:history.slice(-50)};
}

// No credentials, flags, CLI override or bare pin grant paid dispatch by
// themselves. Re-read operator pins and policy for every admitted stage.
function allowedDispatch(provider: Provider, model: string, role: Role, options?: DispatchOptions) {
  const pin = options?.pinnedRoute;
  if (pin && (provider !== pin.provider || model !== pin.model)) return false;
  if (options?.privateGrant) {
    if (!validPrivateGrant(options.privateGrant) || !pin || !options.dispatchGuard || !options.maxPromptBytes || !options.maxTokensCap ||
        (role !== "bull" && role !== "bear" && role !== "judge")) return false;
    const expected = privateDebatePlan(options.privateGrant.mode)?.[role];
    return expected?.provider === provider && expected.model === model;
  }
  if (env("PUBLIC_FREE_AI_DEBATE") === "true" && (role === "bull" || role === "bear" || role === "judge")) {
    const plan = publicDebatePlan();
    if (!pin || !plan.ok) return false;
    const expected = options?.backup ? plan[backupSlot(role)] : plan[role];
    if (debateStages.some(stage => plan[backupSlot(stage)]) &&
        (!options?.dispatchGuard || !options.maxPromptBytes || !options.maxTokensCap)) return false;
    return expected?.provider === provider && expected.model === model;
  }
  return freeOnly() && eligible(provider, model) && (!pin || confirmedFreeModel(provider, model));
}

async function attempt<T>(
  provider:Provider,
  model:string,
  role:Role,
  system:string,
  input:string,
  timeoutMs:number,
  dispatchOptions?:DispatchOptions,
):Promise<LLMCallResult<T>>{
  const stats:LLMCallStats={provider,role,requestedModel:model,latencyMs:0};
  if (!allowedDispatch(provider, model, role, dispatchOptions)) return {data:null,stats,error:"disabled"};
  const key=keyFor(provider);
  const base=endpoint(provider);
  const controller = new AbortController();
  const started = performance.now();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let dispatched = false;
  let responseReceived = false;
  try {
    if(provider==="ollama"){
      if(dispatchOptions?.pinnedRoute) return {data:null,stats,error:"disabled"};
      const options={method:"POST",redirect:"error" as const,signal:controller.signal,
        headers:{"Content-Type":"application/json"}};
      dispatched = true;
      const show=await fetch(base+"/api/show",{...options,body:JSON.stringify({model})});
      responseReceived = true;
      if(!show.ok){stats.status=show.status;await show.body?.cancel();return {data:null,stats,error:"disabled"};}
      const metadata=await show.json();
      if(!metadata?.details || metadata.remote_model || metadata.remote_host)
        return {data:null,stats,error:"disabled"};
      responseReceived = false;
      const res=await fetch(base+"/api/chat",{...options,body:JSON.stringify({
        model,stream:false,format:"json",messages:[{role:"system",content:system},{role:"user",content:input}]
      })});
      responseReceived = true;
      stats.status=res.status;
      if(!res.ok){await res.body?.cancel();return {data:null,stats,error:"http"};}
      const reply=await res.json();
      if(reply.done_reason==="length") return {data:null,stats,error:"truncated"};
      stats.promptTokens=count(reply.prompt_eval_count);
      stats.candidatesTokens=count(reply.eval_count);
      stats.actualModel=typeof reply.model==="string"?reply.model.slice(0,150):model;
      const data=JSON.parse(reply.message?.content??"null");
      return data && typeof data==="object" && !Array.isArray(data)?{data,stats}:{data:null,stats,error:"invalid_json"};
    }
    const metered=(freeOnly() || confirmedFreeModel(provider, model)) && (
      provider==="groq" ||
      provider==="gemini" ||
      (provider==="openrouter" && Boolean(modelLimits(provider,model)))
    );
    // Estimate conservatively for full system+user UTF-8 bytes and message framing, then reconcile upward.
    const promptBytes=Buffer.byteLength(system,"utf8")+Buffer.byteLength(input,"utf8")+PROMPT_FRAMING_OVERHEAD_BYTES;
    if(dispatchOptions?.maxPromptBytes && dispatchOptions.maxPromptBytes>0 && promptBytes>dispatchOptions.maxPromptBytes){
      stats.causeCode="pre_dispatch_error";
      return {data:null,stats,error:"quota"};
    }
    const capOutput=dispatchOptions?.maxTokensCap && dispatchOptions.maxTokensCap>0
      ? Math.min(3072,Math.floor(dispatchOptions.maxTokensCap))
      : 3072;
    const groqRemaining=metered && provider==="groq" ? 8000-promptBytes : capOutput;
    if(metered && provider==="groq" && groqRemaining<=0){
      stats.causeCode="pre_dispatch_error";
      return {data:null,stats,error:"quota"};
    }
    const maxTokens=metered && provider==="groq"?Math.min(capOutput,groqRemaining):capOutput;
    const estimatedTotal=promptBytes+maxTokens;
    if(dispatchOptions?.dispatchGuard && !dispatchOptions.dispatchGuard({provider,model},role,estimatedTotal,{promptBytes,maxOutputTokens:maxTokens})){
      stats.causeCode="pre_dispatch_error";
      return {data:null,stats,error:"quota"};
    }
    const reservation=metered?quota.reserve(provider+"/"+model,estimatedTotal):undefined;
    if(metered && !reservation){
      stats.causeCode="rate_limited";
      return {data:null,stats,error:"quota"};
    }
    if (!allowedDispatch(provider, model, role, dispatchOptions)) return {data:null,stats,error:"disabled"};
    dispatched = true;
    const response = await fetch(base+"/chat/completions",{
      method:"POST", redirect:"error", signal:controller.signal,
      headers:{"Content-Type":"application/json",Authorization:"Bearer "+key},
      body:JSON.stringify({
        model, messages:[{role:"system",content:system},{role:"user",content:input}],
        response_format:{type:"json_object"},max_tokens:maxTokens,
        ...(provider==="openrouter" ? {
          ...(model.startsWith("nvidia/nemotron-3.5-lightning")?{reasoning:{enabled:false}}:{}),
          provider:{
            max_price:{prompt:0,completion:0,request:0},
            require_parameters:true,
            allow_fallbacks:false,
          },
        } : {}),
        ...(provider === "groq" && model.startsWith("openai/gpt-oss") ? {reasoning_effort:"low"} : {}),
      }),
    });
    responseReceived = true;
    stats.status = response.status;
    if (response.status===429) reservation?.throttle(response.headers.get("retry-after"));
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      return {data:null,stats,error:response.status === 429 ? "quota" :
        [401,403].includes(response.status) ? "auth" : "http"};
    }
    const body = await response.json();
    const choice = body?.choices?.[0];
    if (dispatchOptions?.pinnedRoute && !matchesReportedModel(provider, model, body?.model)) {
      return {data:null,stats,error:"disabled"};
    }
    if (typeof body?.model === "string") stats.actualModel = body.model.slice(0,150);
    stats.promptTokens = count(body?.usage?.prompt_tokens);
    stats.candidatesTokens = count(body?.usage?.completion_tokens);
    stats.totalTokens = count(body?.usage?.total_tokens);
    reservation?.settle(stats.totalTokens);
    // Refusals and ambiguous envelopes take precedence even over a length stop.
    // Never parse or retain the message text of an incomplete choice.
    if (dispatchOptions?.pinnedRoute) {
      if (body?.error != null || choice?.error != null || choice?.message?.refusal != null ||
          choice?.native_finish_reason === "content_filter" ||
          (choice?.finish_reason !== undefined && !["stop", "length"].includes(choice.finish_reason))) {
        return {data:null,stats,error:"refused"};
      }
      if (!Array.isArray(body?.choices) || body.choices.length !== 1) return {data:null,stats,error:"invalid_json"};
    }
    if (choice?.finish_reason === "length") {
      if (response.status === 200 && body.model === model && dispatchOptions?.pinnedRoute &&
          env("PUBLIC_FREE_AI_DEBATE") === "true" && freeOnly() &&
          !dispatchOptions.backup && !dispatchOptions.privateGrant && confirmedFreeModel(provider, model)) {
        stats.finishReason = "length";
      }
      return {data:null,stats,error:"truncated"};
    }
    if (typeof choice?.message?.content !== "string") return {data:null,stats,error:"invalid_json"};
    const data = JSON.parse(choice.message.content);
    if (!data || typeof data !== "object" || Array.isArray(data)) return {data:null,stats,error:"invalid_json"};
    return {data,stats};
  } catch (error) {
    if (controller.signal.aborted) {
      stats.causeCode = "timeout";
      return {data:null,stats,error:"timeout"};
    }
    if (!dispatched) {
      stats.causeCode = "pre_dispatch_error";
      return {data:null,stats,error:"internal"};
    }
    if (error instanceof SyntaxError) {
      return {data:null,stats,error:"invalid_json"};
    }
    const causeCode = classifyNetworkCause(error, true, false, responseReceived);
    stats.causeCode = causeCode;
    return {data:null,stats,error:causeCode === "timeout" ? "timeout" : "network"};
  } finally {
    clearTimeout(timer);
    stats.latencyMs = Math.round(performance.now()-started);
  }
}


async function tracked<T>(
  route:Route,
  role:Role,
  system:string,
  input:string,
  ms:number,
  author?:LLMCallStats,
  valid?:(value:unknown)=>boolean,
  dispatchOptions?:DispatchOptions,
){
  const result=await attempt<T>(route.provider,route.model,role,system,input,ms,dispatchOptions);
  if(!result.error && valid && !valid(result.data)){
    result.data=null;
    result.error="invalid_json";
  }
  if(author && !result.error && (!result.stats.actualModel ||
    [author.actualModel,author.requestedModel].some(m=>identity(m)===identity(result.stats.actualModel)))){
    result.data=null;
    result.error="disabled";
  }
  history.push({...result.stats,outcome:result.error??"ok"});
  if(history.length>50) history.shift();
  return result;
}
export function requestJSON<T=unknown>(provider:Provider,system:string,input:string,timeoutMs=20000,overrideModel?:string){
  loadEnvFile();
  return tracked<T>({provider,model:overrideModel||modelFor(provider)},"evaluation",system,input,timeoutMs);
}

export async function routedJSON<T=unknown>(
  role:Role,
  system:string,
  input:string,
  timeoutMs=20000,
  overrideModel?:string,
  author?:LLMCallStats,
  valid?:(value:unknown)=>boolean,
  dispatchOptions?:DispatchOptions,
):Promise<LLMCallResult<T>> {
  const start=performance.now();
  const pin = dispatchOptions?.pinnedRoute;
  if (env("PUBLIC_FREE_AI_DEBATE") === "true" && (role === "bull" || role === "bear" || role === "judge") &&
      (!pin || overrideModel !== undefined)) return {data:null,error:"disabled",stats:{role,latencyMs:0}};
  const plan = pin
    ? (allowedDispatch(pin.provider, pin.model, role, dispatchOptions) ? [pin] : [])
    : freeOnly() && !dispatchOptions?.privateGrant ? routes(role,overrideModel).filter(r=>eligible(r.provider,r.model)) : [];
  const independent=role==="review" && independentReview();
  let last:LLMCallResult<T>={data:null,error:"disabled",stats:{role,latencyMs:0}};
  let attempts=0;
  for(const route of plan){
    if(independent && (!author?.actualModel || [author.actualModel,author.requestedModel].some(m=>identity(m)===identity(route.model)) ||
      route.model==="openrouter/free")) continue;
    const remaining=Math.floor(timeoutMs-(performance.now()-start));
    if(remaining<=0) break;
    const limit=Number(env("LLM_ATTEMPT_TIMEOUT_MS"));
    const slots=plan.length-plan.indexOf(route);
    const budget=limit>0?Math.min(limit,remaining):Math.ceil(remaining/slots);
    last=await tracked<T>(route,role,system,input,budget,independent?author:undefined,valid,dispatchOptions);
    last.stats.attempts=++attempts;
    last.stats.totalLatencyMs=Math.round(performance.now()-start);
    if(!last.error || dispatchOptions?.pinnedRoute) return last;
  }
  return last;
}
