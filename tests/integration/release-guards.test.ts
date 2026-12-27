import {it,expect,vi,afterEach} from "vitest";
import {TursoAdapter} from "../../src/server/infrastructure/db/turso-adapter.js";
import {fetchSecJson} from "../../src/server/infrastructure/sources/live-edgar.js";
import {app} from "../../src/server/api/server.js";
import {listenOnFetchSafeServer} from "../../scripts/safe-port.mjs";

afterEach(() => {vi.unstubAllGlobals();vi.unstubAllEnvs();});

it("refuses an unrelated libSQL database before making schema changes",async()=>{
  const db = new TursoAdapter({url:"file::memory:"});
  const client = db.getClient();
  try {
    await client.execute("CREATE TABLE legacy (name TEXT)");
    await expect(db.initDedicated()).rejects.toThrow("empty database");
    expect((await client.execute("SELECT name FROM sqlite_master")).rows.map(row=>row.name)).toEqual(["legacy"]);
  } finally {await db.close();}
});

it("initializes a new hosted schema once and reopens it",async()=>{
  const db = new TursoAdapter({url:"file::memory:"});
  try {
    const spy = vi.spyOn(db,"init");
    await db.initDedicated();
    await db.initDedicated();
    expect(spy).toHaveBeenCalledTimes(1);
    expect(await db.currentRunId("AAPL")).toBeFalsy();
  } finally {await db.close();}
});

it("limits concurrent SEC work including queued requests",async()=>{
  vi.stubGlobal("fetch",vi.fn(async()=>Response.json({ok:true})));
  const jobs = Array.from({length:6},()=>fetchSecJson("https://example.invalid",{}));
  await expect(fetchSecJson("https://example.invalid",{})).rejects.toThrow("busy");
  await Promise.all(jobs);
  expect(fetch).toHaveBeenCalledTimes(6);
});

it("keeps the SEC deadline active while reading JSON",async()=>{
  vi.stubGlobal("fetch",vi.fn(async(_url,{signal})=>({
    ok:true,json:()=>new Promise((_,reject)=>signal.addEventListener("abort",()=>reject(signal.reason)))
  })));
  await expect(fetchSecJson("https://example.invalid",{},350)).rejects.toMatchObject({name:"AbortError"});
});

it("sends safe JSON errors before application processing",async()=>{
  const { server, port } = await listenOnFetchSafeServer(() => app.listen(0, "127.0.0.1"));
  try {
    const url="http://127.0.0.1:"+port+"/api";
    const res=await fetch(url+"/investigations/AAPL/refresh",{method:"POST",headers:{"Content-Type":"application/json"},body:"{"});
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({error:"Malformed request."});
    vi.stubEnv("NODE_ENV",undefined);
    vi.stubEnv("API_SECRET_KEY",undefined);
    expect((await fetch(url+"/investigations/AAPL/refresh",{method:"POST"})).status).toBe(503);
    expect((await fetch(url+"/search?q="+"a".repeat(101))).status).toBe(400);
  } finally {server.close();}
});

it("shares the first directory load between ticker lookup and autocomplete",async()=>{
  vi.stubGlobal("fetch",vi.fn(async()=>Response.json({
    "0":{cik_str:12345,ticker:"EXM",title:"Example Industries"}
  })));
  const {resolveCik,searchCompanies}=await import("../../src/server/infrastructure/sources/live-cik.js");
  const [identity,byName,byCik]=await Promise.all([
    resolveCik("EXM"),searchCompanies("Example Industries"),searchCompanies("0000012345")
  ]);
  expect(identity?.ticker).toBe("EXM");
  expect(byName[0]?.ticker).toBe("EXM");
  expect(byCik[0]?.ticker).toBe("EXM");
  expect(fetch).toHaveBeenCalledTimes(1);
});
