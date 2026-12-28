import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listenOnFetchSafeServer } from "../../scripts/safe-port.mjs";
import { app } from "../../src/server/api/server.js";
import { loadInvestigation } from "../../src/server/application/evidence-store.js";
import { TursoAdapter } from "../../src/server/infrastructure/db/turso-adapter.js";
import { SqliteAdapter } from "../../src/server/infrastructure/db/sqlite-adapter.js";
import { setRepositoryForTest } from "../../src/server/infrastructure/db/repository.js";
import { freeOnly, privateMode, requestJSON, routedJSON } from "../../src/server/infrastructure/llm/provider.js";
import { parsePrivateAIConfig, parsePublicAIConfig, verifyCachedDebate } from "../../src/server/infrastructure/llm/public-ai-store.js";
import { makeStructuredMockBody } from "./debate-mock.js";

const localFetch = globalThis.fetch;
const writer = "gpt-4o-mini-2024-07-18";
const judge = "gpt-4o-2024-08-06";
const auth = { Authorization: "Bearer test-server" };
function configure(overrides: Record<string, string | undefined> = {}) {
  for (const [key, value] of Object.entries({
    LLM_FREE_ONLY: "false", LLM_ALLOW_PAID: "true",
    ENABLE_MODEL_DEBATES: "true", API_SECRET_KEY: "test-server",
    OPENAI_API_KEY: "test-provider", GEMINI_API_KEY: "test-gemini",
    LLM_BULL_PROVIDER: "openai", LLM_BULL_MODEL: writer,
    LLM_BEAR_PROVIDER: "gemini", LLM_BEAR_MODEL: "gemini-2.5-pro",
    LLM_JUDGE_PROVIDER: "openai", LLM_JUDGE_MODEL: judge,
    ...overrides,
  })) vi.stubEnv(key, value);
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  setRepositoryForTest(null);
});

it("defaults to free and never grants a CLI, brief, override or forged pin paid access", async () => {
  expect(freeOnly()).toBe(true);
  const send = vi.fn();
  vi.stubGlobal("fetch", send);
  configure();
  expect(privateMode()).toBe("paid_authenticated");
  expect(parsePublicAIConfig().ok).toBe(false);
  expect((await requestJSON("openai", "s", "i", 100, writer)).error).toBe("disabled");
  for (const role of ["analysis","brief","review","evaluation","bull","bear","judge"] as const) {
    expect((await routedJSON(role, "s", "i", 100, writer)).error).toBe("disabled");
    expect((await routedJSON(role, "s", "i", 100, undefined, undefined, undefined, {
      pinnedRoute: { provider: "openai", model: writer }, maxTokensCap: 768, maxPromptBytes: 6000,
      privateGrant: {mode: "paid_authenticated"}, dispatchGuard: () => true,
    })).error).toBe("disabled");
  }
  expect(send).not.toHaveBeenCalled();
});

it.each([
  ["LLM_FREE_ONLY", undefined], ["LLM_FREE_ONLY", "true"], ["LLM_FREE_ONLY", "False"],
  ["LLM_ALLOW_PAID", undefined], ["LLM_ALLOW_PAID", "TRUE"], ["LLM_ALLOW_PAID", "false"],
  ["PUBLIC_FREE_AI_DEBATE", "true"], ["PUBLIC_FREE_AI_DEBATE", "invalid"],
  ["LOCAL_FREE_AI", "true"], ["LOCAL_PAID_AI", "true"], ["VERCEL", "1"], ["VERCEL_ENV", "preview"],
  ["LLM_OFFLINE", "true"], ["LLM_PROVIDER", "ollama"], ["API_SECRET_KEY", ""],
  ["ENABLE_MODEL_DEBATES", undefined], ["LLM_BEAR_PROVIDER", undefined], ["LLM_JUDGE_MODEL", ""],
  ["LLM_JUDGE_MODEL", writer], ["LLM_BEAR_MODEL", "gemini-2.5-auto"], ["LLM_BULL_PROVIDER", "compatible"],
  ["LLM_BULL_MODEL", "openrouter/auto"], ["OPENAI_API_KEY", ""], ["GEMINI_FREE_TIER", "true"],
  ["OPENAI_BASE_URL", "https://example.invalid/v1"], ["LLM_FALLBACK_PROVIDERS", "openai@gpt-4o"],
  ["LLM_REVIEW_FALLBACK_PROVIDERS", "openai@gpt-4o"], ["LLM_BEAR_FALLBACK_MODEL", writer],
  ["LLM_BULL_FALLBACK_PROVIDER", "gemini"], ["LLM_JUDGE_FALLBACK_MODEL", writer],
  ["LLM_ATTEMPT_TIMEOUT_MS","oops"], ["PUBLIC_AI_MAX_TOKENS_PER_STAGE", "2049"], ["PUBLIC_AI_PER_CLIENT_DAILY_RUNS", "1"],
  ["PUBLIC_AI_PER_MODEL_MINUTE_REQUESTS", "0"], ["PUBLIC_AI_PER_RUN_TIMEOUT_MS", "90001"],
] as const)("rejects missing, conflicting or unsafe private setting %s=%s", (key, value) => {
  configure({ [key]: value });
  expect(parsePrivateAIConfig("paid_authenticated").ok).toBe(false);
  expect(parsePrivateAIConfig("paid_local").ok).toBe(false);
});

describe("paid debate over the same HTTP route used by the app", () => {
  let db: SqliteAdapter;
  let origin: string, url: string;
  const send = vi.fn(async (_target: RequestInfo | URL, init?: RequestInit) => {
    const { model, messages } = JSON.parse(String(init?.body));
    return Response.json(makeStructuredMockBody(model, messages[0].content, messages[1].content));
  });
  const post = (headers: Record<string,string> = auth, body = {}) => localFetch(url, {
    method:"POST", headers: {"Content-Type":"application/json", ...headers}, body:JSON.stringify(body),
  });
  const get = async (headers = {}) => (await localFetch(url, {headers})).json();
  beforeEach(async () => {
    configure();
    db = new SqliteAdapter(":memory:");
    await db.init();
    await db.seedCuratedData();
    setRepositoryForTest(db);
    const report = await loadInvestigation("NVDA");
    const { server, port } = await listenOnFetchSafeServer(() => app.listen(0, "127.0.0.1"));
    origin = "http://127.0.0.1:" + port;
    url = origin + "/api/investigations/NVDA/versions/" + report.runId + "/debate";
    vi.stubEnv("ALLOWED_ORIGINS", origin);
    vi.stubGlobal("fetch", send.mockClear());
    return async () => { server.close(); server.closeAllConnections(); await db.close(); };
  });

  it("requires server auth, charges one admission, checks every pin and isolates private cached evidence", async () => {
    vi.stubEnv("PUBLIC_AI_GLOBAL_DAILY_RUNS", "1");
    expect((await get()).aiStatus).toMatchObject({enabled:true, freeOnly:false, canRunFromBrowser:false});
    expect((await post({})).status).toBe(401);
    expect((await post({"X-API-Key":"wrong"})).status).toBe(401);
    expect((await post({...auth, Origin:origin})).status).toBe(403);
    expect((await post(auth,{model:judge})).status).toBe(400);
    expect(send).not.toHaveBeenCalled();
    const admission = vi.spyOn(db, "acquirePublicDebateAdmission");
    const result = await post();
    expect(result.status).toBe(200);
    const response = await result.json();
    expect(response).toMatchObject({mode:"ai_verified",status:"complete",aiStatus:{freeOnly:false,canRunFromBrowser:false}});
    expect(JSON.stringify(response)).not.toMatch(/test-provider|test-server|test-gemini/);
    expect(send.mock.calls.map(([target, init]) => {
      const body = JSON.parse(String(init?.body));
      expect(init?.redirect).toBe("error");
      expect(init?.headers).toMatchObject({Authorization: body.model === "gemini-2.5-pro" ? "Bearer test-gemini" : "Bearer test-provider"});
      return [new URL(String(target)).host, body.model, body.max_tokens];
    })).toEqual([["api.openai.com", writer, 768],["generativelanguage.googleapis.com","gemini-2.5-pro",1024],
      ["api.openai.com", judge,1024]]);
    expect((await get(auth)).mode).toBe("ai_verified");
    expect((await get()).mode).toBe("deterministic_fallback");
    expect((await post({"X-API-Key":"test-server"})).status).toBe(200);
    const report = await loadInvestigation("NVDA");
    expect(await db.readRecentPublicDebateCacheEntriesForRun("NVDA",report.runId!,10)).toEqual([]);
    expect(await db.readLatestPublicDebateCacheForRun("NVDA",report.runId!)).toBeNull();
    const key = admission.mock.calls[0][0].cacheKey;
    const state = await db.getPublicAIState(key);
    const row = {cacheKey:key, fingerprintJson:state.cachedFingerprintJson!, responseJson:state.cachedResponseJson!};
    const config = parsePrivateAIConfig("paid_authenticated");
    if (!config.ok) throw Error(config.reason);
    const context = {cacheKey:row.cacheKey,fingerprintJson:row.fingerprintJson,expectedRoutes:config.config.routes};
    expect(verifyCachedDebate(row.responseJson,report,context)).toBeNull();
    const tampered = JSON.parse(row.responseJson);
    tampered.bullCase.arguments[0].statement = "Fabricated claim";
    expect(verifyCachedDebate(JSON.stringify(tampered), report, {...context,privateMode:"paid_authenticated"})).toBeNull();
    vi.stubEnv("LLM_BULL_MODEL", "gpt-4.1-mini-2025-04-14");
    expect((await get(auth)).mode).toBe("deterministic_fallback");
    expect((await post()).status).toBe(429);
    configure({LOCAL_PAID_AI:"true", HOST:"127.0.0.1", ENABLE_MODEL_DEBATES:"false", API_SECRET_KEY:""});
    expect((await get()).mode).toBe("deterministic_fallback");
    vi.stubEnv("LOCAL_PAID_AI","false");
    vi.stubEnv("LLM_FREE_ONLY","true");
    vi.stubEnv("LLM_ALLOW_PAID","false");
    expect((await get()).mode).toBe("deterministic_fallback");
    vi.stubEnv("PUBLIC_FREE_AI_DEBATE","true");
    expect((await get()).mode).toBe("deterministic_fallback");
    expect(send).toHaveBeenCalledTimes(3);
  });

  it("keeps identical model IDs separate across private and public caches on local libSQL", async () => {
    const store = new TursoAdapter({ url:"file::memory:" });
    try {
      await store.init();
      await store.seedCuratedData();
      setRepositoryForTest(store);
      const report = await loadInvestigation("NVDA");
      url = origin + "/api/investigations/NVDA/versions/" + report.runId + "/debate";
      configure({
        LLM_BULL_PROVIDER:"gemini", LLM_BULL_MODEL:"gemini-3.1-flash-lite",
        LLM_BEAR_PROVIDER:"gemini", LLM_BEAR_MODEL:"gemini-3.1-flash-lite",
        LLM_JUDGE_PROVIDER:"gemini", LLM_JUDGE_MODEL:"gemini-3.5-flash-lite",
      });
      expect((await post()).status).toBe(200);
      expect((await get(auth)).mode).toBe("ai_verified");
      expect(await store.readLatestPublicDebateCacheForRun("NVDA",report.runId!)).toBeNull();
      vi.stubEnv("LLM_FREE_ONLY","true");
      vi.stubEnv("LLM_ALLOW_PAID","false");
      vi.stubEnv("GEMINI_FREE_TIER","true");
      vi.stubEnv("PUBLIC_FREE_AI_DEBATE","true");
      expect((await get()).mode).toBe("deterministic_fallback");
      const publicRun = await post({Origin:origin});
      expect(publicRun.status).toBe(200);
      expect((await publicRun.json()).aiStatus.budgetNote).toContain("18 of 20 runs left");
      expect((await get()).mode).toBe("ai_verified");
      vi.stubEnv("PUBLIC_FREE_AI_DEBATE","false");
      vi.stubEnv("ENABLE_MODEL_DEBATES","false");
      expect((await get()).mode).toBe("ai_verified");
      expect(await store.readRecentPublicDebateCacheEntriesForRun("NVDA",report.runId!)).toHaveLength(1);
      expect(send).toHaveBeenCalledTimes(6);
    } finally {
      await store.close();
    }
  });

  it("prevents public and hosted dispatch despite flags, valid tokens or a local preview toggle", async () => {
    for (const value of [undefined,"true","false"]) {
      configure({PUBLIC_FREE_AI_DEBATE:"true",LLM_ALLOW_PAID:value,LOCAL_FREE_AI:"true",HOST:"127.0.0.1"});
      expect((await post({Origin:origin,...auth})).status).toBe(503);
      expect((await post({Origin:origin})).status).toBe(503);
      expect((await get()).aiStatus.canRunFromBrowser).toBe(false);
    }
    configure({PUBLIC_FREE_AI_DEBATE:"false",LOCAL_FREE_AI:"false",VERCEL:"1"});
    expect((await post()).status).toBe(503);
    expect(send).not.toHaveBeenCalled();
  });

  it("requires direct loopback, same origin and explicit confirmation for browser billing", async () => {
    configure({LOCAL_PAID_AI:"true", HOST:"127.0.0.1", ENABLE_MODEL_DEBATES:"false", API_SECRET_KEY:""});
    const headers = {Origin:origin, "X-Confirm-Paid-Debate":"true"};
    expect((await get()).aiStatus).toMatchObject({mode:"local_preview",freeOnly:false,canRunFromBrowser:true});
    for (const bad of [{Origin:origin}, {"X-Confirm-Paid-Debate":"true"}, {...headers,"Sec-Fetch-Site":"cross-site"},
      {...headers,"X-Forwarded-Host":"localhost"}, {...headers,Origin:"http://localhost:3001"}]) {
      expect((await post(bad as Record<string,string>)).status).toBe(403);
    }
    expect(send).not.toHaveBeenCalled();
    expect((await post(headers)).status).toBe(200);
    expect(send).toHaveBeenCalledTimes(3);
  });

  it.each(["quota","wrong model","policy change"] as const)("never substitutes a model on %s", async failure => {
    send.mockImplementationOnce(async (_, init) => {
      if (failure === "quota") return new Response(null,{status:429});
      if (failure === "policy change") vi.stubEnv("LLM_ALLOW_PAID","false");
      const {model, messages} = JSON.parse(String(init?.body));
      return Response.json(makeStructuredMockBody(failure === "wrong model" ? judge : model, messages[0].content, messages[1].content));
    });
    const res = await post();
    expect(res.status).toBe(failure === "quota" ? 429 : 503);
    expect((await res.json()).mode).not.toBe("ai_verified");
    expect(send).toHaveBeenCalledTimes(1);
    expect((await get(auth)).mode).toBe("deterministic_fallback");
  });
});
