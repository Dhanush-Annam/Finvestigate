import { strict as assert } from "node:assert";
import { mkdtemp, rm } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SqliteAdapter } from "../src/server/infrastructure/db/sqlite-adapter.js";
import { TursoAdapter } from "../src/server/infrastructure/db/turso-adapter.js";
import { setRepositoryForTest } from "../src/server/infrastructure/db/repository.js";
import { loadInvestigation, readVersion, reportHistory } from "../src/server/application/evidence-store.js";
import { checkAssertion } from "../src/server/domain/assertions.js";
import { pointFor } from "../src/shared/assertions.js";

const tickers = ["NVDA","AAPL","INTC","INFY","TCS"];
const rounds = 5;
const repeats = 5;

function summary(values:number[]) {
  const sorted = [...values].sort((a,b) => a-b);
  const percentile = (p:number) => Number(sorted[Math.ceil(p * sorted.length) - 1].toFixed(3));
  return {samples:sorted.length,medianMs:percentile(0.5),p95Ms:percentile(0.95)};
}

async function time<T>(measurements:number[], work:() => Promise<T>) {
  const start = performance.now();
  const result = await work();
  measurements.push(performance.now()-start);
  return result;
}

async function benchmark(driver:"sqlite" | "libsql", directory:string) {
  const fresh:number[] = [], cached:number[] = [], reopened:number[] = [];
  const validations = {accepted:0,rejected:0};
  for (let i=0; i<rounds; i++) {
    const path = join(directory,driver+i+".db").replaceAll("\\","/");
    const db = driver === "sqlite" ? new SqliteAdapter(path) : new TursoAdapter({url:"file:"+encodeURI(path).replaceAll("#","%23").replaceAll("?","%3F").replaceAll("%5C","/")});
    try {
      await db.init();
      setRepositoryForTest(db);
      for (const ticker of tickers) {
        const report = await time(fresh,()=>loadInvestigation(ticker));
        const runId = report.runId!;
        for (let j=0;j<repeats;j++) {
          assert.deepEqual(await time(cached,()=>loadInvestigation(ticker)),report);
          assert.deepEqual(await time(reopened,()=>readVersion(ticker,runId)),report);
        }
        assert.equal((await reportHistory(ticker)).length,1);
        if (i === 0) {
          for (const row of [...report.facts,...report.calculations]) {
            if (row.value === null) continue;
            const current = pointFor(row);
            const claim = {company:ticker,runId,current};
            assert.equal(checkAssertion(report,claim).pass,true,current.refId);
            validations.accepted++;
            const variants = [
              {company:"OTHER"}, {runId:"stale"},
              ...[{metric:"wrong"}, {refId:"missing"}, {value:current.value+1},
                  {unit:current.unit==="USD"?"INR":"USD"},
                  {period:{...current.period,label:"FY1900"}}].map(change=>({current:{...current,...change}})),
            ];
            for (const variant of variants) {
              assert.equal(checkAssertion(report,{...claim,...variant}).pass,false);
              validations.rejected++;
            }
          }
        }
      }
    } finally {
      setRepositoryForTest(null);
      await db.close();
    }
  }
  return {driver,fresh:summary(fresh),cached:summary(cached),savedVersion:summary(reopened),validations};
}

globalThis.fetch = async () => { throw Error("Network disabled for local release benchmark."); };
// Windows libSQL can retain native file handles until the owning process exits.
// The parent owns the temporary directory and deletes it only after worker exit.
if (process.argv[2] === "--worker" && process.argv[3]) {
  const results = [await benchmark("sqlite",process.argv[3]),await benchmark("libsql",process.argv[3])];
  console.log(JSON.stringify({date:new Date().toISOString(),node:process.version,platform:process.platform,
  arch:process.arch,tickers,rounds,repeats,results},null,2));
} else {
  const directory = await mkdtemp(join(tmpdir(),"finvestigate-benchmark-"));
  try {
    const child = spawnSync(process.execPath,["--import","tsx",fileURLToPath(import.meta.url),"--worker",directory],
      {stdio:"inherit"});
    if (child.error) throw child.error;
    if (child.status !== 0) throw Error("Benchmark worker failed with status "+child.status);
  } finally {
    await rm(directory,{recursive:true,force:true,maxRetries:5});
  }
}
