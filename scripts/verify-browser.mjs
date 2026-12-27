import {chromium} from "playwright";
import {createServer} from "node:http";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {listenOnFetchSafeServer} from "./safe-port.mjs";

// Bind locally on a Fetch-safe free port before loading the app so CORS matches this run.
const {server,port}=await listenOnFetchSafeServer(()=>createServer().listen(0,"127.0.0.1"));
const url="http://127.0.0.1:"+port;
let browser;
try {
  Object.assign(process.env,{VITEST:"1",LOCAL_PAID_AI:"false",LLM_ALLOW_PAID:"false",PUBLIC_FREE_AI_DEBATE:"false",
    ENABLE_MODEL_DEBATES:"false",NODE_ENV:"production",VERCEL:"",FINVESTIGATE_V2_TURSO_URL:"",
    FINVESTIGATE_V2_TURSO_TOKEN:"",SQLITE_PATH:":memory:",LOG_LEVEL:"silent",ALLOWED_ORIGINS:url,API_SECRET_KEY:""});
  Object.assign(process.env,{HOST:"127.0.0.1",LOCAL_FREE_AI:"true",LLM_FREE_ONLY:"true",LLM_OFFLINE:"false",
    LLM_PROVIDER:"openrouter",OPENROUTER_API_KEY:"browser-test",LLM_MODEL:"test/writer:free",
    LLM_FALLBACK_PROVIDERS:"openrouter@test/backup:free",LLM_REVIEW_PROVIDER:"openrouter",
    LLM_REVIEW_MODEL:"test/reviewer:free",LLM_REQUIRE_INDEPENDENT_REVIEW:"true",LLM_REVIEW_FALLBACK_PROVIDERS:""});
  const original=globalThis.fetch;
  const attempts=[];
  const debateAttempts=[];
  let nvdaForMock=null;
  globalThis.fetch=async (target,init)=>{
    if(new URL(target).origin===url) return original(target,init);
    const paid = process.env.LOCAL_PAID_AI === "true";
    assert.equal(target,paid ? "https://api.openai.com/v1/chat/completions" : "https://openrouter.ai/api/v1/chat/completions");
    const {model,provider,messages}=JSON.parse(init.body);
    if (!paid) assert.equal(provider.max_price.request,0);
    const system=messages?.[0]?.content || "";
    if(system.includes("Stage 1 (Bull)") || system.includes("Stage 2 (Bear)") || system.includes("Stage 3 (Judge)")){
      debateAttempts.push(model);
      const userInput=JSON.parse(messages?.[1]?.content || "{}");
      let payload;
      if(system.includes("Stage 1 (Bull)")){
        const pick=(needle)=>userInput.bullCandidates.find(c=>c.summary.includes(needle))?.id;
        const selected=[pick("Revenue increased"),pick("Net income increased"),pick("Piotroski"),pick("Beneish")].filter(Boolean);
        payload={stance:"supported",selectedIds:selected.length?selected:userInput.bullCandidates.slice(0,2).map(c=>c.id)};
      } else if(system.includes("Stage 2 (Bear)")){
        const picks=userInput.bearCandidates.slice(0,2);
        const challenges=[...new Set(picks.flatMap(p=>p.challengesBullIds))].slice(0,4);
        payload=picks.length?{stance:"supported",selectedIds:picks.map(p=>p.id),challengesBullIds:challenges}:{stance:"insufficient_evidence",selectedIds:[],challengesBullIds:[]};
      } else {
        const hasBull=userInput.bullCase.selected.length>0;
        const hasBear=userInput.bearCase.selected.length>0;
        const balance=hasBull&&hasBear?"equivalent":hasBull?"bull_stronger":"insufficient_evidence";
        const topic=userInput.questionOptions.find(q=>q.topic==="signal_divergence")||userInput.questionOptions[0];
        payload={balance,evidenceQuality:"HIGH",weighedBullIds:userInput.bullCase.selected.slice(0,4).map(x=>x.id),weighedBearIds:userInput.bearCase.selected.slice(0,4).map(x=>x.id),unresolvedQuestionTopic:topic.topic,questionEvidenceIds:topic.evidenceOptions.slice(0,4).map(e=>e.id)};
      }
      return Response.json({model,choices:[{message:{content:JSON.stringify(payload)}}]});
    }
    attempts.push(model);
    if(model==="test/writer:free") return new Response(null,{status:429});
    const data=model==="test/reviewer:free"?{concern:true,question:true}:{
      concern:"Receivables grew faster than revenue, so collections warrant scrutiny.",
      question:"Did collection terms change during the year?"};
    return Response.json({model,choices:[{message:{content:JSON.stringify(data)}}]});
  };
  const {app}=await import("../server-dist/server/api/server.js");
  server.on("request",app);
  browser=await chromium.launch({channel:process.env.BROWSER_CHANNEL || "chrome",headless:true});
  const p=await browser.newPage();
  const errors=[];
  p.on("pageerror",error=>errors.push(error.message));
  await p.route("**/*",route=>new URL(route.request().url()).origin===url ? route.continue() : route.abort());
await p.goto(url);
await p.getByRole('combobox').fill('AAPL');
await p.getByRole('option').first().click();
await p.locator('.ledger button').first().click();
await p.getByRole('dialog').waitFor();await p.keyboard.press('Escape');
await p.locator('.signal-link').click();await p.locator('.finding-title').first().waitFor();
await p.getByRole('button',{name:'Evidence',exact:true}).click();
await p.getByLabel('Filter evidence').fill('revenue');
await p.getByLabel('Fiscal year').selectOption('FY2025');
assert.equal(await p.locator('main .line').count(),1);
await p.getByText('Try a claim check').click();
for(const [amount,expected] of [['416161000000','Matched'],['416161000001','Rejected']]){
await p.getByLabel('Full amount in USD').fill(amount);
await p.getByText('Check against saved evidence').click();
await p.locator('.assertion-demo [role=status]').filter({hasText:expected}).waitFor();
}
console.log('Search, annual table, signals, filters, custom checks passed');
for(const [ticker,width] of [['NVDA',390],['AAPL',1440],['WIPRO',390],['INFY',320],['TCS',768],['INTC',390]]){
await p.setViewportSize({width,height:900});await p.goto(url+'/company/'+ticker+'/lineage');
await p.getByRole("button",{name:"Overview",exact:true}).click();
await p.waitForSelector(".plot");
await p.getByRole("button",{name:"Evidence",exact:true}).click();
const btn=name=>p.getByRole('button',{name,exact:true});
for(const w of [320,390,768,1440]){
await p.setViewportSize({width:w,height:900});
for(const name of ['Overview','Signals','Methods','Evidence']){
await btn(name).click();await p.locator('nav [aria-current=page]').filter({hasText:name}).waitFor();
const overflow=await p.evaluate(()=>document.documentElement.scrollWidth-innerWidth);
assert.equal(overflow,0);
}}
const data=await (await p.request.get(url+'/api/investigations/'+ticker)).json();
await btn('Signals').click();
assert.equal(await p.locator('main.workspace section article').count(),data.findings.length);
for (const item of data.findings){
const article=p.locator('main.workspace section article').filter({hasText:item.claim});
assert.equal(await article.count(),1);
for(const [i,id] of item.calculationRefs.entries()){
await article.locator('button').nth(i).click();
assert((await p.locator('dialog').innerText()).includes(id));
await p.keyboard.press('Escape');
}}
console.log('signals',ticker,data.findings.length,data.signalCoverage);
await btn('Methods').click();
for(const screen of data.screening){
const article=p.locator('main.workspace article').filter({hasText:screen.name});
if(screen.calcId){
await article.locator('button').click();
const calc=data.calculations.find(c=>c.calcId===screen.calcId);
const dialog=await p.locator('dialog').innerText();
assert(dialog.includes(calc.calcId));
assert(calc.inputFactIds.every(id=>dialog.includes(id)));
console.log('method',ticker,screen.name,calc.value,calc.inputFactIds.length);
await p.keyboard.press('Escape');
}else {await article.locator('summary').click();assert((await article.innerText()).includes(screen.reasons[0]));}
}
await btn('Overview').click();
await p.locator('.plot button').first().click();
await p.locator('dialog').waitFor();await p.keyboard.press('Escape');await p.locator('dialog').waitFor({state:'hidden'});
assert(await p.locator('.plot button').first().evaluate(b=>b===document.activeElement));
await btn('Export').click();
await p.evaluate(()=>{window.print=()=>{window.printed=document.body.classList.contains('summary-print')}});
await p.getByText('Print one-page summary').click();
await p.waitForFunction(()=>window.printed);
await p.evaluate(()=>document.body.classList.add('summary-print'));
assert((await p.pdf({format:'A4'})).length>1000);
await p.evaluate(()=>document.body.classList.remove('summary-print'));
await btn('Export').click();
const dl=p.waitForEvent('download');await p.getByText('Download Markdown',{exact:false}).click();
const md=readFileSync(await (await dl).path(),'utf8');
await p.keyboard.press('Escape');
const rows=await p.locator('.paper p').allTextContents();
assert(rows.every(r=>md.includes(r)));assert(data.findings.every(f=>md.includes(f.claim)));assert(md.includes(data.runId));

assert((await p.pdf({format:'A4'})).length>1000);
await btn('Evidence').click();
await p.getByText('Try a claim check').click();
for(const [sample,status] of [['Matching figure','Matched'],['Wrong currency','Rejected'],['Wrong metric','Rejected']]){
await p.getByRole('button',{name:sample}).click();
await p.getByText('Check against saved evidence').click();
await p.locator('.assertion-demo [role=status]').filter({hasText:status}).waitFor();
assert(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
console.log(ticker,sample,await p.locator('.assertion-demo [role=status]').innerText());
}

  console.log(ticker,"passed");
}
assert.deepEqual(attempts,[]);
await p.setViewportSize({width:320,height:780});
for(let pass=0;pass<2;pass++){
  await p.goto(url+"/company/WIPRO/overview");
  await p.getByText("AI company analysis",{exact:true}).click();
  await p.getByRole("button",{name:"Analyse company"}).click();
  await p.getByText(/collections warrant scrutiny/).waitFor({timeout:5000});
  const panel=p.locator(".ai-highlights");
  assert.match(await panel.innerText(),/test\/backup:free.*test\/reviewer:free/);
  assert.match(await panel.innerText(),/Earnings per unit of sales decreased/);
  assert(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  await panel.locator(".cite").first().click();
  assert(await p.locator("#analysis-source-1").evaluate(node=>node.open));
  assert.deepEqual(attempts,["test/writer:free","test/backup:free","test/reviewer:free"]);
}
const status=await (await original(url+"/api/ai/status")).json();
assert.equal(status.window.failures,1);
assert.equal(status.verification.accepted,1);
assert.equal(status.debateReady,true);
assert(!JSON.stringify(status).includes("browser-test"));
console.log("Mobile AI fallback, review, citations, status and cache passed");

// Browser test: local free-only 3-stage debate via mocked server provider (no secrets exposed)
nvdaForMock=await (await original(url+"/api/investigations/NVDA")).json();
await p.setViewportSize({width:390,height:844});
await p.goto(url+"/company/NVDA/debate");
await p.getByRole("heading",{name:"Bull vs. Bear debate"}).waitFor();
await p.getByRole("button",{name:"Run AI debate",exact:true}).click();
await p.locator(".debate-mode-badge").filter({hasText:"Verified AI Debate"}).waitFor({timeout:5000});
assert.match(await p.locator(".debate-quality-pill").innerText(),/Judge interpretation:/);
assert.equal(debateAttempts.length,3);
assert.equal(await p.evaluate(()=>document.documentElement.scrollWidth-innerWidth),0);
assert(!(await p.locator(".debate-panel").innerText()).includes("browser-test"));
// Reload verifies cache hit with no extra outbound provider call
await p.goto(url+"/company/NVDA/debate");
await p.locator(".debate-cache-note").filter({hasText:"Cached for this version"}).waitFor({timeout:5000});
assert.equal(debateAttempts.length,3);

// Browser test: AAPL verified debate UI polish (collapsed Piotroski/Beneish inputs, no raw IDs in text, expanded desktop+mobile, keyboard focus)
await p.setViewportSize({width:1440,height:900});
await p.goto(url+"/company/AAPL/debate");
await p.getByRole("button",{name:"Run AI debate",exact:true}).click();
await p.locator(".debate-mode-badge").filter({hasText:"Verified AI Debate"}).waitFor({timeout:5000});
const aaplText=await p.locator(".debate-panel").innerText();
assert(!/CALC-AAPL-|AAPL-REV-FY|AAPL-NETINCOME-FY/.test(aaplText),"Raw ref IDs leaked into visible AAPL debate text");
const inputToggles=p.locator(".debate-inputs-toggle");
assert((await inputToggles.count())>=2,"Expected collapsible source input toggles for Piotroski and Beneish");
assert.equal(await inputToggles.first().getAttribute("aria-expanded"),"false");
if (process.env.CLARITY_SHOTS) await p.screenshot({path:process.env.CLARITY_SHOTS+"/debate-after-AAPL-desktop.png",fullPage:true});
// Expand source inputs via keyboard, open an input chip, verify full raw ID in dialog, restore focus on Escape
await inputToggles.first().focus();
await p.keyboard.press("Enter");
assert.equal(await inputToggles.first().getAttribute("aria-expanded"),"true");
const firstInputChip=p.locator(".debate-inputs-grid .debate-evidence-btn").first();
await firstInputChip.focus();
await p.keyboard.press("Enter");
await p.getByRole("dialog").waitFor();
assert((await p.getByRole("dialog").innerText()).includes("AAPL-"),"Source dialog must show full raw reference ID");
await p.keyboard.press("Escape");
await p.getByRole("dialog").waitFor({state:"hidden"});
assert(await firstInputChip.evaluate(el=>el===document.activeElement),"Focus must return to expanded input chip");
assert.equal(await p.evaluate(()=>document.documentElement.scrollWidth-innerWidth),0,"AAPL expanded desktop overflow");
// Mobile check with expanded source inputs
await p.setViewportSize({width:390,height:844});
assert.equal(await p.evaluate(()=>document.documentElement.scrollWidth-innerWidth),0,"AAPL expanded mobile overflow");
if (process.env.CLARITY_SHOTS) await p.screenshot({path:process.env.CLARITY_SHOTS+"/debate-after-AAPL-mobile.png",fullPage:true});
// 320px zero overflow with expanded source inputs
await p.setViewportSize({width:320,height:844});
assert.equal(await p.evaluate(()=>document.documentElement.scrollWidth-innerWidth),0,"AAPL expanded 320px overflow");
await p.setViewportSize({width:1440,height:900});

// Browser test: authenticated-only mode must NOT render a Run AI button
await p.route("**/api/investigations/INTC/versions/*/debate",async route=>{
  const resp=await route.fetch();
  const body=await resp.json();
  body.aiStatus={enabled:true,ready:true,freeOnly:false,canRunFromBrowser:false,mode:"authenticated",reason:"Server-to-server authenticated AI mode is enabled."};
  await route.fulfill({response:resp,json:body});
});
await p.goto(url+"/company/INTC/debate");
await p.getByRole("heading",{name:"Bull vs. Bear debate"}).waitFor();
assert.equal(await p.getByRole("button",{name:/(Run|Retry|Re-run) AI debate/}).count(),0);
assert.match(await p.locator(".debate-control-bar").innerText(),/authenticated/i);
console.log("Browser local free-only debate mock, expanded AAPL evidence on desktop and mobile, cache, and auth-mode button guard passed");
// Exercise the actual paid loopback entry point, using only the mock above.
Object.assign(process.env, {
  LOCAL_FREE_AI:"false", LOCAL_PAID_AI:"true", LLM_FREE_ONLY:"false", LLM_ALLOW_PAID:"true",
  LLM_FALLBACK_PROVIDERS:"", OPENAI_API_KEY:"browser-test",
  LLM_BULL_PROVIDER:"openai", LLM_BULL_MODEL:"gpt-4o-mini-2024-07-18",
  LLM_BEAR_PROVIDER:"openai", LLM_BEAR_MODEL:"gpt-4o-mini-2024-07-18",
  LLM_JUDGE_PROVIDER:"openai", LLM_JUDGE_MODEL:"gpt-4o-2024-08-06",
});
const beforePaid=debateAttempts.length;
await p.goto(url+"/company/NVDA/debate");
const paidButton=p.getByRole("button",{name:"Run AI debate (paid)",exact:true});
await paidButton.waitFor({timeout:5000});
assert.match(await p.locator(".debate-control-bar").innerText(),/may charge your configured provider accounts/);
assert.equal(debateAttempts.length,beforePaid);
await paidButton.click();
await p.locator(".debate-mode-badge").filter({hasText:"Verified AI Debate"}).waitFor({timeout:5000});
assert.deepEqual(debateAttempts.slice(beforePaid),["gpt-4o-mini-2024-07-18","gpt-4o-mini-2024-07-18","gpt-4o-2024-08-06"]);
await p.reload();
await p.locator(".debate-mode-badge").filter({hasText:"Verified AI Debate"}).waitFor({timeout:5000});
assert.equal(await paidButton.count(),0);
assert.equal(debateAttempts.length,beforePaid+3);
console.log("Mocked paid loopback warning, explicit run and cache passed");
assert.deepEqual(errors,[]);
} finally {
  await browser?.close();
  server.close();
}
