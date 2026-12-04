# syntax=docker/dockerfile:1.7
#
# Self-hosted sync service image. Layers a production runner on top of the
# upstream sync image, which is built unchanged from
# docker/sync-service.Dockerfile. Use build.sh rather than building this alone.
#
# The upstream image already holds the compiled worker (build/), its wrangler
# config, D1 migrations and the pinned wrangler/miniflare/workerd packages.
# This layer adds only the runner and the deploy bundle.

ARG UPSTREAM_IMAGE=macro-sync-service:upstream
FROM ${UPSTREAM_IMAGE}

ENV NODE_ENV=production \
    CI=true \
    WRANGLER_SEND_METRICS=false \
    WRANGLER_CONFIG=wrangler.docker.toml \
    PERSIST_ROOT=/data \
    HOST=0.0.0.0 \
    PORT=8787 \
    LOG_LEVEL=info

WORKDIR /app

COPY aws/sync-service/runner/server.mjs ./server.mjs

# Bundle the worker exactly as `wrangler deploy` would for Cloudflare, so the
# runtime serves the same artifact production does.
RUN npx wrangler deploy --dry-run --outdir dist --config "$WRANGLER_CONFIG" \
 && mkdir -p /data /app/.wrangler \
 && chown -R node:node /data /app/.wrangler /app/dist

USER node
VOLUME ["/data"]
EXPOSE 8787

HEALTHCHECK --interval=15s --timeout=5s --start-period=60s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8787)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

STOPSIGNAL SIGTERM
ENTRYPOINT ["node", "server.mjs"]
CMD []
