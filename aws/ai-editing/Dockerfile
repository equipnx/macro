# syntax=docker/dockerfile:1.7
#
# Self-hosted AI editing worker (services/ai_editing_service), unchanged, on
# the same runner as the sync service. Build context: the repository root.
# Use aws/build.sh rather than building this alone.

# --- Bundle the worker exactly as `wrangler deploy` would ---------------------
FROM node:22-bookworm AS bundle
# The version the repository's packageManager field names.
RUN npm install -g bun@1.3.5
WORKDIR /repo
COPY . .
# A full workspace install: the worker imports packages that only resolve
# once the workspace is hoisted, the same way upstream develops it.
RUN --mount=type=cache,id=macro-bun-cache,target=/root/.bun/install/cache \
    bun install --frozen-lockfile
WORKDIR /repo/services/ai_editing_service
RUN bun scripts/generate-sandbox.ts \
 && CI=true WRANGLER_SEND_METRICS=false ../../node_modules/.bin/wrangler deploy --dry-run --outdir /out/dist --env local

# --- Runtime: runner + the bundle ---------------------------------------------
FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    CI=true \
    WRANGLER_SEND_METRICS=false \
    WRANGLER_CONFIG=wrangler.toml \
    WRANGLER_ENV=local \
    WORKER_SCRIPT=dist/index.js \
    PERSIST_ROOT=/data \
    HOST=0.0.0.0 \
    PORT=8933 \
    LOG_LEVEL=info

WORKDIR /app
# The runner uses the wrangler/miniflare/workerd versions the upstream sync
# image pins, so both workers run on the same engine.
COPY services/sync_service/package.json services/sync_service/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

COPY services/ai_editing_service/wrangler.toml ./wrangler.toml
COPY services/ai_editing_service/migrations/ ./migrations/
COPY --from=bundle /out/dist/ ./dist/
COPY aws/runner/server.mjs ./server.mjs
RUN mkdir -p /data /app/.wrangler && chown -R node:node /data /app/.wrangler

USER node
VOLUME ["/data"]
EXPOSE 8933
HEALTHCHECK --interval=15s --timeout=5s --start-period=60s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8933)+'/').then(r=>process.exit(r.status<500?0:1)).catch(()=>process.exit(1))"
STOPSIGNAL SIGTERM
ENTRYPOINT ["node", "server.mjs"]
CMD []
