import { freeHighlights } from "../infrastructure/llm/highlights.js";
import {
  buildDeterministicDebate,
  DebateCoordinator,
  generateStructuredAIDebate,
  generateVerifiedBrief,
} from "../infrastructure/llm/orchestrator.js";
import {
  buildDebateFingerprint,
  buildStageLimitsFromConfig,
  computePublicDebateCacheKey,
  deriveTrustedClientKey,
  isPublicAIStore,
  msUntilNextUtcDay,
  parsePublicAIConfig,
  parsePrivateAIConfig,
  sanitizeDebateForPersistence,
  verifyCachedDebate,
} from "../infrastructure/llm/public-ai-store.js";
import { canAccessPrivateDebate, grantPrivateDispatch, secretsEqual } from "../infrastructure/llm/private-access.js";
import { providers, privateMode, freeOnly, aiReady, debateReady, providerStatus, routePlan } from "../infrastructure/llm/provider.js";
import { checkAssertion } from "../domain/assertions.js";
import cors from "cors";
import express from "express";
import helmet from "helmet";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { existsSync } from "node:fs";
import { resolve, join } from "node:path";
import pino from "pino";
import { pinoHttp } from "pino-http";
import { z } from "zod";
import { loadInvestigation, readVersion, reportHistory } from "../application/evidence-store.js";
import { getRepository } from "../infrastructure/db/repository.js";
import { executeAdversarialAttack } from "../domain/verification.js";
import { searchCompanies } from "../infrastructure/sources/live-cik.js";

// Safely load environment configuration in non-test / standalone environments
if (!process.env.VITEST && typeof (process as any).loadEnvFile === "function") {
  try {
    (process as any).loadEnvFile();
  } catch {
    // Ignore missing .env file
  }
}

export const logger = pino({
  redact: ['req.headers.authorization', 'req.headers["x-api-key"]', 'req.headers.cookie'],
  level: process.env.LOG_LEVEL || (process.env.NODE_ENV === "test" ? "silent" : "info"),
  timestamp: pino.stdTimeFunctions.isoTime,
});

const DEFAULT_ALLOWED_ORIGINS = [
  "http://localhost:3001",
  "http://127.0.0.1:3001",
  "http://localhost:5173",
  "http://localhost:3000",
  "http://127.0.0.1:5173",
  "http://127.0.0.1:3000",
];

export function getCorsOptions(): cors.CorsOptions {
  return {
    origin: (origin, callback) => {
      const allowed = process.env.ALLOWED_ORIGINS
        ? process.env.ALLOWED_ORIGINS.split(",").map((s) => s.trim()).filter(Boolean)
        : [...DEFAULT_ALLOWED_ORIGINS];
      if (process.env.VERCEL) {
        for (const host of [process.env.VERCEL_URL,process.env.VERCEL_PROJECT_PRODUCTION_URL,process.env.VERCEL_BRANCH_URL])
          if (host && /^[a-z0-9.-]+$/i.test(host)) allowed.push("https://"+host);
      }
      // Allow requests without Origin header (curl, tests, server-to-server) or in whitelist
      if (!origin || (process.env.NODE_ENV === "development" && allowed.includes("*")) || allowed.includes(origin)) {
        callback(null, true);
      } else {
        callback(new Error(`Origin ${origin} is not allowed by CORS policy.`));
      }
    },
    credentials: false,
    methods: ["GET", "POST", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization", "X-API-Key", "X-Request-ID"],
  };
}

export const app = express();
if (process.env.TRUSTED_PROXIES?.trim()) {
  app.set("trust proxy", process.env.TRUSTED_PROXIES.split(",").map(s => s.trim()));
}


// Security headers with Helmet
app.use(
  helmet({
    contentSecurityPolicy: process.env.NODE_ENV === "production" ? {
      directives: { "upgrade-insecure-requests": null, "object-src":["'none'"], "frame-ancestors":["'none'"] }
    } : false,
    crossOriginEmbedderPolicy: false,
  })
);

// Structured HTTP logging with Pino
app.use(
  pinoHttp({
    logger,
    autoLogging: process.env.NODE_ENV !== "test",
    genReqId: (req) => (req.headers["x-request-id"] as string) || randomUUID(),
  })
);

app.use(cors(getCorsOptions()));
function allowLocalWrites(req: express.Request) {
  return process.env.NODE_ENV === "development" && process.env.ALLOW_LOCAL_WRITES === "true" &&
    ["127.0.0.1","::1","::ffff:127.0.0.1"].includes(req.socket.remoteAddress ?? "");
}

export function requireMutationAuth(
  req: express.Request,
  res: express.Response,
  next: express.NextFunction
) {
  const secretKey = process.env.API_SECRET_KEY?.trim();
  if (!secretKey) {
    if (!allowLocalWrites(req)) {
      res.status(503).json({
        error: "Service Unavailable: Mutation endpoints are disabled in production because API_SECRET_KEY is not configured.",
      });
      return;
    }
    // Explicit loopback development opt-in only.
    res.setHeader("X-Mutation-Auth", "development-unrestricted");
    return next();
  }

  const authHeader = req.headers.authorization;
  const rawApiKeyHeader = req.headers["x-api-key"];
  const apiKeyHeader = typeof rawApiKeyHeader === "string" ? rawApiKeyHeader : undefined;
  const bearer = typeof authHeader === "string" && authHeader.startsWith("Bearer ") ? authHeader.substring(7) : undefined;
  const token = apiKeyHeader || bearer;

  if (!token || !secretsEqual(token, secretKey)) {
    res.status(401).json({
      error: "Unauthorized: Mutating endpoints require a valid API key or Bearer token.",
    });
    return;
  }

  res.setHeader("X-Mutation-Auth", "authenticated");
  next();
}

interface RateLimitRecord {
  count: number;
  resetTime: number;
}

/**
 * Fixed-window request rate limiter by client IP.
 * Each limiter instance tracks its own buckets so route-specific caps
 * (e.g. POST /debate) never collide with the global /api limit.
 */
export function rateLimiter(maxRequests = 120, windowMs = 60_000) {
  const buckets = new Map<string, RateLimitRecord>();
  return (req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (process.env.NODE_ENV === "test" && !process.env.TEST_RATE_LIMIT) {
      return next();
    }
    const ip = req.ip || req.socket.remoteAddress || "unknown";
    const now = Date.now();
    const record = buckets.get(ip);

    if (!record || now >= record.resetTime) {
      if (!record && buckets.size >= 10000) {
        for (const [key, entry] of buckets) if (entry.resetTime <= now) buckets.delete(key);
        if (buckets.size >= 10000) {
          res.status(429).json({error:"Too many active clients. Try again shortly."});
          return;
        }
      }
      buckets.set(ip, { count: 1, resetTime: now + windowMs });
      return next();
    }

    record.count++;
    if (record.count > maxRequests) {
      res.setHeader("Retry-After", Math.ceil((record.resetTime-now)/1000));
      res.status(429).json({
        error: "Rate limit exceeded. Please wait before retrying.",
        retryAfterMs: Math.max(0, record.resetTime - now),
      });
      return;
    }
    next();
  };
}



export const AttackBodySchema = z.object({
  scenario: z.enum([
    "fabricated_id",
    "cross_company",
    "numeric_hallucination",
    "sign_flip_mismatch",
  ]).default("fabricated_id"),
});

app.get(["/health", "/api/health"], (_request, response) => {
  response.json({ status: "ok", service: "finvestigate-api", version: "2.0.0-rc.2" });
});

app.get("/api/ready", async (_req, res) => {
  res.setHeader("Cache-Control","no-store");
  try {
    await (await getRepository()).currentRunId("NVDA");
    res.json({status:"ready"});
  } catch {
    _req.log.warn("Database readiness check failed. Check the dedicated database configuration and schema.");
    res.status(503).json({status:"unavailable"});
  }
});

app.use("/api", rateLimiter(), express.json({ limit: "50kb", inflate:false }));
app.param("ticker", (_req,res,next,ticker) => {
  if (!/^[a-z0-9&.-]{1,24}$/i.test(ticker)) {
    res.status(400).json({error:"Enter a valid ticker or CIK."});
    return;
  }
  next();
});

// Universal Equities Autocomplete Search
app.get("/api/search", async (request, response) => {
  try {
    const q = typeof request.query.q === "string" ? request.query.q : "";
    if (q.length > 100) {
      response.status(400).json({error:"Search is limited to 100 characters.",results:[]});
      return;
    }
    const results = await searchCompanies(q);
    response.json({ results });
  } catch (error) {
    response.status(503).json({ error:"Search is temporarily unavailable.", results: [] });
  }
});

function reportError(error: unknown) {
  const message = error instanceof Error ? error.message : "";
  if (message === "Report version not found.") return {status:404,error:message};
  if (/^(Domestic coverage|Choose |Unable to retrieve comparable|.+ does not have sufficient multi-year)/.test(message))
    return {status:422,error:message};
  if (message === "SEC request timed out.") return {status:504,error:message};
  if (message.startsWith("Filing source")) return {status:502,error:message};
  return {status:503,error:"Report storage or processing is unavailable."};
}

app.use("/api/investigations", (_req,res,next) => {
  res.setHeader("Cache-Control","no-store");
  next();
});

app.get("/api/investigations/:ticker/versions", async (req,res) => {
  try {
    const versions = await reportHistory(req.params.ticker);
    const canRefresh = allowLocalWrites(req) && !process.env.API_SECRET_KEY;
    const highlightsEnabled = localAI(req);
    res.json({versions, canRefresh, localHighlights: highlightsEnabled, aiDebateEnabled: localDebateAI(req)});
  } catch (error) {
    const failure = reportError(error);
    res.status(failure.status).json(failure);
  }
});

app.get("/api/investigations/:ticker/versions/:runId", async (req,res) => {
  try {
    res.json(await readVersion(req.params.ticker, req.params.runId));
  } catch (error) {
    const failure = reportError(error);
    res.status(failure.status).json(failure);
  }
});

// Read-only diagnostic. No model call, publication, or production verification log.
app.post("/api/investigations/:ticker/versions/:runId/check", async (req,res) => {
  try {
    const report = await readVersion(req.params.ticker,req.params.runId);
    const result = checkAssertion(report,req.body);
    res.status(result.pass ? 200 : 422).json(result);
  } catch (error) {
    const failure = reportError(error);
    res.status(failure.status).json(failure);
  }
});

// Separate private preview. Never accept a browser-supplied key, prompt or model.
function isLoopbackPreview(req: express.Request) {
  return process.env.LOCAL_FREE_AI === "true" && !process.env.VERCEL &&
    process.env.HOST === "127.0.0.1" &&
    ["127.0.0.1","::ffff:127.0.0.1"].includes(req.socket.remoteAddress ?? "") &&
    ["127.0.0.1","localhost"].includes(req.hostname);
}
function localAI(req: express.Request) {
  return isLoopbackPreview(req) && freeOnly() && aiReady();
}
function localDebateAI(req: express.Request) {
  if (privateMode() === "paid_local") return debateAccess(req).canRunFromBrowser;
  return isLoopbackPreview(req) && freeOnly() && debateReady();
}
app.get("/api/ai/status",(req,res)=>{
  res.setHeader("Cache-Control","no-store");
  if(process.env.LOCAL_FREE_AI!=="true" || process.env.VERCEL || process.env.HOST!=="127.0.0.1" ||
    !["127.0.0.1","::ffff:127.0.0.1"].includes(req.socket.remoteAddress??"") ||
    !["127.0.0.1","localhost"].includes(req.hostname)){
    res.sendStatus(404);return;
  }
  res.json(providerStatus());
});
const briefCache = new Map<string,Awaited<ReturnType<typeof freeHighlights>>>();
const debateCoordinator = new DebateCoordinator(50, 2);
let generating = false;

function debateCacheKey(company: string, runId: string) {
  return JSON.stringify([
    company,
    runId,
    routePlan("bull"),
    routePlan("bear"),
    routePlan("judge"),
    freeOnly(),
    process.env.LLM_REQUIRE_INDEPENDENT_REVIEW ?? "",
  ]);
}

function getAllowedOrigins(): string[] {
  const allowed = process.env.ALLOWED_ORIGINS
    ? process.env.ALLOWED_ORIGINS.split(",").map((s) => s.trim()).filter(Boolean)
    : [...DEFAULT_ALLOWED_ORIGINS];
  if (process.env.VERCEL) {
    for (const host of [process.env.VERCEL_URL, process.env.VERCEL_PROJECT_PRODUCTION_URL, process.env.VERCEL_BRANCH_URL]) {
      if (host && /^[a-z0-9.-]+$/i.test(host)) allowed.push("https://" + host);
    }
  }
  return allowed;
}

export function isAllowedSameOriginBrowserRequest(req: express.Request): { ok: true } | { ok: false; status: 403 | 415; error: string } {
  if (!req.is("application/json")) {
    return { ok: false, status: 415, error: "AI debate requires Content-Type: application/json." };
  }
  const secFetchSite = req.get("Sec-Fetch-Site");
  if (secFetchSite && secFetchSite.toLowerCase() === "cross-site") {
    return { ok: false, status: 403, error: "Cross-site AI debate requests are blocked." };
  }
  const origin = req.get("Origin")?.trim();
  const host = req.get("Host")?.trim();
  if (!origin || origin === "null" || !host) {
    return { ok: false, status: 403, error: "Same-origin browser Origin header is required." };
  }
  // Vercel terminates TLS at the edge while forwarding internal HTTP without trust proxy.
  // Derive HTTPS from the trusted VERCEL runtime flag; never trust X-Forwarded-Proto/Host.
  const isVercel = Boolean(process.env.VERCEL);
  const proto = isVercel
    ? "https"
    : req.protocol === "https" || req.protocol === "http"
      ? req.protocol
      : "http";
  const expectedOrigin = `${proto}://${host}`;
  if (origin !== expectedOrigin) {
    return { ok: false, status: 403, error: "Cross-origin AI debate requests are blocked." };
  }
  const allowed = getAllowedOrigins();
  const isLoopbackOrigin = !isVercel && (origin.startsWith("http://127.0.0.1:") || origin.startsWith("http://localhost:"));
  if (!allowed.includes(origin) && !isLoopbackOrigin) {
    return { ok: false, status: 403, error: "Origin is not allowed for AI debate." };
  }
  return { ok: true };
}

function debateBudgetNote(remaining: number, total: number, hasClientCap: boolean): string {
  const base = `${remaining} of ${total} runs left today (UTC) across this server.`;
  return hasClientCap ? `${base} Best-effort per-client limits may also apply.` : base;
}

const DEBATE_STAGE_ORDER = ["bull", "bear", "judge"] as const;
type DebateStageKey = (typeof DEBATE_STAGE_ORDER)[number];

function firstUnsuccessfulStage(stages: Record<DebateStageKey, { state: string }>): DebateStageKey | undefined {
  return (
    DEBATE_STAGE_ORDER.find((s) => stages[s].state === "failed" || stages[s].state === "rejected") ??
    DEBATE_STAGE_ORDER.find((s) => stages[s].state !== "verified")
  );
}

async function buildPostFailureAIStatus(
  req: express.Request,
  cfg: { globalDailyRuns: number; perClientDailyRuns: number | null },
  repo: { getPublicAIState: (cacheKey: string) => Promise<{ globalDailyUsed: number }> },
  cacheKey: string,
  options: { httpStatus?: number; retryAfterSeconds?: number } = {},
) {
  const { budgetNote: _staticBudgetNote, ...base } = debateAccess(req);
  const stateAfter = await repo.getPublicAIState(cacheKey).catch(() => null);
  const isQuotaHttp = options.httpStatus === 429;
  if (!stateAfter) {
    return {
      ...base,
      canRunFromBrowser: false,
      publicState: (isQuotaHttp ? "budget_reached" : "unavailable") as "budget_reached" | "unavailable",
      ...(options.retryAfterSeconds !== undefined ? { retryAfterSeconds: options.retryAfterSeconds } : {}),
    };
  }
  const remainingAfter = Math.max(0, cfg.globalDailyRuns - stateAfter.globalDailyUsed);
  const budgetNote = debateBudgetNote(remainingAfter, cfg.globalDailyRuns, cfg.perClientDailyRuns !== null);
  if (remainingAfter <= 0) {
    const retryAfterSeconds = Math.max(1, Math.ceil(msUntilNextUtcDay() / 1000));
    return {
      ...base,
      canRunFromBrowser: false,
      publicState: "budget_reached" as const,
      retryAfterSeconds,
      budgetNote,
    };
  }
  return {
    ...base,
    canRunFromBrowser: isQuotaHttp ? false : base.canRunFromBrowser,
    publicState: (isQuotaHttp ? "budget_reached" : "unavailable") as "budget_reached" | "unavailable",
    budgetNote,
    ...(options.retryAfterSeconds !== undefined ? { retryAfterSeconds: options.retryAfterSeconds } : {}),
  };
}

function debateAccess(req: express.Request): {
  enabled: boolean;
  ready: boolean;
  freeOnly: boolean;
  canRunFromBrowser: boolean;
  mode: "local_preview" | "authenticated" | "public_free" | "disabled";
  publicState?: "disabled" | "eligible" | "cached" | "running" | "budget_reached" | "unavailable";
  retryAfterSeconds?: number;
  budgetNote?: string;
  reason?: string;
} {
  const isFree = freeOnly();
  const paid = privateMode();
  if (paid) {
    const local = paid === "paid_local";
    const ready = (!local || canAccessPrivateDebate(req, paid)) && parsePrivateAIConfig(paid).ok;
    return {
      enabled: ready, ready, freeOnly: false, canRunFromBrowser: local && ready,
      mode: local ? "local_preview" : "authenticated",
      publicState: ready ? "eligible" : "unavailable",
      reason: !ready ? "Private AI debate is unavailable." : local
        ? "Running a debate may incur charges on the configured provider accounts."
        : "AI debate requires an authenticated server request. Browser runs are disabled.",
    };
  }
  const ready = isFree && debateReady();
  if (isLoopbackPreview(req) && process.env.PUBLIC_FREE_AI_DEBATE?.trim() !== "true") {
    if (!isFree) {
      return {
        enabled: false,
        ready: false,
        freeOnly: false,
        canRunFromBrowser: false,
        mode: "local_preview",
        publicState: "unavailable",
        reason: "This server does not allow the configured AI debate models.",
      };
    }
    if (!ready) {
      return {
        enabled: false,
        ready: false,
        freeOnly: true,
        canRunFromBrowser: false,
        mode: "local_preview",
        publicState: "unavailable",
        reason: "AI debate needs an available model for Bull, Bear and Judge.",
      };
    }
    return { enabled: true, ready: true, freeOnly: true, canRunFromBrowser: true, mode: "local_preview", publicState: "eligible" };
  }
  const secretKey = process.env.API_SECRET_KEY?.trim();
  const authEnabled = Boolean(secretKey) && process.env.ENABLE_MODEL_DEBATES === "true";
  const publicOptIn = process.env.PUBLIC_FREE_AI_DEBATE?.trim() === "true";
  if (publicOptIn) {
    const cfg = parsePublicAIConfig();
    if (!cfg.ok) {
      return {
        enabled: false,
        ready: false,
        freeOnly: isFree,
        canRunFromBrowser: false,
        mode: "public_free",
        publicState: cfg.code === "disabled" ? "disabled" : "unavailable",
        reason: cfg.reason,
      };
    }
    return {
      enabled: true,
      ready: true,
      freeOnly: true,
      canRunFromBrowser: true,
      mode: "public_free",
      publicState: "eligible",
      budgetNote: debateBudgetNote(cfg.config.globalDailyRuns, cfg.config.globalDailyRuns, cfg.config.perClientDailyRuns !== null),
    };
  }
  if (authEnabled) {
    if (!isFree) {
      return {
        enabled: false,
        ready: false,
        freeOnly: false,
        canRunFromBrowser: false,
        mode: "authenticated",
        publicState: "unavailable",
        reason: "This server does not allow the configured AI debate models.",
      };
    }
    if (!ready) {
      return {
        enabled: false,
        ready: false,
        freeOnly: true,
        canRunFromBrowser: false,
        mode: "authenticated",
        publicState: "unavailable",
        reason: "AI debate needs an available model for Bull, Bear and Judge.",
      };
    }
    return {
      enabled: true,
      ready: true,
      freeOnly: true,
      canRunFromBrowser: false,
      mode: "authenticated",
      publicState: "disabled",
      reason: "Server-to-server authenticated AI mode is enabled. Browser runs are disabled (no client secret accepted).",
    };
  }
  return {
    enabled: false,
    ready: false,
    freeOnly: isFree,
    canRunFromBrowser: false,
    mode: "disabled",
    publicState: "disabled",
    reason: "AI debate is turned off on this server. Showing the filing-backed comparison with no AI required.",
  };
}

// Read-only debate endpoint: NEVER calls any LLM. Returns a strictly reverified
// cached AI debate for this exact immutable runId if present (including read-only
// cached public results after restarts or route disables), otherwise the
// deterministic evidence comparison built strictly from saved filing rows.
app.get("/api/investigations/:ticker/versions/:runId/debate", async (req, res) => {
  try {
    const report = await readVersion(req.params.ticker, req.params.runId);
    const aiStatus = debateAccess(req);
    const key = debateCacheKey(report.company, report.runId!);
    const paid = privateMode();

    // 1. Check in-memory cache for loopback/authenticated mode.
    const memoryCached =
      aiStatus.enabled && aiStatus.freeOnly && aiStatus.ready && aiStatus.mode !== "public_free"
        ? debateCoordinator.getCached(key)
        : undefined;
    if (memoryCached) {
      res.json({ ...memoryCached, aiStatus: { ...aiStatus, publicState: "cached" } });
      return;
    }

    // 2. Check durable SQLite / Turso cache (read-only survives restarts and route disables).
    try {
      const repo = await getRepository();
      if (isPublicAIStore(repo)) {
        const accessible = paid && aiStatus.ready && canAccessPrivateDebate(req, paid);
        const durable = accessible ? parsePrivateAIConfig(paid) : parsePublicAIConfig();
        if ((accessible || aiStatus.mode === "public_free") && durable.ok) {
          const fp = buildDebateFingerprint(report.company, report.runId!, durable.config.routes, undefined, undefined, paid);
          const cacheKey = computePublicDebateCacheKey(fp);
          const state = await repo.getPublicAIState(cacheKey);
          const remaining = Math.max(0, durable.config.globalDailyRuns - state.globalDailyUsed);
          const baseStatus = {
            ...aiStatus,
            budgetNote: debateBudgetNote(remaining, durable.config.globalDailyRuns, durable.config.perClientDailyRuns !== null),
          };
          if (state.cachedResponseJson) {
            const verified = verifyCachedDebate(state.cachedResponseJson, report, {
              fingerprintJson: state.cachedFingerprintJson ?? "",
              cacheKey: state.cachedCacheKey ?? cacheKey,
              expectedRoutes: durable.config.routes,
              privateMode: paid,
            });
            if (verified) {
              res.json({ ...verified, aiStatus: { ...baseStatus, publicState: "cached" } });
              return;
            }
            req.log.warn("Rejected invalid persisted AI debate cache record.");
          }
          if (state.activeLeaseRetryAfterMs) {
            const retryAfterSeconds = Math.max(1, Math.ceil(state.activeLeaseRetryAfterMs / 1000));
            const runningStatus = {
              ...baseStatus,
              publicState: "running" as const,
              retryAfterSeconds,
            };
            const deterministic = buildDeterministicDebate(report, {
              status: "fallback",
              label: "Deterministic Evidence Comparison (AI Running)",
              notice: `AI debate is already running for this version. Retry in about ${retryAfterSeconds}s to view the verified result.`,
            });
            res.json({ ...deterministic, aiStatus: runningStatus });
            return;
          }
          if (remaining <= 0) {
            const retryAfterSeconds = Math.max(1, Math.ceil(msUntilNextUtcDay() / 1000));
            const budgetStatus = {
              ...baseStatus,
              canRunFromBrowser: false,
              publicState: "budget_reached" as const,
              retryAfterSeconds,
            };
            const deterministic = buildDeterministicDebate(report, {
              status: "fallback",
              label: "Deterministic Evidence Comparison (Daily AI Limit Reached)",
              notice: "Today's AI debate limit resets at 00:00 UTC. The filing-backed comparison remains available.",
            });
            res.json({ ...deterministic, aiStatus: budgetStatus });
            return;
          }
          const eligibleNotice = aiStatus.canRunFromBrowser
            ? "Run an AI debate to weigh both cases against this report. The rule-based comparison stays available."
            : "An authenticated server can run an AI debate on this report.";
          const deterministic = buildDeterministicDebate(report, {
            status: "fallback",
            label: "Deterministic Evidence Comparison (No AI Used)",
            notice: eligibleNotice,
          });
          res.json({ ...deterministic, aiStatus: { ...baseStatus, publicState: "eligible" } });
          return;
        }

        // Even when public AI is disabled/unavailable, serve strictly verified read-only cached results
        // whose fingerprint still matches current schema, prompt, policy, formula, and source versions.
        if (!paid && typeof repo.readRecentPublicDebateCacheEntriesForRun === "function") {
          const entries = await repo.readRecentPublicDebateCacheEntriesForRun(report.company, report.runId!, 10);
          let rejectedAny = false;
          for (const entry of entries) {
            const verified = verifyCachedDebate(entry.responseJson, report, {
              fingerprintJson: entry.fingerprintJson,
              cacheKey: entry.cacheKey,
            });
            if (verified) {
              res.json({ ...verified, aiStatus: { ...aiStatus, publicState: "cached" } });
              return;
            }
            rejectedAny = true;
          }
          if (rejectedAny) {
            req.log.warn("Rejected invalid or stale persisted read-only public AI debate cache record.");
          }
        }
      }
    } catch {
      // Fail closed cleanly to deterministic comparison if durable cache storage fails.
      req.log.warn("Durable AI debate cache lookup failed. Serving the rule-based comparison.");
      if (paid || aiStatus.mode === "public_free") {
        const deterministic = buildDeterministicDebate(report, {
          status: "fallback",
          label: "Deterministic Evidence Comparison (AI Temporarily Unavailable)",
          notice: "AI debate is temporarily unavailable because quota storage could not be reached. Showing the filing-backed comparison.",
        });
        res.json({
          ...deterministic,
          aiStatus: {
            ...aiStatus,
            enabled: false,
            ready: false,
            canRunFromBrowser: false,
            publicState: "unavailable",
          },
        });
        return;
      }
    }

    const notice = aiStatus.canRunFromBrowser
      ? "Run an AI debate to weigh both cases against this report. The rule-based comparison stays available."
      : aiStatus.mode === "authenticated" && aiStatus.enabled
        ? "AI debate requires an authenticated server request. You can still read the rule-based comparison."
        : aiStatus.reason || "No AI model is enabled on this server (no key required). Showing deterministic evidence comparison from saved filings.";
    const deterministic = buildDeterministicDebate(report, {
      status: "fallback",
      label: "Deterministic Evidence Comparison (No AI Used)",
      notice,
    });
    res.json({ ...deterministic, aiStatus });
  } catch (error) {
    const failure = reportError(error);
    res.status(failure.status).json(failure);
  }
});

// Strict three-stage Bull -> Bear -> Judge debate execution.
// The browser demo always uses the pinned free plan and durable admission.
// Private paid requests share the limits, never the public cache identity.
const debateRateLimiter = rateLimiter(10, 60_000);
app.post("/api/investigations/:ticker/versions/:runId/debate", debateRateLimiter, async (req, res) => {
  const loopbackMode = isLoopbackPreview(req);
  const authHeader = req.headers.authorization;
  const rawApiKeyHeader = req.headers["x-api-key"];
  const apiKeyHeader = typeof rawApiKeyHeader === "string" ? rawApiKeyHeader : undefined;
  const bearer = typeof authHeader === "string" && authHeader.startsWith("Bearer ") ? authHeader.substring(7) : undefined;
  const suppliedToken = apiKeyHeader || bearer;
  const secretKey = process.env.API_SECRET_KEY?.trim();
  const authModeActive = Boolean(secretKey) && process.env.ENABLE_MODEL_DEBATES === "true";
  const publicOptIn = process.env.PUBLIC_FREE_AI_DEBATE?.trim() === "true";

  const paid = privateMode();
  const privateGrant = paid && grantPrivateDispatch(req, paid);
  if (paid) {
    if (!privateGrant) {
      res.status(paid === "paid_authenticated" && !req.get("Origin") && !req.get("Sec-Fetch-Site") ? 401 : 403).json({
        code: "auth", status: "unavailable", error: "Private AI debate request denied.",
      });
      return;
    }
  } else if (publicOptIn) {
    if (authModeActive && suppliedToken && !secretsEqual(suppliedToken, secretKey!)) {
      res.status(401).json({code: "auth", status: "unavailable", error: "Invalid server credentials."});
      return;
    }
    const originCheck = isAllowedSameOriginBrowserRequest(req);
    if (!originCheck.ok) {
      res.status(originCheck.status).json({
        code: "disabled",
        status: "unavailable",
        error: originCheck.error,
      });
      return;
    }
  } else if (loopbackMode) {
    if (req.get("Origin") !== "http://" + req.get("Host") || !req.is("application/json")) {
      res.status(403).json({
        code: "disabled", status: "unavailable", error: "Cross-origin or non-JSON debate requests are blocked.",
      });
      return;
    }
  } else if (authModeActive) {
    if (!suppliedToken || !secretsEqual(suppliedToken, secretKey!)) {
      res.status(401).json({
        code: "auth", status: "unavailable", error: "Unauthorized: AI debate execution requires a valid API key or Bearer token.",
      });
      return;
    }
  } else {
    res.status(503).json({
      code: "disabled", status: "unavailable", error: "AI debate is off. The rule-based comparison is still available.",
    });
    return;
  }

  if (!z.object({}).strict().safeParse(req.body ?? {}).success) {
    res.status(400).json({
      code: "schema", status: "unavailable",
      error: "Do not pass custom prompts, models, or credentials to the debate endpoint.",
    });
    return;
  }

  if (publicOptIn || privateGrant) {
    const cfgResult = paid ? parsePrivateAIConfig(paid) : parsePublicAIConfig();
    if (!cfgResult.ok) {
      res.status(503).json({
        code: cfgResult.code === "free_only_required" ? "free_only_required" : "disabled",
        status: "unavailable",
        error: cfgResult.reason,
        aiStatus: debateAccess(req),
      });
      return;
    }
    const cfg = cfgResult.config;

    try {
      const report = await readVersion(String(req.params.ticker), String(req.params.runId));
      const repo = await getRepository();
      if (!isPublicAIStore(repo)) {
        res.status(503).json({
          code: "unavailable",
          status: "unavailable",
          error: "AI debate is unavailable because usage limits cannot be checked.",
        });
        return;
      }

      const fp = buildDebateFingerprint(report.company, report.runId!, cfg.routes, undefined, undefined, paid);
      const cacheKey = computePublicDebateCacheKey(fp);
      const fingerprintJson = JSON.stringify(fp);
      const clientKey = cfg.perClientDailyRuns !== null ? deriveTrustedClientKey(req) : null;
      if (cfg.perClientDailyRuns !== null && !clientKey) {
        res.status(503).json({code:"unavailable", status:"unavailable", error:"Client usage limits cannot be checked."});
        return;
      }
      const stageLimits = buildStageLimitsFromConfig(cfg);
      const deadline = performance.now() + cfg.perRunTimeoutMs;
      const nowMs = Date.now();

      const admission = await repo.acquirePublicDebateAdmission({
        cacheKey,
        company: report.company,
        runId: report.runId!,
        fingerprintJson,
        nowMs,
        leaseMs: cfg.leaseMs,
        globalDailyCap: cfg.globalDailyRuns,
        globalConcurrencyCap: cfg.globalConcurrency,
        clientKey,
        clientDailyCap: cfg.perClientDailyRuns,
        stages: stageLimits,
      });

      if (admission.kind === "cache_hit") {
        const verified = verifyCachedDebate(admission.responseJson, report, {
          fingerprintJson: admission.fingerprintJson ?? "",
          cacheKey: admission.cacheKey ?? cacheKey,
          expectedRoutes: cfg.routes,
          privateMode: paid,
        });
        if (!verified) {
          req.log.warn("Rejected invalid persisted AI debate cache record on POST.");
          res.status(503).json({
            code: "unavailable",
            status: "unavailable",
            error: "Cached AI result failed verification. Showing deterministic comparison instead.",
          });
          return;
        }
        res.json({
          ...verified,
          aiStatus: {
            ...debateAccess(req),
            publicState: "cached",
          },
        });
        return;
      }

      if (admission.kind === "already_running") {
        const retryAfterSeconds = Math.max(1, Math.ceil(admission.retryAfterMs / 1000));
        res.setHeader("Retry-After", String(retryAfterSeconds));
        res.status(429).json({
          code: "busy",
          status: "unavailable",
          retryAfterSeconds,
          error: "AI debate is already running for this version. Retry shortly.",
          aiStatus: { ...debateAccess(req), publicState: "running", retryAfterSeconds },
        });
        return;
      }

      if (admission.kind === "busy") {
        const retryAfterSeconds = Math.max(1, Math.ceil(admission.retryAfterMs / 1000));
        res.setHeader("Retry-After", String(retryAfterSeconds));
        res.status(429).json({
          code: "busy",
          status: "unavailable",
          retryAfterSeconds,
          error: "AI debate is at capacity right now. Try again shortly.",
          aiStatus: { ...debateAccess(req), publicState: "unavailable", retryAfterSeconds },
        });
        return;
      }

      if (
        admission.kind === "daily_budget_exhausted" ||
        admission.kind === "client_budget_exhausted" ||
        admission.kind === "model_budget_exhausted"
      ) {
        const retryAfterSeconds = Math.max(1, Math.ceil(admission.retryAfterMs / 1000));
        res.setHeader("Retry-After", String(retryAfterSeconds));
        const msg =
          admission.kind === "daily_budget_exhausted"
            ? "Today's AI debate limit has been reached. Try again after 00:00 UTC."
            : admission.kind === "client_budget_exhausted"
              ? "Your AI debate limit for today has been reached. Try again after 00:00 UTC."
              : "Model quota reached. Try again later.";
        res.status(429).json({
          code: "quota",
          status: "unavailable",
          retryAfterSeconds,
          error: msg,
          aiStatus: {
            ...debateAccess(req),
            canRunFromBrowser: false,
            publicState: "budget_reached",
            retryAfterSeconds,
          },
        });
        return;
      }

      // Admitted with fenced lease. Enforce strict pinned routes and <= 1 dispatch per slot.
      const dispatchedStages = new Set<string>();
      const pinnedRoutes = {
        bull: { provider: cfg.routes.bull.provider, model: cfg.routes.bull.model },
        bear: { provider: cfg.routes.bear.provider, model: cfg.routes.bear.model },
        judge: { provider: cfg.routes.judge.provider, model: cfg.routes.judge.model },
      };
      const pinnedBearFallback = cfg.routes.bearFallback
        ? { provider: cfg.routes.bearFallback.provider, model: cfg.routes.bearFallback.model }
        : undefined;
      let result;
      try {
        result = await generateStructuredAIDebate(report, {
          totalTimeoutMs: cfg.perRunTimeoutMs,
          deadline,
          pinnedRoutes,
          privateGrant,
          ...(pinnedBearFallback
            ? { bearFallbackRoute: pinnedBearFallback, bearFallbackBudget: cfg.stageBudgets.bearFallback }
            : {}),
          stageBudgets: cfg.stageBudgets,
          dispatchGuard: (route, role, estimatedTokens, detail) => {
            if (role !== "bull" && role !== "bear" && role !== "judge") return false;
            if (paid ? privateMode() !== paid || !canAccessPrivateDebate(req, paid) : !freeOnly()) return false;
            if (performance.now() >= deadline || Date.now() >= admission.expiresAt) return false;
            let slot: string = role;
            let stageBudget = cfg.stageBudgets[role];
            const expected = pinnedRoutes[role];
            if (role === "bear" && (route.provider !== expected.provider || route.model !== expected.model)) {
              if (
                !pinnedBearFallback ||
                !cfg.stageBudgets.bearFallback ||
                !dispatchedStages.has("bear") ||
                route.provider !== pinnedBearFallback.provider ||
                route.model !== pinnedBearFallback.model
              ) {
                return false;
              }
              slot = "bear_fallback";
              stageBudget = cfg.stageBudgets.bearFallback;
            } else if (route.provider !== expected.provider || route.model !== expected.model) {
              return false;
            }
            if (estimatedTokens > stageBudget.estimatedTokens) return false;
            if (detail && (detail.promptBytes > stageBudget.maxPromptBytes || detail.maxOutputTokens > stageBudget.maxOutputTokens)) {
              return false;
            }
            if (dispatchedStages.has(slot)) return false;
            dispatchedStages.add(slot);
            return true;
          },
        });
        if (result.status === "complete" && performance.now() >= deadline) throw new Error("Debate deadline exceeded");
      } catch {
        // Uncertain/thrown error: NO refund after dispatch.
        await repo
          .failPublicDebateLease({
            cacheKey,
            leaseToken: admission.leaseToken,
            generation: admission.generation,
            nowMs: Date.now(),
            failureCode: "exception",
          })
          .catch(() => {});
        req.log.warn({
          event: paid ? "private_ai_exception" : "public_ai_exception",
          failureCode: "exception",
        });
        res.status(503).json({
          code: "unavailable",
          status: "unavailable",
          error: "AI debate could not be completed. Showing the filing-backed comparison.",
          aiStatus: await buildPostFailureAIStatus(req, cfg, repo, cacheKey, { httpStatus: 503 }),
        });
        return;
      }

      if (result.status === "complete" && result.mode === "ai_verified") {
        const sanitized = sanitizeDebateForPersistence(result);
        const rechecked = verifyCachedDebate(sanitized, report, {
          fingerprintJson,
          cacheKey,
          expectedRoutes: cfg.routes,
          privateMode: paid,
        });
        if (!rechecked) {
          await repo
            .failPublicDebateLease({
              cacheKey,
              leaseToken: admission.leaseToken,
              generation: admission.generation,
              nowMs: Date.now(),
              failureCode: "cache_verify_failed",
            })
            .catch(() => {});
          res.status(503).json({
            code: "unavailable",
            status: "unavailable",
            error: "AI result did not pass final verification. Showing the filing-backed comparison.",
            aiStatus: await buildPostFailureAIStatus(req, cfg, repo, cacheKey, { httpStatus: 503 }),
          });
          return;
        }
        const bearStats = result.stages.bear.stats;
        const bearFallbackUsed = Boolean(bearStats?.fallbackUsed);
        const commit = await repo.completePublicDebateLease({
          cacheKey,
          company: report.company,
          runId: report.runId!,
          fingerprintJson,
          leaseToken: admission.leaseToken,
          generation: admission.generation,
          nowMs: Date.now(),
          responseJson: sanitized,
          stageActualTokens: [
            {
              modelKey: `${pinnedRoutes.bull.provider}/${pinnedRoutes.bull.model}`,
              providerKey: `provider:${pinnedRoutes.bull.provider}`,
              actualTokens: result.stages.bull.stats?.totalTokens,
            },
            {
              modelKey: `${pinnedRoutes.bear.provider}/${pinnedRoutes.bear.model}`,
              providerKey: `provider:${pinnedRoutes.bear.provider}`,
              actualTokens: bearFallbackUsed ? undefined : bearStats?.totalTokens,
            },
            ...(pinnedBearFallback
              ? [
                  {
                    modelKey: `${pinnedBearFallback.provider}/${pinnedBearFallback.model}`,
                    providerKey: `provider:${pinnedBearFallback.provider}`,
                    actualTokens: bearFallbackUsed ? bearStats?.totalTokens : undefined,
                  },
                ]
              : []),
            {
              modelKey: `${pinnedRoutes.judge.provider}/${pinnedRoutes.judge.model}`,
              providerKey: `provider:${pinnedRoutes.judge.provider}`,
              actualTokens: result.stages.judge.stats?.totalTokens,
            },
          ],
        });
        if (!commit.committed) {
          res.status(503).json({
            code: "unavailable",
            status: "unavailable",
            error: "AI run expired before finishing. Retry later.",
            aiStatus: await buildPostFailureAIStatus(req, cfg, repo, cacheKey, { httpStatus: 503 }),
          });
          return;
        }
        if (bearFallbackUsed) {
          req.log.info({
            event: "public_ai_bear_fallback_used",
            ...(bearStats?.provider ? { provider: bearStats.provider } : {}),
            ...(bearStats?.requestedModel ? { requestedModel: bearStats.requestedModel } : {}),
            ...(bearStats?.actualModel ? { actualModel: bearStats.actualModel } : {}),
            ...(bearStats?.fallbackReason ? { fallbackReason: bearStats.fallbackReason } : {}),
            ...(bearStats?.primaryProvider ? { primaryProvider: bearStats.primaryProvider } : {}),
            ...(bearStats?.primaryRequestedModel ? { primaryRequestedModel: bearStats.primaryRequestedModel } : {}),
            ...(bearStats?.primaryStatus !== undefined ? { primaryStatus: bearStats.primaryStatus } : {}),
            ...(bearStats?.primaryError ? { primaryError: bearStats.primaryError } : {}),
            ...(bearStats?.primaryCauseCode ? { primaryCauseCode: bearStats.primaryCauseCode } : {}),
          });
        }
        const stateAfter = await repo.getPublicAIState(cacheKey).catch(() => null);
        const remainingAfter = stateAfter ? Math.max(0, cfg.globalDailyRuns - stateAfter.globalDailyUsed) : 0;
        res.status(200).json({
          ...result,
          aiStatus: {
            ...debateAccess(req),
            publicState: "cached",
            budgetNote: debateBudgetNote(remainingAfter, cfg.globalDailyRuns, cfg.perClientDailyRuns !== null),
          },
        });
        return;
      }

      // Incomplete, rejected, timed out, or quota-failed run: NO refund after dispatch.
      const failedStageName = firstUnsuccessfulStage(result.stages);
      const failedStage = failedStageName ? result.stages[failedStageName] : undefined;
      const failureCode = failedStage?.code || result.status;
      await repo
        .failPublicDebateLease({
          cacheKey,
          leaseToken: admission.leaseToken,
          generation: admission.generation,
          nowMs: Date.now(),
          failureCode,
        })
        .catch(() => {});

      req.log.warn({
        event: paid ? "private_ai_partial_failure" : "public_ai_partial_failure",
        debateStatus: result.status,
        stage: failedStageName ?? "unknown",
        failureCode,
        ...(failedStage?.stats?.provider ? { provider: failedStage.stats.provider } : {}),
        ...(failedStage?.stats?.requestedModel ? { requestedModel: failedStage.stats.requestedModel } : {}),
        ...(failedStage?.stats?.status !== undefined ? { httpStatus: failedStage.stats.status } : {}),
        ...(failedStage?.stats?.latencyMs !== undefined ? { latencyMs: failedStage.stats.latencyMs } : {}),
        ...(failedStage?.stats?.causeCode ? { causeCode: failedStage.stats.causeCode } : {}),
        ...(failedStage?.stats?.fallbackUsed ? { fallbackUsed: true } : {}),
        ...(failedStage?.stats?.fallbackReason ? { fallbackReason: failedStage.stats.fallbackReason } : {}),
        ...(failedStage?.stats?.primaryProvider ? { primaryProvider: failedStage.stats.primaryProvider } : {}),
        ...(failedStage?.stats?.primaryRequestedModel ? { primaryRequestedModel: failedStage.stats.primaryRequestedModel } : {}),
        ...(failedStage?.stats?.primaryStatus !== undefined ? { primaryStatus: failedStage.stats.primaryStatus } : {}),
        ...(failedStage?.stats?.primaryError ? { primaryError: failedStage.stats.primaryError } : {}),
        ...(failedStage?.stats?.primaryCauseCode ? { primaryCauseCode: failedStage.stats.primaryCauseCode } : {}),
      });

      const httpStatus =
        failureCode === "quota"
          ? 429
          : failureCode === "timeout"
            ? 504
            : 503;
      if (httpStatus === 429) res.setHeader("Retry-After", "60");
      res.status(httpStatus).json({
        ...result,
        aiStatus: await buildPostFailureAIStatus(req, cfg, repo, cacheKey, {
          httpStatus,
          ...(httpStatus === 429 ? { retryAfterSeconds: 60 } : {}),
        }),
      });
      return;
    } catch (error) {
      const failure = reportError(error);
      res.status(failure.status).json(failure);
      return;
    }
  }

  // Only legacy private free requests can reach the in-memory coordinator.
  if (!freeOnly()) {
    res.status(503).json({
      code: "free_only_required",
      status: "unavailable",
      error: "This server does not allow the configured AI debate models.",
    });
    return;
  }
  if (!debateReady()) {
    res.status(503).json({
      code: "disabled",
      status: "unavailable",
      error: "AI debate needs an available model for Bull, Bear and Judge.",
    });
    return;
  }

  try {
    const report = await readVersion(String(req.params.ticker), String(req.params.runId));
    const aiStatus = debateAccess(req);
    const key = debateCacheKey(report.company, report.runId!);
    const outcome = await debateCoordinator.run(key, report, { totalTimeoutMs: 45_000 });
    if (outcome.busy) {
      res.status(429).json({
        code: "busy",
        status: "unavailable",
        error: "Another AI debate run is already in progress. Try again shortly.",
      });
      return;
    }
    const result = outcome.result;
    const httpStatus =
      result.status === "complete"
        ? 200
        : result.stages.bull.code === "quota" || result.stages.bear.code === "quota" || result.stages.judge.code === "quota"
          ? 429
          : result.stages.bull.code === "timeout" || result.stages.bear.code === "timeout" || result.stages.judge.code === "timeout"
            ? 504
            : 503;
    res.status(httpStatus).json({ ...result, aiStatus });
  } catch (error) {
    const failure = reportError(error);
    res.status(failure.status).json(failure);
  }
});
app.post("/api/investigations/:ticker/versions/:runId/highlights", async (req,res) => {
  if (!localAI(req) || req.get("Origin") !== "http://"+req.get("Host") || !req.is("application/json")) {
    res.status(403).json({error:"Local highlights are disabled."});
    return;
  }
  try {
    const report = await readVersion(req.params.ticker,req.params.runId);
    const key = JSON.stringify([report.company,report.runId,routePlan("analysis"),routePlan("review"),process.env.LLM_REQUIRE_INDEPENDENT_REVIEW]);
    const cached = briefCache.get(key);
    if (cached) {res.json(cached);return;}
    if (generating) {res.status(429).json({code:"busy"});return;}
    generating = true;
    try {
      const result = await freeHighlights(report);
      if (result.pass) {
        if (briefCache.size >= 50) briefCache.delete(briefCache.keys().next().value!);
        briefCache.set(key,result);
      }
      res.status(result.pass ? 200 : 503).json(result);
    } finally {generating=false;}
  } catch {res.status(503).json({code:"unavailable"});}
});

// Explicit server-to-server operation. Never enable billable calls merely
// because a developer has set a provider key for CLI tests.
app.post("/api/investigations/:ticker/versions/:runId/brief", requireMutationAuth, async (req,res) => {
  if (!process.env.API_SECRET_KEY?.trim() || process.env.ENABLE_MODEL_BRIEFS !== "true") {
    res.status(503).json({error:"Model briefs are disabled."});
    return;
  }
  const body = z.object({provider:z.enum(providers).optional()}).strict().safeParse(req.body);
  if (!body.success) {
    res.status(400).json({error:"Choose a supported provider or omit it to use the configured route."});
    return;
  }
  try {
    const report = await readVersion(String(req.params.ticker),String(req.params.runId));
    const result = await generateVerifiedBrief(report,body.data.provider);
    const status = result.pass ? 200 : result.code === "disabled" ? 503 :
      result.code === "timeout" ? 504 : result.code === "quota" ? 429 :
      ["provider","auth","network","http","truncated","invalid_json"].includes(result.code) ? 502 : 422;
    res.status(status).json(result);
  } catch (error) {
    const failure = reportError(error);
    res.status(failure.status).json(failure);
  }
});
app.post("/api/investigations/:ticker/refresh", requireMutationAuth, async (req,res) => {
  try {
    res.json(await loadInvestigation(String(req.params.ticker), undefined, true));
  } catch (error) {
    const failure = reportError(error);
    res.status(failure.status).json(failure);
  }
});

// Server-Sent Events (SSE) Live Progress & Token Streaming
app.get("/api/investigations/:ticker/stream", async (request, response) => {
  const ticker = Array.isArray(request.params.ticker) ? request.params.ticker[0] : request.params.ticker;

  response.setHeader("Content-Type", "text/event-stream");
  response.setHeader("Cache-Control", "no-cache, no-transform");
  response.setHeader("Connection", "keep-alive");
  response.setHeader("X-Accel-Buffering", "no");

  if (typeof (response as any).flushHeaders === "function") {
    (response as any).flushHeaders();
  }

  let closed = false;
  request.on("close", () => {
    closed = true;
  });

  const sendEvent = (event: string, data: any) => {
    if (closed) return;
    response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  try {
    sendEvent("progress", { stage: "initializing", progress: 5, message: `Initializing investigation for ${ticker.toUpperCase()}...` });

    const investigation = await loadInvestigation(ticker, (stage, progress, message) => {
      sendEvent("progress", { stage, progress, message });
    });

    sendEvent("complete", investigation);
    response.end();
  } catch (error) {
    sendEvent("error", reportError(error));
    response.end();
  }
});

app.get("/api/verification-stats", (_request,response) => {
  response.status(410).json({error:"Historical verification attempts are not report-level checks."});
});

app.get("/api/investigations/:ticker", async (request, response) => {
  try {
    const ticker = Array.isArray(request.params.ticker) ? request.params.ticker[0] : request.params.ticker;
    response.json(await loadInvestigation(ticker));
  } catch (error) {
    const failure = reportError(error);
    response.status(failure.status).json(failure);
  }
});

app.post("/api/investigations/:ticker/attack", requireMutationAuth, async (request, response) => {
  try {
    const parsedBody = AttackBodySchema.safeParse(request.body || {});
    if (!parsedBody.success) {
      response.status(400).json({
        error: "Invalid adversarial scenario. Must be one of: 'fabricated_id', 'cross_company', 'numeric_hallucination', 'sign_flip_mismatch'",
        details: parsedBody.error.issues,
      });
      return;
    }

    const repo = await getRepository();
    const ticker = Array.isArray(request.params.ticker) ? request.params.ticker[0] : request.params.ticker;
    const { scenario } = parsedBody.data;
    const result = await executeAdversarialAttack(ticker, scenario, repo);
    response.json(result);
  } catch (error) {
    request.log.error("Verification operation failed");
    response.status(500).json({ error:"Verification unavailable." });
  }
});

// Handle 404s for unmatched API routes
app.all("/api/{*path}", (_req, res) => {
  res.status(404).json({ error: "Endpoint not found" });
});

// Production SPA static file serving
const distDir = resolve(process.cwd(), "dist");
if (existsSync(distDir)) {
  app.use(express.static(distDir));
  app.get("{*path}", (req, res, next) => {
    if (req.path.startsWith("/api") || req.path === "/health") {
      return next();
    }
    res.sendFile(join(distDir, "index.html"));
  });
}

app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (res.headersSent) return next(err);
  const status = err?.message?.includes("CORS policy") ? 403 :
    [400,413,415].includes(err?.status) ? err.status : 500;
  if (status === 500) req.log.error("Unhandled request error");
  res.status(status).json({error:status === 403 ? "Origin denied by CORS policy." :
    status === 413 ? "Request too large." : status === 415 ? "Unsupported encoding." :
    status === 400 ? "Malformed request." : "Service unavailable."});
});

const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 3001;

let serverInstance: ReturnType<typeof app.listen> | null = null;
// Vite and Vercel mount this app inside their own HTTP servers.
const standalone = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
if (standalone && process.env.NODE_ENV !== "test" && !process.env.VERCEL) {
  serverInstance = app.listen(PORT, process.env.HOST || "127.0.0.1", () => logger.info(`Finvestigate API listening on http://localhost:${PORT}`));

  const handleShutdown = (signal: string) => {
    logger.info(`Received ${signal}. Shutting down gracefully...`);
    if (serverInstance) {
      serverInstance.close(() => {
        logger.info("HTTP server closed cleanly.");
        process.exit(0);
      });
    } else {
      process.exit(0);
    }
  };
  process.on("SIGTERM", () => handleShutdown("SIGTERM"));
  process.on("SIGINT", () => handleShutdown("SIGINT"));
}
