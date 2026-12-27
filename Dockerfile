FROM node:22-bookworm-slim AS builder
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ ca-certificates && rm -rf /var/lib/apt/lists/*
COPY package*.json tsconfig*.json vite.config.ts ./
RUN npm ci --no-audit --no-fund
COPY src/ ./src/
COPY public/ ./public/
COPY index.html ./
RUN npm run build:all && npm prune --omit=dev --no-audit --no-fund

FROM node:22-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3001 SQLITE_PATH=/app/storage/finvestigate.db
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/server-dist ./server-dist
COPY package.json ./
COPY data/raw/*-companyfacts.json ./data/raw/
RUN mkdir -p /app/storage /app/data/cache && chown node:node /app/storage /app/data/cache
VOLUME ["/app/storage"]
USER node
EXPOSE 3001
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3001/api/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node","server-dist/server/api/server.js"]
