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

  const tursoUrl = process.env.VITEST ? undefined : process.env.TURSO_DATABASE_URL;
  if (tursoUrl) {
    try {
      const { TursoAdapter } = await import("./turso-adapter.js");
      const tursoRepo = new TursoAdapter({
        url: tursoUrl,
        authToken: process.env.TURSO_AUTH_TOKEN,
      });
      await tursoRepo.init();
      repoInstance = tursoRepo;
      return repoInstance;
    } catch (err) {
      if (process.env.TURSO_STRICT === "true" || process.env.NODE_ENV === "production" || process.env.VERCEL) {
        throw err;
      }
      console.warn(
        `[Repository Warning] Turso Cloud initialization failed (${err instanceof Error ? err.message : String(err)}). Falling back to local SQLite repository to preserve service availability.`
      );
    }
  }

  if (!process.env.VITEST && (process.env.VERCEL || (process.env.NODE_ENV === "production" && !process.env.SQLITE_PATH)))
    throw Error("Configure TURSO_DATABASE_URL or a persistent SQLITE_PATH before deploying.");
  const { SqliteAdapter } = await import("./sqlite-adapter.js");
  const sqliteRepo = new SqliteAdapter(process.env.VITEST ? ":memory:" : process.env.SQLITE_PATH);
  await sqliteRepo.init();
  repoInstance = sqliteRepo;
  return repoInstance;
}

export function setRepositoryForTest(repo: InvestigationRepository | null): void {
  repoInstance = repo;
}
