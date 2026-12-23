import { generateVerifiedBrief } from "../infrastructure/llm/orchestrator.js";
import { providers } from "../infrastructure/llm/provider.js";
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
if (typeof (process as any).loadEnvFile === "function") {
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
  const allowed = process.env.ALLOWED_ORIGINS
    ? process.env.ALLOWED_ORIGINS.split(",").map((s) => s.trim()).filter(Boolean)
    : DEFAULT_ALLOWED_ORIGINS;

  return {
    origin: (origin, callback) => {
      // Allow requests without Origin header (curl, tests, server-to-server) or in whitelist
      if (!origin || allowed.includes("*") || allowed.includes(origin)) {
        callback(null, true);
      } else {
        callback(new Error(`Origin ${origin} is not allowed by CORS policy.`));
      }
    },
    credentials: true,
    methods: ["GET", "POST", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization", "X-API-Key", "X-Request-ID"],
  };
}

export const app = express();

// Security headers with Helmet
app.use(
  helmet({
    contentSecurityPolicy: false, // Allows Vite and inline analytical dashboards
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
app.use(express.json({ limit: "50kb" }));

export function requireMutationAuth(
  req: express.Request,
  res: express.Response,
  next: express.NextFunction
) {
  const secretKey = process.env.API_SECRET_KEY;
  if (!secretKey) {
    if (process.env.NODE_ENV === "production") {
      res.status(503).json({
        error: "Service Unavailable: Mutation endpoints are disabled in production because API_SECRET_KEY is not configured.",
      });
      return;
    }
    // Development / demo default: Permitted with policy header
    res.setHeader("X-Mutation-Auth", "development-unrestricted");
    return next();
  }

  const authHeader = req.headers.authorization;
  const apiKeyHeader = req.headers["x-api-key"] as string | undefined;
  const bearer = authHeader?.startsWith("Bearer ") ? authHeader.substring(7) : undefined;
  const token = apiKeyHeader || bearer;

  if (!token || token !== secretKey) {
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
const ipRateLimits = new Map<string, RateLimitRecord>();

/**
 * Sliding-window request rate limiter by client IP.
 * Enforces maxRequests per discrete windowMs epoch (default: 120 req / 60s).
 */
export function rateLimiter(maxRequests = 120, windowMs = 60_000) {
  return (req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (process.env.NODE_ENV === "test" && !process.env.TEST_RATE_LIMIT) {
      return next();
    }
    const ip = req.ip || req.socket.remoteAddress || "unknown";
    const now = Date.now();
    const record = ipRateLimits.get(ip);

    if (!record || now >= record.resetTime) {
      if (!record && ipRateLimits.size >= 10000) {
        for (const [key, entry] of ipRateLimits) if (entry.resetTime <= now) ipRateLimits.delete(key);
        if (ipRateLimits.size >= 10000) {
          res.status(429).json({error:"Too many active clients. Try again shortly."});
          return;
        }
      }
      ipRateLimits.set(ip, { count: 1, resetTime: now + windowMs });
      return next();
    }

    record.count++;
    if (record.count > maxRequests) {
      res.status(429).json({
        error: "Rate limit exceeded. Please wait before retrying.",
        retryAfterMs: Math.max(0, record.resetTime - now),
      });
      return;
    }
    next();
  };
}

app.use(rateLimiter());

export const AttackBodySchema = z.object({
  scenario: z.enum([
    "fabricated_id",
    "cross_company",
    "numeric_hallucination",
    "sign_flip_mismatch",
  ]).default("fabricated_id"),
});

app.get(["/health", "/api/health"], (_request, response) => {
  response.json({ status: "ok", service: "finvestigate-api", version: "2.0.0-rc.1" });
});

app.get("/api/ready", async (_req, res) => {
  res.setHeader("Cache-Control","no-store");
  try {
    await (await getRepository()).currentRunId("NVDA");
    res.json({status:"ready"});
  } catch {
    res.status(503).json({status:"unavailable"});
  }
});

// Universal Equities Autocomplete Search
app.get("/api/search", async (request, response) => {
  try {
    const q = typeof request.query.q === "string" ? request.query.q : "";
    const results = await searchCompanies(q);
    response.json({ results });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Search error.";
    response.status(500).json({ error: message, results: [] });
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
    const canRefresh = process.env.NODE_ENV !== "production" && !process.env.API_SECRET_KEY;
    res.json({versions, canRefresh});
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

// Explicit server-to-server operation. Never enable billable calls merely
// because a developer has set a provider key for CLI tests.
app.post("/api/investigations/:ticker/versions/:runId/brief", requireMutationAuth, async (req,res) => {
  if (!process.env.API_SECRET_KEY?.trim() || process.env.ENABLE_MODEL_BRIEFS !== "true") {
    res.status(503).json({error:"Model briefs are disabled."});
    return;
  }
  const body = z.object({provider:z.enum(providers)}).strict().safeParse(req.body);
  if (!body.success) {
    res.status(400).json({error:"Choose gemini, groq or openrouter."});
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
    const message = error instanceof Error ? error.message : "Unable to execute adversarial attack.";
    response.status(500).json({ error: message });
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

// Error handling middleware for CORS rejections
app.use((err: any, _req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (err && err.message && err.message.includes("CORS policy")) {
    res.status(403).json({ error: err.message });
    return;
  }
  next(err);
});

const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 3001;

let serverInstance: ReturnType<typeof app.listen> | null = null;
// Vite and Vercel mount this app inside their own HTTP servers.
const standalone = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
if (standalone && process.env.NODE_ENV !== "test" && !process.env.VERCEL) {
  serverInstance = app.listen(PORT, () => logger.info(`Finvestigate API listening on http://localhost:${PORT}`));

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
