# Deployment

Bundled reports and rule-based comparisons work without provider keys. Keep secrets in the server environment, outside version control and never in `VITE_*` variables. See the [environment template](../.env.example).

## Docker with local SQLite

Replace the SEC contact with a monitored address for live lookups.

```bash
docker build -t finvestigate:local .
docker run --detach --name finvestigate-local \
  --publish 127.0.0.1:3088:3001 \
  --env ALLOWED_ORIGINS=http://127.0.0.1:3088,http://localhost:3088 \
  --env SEC_USER_AGENT="Finvestigate Research you@example.com" \
  --volume finvestigate-local-data:/app/storage \
  finvestigate:local
```

The [image](../Dockerfile) runs as `node` and stores SQLite at `/app/storage/finvestigate.db`. Back up the volume before upgrades. For plain Node, run `npm ci` and `npm run build:all`, set `NODE_ENV=production` and a writable, persistent `SQLITE_PATH`, then run `node server-dist/server/api/server.js`. Leave Turso variables unset. Node defaults to `127.0.0.1:3001` and development SQLite to `data/finvestigate.db`.

## Vercel with Turso

Import the repository root using [vercel.json](../vercel.json). Configure each environment separately before deploying.

- Provision a dedicated empty Turso database per environment. Never share preview and production or point at a legacy database. Back up existing data before upgrades.
- Set `FINVESTIGATE_V2_TURSO_URL=libsql://your-database-host` (optional trailing slash, no path or whitespace) and `FINVESTIGATE_V2_TURSO_TOKEN` together. [Vercel requires both](../src/server/infrastructure/db/repository.ts). Legacy names are ignored.
- The [adapter](../src/server/infrastructure/db/turso-adapter.ts) initializes empty databases at schema 2, upgrades marked schema 1 and opens schema 2 directly. It refuses newer schemas and nonempty databases missing `finvestigate_v2_schema`.
- Set `SEC_USER_AGENT` with a monitored contact and `ALLOWED_ORIGINS` to comma-separated exact HTTPS origins, including custom domains. Set `TRUSTED_PROXIES` only for verified proxy IPs or CIDRs. Request limits and SEC concurrency caps are per process.

Check `GET /health` and `GET /api/ready` for HTTP 200, then open `/company/AAPL/overview` and reopen a copied version link. See [filing coverage](../README.md#coverage) for live data requirements.

Keep `API_SECRET_KEY` server-side for protected writes and authenticated AI routes. `ALLOW_LOCAL_WRITES` is a loopback development exception only. Leave it and `ENABLE_MODEL_BRIEFS` off unless needed.

## AI debate

AI starts disabled. Choose one access mode in a clean environment. Replace placeholders and confirm model availability before enabling. Providers receive selected saved evidence. The server checks model selections against the report and keeps the rule-based comparison available on failure.

`GET /api/investigations/:ticker/versions/:runId/debate` reads cached results without inference. To run, `POST` an empty JSON object (`Content-Type: application/json`) to the same path. Clients cannot choose models or prompts.

### Public demo with free models

Disable billing at each provider. Free-tier flags confirm your account settings. The app cannot verify billing or availability. Public mode and Vercel reject paid routing. Use an allowed same-origin browser request.

```dotenv
PUBLIC_FREE_AI_DEBATE=true
LLM_FREE_ONLY=true
LLM_ALLOW_PAID=false
LOCAL_PAID_AI=false
LOCAL_FREE_AI=false
ALLOWED_ORIGINS=https://your-domain.example
GEMINI_FREE_TIER=true
GEMINI_API_KEY=your_gemini_api_key
OPENROUTER_FREE_TIER=true
OPENROUTER_API_KEY=your_openrouter_api_key
GROQ_FREE_TIER=true
GROQ_API_KEY=your_groq_api_key
LLM_BULL_PROVIDER=gemini
LLM_BULL_MODEL=gemini-3.1-flash-lite
LLM_BULL_FALLBACK_PROVIDER=openrouter
LLM_BULL_FALLBACK_MODEL=prime-intellect/intellect-4:free
LLM_BEAR_PROVIDER=openrouter
LLM_BEAR_MODEL=prime-intellect/intellect-4:free
LLM_BEAR_FALLBACK_PROVIDER=gemini
LLM_BEAR_FALLBACK_MODEL=gemini-3.1-flash-lite
LLM_JUDGE_PROVIDER=groq
LLM_JUDGE_MODEL=openai/gpt-oss-20b
LLM_JUDGE_FALLBACK_PROVIDER=gemini
LLM_JUDGE_FALLBACK_MODEL=gemini-3.5-flash-lite
PUBLIC_AI_GLOBAL_DAILY_RUNS=20
PUBLIC_AI_PER_MODEL_DAILY_REQUESTS=40
PUBLIC_AI_PER_MODEL_MINUTE_REQUESTS=4
PUBLIC_AI_PER_RUN_TIMEOUT_MS=90000
LLM_ATTEMPT_TIMEOUT_MS=30000
```

Each stage can use one backup on another provider for transient failures, rate limits or eligible output truncation. Invalid answers, identity mismatches and policy failures stop the stage. Both Judge models must differ from every advocate model. Use [approved free pins](../src/server/infrastructure/llm/free-quota.ts) only. OpenRouter requires `:free`, zero price ceilings and no upstream fallback.

### Private free access

After building, set a dedicated `SQLITE_PATH` and run `npm run preview:ai` on loopback (`AI_PREVIEW_PORT` defaults to 3098). For manual setup use `HOST=127.0.0.1`, `LOCAL_FREE_AI=true`, `LLM_FREE_ONLY=true` and leave paid flags off. For authenticated access use `ENABLE_MODEL_DEBATES=true` with `API_SECRET_KEY` instead of local mode. Private free caches and limits are per process. `LLM_OFFLINE=true` restricts models to local Ollama, but filing requests can still use the network.

### Private paid access

**Only enable on an isolated self-hosted Node server.** Never expose the local port through a tunnel or proxy. Set provider spending limits first. Failed or timed-out requests can cost money. The following example enables direct loopback access. Leave `API_SECRET_KEY`, `TRUSTED_PROXIES`, offline mode and all fallback settings unset.

```dotenv
LLM_FREE_ONLY=false
LLM_ALLOW_PAID=true
PUBLIC_FREE_AI_DEBATE=false
LOCAL_FREE_AI=false
HOST=127.0.0.1
LOCAL_PAID_AI=true
ENABLE_MODEL_DEBATES=false
OPENAI_API_KEY=your_openai_api_key
GEMINI_API_KEY=your_gemini_api_key
LLM_BULL_PROVIDER=openai
LLM_BULL_MODEL=gpt-4o-mini-2024-07-18
LLM_BEAR_PROVIDER=gemini
LLM_BEAR_MODEL=gemini-2.5-pro
LLM_JUDGE_PROVIDER=openai
LLM_JUDGE_MODEL=gpt-4o-2024-08-06
PUBLIC_AI_GLOBAL_DAILY_RUNS=3
PUBLIC_AI_GLOBAL_CONCURRENCY=1
```

Start the compiled server as above. At `http://127.0.0.1:3001/company/NVDA/debate`, the paid button warns about cost and sends `X-Confirm-Paid-Debate: true`. Socket, Host and Origin must match loopback. Forwarded requests are blocked.

For a private backend instead, set `LOCAL_PAID_AI=false`, `ENABLE_MODEL_DEBATES=true` and a strong `API_SECRET_KEY`. Authenticate reads and runs over a protected connection with `Authorization: Bearer <secret>` or `X-API-Key`. Requests with `Origin` or `Sec-Fetch-Site` are rejected.

Pin all stages to exact returned model IDs with a distinct Judge. Paid routes support fixed OpenAI and Gemini endpoints and listed Groq models. Free-tier confirmations still restrict those providers. OpenRouter stays free-only. Custom gateways, automatic routing, Ollama, retries and paid substitutions are excluded. Paid opt-in applies only to debate.

### Limits and reuse

Public and paid runs reserve database capacity before dispatch, including repeated model uses. Failures can consume quota. Only complete verified results are reused. Changing models or private access mode can require a new run without resetting usage. These limits do not enforce a spending budget.

| Setting under `PUBLIC_AI_` | Range and default |
| --- | --- |
| `GLOBAL_DAILY_RUNS` | 1–100, default 20, maximum 20 with free backups |
| `GLOBAL_CONCURRENCY` | 1–4, default 2 |
| `PER_MODEL_DAILY_REQUESTS` | 1–100, normally 20. Set 40 explicitly for the six pins above at 20 runs. The four-pin Bear backup defaults to twice the daily run cap. |
| `PER_MODEL_MINUTE_REQUESTS` | 1–10, default 4 |
| `PER_RUN_TIMEOUT_MS` | 5000–90000, default 30000. Allow at least 3000 per slot with backups. `LLM_ATTEMPT_TIMEOUT_MS` is capped at 30000 with backups. |
| `MAX_TOKENS_PER_STAGE` | 256–2048, defaults to 768 for Bull and 1024 for Bear and Judge |
| `PER_CLIENT_DAILY_RUNS` | Optional 1–20. Requires trusted client IP resolution and a stable `PUBLIC_AI_CLIENT_SALT` of at least 16 characters. |

## Verification

Use Node 22.12+ on the 22 line, 24 or 26 and Chrome, or set `BROWSER_CHANNEL=chromium` for installed Playwright Chromium. Start without dotenv files, keys or hosted database settings. Installation needs network access. Run from the repository root in a POSIX shell.

```bash
npm ci
export LIVE_SEC=0 NODE_OPTIONS="--require=./scripts/verify-offline.cjs"
npm run verify
npm run test:browser
npm run test:journey
```

[CI](../.github/workflows/verify.yml) uses the same guard for type checking, builds, Vitest, compiled HTTP and browser checks. Fixtures and mocks cannot establish live provider reliability. See [evaluation](../evaluation/README.md) for reproducible measurements.
