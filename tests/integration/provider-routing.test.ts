import {afterEach,beforeEach,expect,it,vi} from "vitest";
import {createServer} from "node:http";
import {listenOnFetchSafeServer} from "../../scripts/safe-port.mjs";
import {aiReady,providerStatus,requestJSON,routedJSON,routePlan} from "../../src/server/infrastructure/llm/provider.js";

const writer="test/writer:free", reviewer="test/reviewer:free";
const answer=(model:string,content='{"ok":true}')=>Response.json({
  model,choices:[{finish_reason:"stop",message:{content}}]
});
beforeEach(()=>{
  vi.stubEnv("LLM_PROVIDER","openrouter");
  vi.stubEnv("LLM_MODEL",writer);
  vi.stubEnv("OPENROUTER_API_KEY","fake-secret");
  for(const key of ["FREE_ONLY","REVIEW_PROVIDER","REVIEW_MODEL","FALLBACK_PROVIDERS",
    "REVIEW_FALLBACK_PROVIDERS","OFFLINE","REQUIRE_INDEPENDENT_REVIEW","ATTEMPT_TIMEOUT_MS"])
    vi.stubEnv("LLM_"+key,undefined);
});
afterEach(()=>{vi.unstubAllGlobals();vi.unstubAllEnvs();});

it("routes every feature and pins benchmark overrides to the primary",async()=>{
  vi.stubEnv("LLM_REVIEW_PROVIDER","ollama");
  vi.stubEnv("LLM_REVIEW_MODEL","local:1");
  expect(routePlan("judge")[0].provider).toBe("ollama");
  const send=vi.fn(async()=>answer(writer));
  vi.stubGlobal("fetch",send);
  for(const role of ["brief","analysis","bull","bear","judge"] as const){
    const result=await routedJSON(role,"system","private",1000,role==="judge"?writer:undefined);
    expect(result.stats).toMatchObject({provider:"openrouter",role,requestedModel:writer,attempts:1});
  }
  expect(send).toHaveBeenCalledTimes(5);
  expect(JSON.stringify(providerStatus())).not.toMatch(/fake-secret|private|system/);
});

it("defaults to free only even with every credential available",async()=>{
  const send=vi.fn();
  vi.stubGlobal("fetch",send);
  vi.stubEnv("COMPATIBLE_BASE_URL","https://example.test/v1");
  for(const p of ["gemini","groq","openai","compatible","openrouter"] as const){
    vi.stubEnv(p.toUpperCase()+"_API_KEY","fake");
    expect((await requestJSON(p,"s","i",100,"paid/model")).error).toBe("disabled");
  }
  vi.stubEnv("LLM_OFFLINE","true");
  expect(aiReady()).toBe(false);
  expect((await requestJSON("openrouter","s","i")).error).toBe("disabled");
  expect(send).not.toHaveBeenCalled();
});

it.each([429,503,"timeout","bad JSON","wrong shape"])("recovers from %s without duplicate attempts",async failure=>{
  vi.stubEnv("LLM_FALLBACK_PROVIDERS","missing,openrouter,openrouter@paid/model,openrouter@"+reviewer);
  vi.stubEnv("LLM_ATTEMPT_TIMEOUT_MS","50");
  const send=vi.fn().mockImplementationOnce((_:string,init:RequestInit)=>{
    if(failure==="timeout") return new Promise((_,reject)=>init.signal!.addEventListener("abort",()=>reject(Error())));
    return typeof failure==="number"?new Response(null,{status:failure}):answer(writer,failure==="wrong shape"?"{}":"oops");
  }).mockResolvedValueOnce(answer(reviewer));
  vi.stubGlobal("fetch",send);
  const r=await routedJSON("analysis","s","i",1000,undefined,undefined,v=>!!(v as {ok:boolean}).ok);
  expect(r.stats).toMatchObject({attempts:2,actualModel:reviewer});
  expect(r.data).toEqual({ok:true});
  expect(send).toHaveBeenCalledTimes(2);
  for(const [,init] of send.mock.calls){
    expect(JSON.parse(init.body).provider.max_price).toEqual({prompt:0,completion:0,request:0});
    expect(init.redirect).toBe("error");
  }
  expect(providerStatus().recent.at(-2)?.outcome).not.toBe("ok");
});

it("never substitutes an evaluation model and skips missing credentials",async()=>{
  vi.stubEnv("LLM_FALLBACK_PROVIDERS","openrouter@"+reviewer);
  const send=vi.fn(async()=>new Response(null,{status:429}));
  vi.stubGlobal("fetch",send);
  expect((await requestJSON("openrouter","s","i")).error).toBe("quota");
  vi.stubEnv("OPENROUTER_API_KEY","");
  expect((await routedJSON("brief","s","i")).error).toBe("disabled");
  expect(send).toHaveBeenCalledTimes(1);
});

it("requires distinct reported identities and never retries a valid negative verdict",async()=>{
  vi.stubEnv("LLM_REQUIRE_INDEPENDENT_REVIEW","true");
  expect(aiReady()).toBe(false);
  vi.stubEnv("LLM_REVIEW_FALLBACK_PROVIDERS","openrouter@"+reviewer+",openrouter@test/third:free,openrouter@test/fourth:free");
  expect(aiReady()).toBe(true);
  const send=vi.fn().mockResolvedValueOnce(answer("test/writer")).mockResolvedValueOnce(answer("test/third",'{"accepted":false}'));
  vi.stubGlobal("fetch",send);
  const author={latencyMs:1,requestedModel:writer,actualModel:writer};
  const result=await routedJSON("review","s","i",1000,undefined,author);
  expect(result.data).toEqual({accepted:false});
  expect(send).toHaveBeenCalledTimes(2);
  expect(providerStatus().recent.at(-2)?.outcome).toBe("disabled");
});

it("blocks remote Ollama models, sends no key and uses a separate compatible key on loopback",async()=>{
  let remote=true;
  const calls:{url?:string;auth?:string}[]=[];
  const { server, port } = await listenOnFetchSafeServer(() =>
    createServer((req,res)=>{
      calls.push({url:req.url,auth:req.headers.authorization});
      req.resume();
      res.setHeader("Content-Type","application/json");
      res.end(JSON.stringify(req.url==="/api/show"?{details:{},remote_host:remote?"cloud":undefined}:
        req.url==="/api/chat"?{done:true,model:"local",message:{content:'{"ok":true}'}}:
        {model:"custom",choices:[{message:{content:'{"ok":true}'}}]}));
    }).listen(0, "127.0.0.1"),
  );
  try{
    const base="http://127.0.0.1:"+port;
    vi.stubEnv("OLLAMA_BASE_URL",base);
    vi.stubEnv("LLM_PROVIDER","ollama");
    vi.stubEnv("LLM_MODEL","local");
    vi.stubEnv("LLM_FALLBACK_PROVIDERS","openrouter@"+writer);
    expect(routePlan("analysis")[1].eligible).toBe(false);
    expect((await routedJSON("analysis","s","i")).error).toBe("disabled");
    remote=false;
    expect((await routedJSON("analysis","s","i")).data).toEqual({ok:true});
    expect(calls.map(c=>c.url)).toEqual(["/api/show","/api/show","/api/chat"]);
    expect(calls.every(c=>!c.auth)).toBe(true);
    vi.stubEnv("LLM_PROVIDER","compatible");
    vi.stubEnv("LLM_FREE_ONLY","false");
    vi.stubEnv("COMPATIBLE_BASE_URL",base+"/v1");
    vi.stubEnv("COMPATIBLE_API_KEY","dedicated");
    vi.stubEnv("OPENAI_API_KEY","different");
    vi.stubEnv("LLM_FALLBACK_PROVIDERS","");
    expect((await routedJSON("brief","s","i")).data).toEqual({ok:true});
    expect(calls.at(-1)).toEqual({url:"/v1/chat/completions",auth:"Bearer dedicated"});
  }finally{server.close();server.closeAllConnections();}
});

it("uses confirmed free accounts, honors Retry-After and keeps paid and zero-quota models blocked",async()=>{
  vi.stubEnv("GROQ_API_KEY","fake");
  vi.stubEnv("GEMINI_API_KEY","fake");
  vi.stubEnv("LLM_PROVIDER","groq");
  vi.stubEnv("LLM_MODEL","openai/gpt-oss-120b");
  vi.stubEnv("LLM_FALLBACK_PROVIDERS","gemini@gemini-3.5-flash-lite");
  vi.stubEnv("GROQ_FREE_TIER","false");
  vi.stubEnv("GEMINI_FREE_TIER","false");
  expect(aiReady()).toBe(false);
  vi.stubEnv("GROQ_FREE_TIER","true");
  vi.stubEnv("GEMINI_FREE_TIER","true");
  const send=vi.fn().mockResolvedValueOnce(new Response(null,{status:429,headers:{"retry-after":"60"}}))
    .mockImplementation(async()=>answer("gemini-3.5-flash-lite"));
  vi.stubGlobal("fetch",send);
  expect((await requestJSON("gemini","s","i",100,"gemini-4-carbon")).error).toBe("disabled");
  expect((await requestJSON("groq","s","i",100,"paid/model")).error).toBe("disabled");
  for(const role of ["analysis","brief"] as const){
    expect((await routedJSON(role,"s","i")).stats.provider).toBe("gemini");
  }
  expect(send).toHaveBeenCalledTimes(3);
  expect(providerStatus().localUsage.find(x=>x.id.startsWith("groq/"))?.retryAfterMs).toBeGreaterThan(0);
});

it("enforces rolling account ceilings before dispatch and reconciles token reservations",async()=>{
  const {FreeQuota}=await import("../../src/server/infrastructure/llm/free-quota.js");
  const q=new FreeQuota(),id="groq/openai/gpt-oss-20b";
  const first=q.reserve(id,8000,0)!;
  expect(q.reserve(id,1,0)).toBeUndefined();
  first.settle(10);
  for(let i=1;i<10;i++) expect(q.reserve(id,10,0)).toBeDefined();
  expect(q.reserve(id,10,1)).toBeUndefined();
  for(let i=10;i<100;i++) expect(q.reserve(id,10,i*60000)).toBeDefined();
  expect(q.reserve(id,10,6000000)).toBeUndefined();
  expect(q.reserve(id,10,86400000)).toBeDefined();
  const other=new FreeQuota();
  for(let i=0;i<25;i++) expect(other.reserve(id,8000,i*60000)).toBeDefined();
  expect(other.reserve(id,1,25*60000)).toBeUndefined();
});
