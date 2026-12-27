import { runFullPipeline } from "../src/server/application/investigation-service.js";
import { preparePublication } from "../src/server/infrastructure/db/publication.js";
import { freeHighlights } from "../src/server/infrastructure/llm/highlights.js";
const args=process.argv.slice(2);
if (!args.includes("--live")) throw Error("Use --live followed by optional ticker symbols.");
const selected=[...new Set(args.filter(arg=>arg!=="--live").map(t=>t.toUpperCase()))];
if(selected.some(t=>!/^[A-Z0-9&.-]{1,24}$/.test(t))) throw Error("Invalid ticker");
for (const company of selected.length?selected:["WIPRO","AAPL","NVDA"]) {
  try {
    const {report}=preparePublication(await runFullPipeline(company),{runId:"local-"+company,publish:true});
    const result=await freeHighlights(report);
    console.log(JSON.stringify({company,period:report.version?.periodEnd,
      flags:report.anomalies?.map(item=>item.rule),coverage:report.signalCoverage,...result}));
    if(!result.pass) process.exitCode=1;
  } catch(e) {
    console.log(JSON.stringify({company,pass:false,code:"filing_unavailable",
      reason:e instanceof Error && /^(Unable to retrieve comparable|Filing source|SEC request)/.test(e.message)?e.message:"No usable filing."}));
    process.exitCode=1;
  }
}
