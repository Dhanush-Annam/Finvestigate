import { once } from "node:events";
import { listenOnFetchSafeServer } from "../../scripts/safe-port.mjs";
import { app } from "../../src/server/api/server.js";
import { getRepository } from "../../src/server/infrastructure/db/repository.js";
const localFetch = globalThis.fetch;
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { evaluate, fixtures, runProvider, summarize, type Fixture } from "../../scripts/provider-evaluation.js";
import { requestJSON, selectedProvider, providers } from "../../src/server/infrastructure/llm/provider.js";
import { generateVerifiedBrief } from "../../src/server/infrastructure/llm/orchestrator.js";

let cases: Fixture[];
beforeAll(async () => { cases = await fixtures(); });
beforeEach(() => {
  vi.stubEnv("LLM_FREE_ONLY","true");
  vi.stubEnv("GEMINI_FREE_TIER","true");
  vi.stubEnv("GROQ_FREE_TIER","true");
  for (const p of providers) {
    vi.stubEnv(p.toUpperCase()+"_API_KEY","test-"+p);
    vi.stubEnv(p.toUpperCase()+"_MODEL","");
  }
  vi.stubEnv("GOOGLE_GENAI_API_KEY","");
  vi.stubGlobal("fetch",vi.fn());
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

function answers(f: Fixture) {
  return f.expected.map((current,i) => current ? {
    current, company:f.report.company, runId:f.report.runId,
    ...(i === 1 && {comparison:{prior:f.prior,direction:"increased"}}),
  } : null);
}

function reply(data:unknown) {
  return Response.json({model:"actual",choices:[{finish_reason:"stop",message:{content:JSON.stringify(data)}}],
    usage:{prompt_tokens:19,completion_tokens:7,total_tokens:26}});
}

it.each([
  ["gemini","https://generativelanguage.googleapis.com/v1beta/openai"],
  ["groq","https://api.groq.com/openai/v1"],
  ["openrouter","https://openrouter.ai/api/v1"],
] as const)("routes %s to its own endpoint with verified output",async (provider,base) => {
  vi.mocked(fetch).mockResolvedValueOnce(reply({claims:[answers(cases[0])[0]]}));
  // The full filing is larger than Groq's conservative 8k request ceiling.
  const report = cases[0].report;
  const result = await generateVerifiedBrief(provider === "groq"
    ? {...report, facts: report.facts.filter(f => f.metric === "revenue"), calculations: []}
    : report, provider);
  expect(result).toMatchObject({pass:true,stats:{provider,actualModel:"actual",totalTokens:26}});
  expect(fetch).toHaveBeenCalledWith(base+"/chat/completions",expect.objectContaining({
    redirect:"error",headers:expect.objectContaining({Authorization:"Bearer test-"+provider}),
  }));
  expect(JSON.stringify(result)).not.toContain("test-");
});

it("blocks direct OpenAI briefs even when a script disables the free-only flag",async () => {
  vi.stubEnv("LLM_FREE_ONLY","false");
  expect(await generateVerifiedBrief(cases[0].report,"openai")).toMatchObject({pass:false,code:"disabled"});
  expect(fetch).not.toHaveBeenCalled();
});

it("does not substitute another account for a missing or unknown provider",async () => {
  vi.stubEnv("GROQ_API_KEY","");
  vi.stubEnv("LLM_PROVIDER","groq");
  expect(await generateVerifiedBrief(cases[0].report)).toMatchObject({pass:false,code:"disabled"});
  vi.stubEnv("LLM_PROVIDER","other");
  expect(selectedProvider()).toBeUndefined();
  expect(fetch).not.toHaveBeenCalled();
});

it.each([[401,"auth"],[429,"quota"],[500,"http"]] as const)("isolates HTTP %s without leaking response text", async (status,error) => {
  vi.mocked(fetch).mockResolvedValueOnce(new Response("sensitive content",{status}));
  const result = await requestJSON("openrouter","system","input",1000,"test/errors:free");
  expect(result.error).toBe(error);
  expect(JSON.stringify(result)).not.toContain("sensitive");
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("cancels the HTTP request at the deadline",async () => {
  vi.mocked(fetch).mockImplementationOnce((_,init) => new Promise((_,reject) => {
    init!.signal!.addEventListener("abort",()=>reject(Error("aborted")));
  }));
  expect((await requestJSON("openrouter","system","input",10,"test/timeout:free")).error).toBe("timeout");
});

it("withholds invalid responses and fabricated amounts",async () => {
  vi.mocked(fetch).mockResolvedValueOnce(new Response("not JSON"))
    .mockResolvedValueOnce(Response.json({choices:[{finish_reason:"length"}]}))
    .mockResolvedValueOnce(reply({claims:[{...answers(cases[0])[0],company:"AAPL"}]}));
  for (const code of ["invalid_json","truncated","company"])
    expect(await generateVerifiedBrief(cases[0].report,"gemini")).toMatchObject({pass:false,code});
});

it("scores supported questions and missing evidence separately",async () => {
  const rows = cases.map(f=>evaluate(f,{data:{answers:answers(f)},stats:{latencyMs:10}}));
  expect(summarize(rows)).toEqual({requests:3,errors:0,correct:10,supported:10,attempted:10,precision:1,
    recall:1,abstained:5,unsupported:5,complete:3,latencyMs:30,totalTokens:null});
  const wrong = answers(cases[0]);
  wrong[4] = wrong[0];
  wrong[0] = null;
  expect(evaluate(cases[0],{data:{answers:wrong},stats:{latencyMs:2}}))
    .toMatchObject({briefAccepted:true,complete:false,outcomes:["missed","correct","correct","correct","wrong_answer"]});
});

it("never awards an abstention for a failed request and stops on quota",async () => {
  vi.mocked(fetch).mockResolvedValueOnce(new Response(null,{status:429}));
  const result = await runProvider("openrouter",cases);
  expect(result.summary).toMatchObject({requests:1,errors:1,abstained:0,precision:null,complete:0});
});

it("requires opt-in and authentication, validates the provider and returns only checked statements",async () => {
  const db = await getRepository();
  await db.seedCuratedData();
  const { server, port } = await listenOnFetchSafeServer(() => app.listen(0, "127.0.0.1"));
  try {
    const url = "http://127.0.0.1:"+port+"/api/investigations/NVDA/versions/filing-v4-NVDA/brief";
    const post = (token:string,provider="gemini") => localFetch(url,{
      method:"POST",headers:{"Content-Type":"application/json",Authorization:"Bearer "+token},
      body:JSON.stringify({provider}),
    });
    vi.stubEnv("API_SECRET_KEY","");
    vi.stubEnv("ENABLE_MODEL_BRIEFS","true");
    expect((await post("test")).status).toBe(503);
    vi.stubEnv("API_SECRET_KEY","test");
    expect((await post("wrong")).status).toBe(401);
    vi.stubEnv("ENABLE_MODEL_BRIEFS","false");
    expect((await post("test")).status).toBe(503);
    vi.stubEnv("ENABLE_MODEL_BRIEFS","true");
    expect((await post("test","invalid")).status).toBe(400);
    expect(fetch).not.toHaveBeenCalled();
    const claim = {...answers(cases[0])[0],runId:"filing-v4-NVDA"};
    vi.mocked(fetch).mockResolvedValueOnce(reply({claims:[claim]}))
      .mockResolvedValueOnce(reply({claims:[{...claim,runId:"wrong"}]}));
    const result = await post("test");
    expect(result.status).toBe(200);
    expect(await result.json()).toMatchObject({pass:true,stats:{provider:"gemini"},runId:claim.runId});
    const rejected = await post("test");
    expect(rejected.status).toBe(422);
    expect(await rejected.json()).not.toHaveProperty("claims");
  } finally { server.close(); await db.close(); }
});

it("recreates every recorded baseline fingerprint and separates the revised prompt",async () => {
  const { readFile } = await import("node:fs/promises");
  const saved = JSON.parse(await readFile("evaluation/provider-baseline.json","utf8"));
  const baseline = await fixtures("v1");
  for (const result of saved.results) {
    for (const row of result.rows) {
      const index = baseline.findIndex(f => f.report.company === row.company);
      expect(baseline[index].fingerprint).toBe(row.fingerprint);
      expect(cases[index].input).toBe(baseline[index].input);
      expect(cases[index].fingerprint).not.toBe(row.fingerprint);
    }
    expect(summarize(result.rows)).toEqual(result.summary);
  }
});

it("reproduces the live v2 dataset and checks each provider's saved question totals", async () => {
  const { readFile } = await import("node:fs/promises");
  const saved = JSON.parse(await readFile("evaluation/provider-v2.json","utf8"));
  expect(saved).toMatchObject({revision:"v2",mode:"live"});
  expect(saved.dataset).toEqual(cases.map(f => ({
    company:f.report.company, fingerprint:f.fingerprint, questions:f.expected.length,
  })));
  expect(saved.results.map((r:{provider:string}) => r.provider)).toEqual(["gemini","groq","openrouter"]);
  for (const result of saved.results) {
    expect(result.planned).toBe(cases.length);
    expect(result.rows.length).toBeGreaterThan(0);
    for (const [i,row] of result.rows.entries()) {
      const f = cases[i];
      expect(row.stats.provider).toBe(result.provider);
      expect(row.company).toBe(f.report.company);
      expect(row.fingerprint).toBe(f.fingerprint);
      expect(row.outcomes).toHaveLength(f.expected.length);
      expect(row.supported).toBe(f.expected.filter(Boolean).length);
      const statuses = row.outcomes as string[];
      expect(row.attempted).toBe(statuses.filter(o => !["failure","missed","abstained"].includes(o)).length);
      expect(row.complete).toBe(row.briefAccepted && statuses.every((o,j) =>
        o === (f.expected[j] ? "correct" : "abstained")));
    }
    expect(summarize(result.rows)).toEqual(result.summary);
  }
});

it("keeps retries separate and only retries transport failures with identical inputs", async () => {
  const { readFile } = await import("node:fs/promises");
  const first = JSON.parse(await readFile("evaluation/provider-v2.json","utf8"));
  const followUp = JSON.parse(await readFile("evaluation/provider-retry.json","utf8"));
  expect(followUp).toMatchObject({revision:"v2",mode:"retry",timeoutMs:60000});
  const eligible = new Set<string>();
  for (const result of first.results) {
    for (const row of result.rows) {
      if (row.error === "timeout" || (row.error === "http" && row.stats.status >= 500))
        eligible.add(result.provider + "/" + row.fingerprint);
    }
  }
  for (const result of followUp.results) {
    for (const row of result.rows) {
      expect(eligible.delete(result.provider + "/" + row.fingerprint)).toBe(true);
      expect(row.stats.provider).toBe(result.provider);
      expect(row.fingerprint).toBe(cases.find(f => f.report.company === row.company)?.fingerprint);
    }
    expect(summarize(result.rows)).toEqual(result.summary);
  }
});
