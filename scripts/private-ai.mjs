import {existsSync} from "node:fs";

if (existsSync(".env")) process.loadEnvFile();
const env=process.env;
if (env.VERCEL) throw Error("The AI preview runs on loopback only.");
const port=Number(env.AI_PREVIEW_PORT || 3098);
if (!Number.isInteger(port) || port<1 || port>65535) throw Error("Invalid AI_PREVIEW_PORT");
Object.assign(env,{
  HOST:"127.0.0.1",PORT:String(port),NODE_ENV:"production",
  ALLOWED_ORIGINS:"http://127.0.0.1:"+port+",http://localhost:"+port,
  LOCAL_FREE_AI:"true",LLM_FREE_ONLY:"true",ENABLE_MODEL_BRIEFS:"false",
  FINVESTIGATE_V2_TURSO_URL:"",FINVESTIGATE_V2_TURSO_TOKEN:"",
  API_SECRET_KEY:"",ALLOW_LOCAL_WRITES:"false"
});
if (!env.LLM_PROVIDER || env.LLM_PROVIDER==="openrouter"){
  env.LLM_ATTEMPT_TIMEOUT_MS ??= "19500";
  env.LLM_FALLBACK_PROVIDERS ??= "openrouter@google/gemma-4-31b-it:free";
  if (!env.LLM_REVIEW_PROVIDER && !env.LLM_REVIEW_MODEL) {
    env.LLM_REVIEW_MODEL="liquid/lfm-3-1.7b:free";
    env.LLM_REVIEW_FALLBACK_PROVIDERS ??= "openrouter@nvidia/nemotron-3.5-super-vl:free";
  }
  env.LLM_REQUIRE_INDEPENDENT_REVIEW ??= "true";
}
console.log("Private AI preview at http://127.0.0.1:"+port);
