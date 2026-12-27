import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { Express } from "express";
import { listenOnFetchSafeServer } from "./safe-port.mjs";

const TEST_API_KEY = crypto.randomUUID();

async function run() {
  Object.assign(process.env,{
    NODE_ENV:"production", ENABLE_MODEL_BRIEFS:"false",
    FINVESTIGATE_V2_TURSO_URL:"", FINVESTIGATE_V2_TURSO_TOKEN:"", SQLITE_PATH:":memory:", VERCEL:"",
    LOG_LEVEL:"silent", API_SECRET_KEY:TEST_API_KEY, ALLOWED_ORIGINS:"http://localhost:3001",
  });
  const url = pathToFileURL(resolve("server-dist/server/api/server.js"));
  const { app }: { app: Express } = await import(url.href);
  const { server, port: PORT } = await listenOnFetchSafeServer(() => app.listen(0, "127.0.0.1"));
  console.log("Testing compiled app on loopback port",PORT);
  const checks = [];

  try {
    // 1. Health checks
    const h1 = await fetch(`http://127.0.0.1:${PORT}/health`);
    const h1Json = await h1.json();
    checks.push({
      name: "GET /health responds 200 with service info",
      pass: h1.status === 200 && h1Json.status === "ok",
    });

    const h2 = await fetch(`http://127.0.0.1:${PORT}/api/health`);
    const h2Json = await h2.json();
    checks.push({
      name: "GET /api/health responds 200 with service info",
      pass: h2.status === 200 && h2Json.status === "ok",
    });

    // 2. Frontend SPA serving from dist
    const rootRes = await fetch(`http://127.0.0.1:${PORT}/`);
    const rootText = await rootRes.text();
    checks.push({
      name: "GET / serves compiled index.html",
      pass: rootRes.status === 200 && rootText.toLowerCase().includes("<title>finvestigate") && rootText.includes("<div id=\"root\">"),
    });

    // Check static asset (extract asset url from index.html)
    const assetMatch = rootText.match(/\/assets\/[^"]+\.js/);
    if (assetMatch) {
      const assetRes = await fetch(`http://127.0.0.1:${PORT}${assetMatch[0]}`);
      checks.push({
        name: `Static JS asset ${assetMatch[0]} serves 200`,
        pass: assetRes.status === 200 && assetRes.headers.get("content-type")?.includes("javascript"),
      });
    }

    // 3. API investigations
    const nvdaRes = await fetch(`http://127.0.0.1:${PORT}/api/investigations/NVDA`);
    const nvdaJson = await nvdaRes.json();
    if (!nvdaRes.ok) throw Error("NVDA returned HTTP " + nvdaRes.status + " " + nvdaJson.error);
    checks.push({
      name: "GET /api/investigations/NVDA returns complete investigation data",
      pass: nvdaRes.status === 200 && nvdaJson.company === "NVDA" && nvdaJson.facts?.length > 0 && nvdaJson.calculations?.length > 0 && !nvdaJson.debate && !nvdaJson.forensics && !nvdaJson.verificationStats && nvdaJson.facts.every((f:any)=>f.provenance && f.accessionNumber),
    });

    const cachedNvda = await (await fetch(`http://127.0.0.1:${PORT}/api/investigations/NVDA`)).json();
    const accrual = nvdaJson.calculations.find((c:any) => c.metric === "sloan_accrual_ratio");
    checks.push({
      name: "NVDA accrual ratio uses four reported inputs and survives a cache hit",
      pass: accrual?.inputFactIds.length === 4 && Math.abs(accrual.value - 17349 / 159202) < 1e-12 &&
        nvdaJson.runId === cachedNvda.runId &&
        JSON.stringify(nvdaJson.screening) === JSON.stringify(cachedNvda.screening) &&
        cachedNvda.calculations.some((c:any) => c.calcId === accrual.calcId && c.value === accrual.value),
    });
    const infy = await (await fetch(`http://127.0.0.1:${PORT}/api/investigations/INFY`)).json();
    checks.push({
      name: "Infosys accruals use consolidated assets and three unsupported scores remain withheld",
      pass: infy.screening?.length === 4 && infy.screening.filter((s:any) => s.reasons.length && !s.calcId).length === 3 &&
        infy.calculations.some((c:any)=>c.metric==="sloan_accrual_ratio" && c.value === -4512/152435),
    });

    const aaplRes = await fetch(`http://127.0.0.1:${PORT}/api/investigations/AAPL`);
    const aaplJson = await aaplRes.json();
    checks.push({
      name: "GET /api/investigations/AAPL returns complete investigation data",
      pass: aaplRes.status === 200 && aaplJson.company === "AAPL" && aaplJson.facts?.length > 0,
    });

    checks.push({
      name:"Apple signals and both new scores link to reported inputs",
      pass:aaplJson.findings?.length === 2 && aaplJson.findings.every((f:any)=>f.calculationRefs.every((id:string)=>
        aaplJson.calculations.some((c:any)=>c.calcId===id))) &&
        aaplJson.calculations.some((c:any)=>c.metric==="piotroski_f_score" && c.value===7) &&
        aaplJson.calculations.some((c:any)=>c.metric==="beneish_m_score" && Math.abs(c.value+2.228832)<1e-6),
    });
    const intel = await (await fetch(`http://127.0.0.1:${PORT}/api/investigations/INTC`)).json();
    checks.push({
      name:"Intel Z-score has a dated price and traced manufacturing inputs",
      pass:intel.facts.some((f:any)=>f.metric==="closingPrice" && f.provenance.asOf==="2025-12-26") &&
        intel.calculations.some((c:any)=>c.metric==="altman_z_score" && Math.abs(c.value-2.072998)<1e-6),
    });

    const base = `http://127.0.0.1:${PORT}/api/investigations`;
    const history = await (await fetch(base + "/NVDA/versions")).json();
    const saved = await (await fetch(base + "/NVDA/versions/" + nvdaJson.runId)).json();
    const wrongIssuer = await fetch(base + "/AAPL/versions/" + nvdaJson.runId);
    checks.push({
      name: "Version list and exact historical report are scoped to the issuer",
      pass: history.versions.length === 1 && history.versions[0].current &&
        history.versions[0].runId === saved.runId && JSON.stringify(saved) === JSON.stringify(nvdaJson) &&
        wrongIssuer.status === 404,
    });
    const denied = await fetch(base + "/NVDA/refresh", {method:"POST"});
    const domestic = await fetch(base + "/INFY/refresh", {method:"POST",headers:{"X-API-Key":TEST_API_KEY}});
    checks.push({
      name:"Refresh requires production credentials and rejects unsupported domestic refreshes",
      pass: denied.status === 401 && domestic.status === 422 && history.canRefresh === false,
    });

    const ready = await fetch("http://127.0.0.1:"+PORT+"/api/ready");
    checks.push({name:"Production database is readable and release metadata matches",
      pass:ready.ok && (await ready.json()).status === "ready" && h1Json.version === "2.0.0-rc.2"});
    const deepLink = await fetch("http://127.0.0.1:"+PORT+"/company/NVDA/lineage?version="+saved.runId);
    checks.push({name:"A saved Evidence URL reloads the client",pass:deepLink.ok && (await deepLink.text()) === rootText});
    const endpoint = base+"/NVDA/versions/"+saved.runId;
    const fact = saved.facts.find((f:any) => f.metric === "revenue");
    const check = (metric:string) => fetch(endpoint+"/check",{method:"POST",
      headers:{"Content-Type":"application/json",Origin:"http://localhost:3001"},
      body:JSON.stringify({company:saved.company,runId:saved.runId,
        current:{refId:fact.factId,type:"FACT",metric,unit:fact.unit,value:fact.value,period:fact.period}})});
    const valid = await check("revenue");
    const invalid = await check("netIncome");
    checks.push({name:"A correct amount passes and the same amount for a different metric fails",
      pass:valid.ok && (await valid.json()).pass && invalid.status === 422 && (await invalid.json()).code === "metric"});
    const options = {method:"POST",body:JSON.stringify({provider:"groq"}),headers:{"Content-Type":"application/json"}};
    const unauthorized = await fetch(endpoint+"/brief",options);
    const disabled = await fetch(endpoint+"/brief",{...options,headers:{...options.headers,"X-API-Key":TEST_API_KEY}});
    checks.push({name:"AI generation requires authorization and opt-in",pass:unauthorized.status === 401 && disabled.status === 503});
    // 4. Verification stats
    const statsRes = await fetch(`http://127.0.0.1:${PORT}/api/verification-stats?ticker=NVDA`);
    const statsJson = await statsRes.json();
    checks.push({
      name: "GET /api/verification-stats?ticker=NVDA does not publish ticker-wide rates",
      pass: statsRes.status === 410 && !statsJson.production,
    });

    // 5. Unknown API route returns 404 JSON
    const notFoundRes = await fetch(`http://127.0.0.1:${PORT}/api/nonexistent-route-12345`);
    const notFoundJson = await notFoundRes.json();
    checks.push({
      name: "GET /api/nonexistent-route returns HTTP 404 JSON",
      pass: notFoundRes.status === 404 && notFoundJson.error !== undefined,
    });

    // 6. Adversarial Attack Endpoint Security in Production
    // A: Unauthorized request fails with 401
    const unauthAttack = await fetch(`http://127.0.0.1:${PORT}/api/investigations/NVDA/attack`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scenario: "fabricated_id" }),
    });
    checks.push({
      name: "POST /api/investigations/NVDA/attack without API key returns 401 Unauthorized in production",
      pass: unauthAttack.status === 401,
    });

    // B: Authenticated request succeeds and intercepts injection
    const authAttack = await fetch(`http://127.0.0.1:${PORT}/api/investigations/NVDA/attack`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": TEST_API_KEY,
      },
      body: JSON.stringify({ scenario: "fabricated_id" }),
    });
    const authJson = await authAttack.json();
    checks.push({
      name: "POST /api/investigations/NVDA/attack with valid API key intercepts attack with atomic fallback",
      pass: authAttack.status === 200 && authJson.scenario === "fabricated_id" && authJson.atomicFallbackEngaged === true,
    });

    // C: Cross-company attack scenario
    const crossAttack = await fetch(`http://127.0.0.1:${PORT}/api/investigations/NVDA/attack`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": TEST_API_KEY,
      },
      body: JSON.stringify({ scenario: "cross_company" }),
    });
    const crossJson = await crossAttack.json();
    checks.push({
      name: "POST /api/investigations/NVDA/attack cross_company attack triggers fail_cross_company",
      pass: crossAttack.status === 200 && crossJson.resultCode === "fail_cross_company",
    });

  } finally {
    console.log("Shutting down production server...");
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const done = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(forceTimer);
        clearTimeout(timeoutTimer);
        if (err) reject(err);
        else resolve();
      };
      // Register close/error handlers before calling close() to avoid missing synchronous close.
      server.once("close", () => done());
      server.once("error", (err) => done(err));
      const forceTimer = setTimeout(() => {
        server.closeAllConnections?.();
      }, 250);
      const timeoutTimer = setTimeout(() => {
        done(new Error("Production server failed to shut down within 5000ms."));
      }, 5000);
      forceTimer.unref();
      timeoutTimer.unref();
      server.close((err) => {
        if (err) done(err);
      });
      server.closeIdleConnections?.();
    });
    console.log("Server stopped.");
  }

  console.log("\n===============================================================");
  console.log("VERIFICATION RESULTS:");
  console.log("===============================================================");
  let allPassed = true;
  for (const c of checks) {
    const status = c.pass ? "[PASS]" : "[FAIL]";
    if (!c.pass) allPassed = false;
    console.log(`${status} ${c.name}`);
  }
  console.log("===============================================================");

  if (!allPassed) {
    process.exit(1);
  }
  console.log("ALL PRODUCTION CHECKS PASSED!");
}

run().catch((err) => {
  console.error("Verification suite failed:", err);
  process.exit(1);
});
