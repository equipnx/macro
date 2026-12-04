#!/usr/bin/env bash
# Run the runner smoke test against the exact wrangler/miniflare versions the
# upstream sync image pins (services/sync_service/package-lock.json). Run it
# after every upstream merge.
set -euo pipefail

root="$(git rev-parse --show-toplevel)"
deps="$(mktemp -d)"
trap 'rm -rf "$deps"' EXIT

cp "$root/services/sync_service/package.json" "$root/services/sync_service/package-lock.json" "$deps/"
(cd "$deps" && npm ci --omit=dev --no-audit --no-fund --loglevel=error)

NODE_MODULES="$deps/node_modules" node "$root/aws/sync-service/test/smoke.mjs"
