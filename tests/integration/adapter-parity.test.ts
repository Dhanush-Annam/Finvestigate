import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteAdapter } from "../../src/server/infrastructure/db/sqlite-adapter.js";
import { TursoAdapter } from "../../src/server/infrastructure/db/turso-adapter.js";
import { runFullPipeline } from "../../src/server/application/investigation-service.js";
import { SCHEMA_DDL } from "../../src/server/infrastructure/db/schema.js";

const fileUrl = (file: string) =>
  "file:" + encodeURI(file).replaceAll("#", "%23").replaceAll("?", "%3F").replaceAll("%5C", "/");

const stripTimestamps = <T extends { version?: { savedAt?: string } }>(report: T) => ({
  ...report,
  version: report.version ? { ...report.version, savedAt: "FIXED" } : undefined,
});

describe("SQLite / libSQL adapter parity", () => {
  it("declares no duplicate CREATE INDEX statements in shared schema DDL", () => {
    const matches = [...SCHEMA_DDL.matchAll(/CREATE\s+(?:UNIQUE\s+)?INDEX\s+IF\s+NOT\s+EXISTS\s+(\w+)/gi)].map(
      (m) => m[1],
    );
    expect(matches.length).toBeGreaterThan(0);
    expect(new Set(matches).size).toBe(matches.length);
  });

  it("produces equal normalized reports, fact reportedValue/precision/unit/lineage, and index sets across both adapters", async () => {
    const sqlite = new SqliteAdapter(":memory:");
    const libsql = new TursoAdapter({ url: "file::memory:" });
    try {
      await sqlite.init();
      await libsql.init();

      const sqliteIndexes = (
        (sqlite as any).db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[]
      ).map((r) => r.name);
      const libsqlIndexes = (
        await libsql.getClient().execute("SELECT name FROM sqlite_master WHERE type='index' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      ).rows.map((r) => String(r.name));
      expect(sqliteIndexes).toEqual(libsqlIndexes);

      for (const ticker of ["NVDA", "AAPL", "INFY"]) {
        const draft = await runFullPipeline(ticker);
        const runId = `parity-${ticker}`;
        await sqlite.saveInvestigation(draft, { runId, publish: true, expectedCurrent: null });
        await libsql.saveInvestigation(await runFullPipeline(ticker), { runId, publish: true, expectedCurrent: null });

        const sReport = await sqlite.getInvestigation(ticker, runId);
        const lReport = await libsql.getInvestigation(ticker, runId);
        expect(sReport).not.toBeNull();
        expect(lReport).not.toBeNull();
        expect(stripTimestamps(sReport!)).toEqual(stripTimestamps(lReport!));

        // Verify indexed row-mapper parity for scaled and unscaled facts including reportedValue.
        const sampleFact = draft.facts.find((f) => f.metric === "revenue")!;
        const sFact = await sqlite.getFact(sampleFact.factId, runId);
        const lFact = await libsql.getFact(sampleFact.factId, runId);
        expect(sFact).toEqual(lFact);
        expect(sFact?.reportedValue).toBe(sampleFact.provenance?.originalValue ?? sampleFact.value);
        expect(sFact?.normalizedValue).toBe(sampleFact.normalizedValue ?? sampleFact.value);
        expect(sFact?.unit).toBe(sampleFact.unit);
        expect(sFact?.provenance).toEqual(sampleFact.provenance);
        expect(sFact?.accessionNumber).toBe(sampleFact.accessionNumber);
        expect(sFact?.filingDate).toBe(sampleFact.filingDate);

        if (ticker === "INFY") {
          // Scaled Indian filing: reportedValue is in INR crore while value is full INR.
          expect(sFact?.provenance?.scale).toBe(1e7);
          expect(sFact?.reportedValue).toBe(178650);
          expect(sFact?.value).toBe(178650 * 1e7);
        }
        if (ticker === "AAPL") {
          const issued = draft.facts.find((f) => f.metric === "commonSharesIssued")!;
          const sIssued = await sqlite.getFact(issued.factId, runId);
          const lIssued = await libsql.getFact(issued.factId, runId);
          expect(sIssued).toEqual(lIssued);
          expect(sIssued?.reportedValue).toBe(58146);
          expect(sIssued?.value).toBe(58146000);
        }
      }
    } finally {
      await sqlite.close();
      await libsql.close();
    }
  });

  it("handles atomic publication, zero reportedValue, conflict rollback, and restart identically", async () => {
    const sqliteFile = join(tmpdir(), `parity-sqlite-${randomUUID()}.db`).replaceAll("\\", "/");
    const libsqlFile = join(tmpdir(), `parity-libsql-${randomUUID()}.db`).replaceAll("\\", "/");
    let sqlite = new SqliteAdapter(sqliteFile);
    let libsql = new TursoAdapter({ url: fileUrl(libsqlFile) });
    try {
      await sqlite.init();
      await libsql.init();

      const v1 = await runFullPipeline("TCS");
      const zeroFact = v1.facts.find((f) => f.metric === "revenue")!;
      // Exercise zero-preservation in reported_value / normalized_value mapping.
      const v1Zero = structuredClone(v1);
      const rev = v1Zero.facts.find((f) => f.factId === zeroFact.factId)!;
      rev.value = 0;
      rev.normalizedValue = 0;
      if (rev.provenance) rev.provenance.originalValue = 0;
      await sqlite.saveInvestigation(v1Zero, { runId: "v1-zero", publish: true, expectedCurrent: null });
      await libsql.saveInvestigation(structuredClone(v1Zero), { runId: "v1-zero", publish: true, expectedCurrent: null });

      const sZero = await sqlite.getFact(zeroFact.factId, "v1-zero");
      const lZero = await libsql.getFact(zeroFact.factId, "v1-zero");
      expect(sZero).toEqual(lZero);
      expect(sZero?.value).toBe(0);
      expect(sZero?.reportedValue).toBe(0);
      expect(sZero?.normalizedValue).toBe(0);

      // Stale CAS write must fail and roll back on both adapters.
      const stale = await runFullPipeline("TCS");
      await expect(sqlite.saveInvestigation(stale, { runId: "v2-stale", publish: true, expectedCurrent: "wrong" })).rejects.toThrow();
      await expect(libsql.saveInvestigation(structuredClone(stale), { runId: "v2-stale", publish: true, expectedCurrent: "wrong" })).rejects.toThrow();
      expect(await sqlite.currentRunId("TCS")).toBe("v1-zero");
      expect(await libsql.currentRunId("TCS")).toBe("v1-zero");

      // Legacy fallback read (no snapshot row) preserves reportedValue identically.
      (sqlite as any).db.exec("DELETE FROM report_snapshots WHERE run_id = 'v1-zero'");
      await libsql.getClient().execute("DELETE FROM report_snapshots WHERE run_id = 'v1-zero'");

      await sqlite.close();
      await libsql.close();
      sqlite = new SqliteAdapter(sqliteFile);
      libsql = new TursoAdapter({ url: fileUrl(libsqlFile) });
      await sqlite.init();
      await libsql.init();

      const sLegacy = await sqlite.getInvestigation("TCS", "v1-zero");
      const lLegacy = await libsql.getInvestigation("TCS", "v1-zero");
      expect(sLegacy).not.toBeNull();
      expect(lLegacy).not.toBeNull();
      expect(sLegacy?.facts.map((f) => f.factId).sort()).toEqual(lLegacy?.facts.map((f) => f.factId).sort());
      const sLegacyRev = sLegacy!.facts.find((f) => f.factId === zeroFact.factId)!;
      const lLegacyRev = lLegacy!.facts.find((f) => f.factId === zeroFact.factId)!;
      expect(sLegacyRev).toEqual(lLegacyRev);
      expect(sLegacyRev.reportedValue).toBe(0);
    } finally {
      await sqlite.close();
      await libsql.close();
      for (const f of [sqliteFile, libsqlFile]) {
        await unlink(f).catch((err) => {
          if (process.platform !== "win32" || err.code !== "EBUSY") throw err;
        });
      }
    }
  });
});
