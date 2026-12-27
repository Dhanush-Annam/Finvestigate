import { afterEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteAdapter } from "../../src/server/infrastructure/db/sqlite-adapter.js";
import { TursoAdapter } from "../../src/server/infrastructure/db/turso-adapter.js";
import { setRepositoryForTest } from "../../src/server/infrastructure/db/repository.js";
import { freshEnough, reusable } from "../../src/server/infrastructure/db/publication.js";
import { loadInvestigation, readVersion, reportHistory, runFullPipeline } from "../../src/server/application/evidence-store.js";
import * as edgar from "../../src/server/infrastructure/sources/live-edgar.js";

const json = (data: unknown) => JSON.parse(JSON.stringify(data));
const driverNames = ["sqlite","libsql"] as const;

afterEach(() => {
  vi.restoreAllMocks();
  setRepositoryForTest(null);
});

describe.each(driverNames)("%s immutable publications", driver => {
  async function open(file = ":memory:") {
    const db = driver === "sqlite" ? new SqliteAdapter(file) : new TursoAdapter({url:"file:"+encodeURI(file).replaceAll("#","%23").replaceAll("?","%3F").replaceAll("%5C","/")});
    await db.init();
    setRepositoryForTest(db);
    return db;
  }

  it("retains generated signals and their inputs through restart and export",async()=>{
    const file = join(tmpdir(),"signals-"+randomUUID()+".db").replaceAll("\\","/");
    let db = await open(file);
    try {
      const {reportSections} = await import("../../src/client/report.js");
      const apple = await loadInvestigation("AAPL");
      const clean = await loadInvestigation("NVDA");
      expect(apple.findings).toHaveLength(2);
      expect(clean.signalCoverage).toEqual({evaluated:6,unavailable:[]});
      expect(clean.findings).toEqual([]);
      const exported = reportSections(apple).flatMap(s=>s.rows).join("\n");
      for (const finding of apple.findings) {
        expect(exported).toContain(finding.claim);
        for (const id of finding.calculationRefs) {
          const calc = apple.calculations.find(c=>c.calcId===id)!;
          expect(exported).toContain(id);
          for (const input of calc.inputFactIds) expect(exported).toContain(input);
        }
      }
      await db.close();
      db = await open(file);
      for (const saved of [apple,clean]) {
        expect(await loadInvestigation(saved.company)).toEqual(saved);
        expect(await readVersion(saved.company,saved.runId!)).toEqual(saved);
      }
    } finally {
      await db.close();
      await unlink(file).catch(error=>{
        if (process.platform !== "win32" || error.code !== "EBUSY") throw error;
      });
    }
  });

  it("backs up ambiguous legacy pointers and chooses the most recent report once",async()=>{
    const db = driver === "sqlite" ? new SqliteAdapter(":memory:") : new TursoAdapter({url:"file::memory:"});
    const execute = async (sql:string) => {
      if (db instanceof TursoAdapter) return (await db.getClient().execute(sql)).rows;
      const stmt = (db as any).db.prepare(sql);
      if (stmt.reader) return stmt.all();
      stmt.run();
      return [];
    };
    try {
      await execute(`CREATE TABLE investigation_runs (
        run_id TEXT PRIMARY KEY, company_ticker TEXT, run_timestamp TEXT, is_live_mode INTEGER,
        is_current INTEGER, run_type TEXT)`);
      await execute(`INSERT INTO investigation_runs VALUES
        ('newer','TEST','2025-02-01',0,1,'seed'), ('older','TEST','2025-01-01',0,1,'seed')`);
      await db.init();
      await db.init();
      expect(await db.currentRunId("TEST")).toBe("newer");
      expect(await db.getInvestigationRuns("TEST")).toHaveLength(2);
      expect(await execute("SELECT * FROM v4_current_backup WHERE is_current=1")).toHaveLength(2);
      expect(await db.listVersions("TEST","unreviewed")).toEqual([]);
      await expect(execute("UPDATE investigation_runs SET is_current=1 WHERE run_id='older'")).rejects.toThrow();
    } finally { await db.close(); }
  });

  it("preserves exact statement evidence, explanations and checks through restart", async()=>{
    const file = join(tmpdir(), "finvestigate-"+randomUUID()+".db").replaceAll("\\","/");
    let db = await open(file);
    try {
      const first = await runFullPipeline("INFY");
      const ref = first.calculations[0].calcId;
      first.findings = [{
        company:"INFY", findingId:"f", claim:"Review revenue", evidence:[], observationId:"o",
        calculationRefs:[ref], evidenceStrength:"HIGH", severity:"LOW", status:"requires_investigation",
        category:"growth", contradictoryEvidence:"None", type:"FINDING", signalName:"Growth",
        threshold:"5%", financialRationale:"Check changes", whatToInvestigateNext:"Compare periods",
      }];
      first.verificationStats = {totalClaims:1, verifiedClaims:0, rejectedClaims:1,
        rejectedItems:[{surface:"finding",claimText:"Excluded draft",reason:"Wrong period"}]};
      await db.saveInvestigation(first,{runId:"first",publish:true,expectedCurrent:null});
      const expected = json(first);
      const second = await runFullPipeline("INFY");
      second.displayName = "Revised name";
      await expect(db.saveInvestigation(second,{runId:"first"})).rejects.toThrow();
      expect(second.runId).toBeUndefined();
      expect(await db.currentRunId("INFY")).toBe("first");
      await db.saveInvestigation(second,{runId:"second",publish:true,expectedCurrent:"first"});
      await db.close();
      db = await open(file);
      expect(await readVersion("INFY","first")).toEqual(expected);
      expect(await loadInvestigation("INFY")).toEqual(json(second));
      expect((await reportHistory("INFY")).map(v=>[v.runId,v.current])).toEqual([["second",true],["first",false]]);
      await expect(readVersion("TCS","first")).rejects.toThrow("not found");
      expect(await db.publishedReport("INFY","other-cik","first")).toBeNull();
      expect(await db.getInvestigation("TCS","first")).toBeNull();
    } finally {
      await db.close();
      // The Windows libSQL native binding may hold a handle until worker exit.
      await unlink(file).catch(error => {
        if (process.platform !== "win32" || error.code !== "EBUSY") throw error;
      });
    }
  });

  it("rolls back a failure on the last insert without changing the current version", async()=>{
    const db = await open();
    try {
      const report = await loadInvestigation("TCS");
      const sql = "CREATE TRIGGER fail_last BEFORE INSERT ON report_snapshots BEGIN SELECT RAISE(ABORT,'test failure'); END";
      if (db instanceof TursoAdapter) await db.getClient().execute(sql);
      else (db as any).db.exec(sql);
      const next = await runFullPipeline("TCS");
      next.displayName="Do not commit";
      await expect(db.saveInvestigation(next,{runId:"failed",publish:true})).rejects.toThrow("test failure");
      expect(next.runId).toBeUndefined();
      expect(await db.getInvestigation("TCS")).toEqual(json(report));
      expect(await db.getCompany("TCS")).toMatchObject({displayName:report.displayName});
      expect(await db.getFact(next.facts[0].factId,"failed")).toBeNull();
      expect(await db.getInvestigationRuns("TCS")).toHaveLength(1);
    } finally { await db.close(); }
  });

  it("rejects stale writers, missing references and stale lookups",async()=>{
    const db=await open();
    try {
      const first = await loadInvestigation("INFY");
      const next = await runFullPipeline("INFY");
      const oldFact = next.facts.shift()!;
      const oldCalc = next.calculations.find(c=>c.inputFactIds.includes(oldFact.factId))!;
      await expect(db.saveInvestigation(next)).rejects.toThrow("outside this version");
      next.calculations = next.calculations.filter(c=>!c.inputFactIds.includes(oldFact.factId));
      await db.saveInvestigation(next,{expectedCurrent:first.runId,publish:true});
      await expect(db.saveInvestigation(first,{expectedCurrent:first.runId})).rejects.toThrow();
      expect(await db.currentRunId("INFY")).toBe(next.runId);
      expect(await db.getFact(oldFact.factId)).toBeNull();
      expect(await db.getCalculation(oldCalc.calcId)).toBeNull();
      expect(await db.getFact(oldFact.factId,first.runId)).toMatchObject({value:oldFact.value});
      expect(await db.getCalculation(oldCalc.calcId,first.runId)).toMatchObject({value:oldCalc.value});
    } finally { await db.close(); }
  });

  it("keeps the old report readable through a coalesced refresh and a later error",async()=>{
    const db=await open();
    try {
      const first=await loadInvestigation("NVDA");
      let release!:()=>void;
      let started!:()=>void;
      const start = new Promise<void>(r=>{started=r;});
      const block = new Promise<void>(r=>{release=r;});
      const fetch=vi.spyOn(edgar,"fetchLiveCompanyFacts").mockImplementation(async (_cik,_symbol,_name,latest)=>{
        expect(latest).toBe(true);
        started();
        await block;
        return structuredClone(first.facts);
      });
      const pending = Promise.all([loadInvestigation("NVDA",undefined,true),loadInvestigation("NVDA",undefined,true)]);
      await start;
      expect(await loadInvestigation("NVDA")).toEqual(json(first));
      release();
      const [a,b]=await pending;
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(a.runId).toBe(b.runId);
      expect(a.runId).not.toBe(first.runId);
      expect(a.isLiveMode).toBe(true);
      a.facts.length=0;
      expect(b.facts.length).toBeGreaterThan(0);
      fetch.mockRejectedValueOnce(new Error("network offline"));
      await expect(loadInvestigation("NVDA",undefined,true)).rejects.toThrow("unavailable");
      expect(await loadInvestigation("NVDA")).toEqual(json(b));
      expect(await readVersion("NVDA",first.runId!)).toEqual(json(first));
      expect(await reportHistory("NVDA")).toHaveLength(2);
      expect(reusable({...b,version:{...b.version!,formulaVersion:"old"}},"NVDA",b.cik)).toBe(false);
      expect(reusable({...b,version:{...b.version!,currency:"INR"}},"NVDA",b.cik)).toBe(false);
    } finally { await db.close(); }
  });
});

it("expires invalid, future and boundary timestamps",()=>{
  expect(freshEnough("broken",90)).toBe(false);
  expect(freshEnough(new Date(Date.now()+86400000).toISOString(),90)).toBe(false);
  expect(freshEnough(new Date(Date.now()-86400000).toISOString(),1)).toBe(false);
});
