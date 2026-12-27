import type { InvestigationRepository } from "./repository-interface.js";

let repoInstance: InvestigationRepository | null = null;

let opening: Promise<InvestigationRepository> | undefined;

export async function getRepository(): Promise<InvestigationRepository> {
  if (repoInstance) return repoInstance;
  opening ??= openRepository().finally(() => { opening = undefined; });
  return opening;
}

async function openRepository(): Promise<InvestigationRepository> {
  if (repoInstance) {
    return repoInstance;
  }

  const tursoUrl = process.env.VITEST ? undefined : process.env.FINVESTIGATE_V2_TURSO_URL?.trim();
  const token = process.env.FINVESTIGATE_V2_TURSO_TOKEN?.trim();
  if (!process.env.VITEST && process.env.VERCEL && !tursoUrl)
    throw Error("Configure a dedicated Finvestigate 2.0 database.");
  if (tursoUrl && (!/^libsql:\/\/[^/\s]+\/?$/.test(tursoUrl) || !token))
    throw Error("Configure the 2.0 libsql URL and database token together.");
  if (tursoUrl) {
    const { TursoAdapter } = await import("./turso-adapter.js");
    const tursoRepo = new TursoAdapter({url:tursoUrl,authToken:token});
    try {
      await tursoRepo.initDedicated();
      repoInstance = tursoRepo;
      return repoInstance;
    } catch (error) {
      await tursoRepo.close();
      throw error;
    }
  }

  if (!process.env.VITEST && process.env.NODE_ENV === "production" && !process.env.SQLITE_PATH)
    throw Error("Configure a dedicated 2.0 database or persistent SQLITE_PATH.");
  const { SqliteAdapter } = await import("./sqlite-adapter.js");
  const sqliteRepo = new SqliteAdapter(process.env.VITEST ? ":memory:" : process.env.SQLITE_PATH);
  await sqliteRepo.init();
  repoInstance = sqliteRepo;
  return repoInstance;
}

export function setRepositoryForTest(repo: InvestigationRepository | null): void {
  repoInstance = repo;
}
